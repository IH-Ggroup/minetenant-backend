import { initialSchemaMigration } from './0000-initial-schema.js';
import { entityIdColumnsMigration } from './0001-entity-id-columns.js';
import { productStatusMigration } from './0002-product-status.js';
import { usernameAuthMigration } from './0003-username-auth.js';
import { minecraftLinkSchemaMigration } from './0004-minecraft-link-schema.js';
import { buildJobsMigration } from './0005-build-jobs.js';
import { productStockCutoverMigration } from './0006-product-stock-cutover.js';

export { initialSchemaMigration } from './0000-initial-schema.js';
export {
  ENTITY_ID_SCHEMA_REQUIREMENTS,
  EntityIdMigrationError,
  entityIdColumnsMigration,
} from './0001-entity-id-columns.js';
export {
  PRODUCT_STATUS_SCHEMA_REQUIREMENTS,
  ProductStatusMigrationError,
  productStatusMigration,
} from './0002-product-status.js';
export { usernameAuthMigration } from './0003-username-auth.js';
export { minecraftLinkSchemaMigration } from './0004-minecraft-link-schema.js';
export { buildJobsMigration } from './0005-build-jobs.js';
export { productStockCutoverMigration } from './0006-product-stock-cutover.js';
export {
  MigrationRunnerError,
  assertMigrationsCurrent,
  inspectMigrationStatus,
  runMigrations,
  type MigrationRunnerOptions,
  type MigrationRunResult,
  type MigrationStatus,
} from './runner.js';
export type { Migration } from './types.js';

export const migrations = [
  initialSchemaMigration,
  entityIdColumnsMigration,
  productStatusMigration,
  usernameAuthMigration,
  minecraftLinkSchemaMigration,
  buildJobsMigration,
  productStockCutoverMigration,
] as const;
