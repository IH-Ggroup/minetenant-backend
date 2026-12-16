import type { MigrationExecutor } from '../../db.js';
import {
  normalizeTriggerStatement,
  PRODUCT_STATUS_TRIGGER_CONTRACTS,
} from '../product-status-trigger-contract.js';
import type { Migration } from './types.js';

const VERSION = '0006_product_stock_cutover';
const ERROR_CODE = 'MINETENANT_PRODUCT_STOCK_CUTOVER_UNSAFE';
const COMPATIBILITY_TRIGGERS = PRODUCT_STATUS_TRIGGER_CONTRACTS.filter(
  ({ name }) => name.startsWith('products_status_compatibility_'),
);
const TOMBSTONE_TRIGGER = PRODUCT_STATUS_TRIGGER_CONTRACTS.find(
  ({ name }) => name === 'products_listing_tombstone_before_delete',
)!;

interface CurrentDatabaseRow {
  databaseName: string | null;
}

interface ColumnRow {
  tableName: string;
  columnName: string;
  columnType: string;
  characterSetName: string | null;
  collationName: string | null;
  isNullable: 'YES' | 'NO';
  columnDefault: string | null;
}

interface TriggerRow {
  triggerName: string;
  eventObjectTable: string;
  eventManipulation: string;
  actionTiming: string;
  actionOrientation: string;
  actionStatement: string;
}

interface CountRow {
  count: number | string;
}

interface ProductPairCountRow {
  count: number | string;
}

interface SnapshotRow {
  productCount: number | string;
  productPrice: number | string;
  transactionCount: number | string;
  transactionAmount: number | string;
}

const snapshots = new WeakMap<MigrationExecutor, SnapshotRow>();

function unsafe(message: string): never {
  const error = new Error(message);
  error.name = 'ProductStockCutoverError';
  Object.assign(error, { code: ERROR_CODE });
  throw error;
}

async function inspect(db: MigrationExecutor) {
  const [current] = await db.query<CurrentDatabaseRow>(
    'SELECT DATABASE() AS databaseName',
  );
  if (!current?.databaseName) unsafe('A database must be selected.');

  const columns = await db.query<ColumnRow>(
    `SELECT table_name AS tableName, column_name AS columnName,
            column_type AS columnType, character_set_name AS characterSetName,
            collation_name AS collationName, is_nullable AS isNullable,
            column_default AS columnDefault
       FROM information_schema.columns
      WHERE table_schema = ?
        AND ((table_name = 'products' AND column_name IN ('status', 'stock'))
          OR (table_name = 'purchase_transactions' AND column_name = 'request_id'))`,
    [current.databaseName],
  );
  const byColumn = new Map(
    columns.map((column) => [
      `${column.tableName}.${column.columnName}`,
      column,
    ]),
  );
  const status = byColumn.get('products.status');
  if (
    !status ||
    status.columnType !== 'varchar(16)' ||
    status.characterSetName !== 'ascii' ||
    status.collationName !== 'ascii_bin' ||
    (status.columnDefault !== null && status.columnDefault !== 'available')
  )
    unsafe('products.status is missing or does not match the final contract.');

  const requestId = byColumn.get('purchase_transactions.request_id');
  if (
    !requestId ||
    requestId.columnType !== 'varchar(255)' ||
    requestId.characterSetName !== 'utf8mb4' ||
    requestId.collationName !== 'utf8mb4_0900_bin'
  ) {
    unsafe(
      'purchase_transactions.request_id must remain utf8mb4_0900_bin VARCHAR(255).',
    );
  }

  const triggers = await db.query<TriggerRow>(
    `SELECT trigger_name AS triggerName,
            event_object_table AS eventObjectTable,
            event_manipulation AS eventManipulation,
            action_timing AS actionTiming,
            action_orientation AS actionOrientation,
            action_statement AS actionStatement
       FROM information_schema.triggers
      WHERE trigger_schema = ? AND event_object_table = 'products'`,
    [current.databaseName],
  );
  const expectedNames = new Set<string>([
    ...COMPATIBILITY_TRIGGERS.map(({ name }) => name),
    TOMBSTONE_TRIGGER.name,
  ]);
  for (const trigger of triggers) {
    const contract = PRODUCT_STATUS_TRIGGER_CONTRACTS.find(
      ({ name }) => name === trigger.triggerName,
    );
    if (
      !contract ||
      !expectedNames.has(trigger.triggerName) ||
      trigger.eventObjectTable !== 'products' ||
      trigger.eventManipulation !== contract.event ||
      trigger.actionTiming !== contract.timing ||
      trigger.actionOrientation !== contract.orientation ||
      normalizeTriggerStatement(trigger.actionStatement) !==
        normalizeTriggerStatement(contract.statement)
    ) {
      unsafe(`Unexpected or changed products trigger: ${trigger.triggerName}.`);
    }
  }
  if (
    !triggers.some(({ triggerName }) => triggerName === TOMBSTONE_TRIGGER.name)
  ) {
    unsafe('The product tombstone trigger is missing.');
  }

  const stock = byColumn.get('products.stock');
  if (
    stock &&
    (stock.columnType !== 'int unsigned' || stock.isNullable !== 'NO')
  )
    unsafe('products.stock does not match the compatibility column contract.');
  if (
    !stock &&
    triggers.some(
      ({ triggerName }) =>
        expectedNames.has(triggerName) &&
        COMPATIBILITY_TRIGGERS.some(({ name }) => name === triggerName),
    )
  ) {
    unsafe('Compatibility triggers remain after products.stock was removed.');
  }

  return { stock, status, triggers };
}

async function assertBusinessDataSafe(
  db: MigrationExecutor,
  hasStock: boolean,
): Promise<void> {
  const [invalid] = await db.query<CountRow>(
    hasStock
      ? `SELECT COUNT(*) AS count FROM products
          WHERE status IS NULL
             OR NOT ((BINARY status = 'available' AND stock = 1)
                  OR (BINARY status = 'sold' AND stock = 0))`
      : `SELECT COUNT(*) AS count FROM products
          WHERE status IS NULL OR BINARY status NOT IN ('available', 'sold')`,
  );
  if (Number(invalid?.count) !== 0) {
    unsafe('Product status and compatibility stock are inconsistent.');
  }

  const [duplicates] = await db.query<ProductPairCountRow>(
    `SELECT COUNT(*) AS count FROM (
       SELECT product_id FROM purchase_transactions
        GROUP BY product_id HAVING COUNT(*) > 1
     ) AS duplicate_products`,
  );
  if (Number(duplicates?.count) !== 0) {
    unsafe('More than one transaction exists for a product.');
  }
}

async function snapshot(db: MigrationExecutor): Promise<SnapshotRow> {
  const [products] = await db.query<SnapshotRow>(
    `SELECT COUNT(*) AS productCount, COALESCE(SUM(price), 0) AS productPrice
       FROM products`,
  );
  const [transactions] = await db.query<SnapshotRow>(
    `SELECT COUNT(*) AS transactionCount,
            COALESCE(SUM(amount), 0) AS transactionAmount
       FROM purchase_transactions`,
  );
  return {
    productCount: products?.productCount ?? 0,
    productPrice: products?.productPrice ?? 0,
    transactionCount: transactions?.transactionCount ?? 0,
    transactionAmount: transactions?.transactionAmount ?? 0,
  };
}

async function verify(db: MigrationExecutor): Promise<void> {
  const { stock, status } = await inspect(db);
  if (stock) unsafe('products.stock still exists after the cutover.');
  if (status.isNullable !== 'NO' || status.columnDefault !== 'available') {
    unsafe('products.status does not match the final not-null contract.');
  }
  await assertBusinessDataSafe(db, false);
  const before = snapshots.get(db);
  if (!before) {
    unsafe('The product cutover verification snapshot is missing.');
  }
  const after = await snapshot(db);
  snapshots.delete(db);
  if (
    Object.keys(before).some(
      (key) =>
        String(before[key as keyof SnapshotRow]) !==
        String(after[key as keyof SnapshotRow]),
    )
  ) {
    unsafe('Product or transaction data changed during the cutover.');
  }
}

export const productStockCutoverMigration: Migration = {
  version: VERSION,
  async preflight(db) {
    const { stock } = await inspect(db);
    await assertBusinessDataSafe(db, Boolean(stock));
    snapshots.set(db, await snapshot(db));
  },
  async up(db) {
    const { stock } = await inspect(db);
    await db.execute(`ALTER TABLE products
      MODIFY COLUMN status VARCHAR(16) CHARACTER SET ascii COLLATE ascii_bin
      NOT NULL DEFAULT 'available'`);
    for (const { name } of COMPATIBILITY_TRIGGERS) {
      await db.execute(`DROP TRIGGER IF EXISTS \`${name}\``);
    }
    if (stock) await db.execute('ALTER TABLE products DROP COLUMN stock');
  },
  verify,
};
