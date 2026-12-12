import { describe, expect, it } from "vitest";
import { APPROVAL_KEY, checkApprovalWaiters } from "../src/core/approvals";
import { approvalGrantMsg, approvalRequestMsg, b64 } from "../src/core/util";
import { FakeDevice, newId, pairClient, rand, TestAccount, TestServer } from "./helpers";

const put = (s: TestServer, token: string, vault: string, name: string) =>
  s.ok("PUT", `/api/v1/vaults/${vault}/variables/${name}`, {
    token,
    body: { value: b64(rand(60)), keyVersion: "1" },
    headers: { "idempotency-key": newId() },
  });

/** 变量库“共享”（TOKEN、MODEL）；电脑被授权读写、没有开启本机解密。 */
async function setup(localDecrypt = false, role = "rw") {
  const s = new TestServer();
  const a = await TestAccount.create(s);
  const vault = await a.createVault(s, [a.phone.id], "共享");
  for (const n of ["TOKEN", "MODEL"]) await put(s, a.phone.token, vault, n);
  const cli = await pairClient(s, a, [{ vaultId: vault, role, localDecrypt }], localDecrypt ? [vault] : []);
  return { s, a, vault, cli };
}

type Item = { vaultId: string; name: string };

async function request(
  s: TestServer,
  cli: FakeDevice,
  opts: {
    kind?: "read" | "write";
    items: Item[];
    del?: Item[];
    payload?: string;
    createdAt?: number;
    badSig?: boolean;
    command?: string;
    cwd?: string;
  },
) {
  const id = newId();
  const kind = opts.kind ?? "read";
  const detail = JSON.stringify({
    kind,
    deviceId: cli.id,
    createdAt: opts.createdAt ?? s.clock,
    ...(kind === "read" ? { ephPub: b64(rand(32)) } : {}),
    command: opts.command ?? "npm run dev",
    cwd: opts.cwd ?? "/home/me/blog",
    items: opts.items,
    ...(opts.del ? { delete: opts.del } : {}),
  });
  const payload = opts.payload ?? (kind === "write" ? JSON.stringify({ sealed: [{ managerId: newId(), sealed: b64(rand(80)) }] }) : "");
  const sig = await cli.sign.sign(await approvalRequestMsg(id, opts.badSig ? newId() : cli.id, detail, payload));
  const r = await s.call("POST", "/api/v1/approvals", {
    token: cli.token,
    body: { id, detail, sig, ...(payload ? { payload } : {}) },
  });
  return { id, r };
}

const wait = (s: TestServer, cli: FakeDevice, id: string) =>
  s.ok("GET", `/api/v1/approvals/${id}/events`, { token: cli.token, headers: { upgrade: "websocket" } });

async function approveRead(
  s: TestServer,
  a: TestAccount,
  id: string,
  opts: { scope: string; expiresAt: number; unlockVaults?: string[] },
) {
  const sealed = b64(rand(120));
  const sig = await a.root.sign(await approvalGrantMsg(id, sealed));
  return s.call("POST", `/api/v1/approvals/${id}/approve`, {
    token: a.phone.token,
    body: { sealed, sig, ...opts },
  });
}

describe("批准解密", () => {
  it("读取请求：核对签名和授权，等待中才出现在列表里，批准后发起方收到结果并记录临时解锁与上下文", async () => {
    const { s, a, vault, cli } = await setup();
    const items = [{ vaultId: vault, name: "TOKEN" }];
    expect((await request(s, cli, { items, badSig: true })).r.status).toBe(400);
    expect((await request(s, cli, { items, createdAt: s.clock - 10 * 60_000 })).r.json.message).toContain("时间");
    expect((await request(s, cli, { items: [{ vaultId: vault, name: "NOPE" }] })).r.status).toBe(400);
    const { id, r } = await request(s, cli, { items });
    expect(r.status).toBe(200);
    expect(r.json.expiresAt).toBe(s.clock + 120_000);
    expect((await s.ok("GET", "/api/v1/approvals", { token: a.phone.token })).approvals).toEqual([]);
    await wait(s, cli, id);
    const list = (await s.ok("GET", "/api/v1/approvals", { token: a.phone.token })).approvals;
    expect(list.map((x: { id: string }) => x.id)).toEqual([id]);
    expect(s.pushes.some((p) => p.target === "managers" && p.msg.type === "approval")).toBe(true);

    const sealed = b64(rand(120));
    const bad = await s.call("POST", `/api/v1/approvals/${id}/approve`, {
      token: a.phone.token,
      body: { sealed, sig: b64(rand(64)), scope: "terminal", expiresAt: s.clock + 60_000 },
    });
    expect(bad.status).toBe(400);
    const sig = await a.root.sign(await approvalGrantMsg(id, sealed));
    await s.ok("POST", `/api/v1/approvals/${id}/approve`, {
      token: a.phone.token,
      body: { sealed, sig, scope: "terminal", expiresAt: s.clock + 60_000 },
    });
    expect(s.waiters(a.accountId).messages.get(APPROVAL_KEY + id)).toEqual({ type: "approved", result: { sealed, sig } });
    expect((await s.ok("GET", `/api/v1/approvals/${id}/status`, { token: cli.token })).result).toEqual({ sealed, sig });
    const auths = (await s.ok("GET", "/api/v1/authorizations", { token: cli.token })).authorizations;
    expect(auths).toEqual([
      { id, deviceId: cli.id, items, scope: "terminal", context: "blog · npm", expiresAt: s.clock + 60_000, createdAt: s.clock },
    ]);
    // 已经处理过的请求不能再处理。
    expect((await s.call("POST", `/api/v1/approvals/${id}/reject`, { token: a.phone.token })).status).toBe(409);
  });

  it("开启了本机解密的变量库、管理设备不需要批准", async () => {
    const { s, a, vault, cli } = await setup(true);
    expect((await request(s, cli, { items: [{ vaultId: vault, name: "TOKEN" }] })).r.json.message).toContain("本机解密");
    const r = await s.call("POST", "/api/v1/approvals", { token: a.phone.token, body: {} });
    expect(r.status).toBe(403);
  });

  it("拒绝、发起方离开和超时", async () => {
    const { s, a, vault, cli } = await setup();
    const items = [{ vaultId: vault, name: "MODEL" }];
    const w = s.waiters(a.accountId);
    const one = await request(s, cli, { items });
    await wait(s, cli, one.id);
    await s.ok("POST", `/api/v1/approvals/${one.id}/reject`, { token: a.phone.token });
    expect(w.results.get(APPROVAL_KEY + one.id)).toBe("rejected");

    const two = await request(s, cli, { items });
    await wait(s, cli, two.id);
    s.clock += 30_000;
    checkApprovalWaiters(s.deps(a.accountId), w.list());
    expect(w.results.get(APPROVAL_KEY + two.id)).toBe("left");
    expect((await s.ok("GET", `/api/v1/approvals/${two.id}/status`, { token: cli.token })).status).toBe("cancelled");
    expect((await s.call("POST", `/api/v1/approvals/${two.id}/approve`, { token: a.phone.token, body: {} })).status).toBe(409);

    const three = await request(s, cli, { items });
    await wait(s, cli, three.id);
    s.clock += 121_000;
    w.ping(APPROVAL_KEY + three.id);
    checkApprovalWaiters(s.deps(a.accountId), w.list());
    expect(w.results.get(APPROVAL_KEY + three.id)).toBe("expired");
  });

  it("写入请求：可以直接新增、修改和删除变量库里的变量；只读授权与删除不存在的变量被拒绝", async () => {
    const { s, a, vault, cli } = await setup();
    const write = (items: Item[], del?: Item[]) => request(s, cli, { kind: "write", items, del });
    expect((await write([{ vaultId: vault, name: "TOKEN" }], [{ vaultId: vault, name: "MODEL" }])).r.status).toBe(200);
    expect((await write([{ vaultId: vault, name: "NEW_ONE" }])).r.status).toBe(200);
    expect((await write([], [{ vaultId: vault, name: "NOPE" }])).r.status).toBe(400);
    expect((await request(s, cli, { kind: "write", items: [{ vaultId: vault, name: "TOKEN" }], payload: "{}" })).r.status).toBe(400);
    const ro = await setup(false, "ro");
    const r = await request(ro.s, ro.cli, { kind: "write", items: [{ vaultId: ro.vault, name: "TOKEN" }] });
    expect(r.r.status).toBe(403);
    // 写入请求批准时没有结果。
    const { id } = await write([{ vaultId: vault, name: "MODEL" }]);
    await wait(s, cli, id);
    await s.ok("POST", `/api/v1/approvals/${id}/approve`, { token: a.phone.token, body: {} });
    expect(s.waiters(a.accountId).messages.get(APPROVAL_KEY + id)).toEqual({ type: "approved", result: {} });
  });
});

describe("临时解锁", () => {
  async function approved(scope = "all", unlockVaults?: string[]) {
    const ctx = await setup();
    const { s, a, vault, cli } = ctx;
    const { id } = await request(s, cli, { items: [{ vaultId: vault, name: "TOKEN" }] });
    await wait(s, cli, id);
    const res = await approveRead(s, a, id, { scope, expiresAt: 0, ...(unlockVaults ? { unlockVaults } : {}) });
    expect(res.status).toBe(200);
    s.pushes = [];
    return { ...ctx, id };
  }
  const ended = (s: TestServer, id: string) => s.pushes.some((p) => p.msg.type === "authorization-ended" && p.msg.id === id);
  const list = async (s: TestServer, token: string) =>
    (await s.ok("GET", "/api/v1/authorizations", { token })).authorizations as { id: string; items: Item[]; scope: string }[];

  it("“仅这一次”不记录；长期的临时解锁在手机上结束后通知电脑", async () => {
    const once = await approved("once");
    expect(await list(once.s, once.a.phone.token)).toEqual([]);
    const { s, a, cli, id } = await approved();
    expect((await list(s, a.phone.token)).map((x) => x.id)).toEqual([id]);
    await s.ok("POST", `/api/v1/authorizations/${id}/end`, { token: a.phone.token });
    expect(ended(s, id)).toBe(true);
    expect(await list(s, cli.token)).toEqual([]);
  });

  it("整库临时解锁：展开记录变量库的全部变量，且拒绝非本次涉及的库或“仅这一次”", async () => {
    const { s, a, vault, cli } = await setup();
    const other = await a.createVault(s, [a.phone.id], "其他");
    await put(s, a.phone.token, other, "EXTRA");
    const r1 = await request(s, cli, { items: [{ vaultId: vault, name: "TOKEN" }] });
    await wait(s, cli, r1.id);
    expect((await approveRead(s, a, r1.id, { scope: "once", expiresAt: 0, unlockVaults: [vault] })).status).toBe(400);
    expect((await approveRead(s, a, r1.id, { scope: "all", expiresAt: 0, unlockVaults: [other] })).status).toBe(400);
    expect((await approveRead(s, a, r1.id, { scope: "all", expiresAt: 0, unlockVaults: [vault] })).status).toBe(200);
    const auths = await list(s, cli.token);
    expect(auths[0]!.items).toEqual([
      { vaultId: vault, name: "TOKEN" },
      { vaultId: vault, name: "MODEL" },
    ]);
  });

  it("所有程序范围重复批准自动去重，空记录被删除", async () => {
    const { s, a, vault, cli } = await setup();
    const first = await request(s, cli, { items: [{ vaultId: vault, name: "TOKEN" }, { vaultId: vault, name: "MODEL" }] });
    await wait(s, cli, first.id);
    expect((await approveRead(s, a, first.id, { scope: "all", expiresAt: 0 })).status).toBe(200);

    // 新批准覆盖 TOKEN：旧记录仅保留 MODEL。
    const second = await request(s, cli, { items: [{ vaultId: vault, name: "TOKEN" }] });
    await wait(s, cli, second.id);
    expect((await approveRead(s, a, second.id, { scope: "all", expiresAt: 0 })).status).toBe(200);
    let auths = await list(s, a.phone.token);
    expect(auths.find((x) => x.id === first.id)?.items).toEqual([{ vaultId: vault, name: "MODEL" }]);
    expect(auths.find((x) => x.id === second.id)?.items).toEqual([{ vaultId: vault, name: "TOKEN" }]);

    // 再批准 MODEL：旧记录变空自动删除。
    const third = await request(s, cli, { items: [{ vaultId: vault, name: "MODEL" }] });
    await wait(s, cli, third.id);
    expect((await approveRead(s, a, third.id, { scope: "all", expiresAt: 0 })).status).toBe(200);
    auths = await list(s, a.phone.token);
    expect(auths.map((x) => x.id).sort()).toEqual([second.id, third.id].sort());
  });

  it("按变量库锁定和全部锁定（end-all）", async () => {
    const { s, a, vault, cli } = await setup();
    const v2 = await a.createVault(s, [a.phone.id], "第二库");
    await put(s, a.phone.token, v2, "B_KEY");
    await s.ok("PUT", `/api/v1/devices/${cli.id}/grants`, {
      token: a.phone.token,
      body: {
        grants: [
          { vaultId: vault, role: "rw", expiresAt: 0, localDecrypt: false },
          { vaultId: v2, role: "ro", expiresAt: 0, localDecrypt: false },
        ],
        envelopes: [],
      },
    });
    const req = await request(s, cli, {
      items: [
        { vaultId: vault, name: "TOKEN" },
        { vaultId: v2, name: "B_KEY" },
      ],
    });
    await wait(s, cli, req.id);
    expect((await approveRead(s, a, req.id, { scope: "all", expiresAt: 0 })).status).toBe(200);
    s.pushes = [];

    // 只锁定 v2：保留 vault 的项，并推送 authorization-ended-vault。
    await s.ok("POST", "/api/v1/authorizations/end-all", {
      token: a.phone.token,
      body: { deviceId: cli.id, vaultId: v2 },
    });
    expect(s.pushes.some((p) => p.msg.type === "authorization-ended-vault" && p.msg.vaultId === v2)).toBe(true);
    expect((await list(s, cli.token))[0]!.items).toEqual([{ vaultId: vault, name: "TOKEN" }]);

    // 非法请求体（非 JSON 对象）不应静默清空全部临时解锁。
    const bad = await s.call("POST", "/api/v1/authorizations/end-all", {
      token: cli.token,
      body: "not-an-object",
    });
    expect(bad.status).toBe(400);
    expect(await list(s, cli.token)).toHaveLength(1);

    // 全部锁定（客户端自己也可调用，允许空请求体）：清空全部并推送 authorization-ended-all。
    s.pushes = [];
    await s.ok("POST", "/api/v1/authorizations/end-all", { token: cli.token });
    expect(s.pushes.some((p) => p.msg.type === "authorization-ended-all")).toBe(true);
    expect(await list(s, a.phone.token)).toEqual([]);
  });

  it("变量被修改、授权改为本机解密或设备被撤销时结束", async () => {
    const changed = await approved();
    await put(changed.s, changed.a.phone.token, changed.vault, "MODEL");
    expect(ended(changed.s, changed.id)).toBe(false);
    await put(changed.s, changed.a.phone.token, changed.vault, "TOKEN");
    expect(ended(changed.s, changed.id)).toBe(true);

    const local = await approved();
    await local.s.ok("PUT", `/api/v1/devices/${local.cli.id}/grants`, {
      token: local.a.phone.token,
      body: {
        grants: [{ vaultId: local.vault, role: "rw", expiresAt: 0, localDecrypt: true }],
        envelopes: [await local.a.envelope(local.vault, local.cli.id)],
      },
    });
    expect(ended(local.s, local.id)).toBe(true);

    const revoked = await approved();
    await revoked.s.ok("POST", `/api/v1/devices/${revoked.cli.id}/revoke`, { token: revoked.a.phone.token });
    expect(ended(revoked.s, revoked.id)).toBe(true);
    expect(await list(revoked.s, revoked.a.phone.token)).toEqual([]);
  });
});
