// 临时解锁记录的管理、去重、失效清理与结束接口（docs/protocol.md 3.9，设计文档 20.4）。
import type { Hono } from "hono";
import { one } from "./db";
import { requireDevice, type Deps, type Device } from "./context";
import { grantedVaults } from "./access";
import { bad, conflict, forbidden, id, obj } from "./util";

export const MAX_ITEMS = 200;
export const SCOPES = ["once", "terminal", "all"] as const;
export type Scope = (typeof SCOPES)[number];

/** 临时解锁里的一项：变量库 ID、变量名，以及批准时它的版本。 */
type AuthItem = { vaultId: string; name: string; seq: number };
type Authorization = {
  id: string;
  device_id: string;
  items: string;
  scope: Scope;
  context: string;
  expires_at: number;
  created_at: number;
};

export type ApprovalDetailItem = { vaultId: string; name: string };
export type ApprovalRecord = { id: string; device_id: string; detail: string };

/** 从请求的目录与命令中提取简短上下文（最长 64 字符），用于在手机“临时解锁”页区分不同终端。 */
export function extractContext(command: string, cwd: string): string {
  const dirParts = cwd
    .trim()
    .split(/[/\\]+/)
    .filter(Boolean);
  const dir = dirParts.length ? dirParts[dirParts.length - 1]! : "";
  const firstToken = command.trim().split(/\s+/)[0] ?? "";
  const cmdParts = firstToken.split(/[/\\]+/).filter(Boolean);
  const cmd = cmdParts.length ? cmdParts[cmdParts.length - 1]! : "";
  const combined = dir && cmd ? `${dir} · ${cmd}` : dir || cmd;
  return combined.length > 64 ? combined.slice(0, 64) : combined;
}

function authorizationView(x: Authorization) {
  return {
    id: x.id,
    deviceId: x.device_id,
    items: (JSON.parse(x.items) as AuthItem[]).map((i) => ({ vaultId: i.vaultId, name: i.name })),
    scope: x.scope,
    context: x.context,
    expiresAt: x.expires_at,
    createdAt: x.created_at,
  };
}

/** 结束一项正在生效的临时解锁，通知那台设备的保管进程。 */
function endAuthorization(deps: Deps, x: Authorization) {
  deps.sql.run(`DELETE FROM authorizations WHERE id = ?`, x.id);
  deps.notifier.send({ device: x.device_id }, { type: "authorization-ended", id: x.id });
}

/** 结束某台设备的全部临时解锁（或仅结束其中一个变量库），通知保管进程。 */
function endDeviceAuthorizations(deps: Deps, deviceId: string, vaultId?: string) {
  const { sql } = deps;
  if (!vaultId) {
    const had = sql.all(`SELECT 1 FROM authorizations WHERE device_id = ? LIMIT 1`, deviceId).length > 0;
    if (!had) return;
    sql.run(`DELETE FROM authorizations WHERE device_id = ?`, deviceId);
    deps.notifier.send({ device: deviceId }, { type: "authorization-ended-all" });
    return;
  }
  const rows = sql.all<Authorization>(`SELECT * FROM authorizations WHERE device_id = ?`, deviceId);
  let touched = false;
  sql.transaction(() => {
    for (const x of rows) {
      const items = JSON.parse(x.items) as AuthItem[];
      const remain = items.filter((it) => it.vaultId !== vaultId);
      if (remain.length === items.length) continue;
      touched = true;
      if (remain.length === 0) sql.run(`DELETE FROM authorizations WHERE id = ?`, x.id);
      else sql.run(`UPDATE authorizations SET items = ? WHERE id = ?`, JSON.stringify(remain), x.id);
    }
  });
  if (touched) deps.notifier.send({ device: deviceId }, { type: "authorization-ended-vault", vaultId });
}

/**
 * 结束不再成立的临时解锁：到期、设备被撤销、变量库的授权被删除或到期或改为本机解密、
 * 记录里的变量被修改或删除。在每个修改数据的请求之后调用。
 */
export function pruneAuthorizations(deps: Deps) {
  const { sql } = deps;
  const rows = sql.all<Authorization>(`SELECT * FROM authorizations`);
  if (!rows.length) return;
  const now = deps.now();
  for (const x of rows) {
    const d = one<Device>(sql, `SELECT * FROM devices WHERE id = ?`, x.device_id);
    const ok = (() => {
      if (!d || d.status !== "active") return false;
      if (x.expires_at !== 0 && x.expires_at <= now) return false;
      const grants = new Map(grantedVaults(sql, d, now).map((v) => [v.id, v]));
      for (const it of JSON.parse(x.items) as AuthItem[]) {
        const g = grants.get(it.vaultId);
        if (!g || g.local_decrypt) return false;
        const v = one<{ seq: number; deleted: number }>(
          sql,
          `SELECT seq, deleted FROM variables WHERE vault_id = ? AND name = ?`,
          it.vaultId,
          it.name,
        );
        if (!v || v.deleted || v.seq !== it.seq) return false;
      }
      return true;
    })();
    if (!ok) endAuthorization(deps, x);
  }
}

/** 每个修改数据的请求之后，结束不再成立的临时解锁（授权、变量库、设备、变量的变化都会影响）。注册在全部路由之前。 */
export function authorizationGuard(app: Hono, deps: Deps) {
  app.use(async (c, next) => {
    await next();
    if (c.req.method !== "GET") pruneAuthorizations(deps);
  });
}

/**
 * 读取请求批准时记录临时解锁：记录变量库 ID、变量名与当时版本；支持按 unlockVaults 展开整个变量库；
 * scope 为 all 时从同设备已有的 all 记录中剔除已被覆盖的变量，空记录自动删除。
 */
export function recordAuthorization(
  deps: Deps,
  a: ApprovalRecord,
  scope: Scope,
  expiresAt: number,
  unlockVaults: string[],
) {
  const { sql } = deps;
  const d = one<Device>(sql, `SELECT * FROM devices WHERE id = ?`, a.device_id)!;
  const detail = JSON.parse(a.detail) as { command: string; cwd: string; items: ApprovalDetailItem[] };
  const vaults = new Map(grantedVaults(sql, d, deps.now()).map((v) => [v.id, v]));
  const reqVaults = new Set(detail.items.map((it) => it.vaultId));
  for (const vid of unlockVaults) {
    if (!reqVaults.has(vid)) throw bad("整库解锁只能选择本次请求涉及的变量库。");
  }
  const unlockSet = new Set(unlockVaults);
  const items: AuthItem[] = [];
  const seen = new Set<string>();
  const addItem = (vaultId: string, name: string) => {
    const key = `${vaultId}\0${name}`;
    if (seen.has(key)) return;
    const g = vaults.get(vaultId);
    if (!g || g.local_decrypt) throw conflict("请求的变量库授权在这期间有变化，请让电脑重新发起。");
    const v = one<{ seq: number; deleted: number }>(
      sql,
      `SELECT seq, deleted FROM variables WHERE vault_id = ? AND name = ?`,
      vaultId,
      name,
    );
    if (!v || v.deleted) throw conflict("请求的变量在这期间有变化，请让电脑重新发起。");
    seen.add(key);
    items.push({ vaultId, name, seq: v.seq });
  };
  for (const it of detail.items) addItem(it.vaultId, it.name);
  for (const vid of unlockSet) {
    for (const r of sql.all<{ name: string }>(
      `SELECT name FROM variables WHERE vault_id = ? AND deleted = 0 ORDER BY name`,
      vid,
    )) {
      addItem(vid, r.name);
    }
  }
  if (items.length > MAX_ITEMS) throw bad(`临时解锁的变量数量不能超过 ${MAX_ITEMS} 个。`);
  if (scope === "all") {
    const existing = sql.all<Authorization>(
      `SELECT * FROM authorizations WHERE device_id = ? AND scope = 'all'`,
      a.device_id,
    );
    for (const old of existing) {
      const oldItems = JSON.parse(old.items) as AuthItem[];
      const remain = oldItems.filter((it) => !seen.has(`${it.vaultId}\0${it.name}`));
      if (remain.length === oldItems.length) continue;
      if (remain.length === 0) sql.run(`DELETE FROM authorizations WHERE id = ?`, old.id);
      else sql.run(`UPDATE authorizations SET items = ? WHERE id = ?`, JSON.stringify(remain), old.id);
    }
  }
  sql.run(
    `INSERT OR REPLACE INTO authorizations (id, device_id, items, scope, context, expires_at, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)`,
    a.id,
    a.device_id,
    JSON.stringify(items),
    scope,
    extractContext(detail.command, detail.cwd),
    expiresAt,
    deps.now(),
  );
}

export function authorizationRoutes(app: Hono, deps: Deps) {
  const { sql } = deps;

  app.get("/api/v1/authorizations", async (c) => {
    const d = await requireDevice(c, deps);
    pruneAuthorizations(deps);
    const rows =
      d.kind === "manager"
        ? sql.all<Authorization>(`SELECT * FROM authorizations ORDER BY created_at DESC`)
        : sql.all<Authorization>(`SELECT * FROM authorizations WHERE device_id = ? ORDER BY created_at DESC`, d.id);
    return c.json({ authorizations: rows.map(authorizationView) });
  });

  app.post("/api/v1/authorizations/end-all", async (c) => {
    const d = await requireDevice(c, deps);
    const raw = (await c.req.text()).trim();
    let body: Record<string, unknown> = {};
    if (raw) {
      try {
        body = obj(JSON.parse(raw), "请求体");
      } catch (e) {
        throw e instanceof SyntaxError ? bad("请求内容不是有效的 JSON。") : e;
      }
    }
    const targetDeviceId =
      d.kind === "manager" ? id(body.deviceId, "设备 ID") : body.deviceId === undefined ? d.id : id(body.deviceId, "设备 ID");
    if (d.kind !== "manager" && targetDeviceId !== d.id) throw forbidden("只能结束本机的临时解锁。");
    const vaultId = body.vaultId === undefined ? undefined : id(body.vaultId, "变量库 ID");
    endDeviceAuthorizations(deps, targetDeviceId, vaultId);
    return c.json({});
  });

  app.post("/api/v1/authorizations/:id/end", async (c) => {
    const d = await requireDevice(c, deps);
    const x = one<Authorization>(sql, `SELECT * FROM authorizations WHERE id = ?`, c.req.param("id"));
    if (x && (d.kind === "manager" || x.device_id === d.id)) endAuthorization(deps, x);
    return c.json({});
  });
}
