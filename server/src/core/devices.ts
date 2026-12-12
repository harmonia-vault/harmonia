// 设备管理：授权调整、改名、撤销与本机退出。
import type { Hono } from "hono";
import { bump, headSeq, one, type Sql } from "./db";
import { readJson, requireDevice, requireInitialized, type Deps, type Device } from "./context";
import { parseEnvelopes } from "./keys";
import { reconcileEnvelopes, touchVisibility } from "./access";
import { parseGrants, writeActivation, writeGrants } from "./grants";
import { dropHandle } from "./push";
import { ApiError, bad, conflict, forbidden, id, label, notFound } from "./util";

function target(sql: Sql, deviceId: string): Device {
  const d = one<Device>(sql, `SELECT * FROM devices WHERE id = ? AND status = 'active'`, deviceId);
  if (!d) throw notFound("设备不存在或已被移除。");
  return d;
}

function activeManagerCount(sql: Sql): number {
  return one<{ n: number }>(sql, `SELECT COUNT(*) AS n FROM devices WHERE kind = 'manager' AND status = 'active'`)!.n;
}

export function revokeDevice(deps: Deps, deviceId: string) {
  const { sql } = deps;
  dropHandle(deps, deviceId);
  sql.transaction(() => {
    sql.run(`UPDATE devices SET status = 'revoked', root_sealed = NULL WHERE id = ?`, deviceId);
    sql.run(`DELETE FROM grants WHERE device_id = ?`, deviceId);
    sql.run(`DELETE FROM envelopes WHERE recipient = ?`, deviceId);
    sql.run(`DELETE FROM sessions WHERE device_id = ?`, deviceId);
    bump(sql);
  });
  deps.notifier.send({ device: deviceId }, { type: "revoked" });
  deps.notifier.disconnect(deviceId);
  deps.notifier.send("all", { type: "changed", seq: headSeq(sql) });
}

export function deviceRoutes(app: Hono, deps: Deps) {
  const { sql } = deps;

  app.put("/api/v1/devices/:id/grants", async (c) => {
    await requireDevice(c, deps, { manager: true });
    const a = requireInitialized(sql);
    const t = target(sql, id(c.req.param("id"), "设备 ID"));
    if (t.kind !== "client") throw bad("管理设备拥有全部环境的权限，不需要单独授权。");
    const body = await readJson(c);
    const grants = parseGrants(body.grants);
    const envelopes = await parseEnvelopes(a.root_pub, t.id, body.envelopes);
    sql.transaction(() => {
      target(sql, t.id);
      const wanted = new Set(grants.map((g) => g.environmentId));
      for (const g of sql.all<{ environment_id: string }>(`SELECT environment_id FROM grants WHERE device_id = ?`, t.id)) {
        if (!wanted.has(g.environment_id)) sql.run(`DELETE FROM grants WHERE device_id = ? AND environment_id = ?`, t.id, g.environment_id);
      }
      const seq = bump(sql);
      writeGrants(sql, t.id, grants, seq);
      reconcileEnvelopes(sql, t.id, envelopes);
      touchVisibility(sql, [t.id], seq);
    });
    deps.notifier.send("all", { type: "changed", seq: headSeq(sql) });
    return c.json({ ok: true });
  });

  // 激活状态和顺序：管理设备可以修改任何设备，设备本身用 self 修改自己（docs/protocol.md 3.2）。
  app.put("/api/v1/devices/:id/activation", async (c) => {
    const d = await requireDevice(c, deps);
    const param = c.req.param("id");
    if (param !== "self" && d.kind !== "manager") throw forbidden("只有管理设备可以修改其他设备。");
    const t = param === "self" ? d : target(sql, id(param, "设备 ID"));
    if (t.kind !== "client") throw bad("管理设备可以访问全部环境，没有激活设置。");
    const body = await readJson(c);
    sql.transaction(() => {
      writeActivation(sql, t.id, body.envs, deps.now());
      bump(sql);
    });
    deps.notifier.send("all", { type: "changed", seq: headSeq(sql) });
    return c.json({ ok: true });
  });

  // 设备名和“写入系统变量”开关：管理设备可以修改任何设备，设备本身用 self 只能修改自己的开关（docs/protocol.md 3.2）。
  app.patch("/api/v1/devices/:id", async (c) => {
    const d = await requireDevice(c, deps);
    const param = c.req.param("id");
    if (param !== "self" && d.kind !== "manager") throw forbidden("只有管理设备可以修改其他设备。");
    const t = param === "self" ? d : target(sql, id(param, "设备 ID"));
    const body = await readJson(c);
    if (body.name === undefined && body.systemVars === undefined && body.autoUpdate === undefined && body.shellEnabled === undefined) throw bad("没有要修改的内容。");
    if (body.name !== undefined && d.kind !== "manager") throw forbidden("只有管理设备可以修改设备名。");
    if (body.systemVars !== undefined && typeof body.systemVars !== "boolean") throw bad("systemVars 只能是 true 或 false。");
    if (body.autoUpdate !== undefined && typeof body.autoUpdate !== "boolean") throw bad("autoUpdate 只能是 true 或 false。");
    if (body.shellEnabled !== undefined) {
      if (typeof body.shellEnabled !== "boolean") throw bad("shellEnabled 只能是 true 或 false。");
      if (t.kind !== "client") throw bad("只能为电脑设置自动加载变量。");
    }
    const name = body.name === undefined ? t.name : label(body.name, "设备名");
    const systemVars = body.systemVars === undefined ? t.system_vars : Number(body.systemVars);
    const autoUpdate = body.autoUpdate === undefined ? t.auto_update : Number(body.autoUpdate);
    const shellEnabled = body.shellEnabled === undefined ? t.shell_enabled : Number(body.shellEnabled);
    sql.transaction(() => {
      sql.run(`UPDATE devices SET name = ?, system_vars = ?, auto_update = ?, shell_enabled = ?, shell_state = ? WHERE id = ?`,
        name, systemVars, autoUpdate, shellEnabled, shellEnabled === t.shell_enabled ? t.shell_state : null, t.id);
      bump(sql);
    });
    deps.notifier.send("all", { type: "changed", seq: headSeq(sql) });
    return c.json({ ok: true });
  });

  // 执行结果只能由这台电脑报告；开关变化后的旧结果不覆盖等待状态。
  app.post("/api/v1/devices/self/shell-state", async (c) => {
    const d = await requireDevice(c, deps);
    if (d.kind !== "client") throw forbidden("只有电脑可以报告执行结果。");
    const body = await readJson(c);
    if (typeof body.enabled !== "boolean" ||
        !(body.error === null || (typeof body.error === "string" && body.error.length > 0 && body.error.length <= 500))) {
      throw bad("执行结果不完整，请更新电脑上的 Harmonia 后重试。");
    }
    // 读取请求体期间开关可能已经改变，使用当前记录判断。
    const current = target(sql, d.id);
    const state = JSON.stringify({ enabled: body.enabled, error: body.error });
    if (Number(body.enabled) === current.shell_enabled && state !== current.shell_state) {
      sql.transaction(() => {
        sql.run(`UPDATE devices SET shell_state = ? WHERE id = ?`, state, d.id);
        bump(sql);
      });
      deps.notifier.send("managers", { type: "changed", seq: headSeq(sql) });
    }
    return c.json({ ok: true });
  });

  // 让电脑的后台服务现在检查更新并升级（docs/protocol.md 3.2、3.5）。
  app.post("/api/v1/devices/:id/update", async (c) => {
    await requireDevice(c, deps, { manager: true });
    const t = target(sql, id(c.req.param("id"), "设备 ID"));
    if (t.kind !== "client") throw bad("只能让电脑上的命令行更新，手机 App 请在那台手机上检查更新。");
    if (!deps.notifier.connected(t.id)) {
      throw new ApiError(409, "device_offline", "这台电脑的后台服务现在没有连上服务器。请确认电脑开机并联网，或在电脑上运行 harmonia update。");
    }
    deps.notifier.send({ device: t.id }, { type: "update" });
    return c.json({});
  });

  app.post("/api/v1/devices/self/revoke", async (c) => {
    const d = await requireDevice(c, deps, { allowRotation: true });
    const body = await readJson(c).catch(() => ({}) as Record<string, unknown>);
    if (d.kind === "manager" && activeManagerCount(sql) === 1 && body.confirmLast !== true) {
      throw conflict("这是账号里唯一的管理设备。退出后只能用恢复码找回账号。");
    }
    revokeDevice(deps, d.id);
    return c.json({ ok: true });
  });

  app.post("/api/v1/devices/:id/revoke", async (c) => {
    await requireDevice(c, deps, { manager: true });
    const t = target(sql, id(c.req.param("id"), "设备 ID"));
    if (t.kind === "manager" && activeManagerCount(sql) === 1) {
      throw conflict("不能移除最后一台管理设备。");
    }
    revokeDevice(deps, t.id);
    return c.json({ ok: true });
  });
}
