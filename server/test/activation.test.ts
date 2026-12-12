import { describe, expect, it } from "vitest";
import { pairClient, TestAccount, TestServer } from "./helpers";

type SyncVault = { id: string; active: boolean; position: number };

const syncVaults = async (s: TestServer, token: string) =>
  ((await s.ok("GET", "/api/v1/sync?since=0", { token })).vaults as SyncVault[]).map((v) => [v.id, v.active, v.position]);

describe("激活状态与顺序", () => {
  it("新授权默认激活并排在最后；修改角色保留激活状态和顺序", async () => {
    const s = new TestServer();
    const a = await TestAccount.create(s);
    const v1 = await a.createVault(s, [a.phone.id], "A");
    const v2 = await a.createVault(s, [a.phone.id], "B");
    const cli = await pairClient(s, a, [{ vaultId: v1, role: "ro", localDecrypt: true }, { vaultId: v2, role: "ro", localDecrypt: true }]);
    expect(await syncVaults(s, cli.token)).toEqual([
      [v1, true, 0],
      [v2, true, 1],
    ]);

    await s.ok("PUT", "/api/v1/devices/self/activation", {
      token: cli.token,
      body: { vaults: [{ vaultId: v2, active: true }, { vaultId: v1, active: false }] },
    });
    await s.ok("PUT", `/api/v1/devices/${cli.id}/grants`, {
      token: a.phone.token,
      body: { grants: [{ vaultId: v1, role: "rw", expiresAt: 0, localDecrypt: true }, { vaultId: v2, role: "ro", expiresAt: 0, localDecrypt: true }], envelopes: [] },
    });
    expect(await syncVaults(s, cli.token)).toEqual([
      [v2, true, 0],
      [v1, false, 1],
    ]);

    // 管理设备看到同样的状态。
    const m = await s.ok("GET", "/api/v1/sync?since=0", { token: a.phone.token });
    const grants = m.manager.devices.find((d: { id: string }) => d.id === cli.id).grants;
    expect(grants.map((g: { vaultId: string; active: boolean }) => [g.vaultId, g.active])).toEqual([
      [v2, true],
      [v1, false],
    ]);
  });

  it("管理设备可以修改任何设备；客户端设备只能修改自己；列表必须与授权一致", async () => {
    const s = new TestServer();
    const a = await TestAccount.create(s);
    const v1 = await a.createVault(s, [a.phone.id], "A");
    const v2 = await a.createVault(s, [a.phone.id], "B");
    const cli = await pairClient(s, a, [{ vaultId: v1, role: "ro", localDecrypt: true }, { vaultId: v2, role: "ro", localDecrypt: true }]);
    const other = await pairClient(s, a, [{ vaultId: v1, role: "ro", localDecrypt: true }]);

    const pushes = s.pushes.length;
    await s.ok("PUT", `/api/v1/devices/${cli.id}/activation`, {
      token: a.phone.token,
      body: { vaults: [{ vaultId: v1, active: false }, { vaultId: v2, active: true }] },
    });
    expect(s.pushes.slice(pushes).some((p) => p.msg.type === "changed")).toBe(true);
    expect(await syncVaults(s, cli.token)).toEqual([
      [v1, false, 0],
      [v2, true, 1],
    ]);

    const byOther = await s.call("PUT", `/api/v1/devices/${cli.id}/activation`, {
      token: other.token,
      body: { vaults: [{ vaultId: v1, active: true }, { vaultId: v2, active: true }] },
    });
    expect(byOther.status).toBe(403);
    const missing = await s.call("PUT", "/api/v1/devices/self/activation", {
      token: cli.token,
      body: { vaults: [{ vaultId: v1, active: true }] },
    });
    expect([missing.status, missing.json.error]).toEqual([409, "conflict"]);
    const manager = await s.call("PUT", "/api/v1/devices/self/activation", { token: a.phone.token, body: { vaults: [] } });
    expect(manager.status).toBe(400);
  });

  it("未到期的授权必须全部列出，已到期的可以省略并排在后面", async () => {
    const s = new TestServer();
    const a = await TestAccount.create(s);
    const v1 = await a.createVault(s, [a.phone.id], "A");
    const v2 = await a.createVault(s, [a.phone.id], "B");
    const v3 = await a.createVault(s, [a.phone.id], "C");
    const cli = await pairClient(s, a, [
      { vaultId: v1, role: "ro", expiresAt: s.clock + 1000, localDecrypt: true },
      { vaultId: v2, role: "ro", localDecrypt: true },
      { vaultId: v3, role: "ro", localDecrypt: true },
    ]);
    s.clock += 2000;
    await s.ok("PUT", "/api/v1/devices/self/activation", {
      token: cli.token,
      body: { vaults: [{ vaultId: v3, active: true }, { vaultId: v2, active: false }] },
    });
    const m = await s.ok("GET", "/api/v1/sync?since=0", { token: a.phone.token });
    const grants = m.manager.devices.find((d: { id: string }) => d.id === cli.id).grants;
    expect(grants.map((g: { vaultId: string; position: number }) => [g.vaultId, g.position])).toEqual([
      [v3, 0],
      [v2, 1],
      [v1, 2],
    ]);
    const partial = await s.call("PUT", "/api/v1/devices/self/activation", {
      token: cli.token,
      body: { vaults: [{ vaultId: v3, active: true }] },
    });
    expect(partial.status).toBe(409);
  });

  it("撤销授权后顺序重新编号", async () => {
    const s = new TestServer();
    const a = await TestAccount.create(s);
    const v1 = await a.createVault(s, [a.phone.id], "A");
    const v2 = await a.createVault(s, [a.phone.id], "B");
    const v3 = await a.createVault(s, [a.phone.id], "C");
    const cli = await pairClient(s, a, [
      { vaultId: v1, role: "ro", localDecrypt: true },
      { vaultId: v2, role: "ro", localDecrypt: true },
      { vaultId: v3, role: "ro", localDecrypt: true },
    ]);
    await s.ok("PUT", `/api/v1/devices/${cli.id}/grants`, {
      token: a.phone.token,
      body: { grants: [{ vaultId: v1, role: "ro", expiresAt: 0, localDecrypt: true }, { vaultId: v3, role: "ro", expiresAt: 0, localDecrypt: true }], envelopes: [] },
    });
    expect(await syncVaults(s, cli.token)).toEqual([
      [v1, true, 0],
      [v3, true, 1],
    ]);
  });
});

describe("写入系统变量开关", () => {
  it("默认关闭；管理设备和设备本身都能修改；设备本身不能改名，也不能修改其他设备", async () => {
    const s = new TestServer();
    const a = await TestAccount.create(s);
    const v1 = await a.createVault(s, [a.phone.id], "A");
    const cli = await pairClient(s, a, [{ vaultId: v1, role: "ro", localDecrypt: true }]);
    const other = await pairClient(s, a, [{ vaultId: v1, role: "ro", localDecrypt: true }]);
    const self = async () => (await s.ok("GET", "/api/v1/sync?since=0", { token: cli.token })).self;
    const seen = async () =>
      (await s.ok("GET", "/api/v1/sync?since=0", { token: a.phone.token })).manager.devices.find((d: { id: string }) => d.id === cli.id);
    expect((await self()).systemVars).toBe(false);

    const pushes = s.pushes.length;
    await s.ok("PATCH", "/api/v1/devices/self", { token: cli.token, body: { systemVars: true } });
    expect(s.pushes.slice(pushes).some((p) => p.msg.type === "changed")).toBe(true);
    expect((await self()).systemVars).toBe(true);
    expect((await seen()).systemVars).toBe(true);

    // 管理设备改名时不带开关，开关保持不变；单独关闭开关时名字保持不变。
    await s.ok("PATCH", `/api/v1/devices/${cli.id}`, { token: a.phone.token, body: { name: "办公室电脑" } });
    expect(await seen()).toMatchObject({ name: "办公室电脑", systemVars: true });
    await s.ok("PATCH", `/api/v1/devices/${cli.id}`, { token: a.phone.token, body: { systemVars: false } });
    expect(await self()).toMatchObject({ name: "办公室电脑", systemVars: false });

    const rename = await s.call("PATCH", "/api/v1/devices/self", { token: cli.token, body: { name: "x" } });
    expect(rename.status).toBe(403);
    const byOther = await s.call("PATCH", `/api/v1/devices/${cli.id}`, { token: other.token, body: { systemVars: true } });
    expect(byOther.status).toBe(403);
    const empty = await s.call("PATCH", "/api/v1/devices/self", { token: cli.token, body: {} });
    expect(empty.status).toBe(400);
    const wrong = await s.call("PATCH", "/api/v1/devices/self", { token: cli.token, body: { systemVars: "yes" } });
    expect(wrong.status).toBe(400);
  });
});

describe("设备版本", () => {
  it("同步时记录设备上报的版本，只有管理设备能看到；没有上报或格式不对时保留原值", async () => {
    const s = new TestServer();
    const a = await TestAccount.create(s);
    const v1 = await a.createVault(s, [a.phone.id], "A");
    const cli = await pairClient(s, a, [{ vaultId: v1, role: "ro", localDecrypt: true }]);
    const sync = (token: string, version?: string) =>
      s.ok("GET", "/api/v1/sync?since=0", { token, headers: version === undefined ? {} : { "x-harmonia-version": version } });
    const seen = async () =>
      (await sync(a.phone.token)).manager.devices.find((d: { id: string }) => d.id === cli.id).version;
    expect(await seen()).toBe("");

    expect((await sync(cli.token, "0.3.1-rc.13")).manager).toBeUndefined();
    expect(await seen()).toBe("0.3.1-rc.13");
    await sync(cli.token);
    await sync(cli.token, "<b>1.0</b>");
    await sync(cli.token, "1".repeat(33));
    expect(await seen()).toBe("0.3.1-rc.13");
    await sync(cli.token, "0.4.0");
    expect(await seen()).toBe("0.4.0");

    // 管理设备自己的版本在同一次同步的响应里就是最新的。
    const own = (await sync(a.phone.token, "0.4.1")).manager.devices.find((d: { id: string }) => d.id === a.phone.id);
    expect(own.version).toBe("0.4.1");
  });
});
