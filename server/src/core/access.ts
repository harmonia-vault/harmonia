// 授权与可见范围：设备被授权了哪些变量库、能写哪些变量库，
// 以及开启本机解密的授权需要哪些封装（docs/protocol.md 3.2、3.4，设计文档第 20 节）。
import type { Sql } from "./db";
import type { Device } from "./context";
import type { Envelope } from "./keys";
import { insertEnvelopes, checkKeyVersions } from "./keys";
import { bad, type Role } from "./util";

export type VaultRow = { id: string; name: string; key_version: number; created_at: number };

export type GrantedVault = {
  id: string;
  name: string;
  key_version: number;
  role: Role;
  expires_at: number;
  local_decrypt: number;
  active: number;
  position: number;
  grant_seq: number;
};

/** 全部变量库里现存（未删除）的变量名，按变量库分组并按名称排序。 */
export function vaultNames(sql: Sql): (vaultId: string) => string[] {
  const map = new Map<string, string[]>();
  for (const r of sql.all<{ vault_id: string; name: string }>(
    `SELECT vault_id, name FROM variables WHERE deleted = 0 ORDER BY name`,
  )) {
    const list = map.get(r.vault_id);
    if (list) list.push(r.name);
    else map.set(r.vault_id, [r.name]);
  }
  return (vaultId) => map.get(vaultId) ?? [];
}

/** 设备当前被授权且未到期的变量库，按激活顺序排列；管理设备可访问全部变量库，恒为激活并可以本机解密。 */
export function grantedVaults(sql: Sql, d: Device, now: number): GrantedVault[] {
  if (d.kind === "manager") {
    return sql.all<VaultRow>(`SELECT id, name, key_version, created_at FROM vaults ORDER BY created_at`).map((v, i) => ({
      id: v.id,
      name: v.name,
      key_version: v.key_version,
      role: "rw" as Role,
      expires_at: 0,
      local_decrypt: 1,
      active: 1,
      position: i,
      grant_seq: 0,
    }));
  }
  return sql.all<GrantedVault>(
    `SELECT v.id, v.name, v.key_version, g.role, g.expires_at, g.local_decrypt, g.active, g.position, g.seq AS grant_seq
     FROM grants g JOIN vaults v ON v.id = g.vault_id
     WHERE g.device_id = ? AND (g.expires_at = 0 OR g.expires_at > ?) ORDER BY g.position`,
    d.id,
    now,
  );
}

/** 客户端设备能否直接写入（或删除）某变量库里的变量：需要未到期、读写且开启本机解密的授权。 */
export function canWrite(sql: Sql, d: Device, vaultId: string, now: number): boolean {
  if (d.kind === "manager") return true;
  return grantedVaults(sql, d, now).some((v) => v.id === vaultId && v.role === "rw" && v.local_decrypt === 1);
}

/** 设备全部开启本机解密的授权（不论是否到期）对应的、现存的变量库。 */
export function requiredVaults(sql: Sql, deviceId: string): Set<string> {
  const rows = sql.all<{ vault_id: string }>(
    `SELECT g.vault_id FROM grants g JOIN vaults v ON v.id = g.vault_id WHERE g.device_id = ? AND g.local_decrypt = 1`,
    deviceId,
  );
  return new Set(rows.map((r) => r.vault_id));
}

/**
 * 让客户端设备的封装与它的授权一致：写入新提供的封装（必须是需要的），检查需要的都有，删除不再需要的。
 * 在事务中调用。
 */
export function reconcileEnvelopes(sql: Sql, deviceId: string, provided: Envelope[]) {
  const need = requiredVaults(sql, deviceId);
  if (provided.some((e) => !need.has(e.vaultId))) throw bad("提供的封装对应的变量库不在这台设备开启本机解密的范围内。");
  checkKeyVersions(sql, provided);
  insertEnvelopes(sql, provided);
  const have = new Set(
    sql.all<{ vault_id: string }>(`SELECT vault_id FROM envelopes WHERE recipient = ?`, deviceId).map((e) => e.vault_id),
  );
  for (const v of need) {
    if (!have.has(v)) throw bad("开启本机解密的授权需要附带对应变量库的封装，请同步后重试。");
  }
  for (const v of have) {
    if (!need.has(v)) sql.run(`DELETE FROM envelopes WHERE recipient = ? AND vault_id = ?`, deviceId, v);
  }
}

/** 记录这些设备能看到的变量范围变了，下次同步下发完整列表。 */
export function touchVisibility(sql: Sql, deviceIds: string[], seq: number) {
  for (const id of deviceIds) sql.run(`UPDATE devices SET visibility_seq = ? WHERE id = ?`, seq, id);
}

/** 全部活跃的客户端设备。 */
export function clientDevices(sql: Sql): string[] {
  return sql.all<{ id: string }>(`SELECT id FROM devices WHERE kind = 'client' AND status = 'active'`).map((d) => d.id);
}
