// 客户端设备的变量库授权（含是否允许本机解密），以及授权上的激活状态和顺序（docs/protocol.md 3.2、3.4）。
import type { Sql } from "./db";
import { arr, bad, conflict, id, int, obj, role, type Role } from "./util";

export type Grant = { vaultId: string; role: Role; expiresAt: number; localDecrypt: boolean };

export function parseGrants(raw: unknown): Grant[] {
  const out = arr(raw ?? [], "授权列表").map((item) => {
    const g = obj(item, "授权");
    const local = g.localDecrypt ?? false;
    if (typeof local !== "boolean") throw bad("localDecrypt 只能是 true 或 false。");
    return {
      vaultId: id(g.vaultId, "变量库 ID"),
      role: role(g.role),
      expiresAt: int(g.expiresAt ?? 0, "有效期"),
      localDecrypt: local,
    };
  });
  if (new Set(out.map((g) => g.vaultId)).size !== out.length) throw bad("授权列表中有重复的变量库。");
  return out;
}

/**
 * 写入授权；seq 用于让设备在下一次同步时拉取新授权变量库中的全部变量。
 * 已有授权保留激活状态和顺序，新授权默认激活并排在最后。
 */
export function writeGrants(sql: Sql, deviceId: string, grants: Grant[], seq: number) {
  for (const g of grants) {
    if (!sql.all(`SELECT 1 FROM vaults WHERE id = ?`, g.vaultId).length) throw bad("要授权的变量库不存在，请同步后重试。");
    sql.run(
      `INSERT INTO grants (device_id, vault_id, role, expires_at, local_decrypt, seq, active, position)
       VALUES (?, ?, ?, ?, ?, ?, 1, (SELECT COALESCE(MAX(position) + 1, 0) FROM grants WHERE device_id = ?))
       ON CONFLICT (device_id, vault_id) DO UPDATE SET role = excluded.role, expires_at = excluded.expires_at,
         local_decrypt = excluded.local_decrypt, seq = excluded.seq`,
      deviceId,
      g.vaultId,
      g.role,
      g.expiresAt,
      g.localDecrypt ? 1 : 0,
      seq,
      deviceId,
    );
  }
  renumber(sql, deviceId);
}

/** 把顺序整理为从 0 开始的连续编号（删除授权后会留下空位）。 */
export function renumber(sql: Sql, deviceId: string) {
  const rows = sql.all<{ vault_id: string }>(
    `SELECT vault_id FROM grants WHERE device_id = ? ORDER BY position, rowid`,
    deviceId,
  );
  rows.forEach((r, i) =>
    sql.run(`UPDATE grants SET position = ? WHERE device_id = ? AND vault_id = ?`, i, deviceId, r.vault_id),
  );
}

/**
 * 按给定顺序整体设置激活状态。列表必须包含该设备全部未到期的授权，可以带上已到期的；
 * 没有列出的已到期授权保持原有相对顺序，排在后面。
 */
export function writeActivation(sql: Sql, deviceId: string, raw: unknown, now: number) {
  const vaults = arr(raw, "变量库列表").map((item) => {
    const e = obj(item, "变量库");
    if (typeof e.active !== "boolean") throw bad("active 字段格式不对。");
    return { vaultId: id(e.vaultId, "变量库 ID"), active: e.active };
  });
  const current = sql.all<{ vault_id: string; expires_at: number }>(
    `SELECT vault_id, expires_at FROM grants WHERE device_id = ? ORDER BY position`,
    deviceId,
  );
  const granted = new Set(current.map((g) => g.vault_id));
  const given = new Set(vaults.map((e) => e.vaultId));
  const valid = current.filter((g) => g.expires_at === 0 || g.expires_at > now);
  if (given.size !== vaults.length || vaults.some((e) => !granted.has(e.vaultId)) || valid.some((g) => !given.has(g.vault_id))) {
    throw conflict("这台设备的授权已经变化，请同步后重试。");
  }
  vaults.forEach((e, i) =>
    sql.run(
      `UPDATE grants SET active = ?, position = ? WHERE device_id = ? AND vault_id = ?`,
      e.active ? 1 : 0,
      i,
      deviceId,
      e.vaultId,
    ),
  );
  current
    .filter((g) => !given.has(g.vault_id))
    .forEach((g, i) =>
      sql.run(`UPDATE grants SET position = ? WHERE device_id = ? AND vault_id = ?`, vaults.length + i, deviceId, g.vault_id),
    );
}
