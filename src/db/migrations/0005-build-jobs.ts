import type { MigrationExecutor } from '../../db.js';
import type { Migration } from './types.js';

const TABLE = 'minecraft_build_jobs';

const schema = `CREATE TABLE IF NOT EXISTS minecraft_build_jobs (
  build_job_id CHAR(36) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  store_id VARCHAR(255) NOT NULL,
  job_kind VARCHAR(32) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  target_level SMALLINT UNSIGNED NOT NULL,
  template_id VARCHAR(64) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  trigger_kind VARCHAR(24) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  trigger_request_id VARCHAR(100) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  status VARCHAR(16) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT 'pending',
  lease_token_hash BINARY(32) NULL,
  lease_expires_at TIMESTAMP(6) NULL,
  attempt_count TINYINT UNSIGNED NOT NULL DEFAULT 0,
  retry_count INT UNSIGNED NOT NULL DEFAULT 0,
  failure_code VARCHAR(64) CHARACTER SET ascii COLLATE ascii_bin NULL,
  completed_at TIMESTAMP(6) NULL,
  failed_at TIMESTAMP(6) NULL,
  created_at TIMESTAMP(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6),
  updated_at TIMESTAMP(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6) ON UPDATE CURRENT_TIMESTAMP(6),
  PRIMARY KEY (build_job_id),
  UNIQUE KEY minecraft_build_jobs_store_level_unique (store_id, target_level),
  UNIQUE KEY minecraft_build_jobs_trigger_unique (store_id, trigger_kind, trigger_request_id),
  KEY minecraft_build_jobs_claim_index (status, lease_expires_at, created_at, build_job_id),
  KEY minecraft_build_jobs_store_latest_index (store_id, created_at, build_job_id),
  CONSTRAINT minecraft_build_jobs_store_id_foreign FOREIGN KEY (store_id)
    REFERENCES stores (store_id) ON DELETE RESTRICT,
  CONSTRAINT minecraft_build_jobs_id_check CHECK
    (REGEXP_LIKE(build_job_id, '^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$', 'c')),
  CONSTRAINT minecraft_build_jobs_trigger_request_check CHECK
    (REGEXP_LIKE(trigger_request_id, '^[A-Za-z0-9._:-]{1,100}$', 'c')),
  CONSTRAINT minecraft_build_jobs_kind_check CHECK (
    (BINARY job_kind = 'initial_build' AND BINARY trigger_kind = 'initial_listing'
      AND target_level = 1 AND BINARY template_id = 'minetenant:store/lv1') OR
    (BINARY job_kind = 'initial_build' AND BINARY trigger_kind = 'manual_request'
      AND target_level = 1 AND BINARY template_id = 'minetenant:store/lv1') OR
    (BINARY job_kind = 'level_upgrade' AND BINARY trigger_kind = 'manual_request'
      AND target_level = 2 AND BINARY template_id = 'minetenant:store/lv2_upgrade')
  ),
  CONSTRAINT minecraft_build_jobs_status_check CHECK
    (BINARY status IN ('pending', 'leased', 'completed', 'failed')),
  CONSTRAINT minecraft_build_jobs_attempt_check CHECK (attempt_count BETWEEN 0 AND 5),
  CONSTRAINT minecraft_build_jobs_failure_check CHECK
    (failure_code IS NULL OR BINARY failure_code IN
      ('TEMPLATE_NOT_AVAILABLE', 'PLOT_NOT_REGISTERED', 'PLOT_NOT_READY',
       'WORLD_APPLY_FAILED', 'SERVER_STATE_CONFLICT', 'LEASE_RETRY_EXHAUSTED')),
  CONSTRAINT minecraft_build_jobs_state_check CHECK (
    (BINARY status = 'pending' AND lease_token_hash IS NULL AND lease_expires_at IS NULL
      AND completed_at IS NULL AND failed_at IS NULL AND failure_code IS NULL) OR
    (BINARY status = 'leased' AND lease_token_hash IS NOT NULL AND lease_expires_at IS NOT NULL
      AND completed_at IS NULL AND failed_at IS NULL AND failure_code IS NULL) OR
    (BINARY status = 'completed' AND lease_token_hash IS NOT NULL AND lease_expires_at IS NOT NULL
      AND completed_at IS NOT NULL AND failed_at IS NULL AND failure_code IS NULL) OR
    (BINARY status = 'failed' AND lease_token_hash IS NOT NULL AND lease_expires_at IS NOT NULL
      AND completed_at IS NULL AND failed_at IS NOT NULL AND failure_code IS NOT NULL)
  )
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`;

interface NamedRow {
  name: string;
}
interface ColumnRow {
  name: string;
  type: string;
  nullable: string;
  defaultValue: string | null;
}
interface IndexRow {
  name: string;
  nonUnique: number;
  columns: string;
}

async function tableExists(db: MigrationExecutor): Promise<boolean> {
  const rows = await db.query<{ count: number }>(
    `SELECT COUNT(*) AS count FROM information_schema.tables
     WHERE table_schema = DATABASE() AND table_name = ?`,
    [TABLE],
  );
  return Number(rows[0]?.count) === 1;
}

async function verifySchema(db: MigrationExecutor): Promise<void> {
  const columns = await db.query<ColumnRow>(
    `SELECT column_name AS name, column_type AS type, is_nullable AS nullable,
       column_default AS defaultValue FROM information_schema.columns
     WHERE table_schema = DATABASE() AND table_name = ?`,
    [TABLE],
  );
  const required = [
    'build_job_id',
    'store_id',
    'job_kind',
    'target_level',
    'template_id',
    'trigger_kind',
    'trigger_request_id',
    'status',
    'lease_token_hash',
    'lease_expires_at',
    'attempt_count',
    'retry_count',
    'failure_code',
    'completed_at',
    'failed_at',
    'created_at',
    'updated_at',
  ];
  if (
    columns.length !== required.length ||
    required.some((name) => !columns.some((column) => column.name === name))
  ) {
    throw new Error(`${TABLE} columns do not match the contract.`);
  }
  const byName = new Map(columns.map((column) => [column.name, column]));
  for (const [name, type] of [
    ['build_job_id', 'char(36)'],
    ['store_id', 'varchar(255)'],
    ['target_level', 'smallint unsigned'],
    ['trigger_request_id', 'varchar(100)'],
    ['status', 'varchar(16)'],
    ['lease_token_hash', 'binary(32)'],
    ['attempt_count', 'tinyint unsigned'],
    ['retry_count', 'int unsigned'],
  ] as const) {
    if (byName.get(name)?.type !== type)
      throw new Error(`${TABLE}.${name} has an unexpected type.`);
  }
  for (const name of required) {
    const nullable = [
      'lease_token_hash',
      'lease_expires_at',
      'failure_code',
      'completed_at',
      'failed_at',
    ].includes(name);
    if (byName.get(name)?.nullable !== (nullable ? 'YES' : 'NO'))
      throw new Error(`${TABLE}.${name} has unexpected nullability.`);
  }
  if (
    byName.get('status')?.defaultValue !== 'pending' ||
    Number(byName.get('attempt_count')?.defaultValue) !== 0 ||
    Number(byName.get('retry_count')?.defaultValue) !== 0
  ) {
    throw new Error(`${TABLE} defaults do not match the contract.`);
  }

  const indexes = await db.query<IndexRow>(
    `SELECT index_name AS name, MIN(non_unique) AS nonUnique,
       GROUP_CONCAT(column_name ORDER BY seq_in_index) AS columns
     FROM information_schema.statistics WHERE table_schema = DATABASE() AND table_name = ?
     GROUP BY index_name`,
    [TABLE],
  );
  const expectedIndexes: ReadonlyArray<[string, number, string]> = [
    ['PRIMARY', 0, 'build_job_id'],
    ['minecraft_build_jobs_store_level_unique', 0, 'store_id,target_level'],
    [
      'minecraft_build_jobs_trigger_unique',
      0,
      'store_id,trigger_kind,trigger_request_id',
    ],
    [
      'minecraft_build_jobs_claim_index',
      1,
      'status,lease_expires_at,created_at,build_job_id',
    ],
    [
      'minecraft_build_jobs_store_latest_index',
      1,
      'store_id,created_at,build_job_id',
    ],
  ];
  for (const [name, nonUnique, names] of expectedIndexes) {
    if (
      !indexes.some(
        (index) =>
          index.name === name &&
          Number(index.nonUnique) === nonUnique &&
          index.columns === names,
      )
    ) {
      throw new Error(`${TABLE}.${name} index does not match the contract.`);
    }
  }
  const foreignKeys = await db.query<NamedRow>(
    `SELECT constraint_name AS name FROM information_schema.key_column_usage
     WHERE table_schema = DATABASE() AND table_name = ? AND column_name = 'store_id'
       AND referenced_table_name = 'stores' AND referenced_column_name = 'store_id'`,
    [TABLE],
  );
  if (
    !foreignKeys.some(
      (row) => row.name === 'minecraft_build_jobs_store_id_foreign',
    )
  ) {
    throw new Error(`${TABLE} store foreign key is missing.`);
  }
  const checks = await db.query<NamedRow>(
    `SELECT constraint_name AS name FROM information_schema.table_constraints
     WHERE table_schema = DATABASE() AND table_name = ? AND constraint_type = 'CHECK'`,
    [TABLE],
  );
  for (const name of [
    'id',
    'trigger_request',
    'kind',
    'status',
    'attempt',
    'failure',
    'state',
  ]) {
    if (
      !checks.some((row) => row.name === `minecraft_build_jobs_${name}_check`)
    ) {
      throw new Error(`${TABLE} ${name} check is missing.`);
    }
  }
}

export const buildJobsMigration: Migration = {
  version: '0005_build_jobs',
  async preflight(db) {
    if (await tableExists(db)) await verifySchema(db);
  },
  async up(db) {
    await db.execute(schema);
  },
  verify: verifySchema,
};
