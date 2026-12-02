import type { MigrationExecutor } from '../../db.js';
import type { Migration } from './types.js';

const TABLES = [
  `CREATE TABLE IF NOT EXISTS minecraft_links (
    user_id VARCHAR(255) NOT NULL,
    minecraft_uuid CHAR(36) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
    created_at TIMESTAMP(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6),
    PRIMARY KEY (user_id),
    UNIQUE KEY minecraft_links_minecraft_uuid_unique (minecraft_uuid),
    CONSTRAINT minecraft_links_user_id_foreign
      FOREIGN KEY (user_id) REFERENCES users(user_id) ON DELETE CASCADE,
    CONSTRAINT minecraft_links_uuid_format_check
      CHECK (REGEXP_LIKE(minecraft_uuid, '^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$', 'c'))
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,
  `CREATE TABLE IF NOT EXISTS minecraft_link_codes (
    code_id CHAR(36) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
    user_id VARCHAR(255) NOT NULL,
    code_hash BINARY(32) NOT NULL,
    expires_at TIMESTAMP(6) NOT NULL,
    consumed_at TIMESTAMP(6) NULL DEFAULT NULL,
    created_at TIMESTAMP(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6),
    PRIMARY KEY (code_id),
    UNIQUE KEY minecraft_link_codes_code_hash_unique (code_hash),
    INDEX minecraft_link_codes_user_id_expires_at_index (user_id, expires_at),
    CONSTRAINT minecraft_link_codes_user_id_foreign
      FOREIGN KEY (user_id) REFERENCES users(user_id) ON DELETE CASCADE,
    CONSTRAINT minecraft_link_codes_code_id_format_check
      CHECK (REGEXP_LIKE(code_id, '^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$', 'c')),
    CONSTRAINT minecraft_link_codes_timestamps_check
      CHECK (expires_at >= created_at AND
        (consumed_at IS NULL OR (created_at <= consumed_at AND consumed_at < expires_at)))
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,
] as const;

interface TableRow {
  tableName: string;
}

async function assertLinkTables(db: MigrationExecutor): Promise<void> {
  const rows = await db.query<TableRow>(
    `SELECT table_name AS tableName
       FROM information_schema.tables
      WHERE table_schema = DATABASE()
        AND table_name IN ('minecraft_links', 'minecraft_link_codes')`,
  );
  if (rows.length !== TABLES.length) {
    throw new Error('Minecraft link migration did not create both tables.');
  }

  const columns = await db.query<{
    tableName: string;
    columnName: string;
    columnType: string;
    isNullable: string;
  }>(
    `SELECT table_name AS tableName, column_name AS columnName,
            column_type AS columnType, is_nullable AS isNullable
       FROM information_schema.columns
      WHERE table_schema = DATABASE()
        AND table_name IN ('minecraft_links', 'minecraft_link_codes')`,
  );
  const actualColumns = new Set(
    columns.map(
      ({ tableName, columnName, columnType, isNullable }) =>
        `${tableName}.${columnName}:${columnType}:${isNullable}`,
    ),
  );
  const requiredColumns = [
    'minecraft_links.user_id:varchar(255):NO',
    'minecraft_links.minecraft_uuid:char(36):NO',
    'minecraft_links.created_at:timestamp(6):NO',
    'minecraft_link_codes.code_id:char(36):NO',
    'minecraft_link_codes.user_id:varchar(255):NO',
    'minecraft_link_codes.code_hash:binary(32):NO',
    'minecraft_link_codes.expires_at:timestamp(6):NO',
    'minecraft_link_codes.consumed_at:timestamp(6):YES',
    'minecraft_link_codes.created_at:timestamp(6):NO',
  ];
  if (
    columns.length !== requiredColumns.length ||
    requiredColumns.some((column) => !actualColumns.has(column))
  ) {
    throw new Error(
      'Minecraft link migration columns do not match the contract.',
    );
  }

  const indexes = await db.query<{ tableName: string; indexName: string }>(
    `SELECT DISTINCT table_name AS tableName, index_name AS indexName
       FROM information_schema.statistics
      WHERE table_schema = DATABASE()
        AND table_name IN ('minecraft_links', 'minecraft_link_codes')`,
  );
  const indexNames = new Set(
    indexes.map(({ tableName, indexName }) => `${tableName}.${indexName}`),
  );
  for (const indexName of [
    'minecraft_links.PRIMARY',
    'minecraft_links.minecraft_links_minecraft_uuid_unique',
    'minecraft_link_codes.PRIMARY',
    'minecraft_link_codes.minecraft_link_codes_code_hash_unique',
    'minecraft_link_codes.minecraft_link_codes_user_id_expires_at_index',
  ]) {
    if (!indexNames.has(indexName)) {
      throw new Error(`Minecraft link index ${indexName} is missing.`);
    }
  }

  const foreignKeys = await db.query<{
    tableName: string;
    constraintName: string;
    columnName: string;
    referencedTableName: string;
    referencedColumnName: string;
    deleteRule: string;
  }>(
    `SELECT k.table_name AS tableName, k.constraint_name AS constraintName,
            k.column_name AS columnName,
            k.referenced_table_name AS referencedTableName,
            k.referenced_column_name AS referencedColumnName,
            r.delete_rule AS deleteRule
       FROM information_schema.key_column_usage k
       JOIN information_schema.referential_constraints r
         ON r.constraint_schema = k.constraint_schema
        AND r.table_name = k.table_name
        AND r.constraint_name = k.constraint_name
      WHERE k.constraint_schema = DATABASE()
        AND k.table_name IN ('minecraft_links', 'minecraft_link_codes')
        AND k.referenced_table_name IS NOT NULL`,
  );
  if (
    foreignKeys.length !== 2 ||
    foreignKeys.some(
      ({ columnName, referencedTableName, referencedColumnName, deleteRule }) =>
        columnName !== 'user_id' ||
        referencedTableName !== 'users' ||
        referencedColumnName !== 'user_id' ||
        deleteRule !== 'CASCADE',
    )
  ) {
    throw new Error('Minecraft link foreign keys do not match the contract.');
  }

  const checks = await db.query<{ tableName: string; constraintName: string }>(
    `SELECT tc.table_name AS tableName, tc.constraint_name AS constraintName
       FROM information_schema.table_constraints tc
      WHERE tc.constraint_schema = DATABASE()
        AND tc.constraint_type = 'CHECK'
        AND tc.table_name IN ('minecraft_links', 'minecraft_link_codes')
        AND tc.enforced = 'YES'`,
  );
  const names = new Set(checks.map(({ constraintName }) => constraintName));
  for (const name of [
    'minecraft_links_uuid_format_check',
    'minecraft_link_codes_code_id_format_check',
    'minecraft_link_codes_timestamps_check',
  ]) {
    if (!names.has(name)) {
      throw new Error(
        `Minecraft link constraint ${name} is missing or unenforced.`,
      );
    }
  }
}

export const minecraftLinkSchemaMigration: Migration = {
  version: '0004_minecraft_link_schema',
  async preflight(db: MigrationExecutor): Promise<void> {
    const [database] = await db.query<{ databaseName: string | null }>(
      'SELECT DATABASE() AS databaseName',
    );
    if (!database?.databaseName) {
      throw new Error('A database must be selected before running migrations.');
    }
  },
  async up(db: MigrationExecutor): Promise<void> {
    for (const sql of TABLES) await db.execute(sql);
  },
  async verify(db: MigrationExecutor): Promise<void> {
    await assertLinkTables(db);
  },
};
