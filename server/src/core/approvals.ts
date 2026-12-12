// 手机批准解密与写入（docs/protocol.md 3.9，设计文档 17.4、20.4）。没有开启本机解密的授权，客户端设备发起请求并保持
// 等待连接，管理设备核对后批准。服务端只转发：读取结果用请求里的临时公钥加密、由 root 签名，服务端解不开也换不了；
// 写入由管理设备解开加密给自己的那一份后自己写入。
import type { Hono } from "hono";
import { one } from "./db";
import { readJson, requireDevice, type Deps, type Device } from "./context";
import { grantedVaults, vaultNames, type GrantedVault } from "./access";
import {
  authorizationGuard,
  authorizationRoutes,
  MAX_ITEMS,
  pruneAuthorizations,
  recordAuthorization,
  SCOPES,
  type ApprovalDetailItem,
  type Scope,
} from "./authorizations";
import { sendRequestNotifications } from "./push";

export { authorizationGuard, pruneAuthorizations };
import {
  approvalGrantMsg,
  approvalRequestMsg,
  arr,
  bad,
  bin,
  conflict,
  forbidden,
  id,
  int,
  notFound,
  obj,
  rateLimited,
  str,
  varName,
  verifyEd25519,
} from "./util";

/** 请求 2 分钟内有效。 */
export const APPROVAL_TTL = 2 * 60_000;
/** 批准后的结果保留 2 分钟，供等待连接意外断开的发起方查询。 */
const RESULT_TTL = 2 * 60_000;
/** createdAt 与服务器时间最多相差 5 分钟。 */
const CLOCK_SKEW = 5 * 60_000;
/** 超过这么久没有收到发起方的心跳，就当作对方已经离开（与配对相同）。 */
const WAITER_TIMEOUT = 25_000;
/** 每台设备与整个账号同时等待批准的请求上限（docs/protocol.md 3.8）。 */
const MAX_PENDING_DEVICE = 3;
const MAX_PENDING_ACCOUNT = 20;

/** 等待连接的键：与配对的等待连接共用一套，靠前缀区分。 */
export const APPROVAL_KEY = "approval:";

type Approval = {
  id: string;
  device_id: string;
  kind: "read" | "write";
  detail: string;
  payload: string;
  sig: string;
  status: "pending" | "approved" | "rejected" | "expired" | "cancelled";
  result: string | null;
  created_at: number;
  expires_at: number;
};

type DetailItem = ApprovalDetailItem;
type Detail = {
  kind: "read" | "write";
  deviceId: string;
  createdAt: number;
  command: string;
  cwd: string;
  items: DetailItem[];
  delete: DetailItem[];
};

const approvalById = (deps: Deps, approvalId: string) =>
  one<Approval>(deps.sql, `SELECT * FROM approvals WHERE id = ?`, approvalId);

const waiting = (deps: Deps, approvalId: string) => deps.waiters.waiting(APPROVAL_KEY + approvalId);

function parseItems(raw: unknown, what: string): DetailItem[] {
  return arr(raw ?? [], what).map((v) => {
    const o = obj(v, what);
    return { vaultId: id(o.vaultId, "变量库 ID"), name: varName(o.name) };
  });
}

/** 解析 detail；只检查格式，权限由 checkDetail 检查。 */
function parseDetail(raw: string): Detail & { ephPub?: string } {
  let o: Record<string, unknown>;
  try {
    o = obj(JSON.parse(raw), "请求详情");
  } catch (e) {
    throw e instanceof SyntaxError ? bad("请求详情不是有效的 JSON。") : e;
  }
  if (o.kind !== "read" && o.kind !== "write") throw bad("请求类型只能是 read 或 write。");
  const command = str(o.command ?? "", "命令", 1000);
  const cwd = str(o.cwd ?? "", "目录", 1000);
  const items = parseItems(o.items, "变量列表");
  const del = parseItems(o.delete, "删除列表");
  const total = items.length + del.length;
  if (total < 1 || total > MAX_ITEMS) throw bad(`一次请求需要 1 到 ${MAX_ITEMS} 个变量。`);
  const detail: Detail & { ephPub?: string } = {
    kind: o.kind,
    deviceId: id(o.deviceId, "设备 ID"),
    createdAt: int(o.createdAt, "createdAt"),
    command,
    cwd,
    items,
    delete: del,
  };
  if (o.kind === "read") {
    if (del.length) throw bad("读取请求只能列出要读取的变量。");
    detail.ephPub = bin(o.ephPub, "临时公钥", 32);
  }
  return detail;
}

/**
 * 按服务端数据检查请求：变量库授权给了这台设备、没有到期、没有开启本机解密；
 * 读取与删除要求变量已存在；写入请求还要求读写权限。
 */
function checkDetail(deps: Deps, d: Device, detail: Detail) {
  const vaults = new Map(grantedVaults(deps.sql, d, deps.now()).map((v) => [v.id, v]));
  const names = vaultNames(deps.sql);
  const vault = (it: DetailItem): GrantedVault => {
    const v = vaults.get(it.vaultId);
    if (!v) throw forbidden("请求的变量库没有授权给这台设备，或者授权已到期。");
    if (v.local_decrypt) throw bad(`变量库“${v.name}”开启了本机解密，不需要手机批准。`);
    if (detail.kind === "write" && v.role !== "rw") throw forbidden(`这台设备对变量库“${v.name}”只有只读权限。`);
    return v;
  };
  for (const it of detail.items) {
    const v = vault(it);
    if (detail.kind === "read" && !names(v.id).includes(it.name)) {
      throw bad(`变量库“${v.name}”里没有 ${it.name}。`);
    }
  }
  for (const it of detail.delete) {
    const v = vault(it);
    if (!names(v.id).includes(it.name)) throw bad(`变量库“${v.name}”里没有 ${it.name}。`);
  }
}

/** 写入请求的 payload：为每台管理设备各加密一份。 */
function checkPayload(raw: string) {
  let o: Record<string, unknown>;
  try {
    o = obj(JSON.parse(raw), "写入内容");
  } catch (e) {
    throw e instanceof SyntaxError ? bad("写入内容不是有效的 JSON。") : e;
  }
  const sealed = arr(o.sealed, "写入内容");
  if (!sealed.length) throw bad("写入内容需要加密给至少一台管理设备。");
  for (const s of sealed) {
    const x = obj(s, "写入内容");
    id(x.managerId, "管理设备 ID");
    bin(x.sealed, "写入内容", undefined, 2_000_000);
  }
}

function approvalView(a: Approval) {
  return { id: a.id, deviceId: a.device_id, detail: a.detail, payload: a.payload, sig: a.sig, createdAt: a.created_at, expiresAt: a.expires_at };
}

/** 发起方离开：仍在等待的请求作废，通知管理设备刷新。 */
export function approvalLeft(deps: Deps, approvalId: string) {
  const a = approvalById(deps, approvalId);
  if (a?.status !== "pending") return;
  deps.sql.run(`UPDATE approvals SET status = 'cancelled' WHERE id = ?`, approvalId);
  deps.notifier.send("managers", { type: "approval" });
}

/** 处理后发给发起方的消息。 */
function resultMessage(a: Approval): { type: string; [k: string]: unknown } | undefined {
  if (a.status === "approved") return { type: "approved", result: a.result ? JSON.parse(a.result) : {} };
  if (a.status === "rejected" || a.status === "expired") return { type: a.status };
  return undefined;
}

/** 定期检查批准请求的等待连接：心跳超时的作废，已处理的把结果发给发起方并断开。 */
export function checkApprovalWaiters(deps: Deps, list: { key: string; seenAt: number }[]) {
  const now = deps.now();
  let changed = false;
  if (deps.sql.all(`SELECT 1 FROM approvals WHERE status = 'pending' AND expires_at <= ? LIMIT 1`, now).length) {
    deps.sql.run(`UPDATE approvals SET status = 'expired' WHERE status = 'pending' AND expires_at <= ?`, now);
    changed = true;
  }
  deps.sql.run(`DELETE FROM approvals WHERE expires_at <= ?`, now - RESULT_TTL);
  for (const w of list) {
    const approvalId = w.key.slice(APPROVAL_KEY.length);
    const a = approvalById(deps, approvalId);
    if (a?.status === "pending") {
      if (w.seenAt >= now - WAITER_TIMEOUT) continue;
      deps.waiters.close(w.key);
      approvalLeft(deps, approvalId);
      continue;
    }
    deps.waiters.close(w.key, a ? resultMessage(a) : undefined);
  }
  if (changed) deps.notifier.send("managers", { type: "approval" });
}

export function approvalRoutes(app: Hono, deps: Deps) {
  const { sql } = deps;

  /** 管理设备要处理的请求：必须仍待处理，且发起方还在等待。 */
  const pendingApproval = (approvalId: string): Approval => {
    checkApprovalWaiters(deps, []);
    const a = approvalById(deps, approvalId);
    if (!a) throw notFound("批准请求不存在或已过期。");
    if (a.status !== "pending") throw conflict("这个请求已经处理过或已过期。");
    if (!waiting(deps, a.id)) throw conflict("电脑上已经不再等待，这次请求已失效。");
    return a;
  };

  const ownApproval = (d: Device, approvalId: string): Approval => {
    const a = approvalById(deps, approvalId);
    if (!a || a.device_id !== d.id) throw notFound("批准请求不存在或已过期。");
    return a;
  };

  app.post("/api/v1/approvals", async (c) => {
    const d = await requireDevice(c, deps);
    if (d.kind === "manager") throw forbidden("管理设备可以直接解密，不需要批准。");
    const body = await readJson(c);
    const approvalId = id(body.id, "请求 ID");
    const detailRaw = str(body.detail, "请求详情", 64 * 1024);
    const detail = parseDetail(detailRaw);
    const payload = body.payload === undefined ? "" : str(body.payload, "写入内容", 2_100_000);
    const sig = bin(body.sig, "签名", 64);
    if (!(await verifyEd25519(d.sign_pub, await approvalRequestMsg(approvalId, d.id, detailRaw, payload), sig))) {
      throw bad("请求的签名不对。");
    }
    if (detail.deviceId !== d.id) throw bad("请求里的设备不是当前设备。");
    const now = deps.now();
    if (Math.abs(detail.createdAt - now) > CLOCK_SKEW) throw bad("这台电脑的时间与服务器相差太多，请校准系统时间后重试。");
    if (detail.kind === "read" ? payload !== "" : payload === "") throw bad("只有写入请求带写入内容。");
    if (detail.kind === "write") checkPayload(payload);
    checkDetail(deps, d, detail);
    checkApprovalWaiters(deps, []);
    if (approvalById(deps, approvalId)) throw conflict("这个请求 ID 已经用过。");
    const pendingDevice = sql.all(`SELECT 1 FROM approvals WHERE device_id = ? AND status = 'pending'`, d.id).length;
    if (pendingDevice >= MAX_PENDING_DEVICE) {
      throw rateLimited("这台电脑等待批准的请求太多，请先在手机上处理，或结束等待后重试。", 60_000);
    }
    const pendingAccount = sql.all(`SELECT 1 FROM approvals WHERE status = 'pending'`).length;
    if (pendingAccount >= MAX_PENDING_ACCOUNT) {
      throw rateLimited("这个账号等待批准的请求太多，请先在手机上处理后重试。", 60_000);
    }
    const expiresAt = now + APPROVAL_TTL;
    sql.run(
      `INSERT INTO approvals (id, device_id, kind, detail, payload, sig, status, created_at, expires_at)
       VALUES (?, ?, ?, ?, ?, ?, 'pending', ?, ?)`,
      approvalId,
      d.id,
      detail.kind,
      detailRaw,
      payload,
      sig,
      now,
      expiresAt,
    );
    return c.json({ expiresAt });
  });

  app.get("/api/v1/approvals/:id/events", async (c) => {
    const d = await requireDevice(c, deps);
    checkApprovalWaiters(deps, []);
    const a = ownApproval(d, c.req.param("id"));
    if (c.req.header("upgrade")?.toLowerCase() !== "websocket") throw bad("需要 WebSocket 连接。");
    if (a.status !== "pending") throw conflict("这个请求已经处理过或已过期。");
    if (waiting(deps, a.id)) throw conflict("这个请求已经在另一处等待批准。");
    const res = deps.waiters.accept(APPROVAL_KEY + a.id);
    deps.notifier.send("managers", { type: "approval" });
    sendRequestNotifications(deps, "approval");
    return res;
  });

  app.get("/api/v1/approvals/:id/status", async (c) => {
    const d = await requireDevice(c, deps);
    checkApprovalWaiters(deps, []);
    const a = ownApproval(d, c.req.param("id"));
    const msg = resultMessage(a);
    return c.json({ status: a.status, ...(msg?.result ? { result: msg.result } : {}) });
  });

  app.get("/api/v1/approvals", async (c) => {
    await requireDevice(c, deps, { manager: true });
    checkApprovalWaiters(deps, []);
    const rows = sql.all<Approval>(`SELECT * FROM approvals WHERE status = 'pending' ORDER BY created_at`);
    return c.json({ approvals: rows.filter((a) => waiting(deps, a.id)).map(approvalView) });
  });

  app.post("/api/v1/approvals/:id/approve", async (c) => {
    await requireDevice(c, deps, { manager: true });
    const approvalId = c.req.param("id");
    const a = pendingApproval(approvalId);
    const body = await readJson(c);
    let result: Record<string, unknown> = {};
    let scope: Scope = "once";
    let expiresAt = 0;
    let unlockVaults: string[] = [];
    if (a.kind === "read") {
      const sealed = bin(body.sealed, "批准结果", undefined, 2_000_000);
      const sig = bin(body.sig, "签名", 64);
      scope = body.scope as Scope;
      if (!SCOPES.includes(scope)) throw bad("授权范围只能是 once、terminal 或 all。");
      expiresAt = scope === "once" ? 0 : int(body.expiresAt, "到期时间");
      if (body.unlockVaults !== undefined) {
        if (scope === "once") throw bad("仅这一次批准不能同时解锁整个变量库。");
        unlockVaults = arr(body.unlockVaults, "整库解锁列表").map((v) => id(v, "变量库 ID"));
        if (new Set(unlockVaults).size !== unlockVaults.length) throw bad("整库解锁列表里有重复的变量库。");
      }
      const rootPub = one<{ root_pub: string }>(sql, `SELECT root_pub FROM account WHERE id = 1`)!.root_pub;
      if (!(await verifyEd25519(rootPub, await approvalGrantMsg(a.id, sealed), sig))) throw bad("批准结果的签名不对。");
      result = { sealed, sig };
    }
    sql.transaction(() => {
      const cur = pendingApproval(approvalId);
      if (cur.kind === "read" && scope !== "once") recordAuthorization(deps, cur, scope, expiresAt, unlockVaults);
      sql.run(`UPDATE approvals SET status = 'approved', result = ? WHERE id = ?`, JSON.stringify(result), cur.id);
    });
    deps.waiters.close(APPROVAL_KEY + a.id, { type: "approved", result });
    deps.notifier.send("managers", { type: "approval" });
    return c.json({});
  });

  app.post("/api/v1/approvals/:id/reject", async (c) => {
    await requireDevice(c, deps, { manager: true });
    const a = pendingApproval(c.req.param("id"));
    sql.run(`UPDATE approvals SET status = 'rejected' WHERE id = ?`, a.id);
    deps.waiters.close(APPROVAL_KEY + a.id, { type: "rejected" });
    deps.notifier.send("managers", { type: "approval" });
    return c.json({});
  });

  authorizationRoutes(app, deps);
}
