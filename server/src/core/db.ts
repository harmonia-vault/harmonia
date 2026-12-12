// 存储接口与单个账号的表结构。Durable Object 与 Node（node:sqlite）都提供同步 SQL，因此共用同一套语句。

export type Row = Record<string, string | number | null>;
export type Param = string | number | null;

export interface Sql {
  all<T = Row>(query: string, ...params: Param[]): T[];
  run(query: string, ...params: Param[]): void;
  /** 在一个原子事务中执行；fn 内只能做同步操作。 */
  transaction<T>(fn: () => T): T;
}

export function one<T = Row>(sql: Sql, query: string, ...params: Param[]): T | undefined {
  return sql.all<T>(query, ...params)[0];
}

/** 按顺序执行的表结构迁移；只追加，不修改已发布的条目。 */
export type MigrationStep = string | ((sql: Sql) => void);

export const MIGRATIONS: MigrationStep[][] = [
  [
    `CREATE TABLE meta (key TEXT PRIMARY KEY, value INTEGER NOT NULL)`,
    `INSERT INTO meta (key, value) VALUES ('head_seq', 0)`,
    `CREATE TABLE account (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      account_id TEXT NOT NULL,
      email TEXT NOT NULL,
      status TEXT NOT NULL,
      kdf_salt TEXT NOT NULL,
      auth_salt TEXT NOT NULL,
      auth_hash TEXT NOT NULL,
      root_pub TEXT,
      recovery_generation INTEGER,
      recovery_sign_pub TEXT,
      recovery_box_pub TEXT,
      root_recovery_sealed TEXT,
      root_recovery_sig TEXT,
      created_at INTEGER NOT NULL
    )`,
    `CREATE TABLE email_codes (
      purpose TEXT PRIMARY KEY,
      code_hash TEXT NOT NULL,
      expires_at INTEGER NOT NULL,
      attempts INTEGER NOT NULL,
      sent_at INTEGER NOT NULL
    )`,
    `CREATE TABLE devices (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      platform TEXT NOT NULL,
      kind TEXT NOT NULL,
      sign_pub TEXT NOT NULL,
      box_pub TEXT NOT NULL,
      cert TEXT NOT NULL,
      root_sealed TEXT,
      status TEXT NOT NULL,
      rotation_required INTEGER NOT NULL DEFAULT 0,
      created_at INTEGER NOT NULL,
      last_seen_at INTEGER NOT NULL
    )`,
    `CREATE TABLE pairings (
      id TEXT PRIMARY KEY,
      secret_hash TEXT NOT NULL,
      name TEXT NOT NULL,
      platform TEXT NOT NULL,
      sign_pub TEXT NOT NULL,
      box_pub TEXT NOT NULL,
      root_pub TEXT NOT NULL,
      status TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      expires_at INTEGER NOT NULL
    )`,
    `CREATE TABLE environments (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      key_version INTEGER NOT NULL,
      created_at INTEGER NOT NULL
    )`,
    `CREATE TABLE envelopes (
      env_id TEXT NOT NULL,
      key_version INTEGER NOT NULL,
      recipient TEXT NOT NULL,
      sealed TEXT NOT NULL,
      sig TEXT NOT NULL,
      PRIMARY KEY (env_id, key_version, recipient)
    )`,
    `CREATE TABLE grants (
      device_id TEXT NOT NULL,
      env_id TEXT NOT NULL,
      role TEXT NOT NULL,
      expires_at INTEGER NOT NULL,
      seq INTEGER NOT NULL,
      PRIMARY KEY (device_id, env_id)
    )`,
    `CREATE TABLE variables (
      env_id TEXT NOT NULL,
      name TEXT NOT NULL,
      value TEXT NOT NULL,
      key_version INTEGER NOT NULL,
      deleted INTEGER NOT NULL DEFAULT 0,
      seq INTEGER NOT NULL,
      updated_by TEXT NOT NULL,
      updated_at INTEGER NOT NULL,
      PRIMARY KEY (env_id, name)
    )`,
    `CREATE INDEX variables_seq ON variables (seq)`,
    `CREATE TABLE sessions (
      token_hash TEXT PRIMARY KEY,
      kind TEXT NOT NULL,
      device_id TEXT,
      expires_at INTEGER NOT NULL
    )`,
    `CREATE TABLE challenges (
      nonce TEXT PRIMARY KEY,
      kind TEXT NOT NULL,
      device_id TEXT,
      expires_at INTEGER NOT NULL
    )`,
    `CREATE TABLE idempotency (
      device_id TEXT NOT NULL,
      key TEXT NOT NULL,
      request_hash TEXT NOT NULL,
      response TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      PRIMARY KEY (device_id, key)
    )`,
    `CREATE TABLE rate_limits (key TEXT PRIMARY KEY, count INTEGER NOT NULL, window_start INTEGER NOT NULL)`,
  ],
  [
    `ALTER TABLE pairings ADD COLUMN ip TEXT NOT NULL DEFAULT ''`,
    `CREATE TABLE pairing_blocks (ip TEXT PRIMARY KEY, until INTEGER NOT NULL)`,
  ],
  [`ALTER TABLE pairings ADD COLUMN can_manage INTEGER NOT NULL DEFAULT 0`],
  [
    `ALTER TABLE grants ADD COLUMN active INTEGER NOT NULL DEFAULT 1`,
    `ALTER TABLE grants ADD COLUMN position INTEGER NOT NULL DEFAULT 0`,
    `UPDATE grants SET position = (SELECT COUNT(*) FROM grants g WHERE g.device_id = grants.device_id AND g.rowid < grants.rowid)`,
  ],
  [
    `CREATE TABLE kv (key TEXT PRIMARY KEY, value TEXT NOT NULL)`,
    `DROP TABLE email_codes`,
    `CREATE TABLE email_flows (
      flow_hash TEXT PRIMARY KEY,
      purpose TEXT NOT NULL,
      net TEXT NOT NULL,
      code_hash TEXT NOT NULL,
      expires_at INTEGER NOT NULL,
      attempts INTEGER NOT NULL
    )`,
    `CREATE TABLE mail_log (at INTEGER NOT NULL, net TEXT NOT NULL, kind TEXT NOT NULL)`,
    `CREATE TABLE login_failures (net TEXT PRIMARY KEY, count INTEGER NOT NULL, window_start INTEGER NOT NULL, next_at INTEGER NOT NULL)`,
    `CREATE TABLE login_events (at INTEGER NOT NULL)`,
  ],
  [`ALTER TABLE devices ADD COLUMN system_vars INTEGER NOT NULL DEFAULT 0`],
  // 去掉账号密码；配对请求区分匿名与配对码创建；配对码与输错计数（docs/protocol.md 3.2、3.8）。
  [
    `DELETE FROM sessions WHERE kind = 'password'`,
    `ALTER TABLE account DROP COLUMN kdf_salt`,
    `ALTER TABLE account DROP COLUMN auth_salt`,
    `ALTER TABLE account DROP COLUMN auth_hash`,
    `DROP TABLE login_failures`,
    `DROP TABLE login_events`,
    `DELETE FROM kv WHERE key = 'login_attack'`,
    `DELETE FROM email_flows WHERE purpose IN ('login', 'password')`,
    `DELETE FROM mail_log WHERE kind = 'login'`,
    `ALTER TABLE pairings ADD COLUMN authorized INTEGER NOT NULL DEFAULT 0`,
    `CREATE TABLE pairing_codes (id INTEGER PRIMARY KEY CHECK (id = 1), code_hash TEXT NOT NULL, expires_at INTEGER NOT NULL)`,
    `CREATE TABLE code_failures (net TEXT PRIMARY KEY, count INTEGER NOT NULL, window_start INTEGER NOT NULL, next_at INTEGER NOT NULL)`,
  ],
  [`ALTER TABLE devices ADD COLUMN version TEXT NOT NULL DEFAULT ''`],
  // 去掉 admin 权限，原有的 admin 授权改为读写（docs/protocol.md 4）。
  [`UPDATE grants SET role = 'rw' WHERE role = 'admin'`],
  // 配对码可以同时有多个，有效期可选（docs/protocol.md 3.2）。
  [
    `DROP TABLE pairing_codes`,
    `CREATE TABLE pairing_codes (code_hash TEXT PRIMARY KEY, created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL)`,
  ],
  // CLI 的自动更新开关（docs/protocol.md 3.2）。
  [`ALTER TABLE devices ADD COLUMN auto_update INTEGER NOT NULL DEFAULT 0`],
  // 两层结构：原来的环境改为同 ID、同名的变量库（变量的 AAD 用的就是这个 ID），再建一个同 ID、同名、
  // 引用全部变量并可以修改的环境；原有授权转到环境上并开启本机解密（docs/rewrite-plan.md 17.3）。
  // visibility_seq 记录设备能看到的变量范围最近一次变化，用于决定同步是否下发完整列表（docs/protocol.md 3.4）。
  [
    `ALTER TABLE environments RENAME TO vaults`,
    `ALTER TABLE envelopes RENAME COLUMN env_id TO vault_id`,
    `ALTER TABLE variables RENAME COLUMN env_id TO vault_id`,
    `CREATE TABLE environments (id TEXT PRIMARY KEY, name TEXT NOT NULL, refs TEXT NOT NULL, created_at INTEGER NOT NULL)`,
    `INSERT INTO environments (id, name, refs, created_at)
     SELECT id, name, '[{"vaultId":"' || id || '","scope":"all","writable":true,"items":[]}]', created_at FROM vaults`,
    `ALTER TABLE grants RENAME COLUMN env_id TO environment_id`,
    `ALTER TABLE grants ADD COLUMN local_decrypt INTEGER NOT NULL DEFAULT 1`,
    `ALTER TABLE devices ADD COLUMN visibility_seq INTEGER NOT NULL DEFAULT 0`,
  ],
  // 手机批准解密与写入（docs/protocol.md 3.9）。authorizations 是正在生效的授权，只用于显示和结束；
  // env_refs 记下批准时各环境的引用，引用改变时结束授权。
  [
    `CREATE TABLE approvals (
      id TEXT PRIMARY KEY,
      device_id TEXT NOT NULL,
      kind TEXT NOT NULL,
      detail TEXT NOT NULL,
      payload TEXT NOT NULL,
      sig TEXT NOT NULL,
      status TEXT NOT NULL,
      result TEXT,
      created_at INTEGER NOT NULL,
      expires_at INTEGER NOT NULL
    )`,
    `CREATE TABLE authorizations (
      id TEXT PRIMARY KEY,
      device_id TEXT NOT NULL,
      items TEXT NOT NULL,
      env_refs TEXT NOT NULL,
      scope TEXT NOT NULL,
      expires_at INTEGER NOT NULL,
      created_at INTEGER NOT NULL
    )`,
  ],
  // 后台通知：管理设备登记的推送句柄（docs/protocol.md 3.10）。
  [`ALTER TABLE devices ADD COLUMN push_handle TEXT`],
  // 去掉引用上的 writable；环境名不能重复，已有的重名环境按创建先后在后面加“ 2”“ 3”（设计文档第 19 节）。
  // 递增 head_seq，让各设备同步到新的名字。
  [
    `UPDATE environments SET refs = (SELECT json_group_array(json(json_remove(value, '$.writable'))) FROM json_each(environments.refs))`,
    `CREATE TABLE env_renumber AS
     SELECT id, ROW_NUMBER() OVER (PARTITION BY lower(trim(name)) ORDER BY created_at, id) AS n FROM environments`,
    `UPDATE environments SET name = name || ' ' || (SELECT n FROM env_renumber r WHERE r.id = environments.id)
     WHERE id IN (SELECT id FROM env_renumber WHERE n > 1)`,
    `DROP TABLE env_renumber`,
    `UPDATE meta SET value = value + 1 WHERE key = 'head_seq'`,
  ],
  // Shell 集成的设备开关与最后执行结果。
  [
    `ALTER TABLE devices ADD COLUMN shell_enabled INTEGER NOT NULL DEFAULT 0`,
    `ALTER TABLE devices ADD COLUMN shell_state TEXT`,
  ],
  // 收口为单层变量库：变量库重名编号（避开已有名字且不超过 64 字符）；原环境未到期授权按引用展开并合并到变量库；
  // 删除 environments 表并清理冗余封装；重建 authorizations（去 env_refs、加 context，docs/rewrite-plan.md 第 20 节）。
  [
    (sql) => {
      const rows = sql.all<{ id: string; name: string }>(
        `SELECT id, name FROM vaults ORDER BY created_at, id`,
      );
      const used = new Set<string>();
      const seen = new Set<string>();
      for (const r of rows) used.add(r.name.trim().toLowerCase());
      for (const r of rows) {
        const key = r.name.trim().toLowerCase();
        if (!seen.has(key)) {
          seen.add(key);
          continue;
        }
        const base = r.name.trim();
        let n = 2;
        let next = "";
        for (;;) {
          const suffix = ` ${n}`;
          next = `${base.slice(0, Math.max(1, 64 - suffix.length)).trimEnd()}${suffix}`;
          if (!used.has(next.toLowerCase())) break;
          n++;
        }
        used.add(next.toLowerCase());
        sql.run(`UPDATE vaults SET name = ? WHERE id = ?`, next, r.id);
      }
    },
    `CREATE TABLE grants_new (
      device_id TEXT NOT NULL,
      vault_id TEXT NOT NULL,
      role TEXT NOT NULL,
      expires_at INTEGER NOT NULL,
      seq INTEGER NOT NULL,
      active INTEGER NOT NULL DEFAULT 1,
      position INTEGER NOT NULL DEFAULT 0,
      local_decrypt INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY (device_id, vault_id)
    )`,
    (sql) => {
      const now = Date.now();
      sql.run(
        `INSERT INTO grants_new (device_id, vault_id, role, expires_at, seq, active, position, local_decrypt)
         SELECT
           g.device_id,
           json_extract(r.value, '$.vaultId') AS vault_id,
           CASE WHEN MAX(CASE WHEN g.role = 'rw' THEN 1 ELSE 0 END) = 1 THEN 'rw' ELSE 'ro' END AS role,
           CASE WHEN MIN(g.expires_at) = 0 THEN 0 ELSE MAX(g.expires_at) END AS expires_at,
           MAX(g.seq) AS seq,
           MAX(g.active) AS active,
           MIN(g.position) AS position,
           MAX(g.local_decrypt) AS local_decrypt
         FROM grants g
         JOIN environments e ON e.id = g.environment_id
         JOIN json_each(e.refs) r
         JOIN vaults v ON v.id = json_extract(r.value, '$.vaultId')
         WHERE g.expires_at = 0 OR g.expires_at > ?
         GROUP BY g.device_id, json_extract(r.value, '$.vaultId')`,
        now,
      );
    },
    `DROP TABLE grants`,
    `ALTER TABLE grants_new RENAME TO grants`,
    `CREATE TABLE grant_pos AS
     SELECT device_id, vault_id, ROW_NUMBER() OVER (PARTITION BY device_id ORDER BY position, vault_id) - 1 AS pos FROM grants`,
    `UPDATE grants SET position = (SELECT pos FROM grant_pos p WHERE p.device_id = grants.device_id AND p.vault_id = grants.vault_id)`,
    `DROP TABLE grant_pos`,
    `DROP TABLE environments`,
    `DELETE FROM envelopes
     WHERE recipient != 'recovery'
       AND recipient IN (SELECT id FROM devices WHERE kind = 'client')
       AND NOT EXISTS (
         SELECT 1 FROM grants g
         WHERE g.device_id = envelopes.recipient AND g.vault_id = envelopes.vault_id AND g.local_decrypt = 1
       )`,
    `DROP TABLE authorizations`,
    `CREATE TABLE authorizations (
      id TEXT PRIMARY KEY,
      device_id TEXT NOT NULL,
      items TEXT NOT NULL,
      scope TEXT NOT NULL,
      context TEXT NOT NULL DEFAULT '',
      expires_at INTEGER NOT NULL,
      created_at INTEGER NOT NULL
    )`,
    `UPDATE meta SET value = value + 1 WHERE key = 'head_seq'`,
    `UPDATE devices SET visibility_seq = (SELECT value FROM meta WHERE key = 'head_seq') WHERE kind = 'client'`,
  ],
];

/** 执行迁移；upTo 只给测试用，迁移到指定版本为止。 */
export function migrate(sql: Sql, upTo = MIGRATIONS.length): void {
  sql.run(`CREATE TABLE IF NOT EXISTS schema_version (version INTEGER NOT NULL)`);
  const current = one<{ version: number }>(sql, `SELECT version FROM schema_version`)?.version ?? 0;
  for (let v = current; v < upTo; v++) {
    sql.transaction(() => {
      for (const step of MIGRATIONS[v]!) {
        if (typeof step === "string") sql.run(step);
        else step(sql);
      }
      sql.run(`DELETE FROM schema_version`);
      sql.run(`INSERT INTO schema_version (version) VALUES (?)`, v + 1);
    });
  }
}

/** 全局单调序号：每次状态变更递增，并返回新值。 */
export function bump(sql: Sql): number {
  sql.run(`UPDATE meta SET value = value + 1 WHERE key = 'head_seq'`);
  return headSeq(sql);
}

export function headSeq(sql: Sql): number {
  return one<{ value: number }>(sql, `SELECT value FROM meta WHERE key = 'head_seq'`)!.value;
}

/** 清空账号的全部数据（重置账号）。 */
export function wipe(sql: Sql): void {
  const tables = sql.all<{ name: string }>(
    `SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND name NOT IN ('schema_version', 'meta', '_cf_KV')`,
  );
  sql.transaction(() => {
    for (const t of tables) sql.run(`DELETE FROM "${t.name}"`);
  });
}
