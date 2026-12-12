import { describe, expect, it } from "vitest";
import { MIGRATIONS, migrate } from "../src/core/db";
import { b64, recoveryAuthMsg, rootRecoveryMsg } from "../src/core/util";
import { Ed, FakeDevice, newId, nodeSql, pairClient, rand, requestPairing, TestAccount, TestServer, waitApproval } from "./helpers";

const value = () => b64(rand(60));
const put = (s: TestServer, token: string, vault: string, name: string, key = newId()) =>
  s.call("PUT", `/api/v1/vaults/${vault}/variables/${name}`, {
    token,
    body: { value: value(), keyVersion: "1" },
    headers: { "idempotency-key": key },
  });

describe("变量库、变量与同步", () => {
  it("变量库封装必须覆盖全部管理设备和恢复码，且名称不能重复", async () => {
    const s = new TestServer();
    const a = await TestAccount.create(s);
    const id = newId();
    const bad = await s.call("POST", "/api/v1/vaults", {
      token: a.phone.token,
      body: { id, name: "x", envelopes: [await a.envelope(id, a.phone.id)] },
    });
    expect(bad.status).toBe(400);
    const forged = await a.envelope(id, "recovery");
    forged.sig = b64(rand(64));
    const bad2 = await s.call("POST", "/api/v1/vaults", {
      token: a.phone.token,
      body: { id, name: "x", envelopes: [await a.envelope(id, a.phone.id), forged] },
    });
    expect(bad2.json.message).toContain("签名");
    const v1 = await a.createVault(s, [a.phone.id], "OpenAI");
    const v2 = await a.createVault(s, [a.phone.id], "Anthropic");
    // 新建和改名都不能重名（忽略大小写和首尾空白）。
    const dup = await s.call("POST", "/api/v1/vaults", {
      token: a.phone.token,
      body: {
        id: newId(),
        name: "  openai ",
        envelopes: [await a.envelope(id, a.phone.id)],
      },
    });
    expect([400, 409]).toContain(dup.status);
    const dupId = newId();
    const dupCreate = await s.call("POST", "/api/v1/vaults", {
      token: a.phone.token,
      body: {
        id: dupId,
        name: "  openai ",
        envelopes: [await a.envelope(dupId, a.phone.id), await a.envelope(dupId, "recovery")],
      },
    });
    expect(dupCreate.status).toBe(409);
    const dupRename = await s.call("PATCH", `/api/v1/vaults/${v2}`, {
      token: a.phone.token,
      body: { name: "OPENAI" },
    });
    expect(dupRename.status).toBe(409);
    // 自己改大小写允许。
    await s.ok("PATCH", `/api/v1/vaults/${v1}`, { token: a.phone.token, body: { name: "openai" } });
  });

  it("增量同步、幂等重放与删除墓碑", async () => {
    const s = new TestServer();
    const a = await TestAccount.create(s);
    const vault = await a.createVault(s, [a.phone.id]);
    const key = newId();
    const body = { value: value(), keyVersion: "1" };
    const first = await s.ok("PUT", `/api/v1/vaults/${vault}/variables/OPENAI_API_KEY`, {
      token: a.phone.token,
      body,
      headers: { "idempotency-key": key },
    });
    const replay = await s.ok("PUT", `/api/v1/vaults/${vault}/variables/OPENAI_API_KEY`, {
      token: a.phone.token,
      body,
      headers: { "idempotency-key": key },
    });
    expect(replay.seq).toBe(first.seq);
    const clash = await s.call("PUT", `/api/v1/vaults/${vault}/variables/OPENAI_API_KEY`, {
      token: a.phone.token,
      body: { value: value(), keyVersion: "1" },
      headers: { "idempotency-key": key },
    });
    expect(clash.status).toBe(409);
    expect(s.pushes.some((p) => p.msg.type === "changed")).toBe(true);

    const full = await s.ok("GET", "/api/v1/sync?since=0", { token: a.phone.token });
    expect(full.variables).toHaveLength(1);
    expect(full.vaults[0].names).toEqual(["OPENAI_API_KEY"]);
    expect(full.envelopes).toHaveLength(1);
    expect(full.manager.devices).toHaveLength(1);
    expect(full.manager.recovery.generation).toBe("1");

    await s.ok("DELETE", `/api/v1/vaults/${vault}/variables/OPENAI_API_KEY`, {
      token: a.phone.token,
      headers: { "idempotency-key": newId() },
    });
    const inc = await s.ok("GET", `/api/v1/sync?since=${full.seq}`, { token: a.phone.token });
    expect(inc.variables).toEqual([expect.objectContaining({ name: "OPENAI_API_KEY", deleted: true })]);
    const fresh = await s.ok("GET", "/api/v1/sync?since=0", { token: a.phone.token });
    expect(fresh.variables).toHaveLength(0);
    expect(fresh.vaults[0].names).toEqual([]);
    expect((await put(s, a.phone.token, vault, "1BAD")).status).toBe(400);
    expect((await put(s, a.phone.token, vault, "__HARMONIA_X")).status).toBe(400);
  });

  it("两层结构迁移到单层变量库：重名编号、合并授权并清理冗余封装", () => {
    const sql = nodeSql();
    migrate(sql, MIGRATIONS.length - 1);
    const v1 = newId();
    const v2 = newId();
    const v3 = newId();
    const v4 = newId();
    const e1 = newId();
    const e2 = newId();
    const eExpired = newId();
    const d1 = newId();
    const future = Date.now() + 60_000;
    sql.run(
      `INSERT INTO devices (id, name, platform, kind, sign_pub, box_pub, cert, status, created_at, last_seen_at)
       VALUES (?, 'mac', 'darwin', 'client', 's', 'b', 'c', 'active', 1, 1)`,
      d1,
    );
    sql.run(`INSERT INTO vaults (id, name, key_version, created_at) VALUES (?, 'Common', 1, 10)`, v1);
    sql.run(`INSERT INTO vaults (id, name, key_version, created_at) VALUES (?, 'common', 1, 20)`, v2);
    sql.run(`INSERT INTO vaults (id, name, key_version, created_at) VALUES (?, 'Common 2', 1, 25)`, v4);
    sql.run(`INSERT INTO vaults (id, name, key_version, created_at) VALUES (?, 'Unused', 1, 30)`, v3);
    sql.run(
      `INSERT INTO environments (id, name, refs, created_at) VALUES (?, 'Env1', ?, 10)`,
      e1,
      JSON.stringify([{ vaultId: v1, scope: "all", items: [] }, { vaultId: v2, scope: "pick", items: [{ name: "A" }] }]),
    );
    sql.run(
      `INSERT INTO environments (id, name, refs, created_at) VALUES (?, 'Env2', ?, 20)`,
      e2,
      JSON.stringify([{ vaultId: v1, scope: "all", items: [] }, { vaultId: newId(), scope: "all", items: [] }]),
    );
    sql.run(
      `INSERT INTO environments (id, name, refs, created_at) VALUES (?, 'EnvExpired', ?, 30)`,
      eExpired,
      JSON.stringify([{ vaultId: v2, scope: "all", items: [] }]),
    );
    sql.run(
      `INSERT INTO grants (device_id, environment_id, role, expires_at, seq, active, position, local_decrypt)
       VALUES (?, ?, 'ro', ?, 1, 0, 1, 0)`,
      d1,
      e1,
      future,
    );
    sql.run(
      `INSERT INTO grants (device_id, environment_id, role, expires_at, seq, active, position, local_decrypt)
       VALUES (?, ?, 'rw', 0, 2, 1, 0, 1)`,
      d1,
      e2,
    );
    // 已到期的 rw + local_decrypt=1 授权不应与未到期 ro 授权合并导致提权。
    sql.run(
      `INSERT INTO grants (device_id, environment_id, role, expires_at, seq, active, position, local_decrypt)
       VALUES (?, ?, 'rw', 1000, 3, 1, 2, 1)`,
      d1,
      eExpired,
    );
    sql.run(`INSERT INTO envelopes (vault_id, key_version, recipient, sealed, sig) VALUES (?, 1, ?, 's1', 'g1')`, v1, d1);
    sql.run(`INSERT INTO envelopes (vault_id, key_version, recipient, sealed, sig) VALUES (?, 1, ?, 's2', 'g2')`, v2, d1);
    sql.run(`INSERT INTO envelopes (vault_id, key_version, recipient, sealed, sig) VALUES (?, 1, ?, 's3', 'g3')`, v3, d1);

    migrate(sql);

    const vaults = sql.all<{ id: string; name: string }>(`SELECT id, name FROM vaults ORDER BY created_at`);
    expect(vaults.map((v) => v.name)).toEqual(["Common", "common 3", "Common 2", "Unused"]);
    const grants = sql.all<{
      vault_id: string;
      role: string;
      expires_at: number;
      active: number;
      position: number;
      local_decrypt: number;
    }>(`SELECT vault_id, role, expires_at, active, position, local_decrypt FROM grants WHERE device_id = ? ORDER BY position`, d1);
    expect(grants).toEqual([
      { vault_id: v1, role: "rw", expires_at: 0, active: 1, position: 0, local_decrypt: 1 },
      { vault_id: v2, role: "ro", expires_at: future, active: 0, position: 1, local_decrypt: 0 },
    ]);
    const envs = sql.all<{ vault_id: string }>(`SELECT vault_id FROM envelopes WHERE recipient = ?`, d1);
    expect(envs.map((e) => e.vault_id)).toEqual([v1]);
    expect(sql.all(`SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'environments'`)).toHaveLength(0);
  });
});

describe("批量写入变量", () => {
  const batch = (s: TestServer, token: string, vault: string, body: object, key = newId()) =>
    s.call("PATCH", `/api/v1/vaults/${vault}/variables`, { token, body, headers: { "idempotency-key": key } });

  it("整批写入与删除共用一个 seq，幂等重放返回原结果", async () => {
    const s = new TestServer();
    const a = await TestAccount.create(s);
    const vault = await a.createVault(s, [a.phone.id]);
    expect((await put(s, a.phone.token, vault, "OLD")).status).toBe(200);
    const before = await s.ok("GET", "/api/v1/sync?since=0", { token: a.phone.token });
    s.pushes = [];
    const key = newId();
    const body = {
      keyVersion: "1",
      set: [
        { name: "A", value: value() },
        { name: "B", value: value() },
      ],
      delete: ["OLD", "MISSING"],
    };
    const first = await batch(s, a.phone.token, vault, body, key);
    expect(first.status).toBe(200);
    expect(s.pushes.filter((p) => p.msg.type === "changed")).toHaveLength(1);
    const replay = await batch(s, a.phone.token, vault, body, key);
    expect(replay.json.seq).toBe(first.json.seq);
    expect((await batch(s, a.phone.token, vault, { ...body, delete: [] }, key)).status).toBe(409);

    const inc = await s.ok("GET", `/api/v1/sync?since=${before.seq}`, { token: a.phone.token });
    const changes = inc.variables.map((v: { name: string; deleted: boolean; seq: number }) => [v.name, v.deleted, v.seq]);
    expect(changes.sort()).toEqual([
      ["A", false, first.json.seq],
      ["B", false, first.json.seq],
      ["OLD", true, first.json.seq],
    ]);
  });

  it("任意一项不合法时整批拒绝", async () => {
    const s = new TestServer();
    const a = await TestAccount.create(s);
    const vault = await a.createVault(s, [a.phone.id]);
    const cases = [
      { keyVersion: "1", set: [] },
      { keyVersion: "1", set: [{ name: "A", value: value() }, { name: "1BAD", value: value() }] },
      { keyVersion: "1", set: [{ name: "A", value: value() }], delete: ["A"] },
      { keyVersion: "1", set: Array.from({ length: 101 }, (_, i) => ({ name: `V${i}`, value: value() })) },
    ];
    for (const body of cases) expect((await batch(s, a.phone.token, vault, body)).status).toBe(400);
    const stale = await batch(s, a.phone.token, vault, { keyVersion: "2", set: [{ name: "A", value: value() }] });
    expect(stale.status).toBe(409);
    const sync = await s.ok("GET", "/api/v1/sync?since=0", { token: a.phone.token });
    expect(sync.variables).toHaveLength(0);
  });

  it("只读设备不能批量写入", async () => {
    const s = new TestServer();
    const a = await TestAccount.create(s);
    const vault = await a.createVault(s, [a.phone.id]);
    const cli = await pairClient(s, a, [{ vaultId: vault, role: "ro", localDecrypt: true }]);
    const res = await batch(s, cli.token, vault, { keyVersion: "1", set: [{ name: "A", value: value() }] });
    expect(res.status).toBe(403);
  });
});

describe("配对与权限", () => {
  it("配对、授权、只读拒写、降权、到期与撤销", async () => {
    const s = new TestServer();
    const a = await TestAccount.create(s);
    const vault = await a.createVault(s, [a.phone.id]);
    const other = await a.createVault(s, [a.phone.id], "其他");
    expect((await put(s, a.phone.token, vault, "EXISTING")).status).toBe(200);

    const cli = await pairClient(s, a, [{ vaultId: vault, role: "rw", localDecrypt: true }]);
    const sync = await s.ok("GET", "/api/v1/sync?since=0", { token: cli.token });
    expect(sync.vaults.map((v: { id: string }) => v.id)).toEqual([vault]);
    expect(sync.vaults[0].names).toEqual(["EXISTING"]);
    expect(sync.variables.map((v: { name: string }) => v.name)).toEqual(["EXISTING"]);
    expect(sync.manager).toBeUndefined();
    expect((await put(s, cli.token, vault, "FROM_CLI")).status).toBe(200);
    expect((await put(s, cli.token, other, "NOPE")).status).toBe(403);
    expect((await s.call("POST", "/api/v1/pairings/x/approve", { token: cli.token, body: {} })).status).toBe(403);
    // 客户端设备不能改名或删除变量库，也不能被授予 admin。
    expect((await s.call("PATCH", `/api/v1/vaults/${vault}`, { token: cli.token, body: { name: "x" } })).status).toBe(403);
    expect((await s.call("DELETE", `/api/v1/vaults/${vault}`, { token: cli.token })).status).toBe(403);
    const admin = await s.call("PUT", `/api/v1/devices/${cli.id}/grants`, {
      token: a.phone.token,
      body: { grants: [{ vaultId: vault, role: "admin", expiresAt: 0, localDecrypt: true }], envelopes: [] },
    });
    expect(admin.status).toBe(400);

    // 降为只读：写入立即被拒绝。
    await s.ok("PUT", `/api/v1/devices/${cli.id}/grants`, {
      token: a.phone.token,
      body: { grants: [{ vaultId: vault, role: "ro", expiresAt: 0, localDecrypt: true }], envelopes: [] },
    });
    expect((await put(s, cli.token, vault, "X")).status).toBe(403);

    // 新增本机解密授权必须带封装。
    const missing = await s.call("PUT", `/api/v1/devices/${cli.id}/grants`, {
      token: a.phone.token,
      body: { grants: [{ vaultId: vault, role: "ro", localDecrypt: true }, { vaultId: other, role: "rw", localDecrypt: true }], envelopes: [] },
    });
    expect(missing.status).toBe(400);
    const before = await s.ok("GET", "/api/v1/sync?since=0", { token: cli.token });
    await s.ok("PUT", `/api/v1/devices/${cli.id}/grants`, {
      token: a.phone.token,
      body: {
        grants: [{ vaultId: vault, role: "ro", localDecrypt: true }, { vaultId: other, role: "rw", expiresAt: s.clock + 60_000, localDecrypt: true }],
        envelopes: [await a.envelope(other, cli.id)],
      },
    });
    const after = await s.ok("GET", `/api/v1/sync?since=${before.seq}`, { token: cli.token });
    expect(after.vaults).toHaveLength(2);

    // 未开启本机解密时不发密文，只发变量名。
    await s.ok("PUT", `/api/v1/devices/${cli.id}/grants`, {
      token: a.phone.token,
      body: {
        grants: [{ vaultId: vault, role: "ro", localDecrypt: false }, { vaultId: other, role: "rw", expiresAt: s.clock + 60_000, localDecrypt: true }],
        envelopes: [],
      },
    });
    const noLocal = await s.ok("GET", "/api/v1/sync?since=0", { token: cli.token });
    expect(noLocal.variables.filter((v: { vaultId: string }) => v.vaultId === vault)).toEqual([]);
    expect(noLocal.vaults.find((v: { id: string }) => v.id === vault).names).toEqual(["EXISTING", "FROM_CLI"]);

    // 到期后不再可见。
    s.clock += 120_000;
    await cli.login(s, a.accountId);
    const expired = await s.ok("GET", "/api/v1/sync?since=0", { token: cli.token });
    expect(expired.vaults.map((v: { id: string }) => v.id)).toEqual([vault]);

    // 撤销后无法再登录。
    await s.ok("POST", `/api/v1/devices/${cli.id}/revoke`, { token: a.phone.token });
    expect(s.pushes.some((p) => p.msg.type === "revoked")).toBe(true);
    expect((await s.call("GET", "/api/v1/sync?since=0", { token: cli.token })).status).toBe(401);
    const relogin = await s.call("POST", "/api/v1/auth/challenge", {
      body: { deviceId: cli.id },
      headers: { "x-harmonia-account": a.accountId },
    });
    expect(relogin.json.error).toBe("device_revoked");
  });

  it("账号公钥不一致时拒绝配对；同一配对请求只能批准一次", async () => {
    const s = new TestServer();
    const a = await TestAccount.create(s);
    const fake = await Ed.create();
    const r = await s.call("POST", "/api/v1/pairings", {
      headers: { "x-harmonia-account": a.accountId },
      body: { name: "x", platform: "linux", signPub: fake.pub, boxPub: b64(rand(32)), rootPub: fake.pub, canManage: false },
    });
    expect(r.status).toBe(409);
    const cli = await pairClient(s, a, []);
    const again = await s.call("POST", `/api/v1/pairings/${cli.id}/approve`, { token: a.phone.token, body: {} });
    expect(again.status).toBe(409);
  });

  it("第二台管理设备需要全部变量库的封装；不能撤销最后一台管理设备", async () => {
    const s = new TestServer();
    const a = await TestAccount.create(s);
    const vault = await a.createVault(s, [a.phone.id]);
    expect((await s.call("POST", `/api/v1/devices/${a.phone.id}/revoke`, { token: a.phone.token })).status).toBe(409);
    expect((await s.call("POST", "/api/v1/devices/self/revoke", { token: a.phone.token, body: {} })).status).toBe(409);

    const phone2 = await FakeDevice.create();
    const req = (await requestPairing(s, a, { device: phone2, canManage: true, name: "新手机", code: await a.pairingCode(s) })).json;
    expect(req.authorized).toBe(true);
    phone2.id = req.id;
    await waitApproval(s, a, req);
    const incomplete = await s.call("POST", `/api/v1/pairings/${req.id}/approve`, {
      token: a.phone.token,
      body: { kind: "manager", cert: await a.cert(phone2, "manager"), rootSealed: b64(rand(80)), envelopes: [] },
    });
    expect(incomplete.status).toBe(400);
    await s.ok("POST", `/api/v1/pairings/${req.id}/approve`, {
      token: a.phone.token,
      body: {
        kind: "manager",
        cert: await a.cert(phone2, "manager"),
        rootSealed: b64(rand(80)),
        envelopes: [await a.envelope(vault, phone2.id)],
      },
    });
    await phone2.login(s, a.accountId);
    const sync = await s.ok("GET", "/api/v1/sync?since=0", { token: phone2.token });
    expect(sync.manager.devices).toHaveLength(2);
    // 现在有两台管理设备，新变量库必须同时封装给两台。
    expect(
      (
        await s.call("POST", "/api/v1/vaults", {
          token: a.phone.token,
          body: { id: newId(), name: "y", envelopes: [] },
        })
      ).status,
    ).toBe(400);
    await s.ok("POST", `/api/v1/devices/${a.phone.id}/revoke`, { token: phone2.token });
  });
});

describe("恢复", () => {
  it("凭恢复码登记新手机，必须先轮换恢复码；旧恢复码随即失效", async () => {
    const s = new TestServer();
    const a = await TestAccount.create(s);
    const vault = await a.createVault(s, [a.phone.id]);

    const start = async (signer: Ed) => {
      const ch = await s.ok("POST", "/api/v1/recovery/challenge", { body: { email: a.email } });
      expect(ch.accountId).toBe(a.accountId);
      return s.call("POST", "/api/v1/recovery/session", {
        body: { nonce: ch.nonce, signature: await signer.sign(recoveryAuthMsg(ch.nonce)) },
        headers: { "x-harmonia-account": a.accountId },
      });
    };
    expect((await start(await Ed.create())).status).toBe(401);
    const rs = await start(a.recovery);
    expect(rs.status).toBe(200);
    const material = await s.ok("GET", "/api/v1/recovery/material", { token: rs.json.token });
    expect(material.rootPub).toBe(a.root.pub);
    expect(material.envelopes).toHaveLength(1);

    const phone2 = await FakeDevice.create();
    await s.ok("POST", "/api/v1/recovery/enroll", {
      token: rs.json.token,
      body: {
        device: {
          id: phone2.id,
          name: "新手机",
          platform: "android",
          signPub: phone2.sign.pub,
          boxPub: phone2.boxPub,
          cert: await a.cert(phone2, "manager"),
        },
        rootSealed: b64(rand(80)),
        envelopes: [await a.envelope(vault, phone2.id)],
      },
    });
    expect((await s.call("GET", "/api/v1/recovery/material", { token: rs.json.token })).status).toBe(401);
    await phone2.login(s, a.accountId);
    expect((await s.ok("GET", "/api/v1/sync?since=0", { token: phone2.token })).self.rotationRequired).toBe(true);
    expect((await put(s, phone2.token, vault, "BLOCKED")).json.error).toBe("rotation_required");

    const newRec = await Ed.create();
    const sealed = b64(rand(80));
    const key = newId();
    const rotate = {
      idempotencyKey: key,
      generation: "2",
      signPub: newRec.pub,
      boxPub: b64(rand(32)),
      rootEnvelope: { sealed, sig: await newRec.sign(await rootRecoveryMsg(2, sealed)) },
      envelopes: [await a.envelope(vault, "recovery")],
    };
    expect((await s.ok("GET", `/api/v1/recovery/rotate/${key}`, { token: phone2.token })).state).toBe("absent");
    await s.ok("POST", "/api/v1/recovery/rotate", { token: phone2.token, body: rotate });
    const replay = await s.ok("POST", "/api/v1/recovery/rotate", { token: phone2.token, body: rotate });
    expect(replay.generation).toBe("2");
    expect((await s.ok("GET", `/api/v1/recovery/rotate/${key}`, { token: phone2.token })).state).toBe("complete");
    expect((await put(s, phone2.token, vault, "OK")).status).toBe(200);
    expect((await start(a.recovery)).status).toBe(401);
    expect((await start(newRec)).status).toBe(200);
  });
});
