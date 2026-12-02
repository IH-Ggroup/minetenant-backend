import { randomUUID } from 'node:crypto';
import type { SqlExecutor } from '../db.js';

export const INITIAL_BUILD_TEMPLATE_ID = 'minetenant:store/lv1';

/** Create the Lv1 job inside the product-listing transaction. */
export async function createInitialBuildJob(
  db: SqlExecutor,
  storeId: string,
  requestId: string,
): Promise<void> {
  await db.execute(
    `INSERT INTO minecraft_build_jobs
      (build_job_id, store_id, job_kind, target_level, template_id,
       trigger_kind, trigger_request_id, status)
     VALUES (?, ?, 'initial_build', 1, ?, 'initial_listing', ?, 'pending')`,
    [randomUUID(), storeId, INITIAL_BUILD_TEMPLATE_ID, requestId],
  );
}
