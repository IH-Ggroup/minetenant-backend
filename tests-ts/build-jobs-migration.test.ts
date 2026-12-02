import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { migrate } from '../scripts/migrate.js';
import type { BuildJobRow } from '../src/domain/types.js';
import { createTestApp, type TestApp } from './helpers.js';

describe('0005 build job schema', () => {
  let test: TestApp;
  const jobId = '218f936a-97f4-49b6-87ba-6f2997c4bc81';
  const stateJobId = '5a04cac3-3c48-4ead-a5b4-79a34006338d';

  beforeAll(async () => {
    test = await createTestApp();
  });
  afterAll(async () => {
    if (test) {
      await test.db.execute(
        'DELETE FROM minecraft_build_jobs WHERE build_job_id IN (?, ?)',
        [jobId, stateJobId],
      );
    }
    await test?.close();
  });

  it('preserves existing rows and applies safely twice', async () => {
    const [store] = await test.db.query<{ store_id: string }>(
      'SELECT store_id FROM stores LIMIT 1',
    );
    expect(store?.store_id).toBeDefined();
    const before = await test.db.query(
      'SELECT store_id FROM stores ORDER BY store_id',
    );
    await migrate(test.db);
    await migrate(test.db);
    expect(
      await test.db.query('SELECT store_id FROM stores ORDER BY store_id'),
    ).toEqual(before);
  });

  it('enforces defaults, store ownership and both unique identities', async () => {
    const [store] = await test.db.query<{ store_id: string }>(
      'SELECT store_id FROM stores LIMIT 1',
    );
    if (!store) throw new Error('Seed store is required.');
    const insert = (
      id: string,
      storeId: string,
      requestId: string,
      level = 1,
    ) =>
      test.db.execute(
        `INSERT INTO minecraft_build_jobs
         (build_job_id, store_id, job_kind, target_level, template_id, trigger_kind, trigger_request_id)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
        [
          id,
          storeId,
          level === 1 ? 'initial_build' : 'level_upgrade',
          level,
          level === 1 ? 'minetenant:store/lv1' : 'minetenant:store/lv2_upgrade',
          level === 1 ? 'initial_listing' : 'manual_request',
          requestId,
        ],
      );
    await insert(jobId, store.store_id, 'first-listing');
    const [row] = await test.db.query<BuildJobRow>(
      'SELECT * FROM minecraft_build_jobs WHERE build_job_id = ?',
      [jobId],
    );
    expect(row).toMatchObject({
      status: 'pending',
      attempt_count: 0,
      retry_count: 0,
    });
    expect(row?.lease_token_hash).toBeNull();
    expect(row?.lease_expires_at).toBeNull();
    await expect(
      insert(
        'b4d2d9b9-0688-4687-9e4a-92a4c93050c1',
        store.store_id,
        'first-listing',
      ),
    ).rejects.toMatchObject({ code: 'ER_DUP_ENTRY' });
    await expect(
      insert(
        '62c629f0-c043-49db-95bc-7f56af291b2c',
        store.store_id,
        'another-listing',
      ),
    ).rejects.toMatchObject({
      code: 'ER_DUP_ENTRY',
      sqlMessage: expect.stringContaining(
        'minecraft_build_jobs_store_level_unique',
      ),
    });
    await test.db.execute(
      `UPDATE minecraft_build_jobs
          SET trigger_kind = 'manual_request', trigger_request_id = 'same-manual'
        WHERE build_job_id = ?`,
      [jobId],
    );
    await expect(
      insert(
        '0b41c338-599a-4bc7-9956-06235478ae44',
        store.store_id,
        'same-manual',
        2,
      ),
    ).rejects.toMatchObject({
      code: 'ER_DUP_ENTRY',
      sqlMessage: expect.stringContaining(
        'minecraft_build_jobs_trigger_unique',
      ),
    });
    await expect(
      insert(
        'a5d3980c-a870-44b5-a237-765fa892da5b',
        'missing-store',
        'missing',
      ),
    ).rejects.toMatchObject({ code: 'ER_NO_REFERENCED_ROW_2' });
    await expect(
      insert(
        '75d05315-3c54-4932-b08c-7f4e31c92974',
        store.store_id,
        'invalid request',
        2,
      ),
    ).rejects.toMatchObject({
      code: 'ER_CHECK_CONSTRAINT_VIOLATED',
      sqlMessage: expect.stringContaining(
        'minecraft_build_jobs_trigger_request_check',
      ),
    });
  });

  it('enforces job kind, status, lease, attempt and failure constraints', async () => {
    const [store] = await test.db.query<{ store_id: string }>(
      'SELECT store_id FROM stores LIMIT 1',
    );
    if (!store) throw new Error('Seed store is required.');
    const insert = (jobKind: string, requestId: string) =>
      test.db.execute(
        `INSERT INTO minecraft_build_jobs
         (build_job_id, store_id, job_kind, target_level, template_id, trigger_kind, trigger_request_id)
         VALUES (?, ?, ?, 2, 'minetenant:store/lv2_upgrade', 'manual_request', ?)`,
        [stateJobId, store.store_id, jobKind, requestId],
      );
    await expect(insert('initial_build', 'wrong-level')).rejects.toMatchObject({
      code: 'ER_CHECK_CONSTRAINT_VIOLATED',
      sqlMessage: expect.stringContaining('minecraft_build_jobs_kind_check'),
    });
    await insert('level_upgrade', 'state-check');

    const [statusCheck] = await test.db.query<{ checkClause: string }>(
      `SELECT cc.check_clause AS checkClause
         FROM information_schema.check_constraints AS cc
        WHERE cc.constraint_schema = DATABASE()
          AND cc.constraint_name = 'minecraft_build_jobs_status_check'`,
    );
    for (const status of ['pending', 'leased', 'completed', 'failed']) {
      expect(statusCheck?.checkClause.replaceAll('\\', '')).toContain(
        `'${status}'`,
      );
    }

    const update = (sql: string) =>
      test.db.execute(
        `UPDATE minecraft_build_jobs SET ${sql} WHERE build_job_id = ?`,
        [stateJobId],
      );
    await expect(update("status = 'unknown'")).rejects.toMatchObject({
      code: 'ER_CHECK_CONSTRAINT_VIOLATED',
    });
    await expect(update("status = 'leased'")).rejects.toMatchObject({
      code: 'ER_CHECK_CONSTRAINT_VIOLATED',
      sqlMessage: expect.stringContaining('minecraft_build_jobs_state_check'),
    });
    await expect(update('attempt_count = 6')).rejects.toMatchObject({
      code: 'ER_CHECK_CONSTRAINT_VIOLATED',
      sqlMessage: expect.stringContaining('minecraft_build_jobs_attempt_check'),
    });
    await expect(
      update(`status = 'failed', lease_token_hash = UNHEX(REPEAT('a', 64)),
        lease_expires_at = CURRENT_TIMESTAMP(6), failed_at = CURRENT_TIMESTAMP(6),
        failure_code = 'UNKNOWN'`),
    ).rejects.toMatchObject({
      code: 'ER_CHECK_CONSTRAINT_VIOLATED',
      sqlMessage: expect.stringContaining('minecraft_build_jobs_failure_check'),
    });

    await update(`status = 'leased', lease_token_hash = UNHEX(REPEAT('a', 64)),
      lease_expires_at = CURRENT_TIMESTAMP(6), attempt_count = 1`);
    await update(`status = 'failed', failed_at = CURRENT_TIMESTAMP(6),
      failure_code = 'PLOT_NOT_READY'`);
    await update(`status = 'pending', lease_token_hash = NULL,
      lease_expires_at = NULL, failed_at = NULL, failure_code = NULL,
      attempt_count = 0, retry_count = 1`);
    await update(`status = 'leased', lease_token_hash = UNHEX(REPEAT('b', 64)),
      lease_expires_at = CURRENT_TIMESTAMP(6), attempt_count = 1`);
    await update(`status = 'completed', completed_at = CURRENT_TIMESTAMP(6)`);
    const [row] = await test.db.query<BuildJobRow>(
      'SELECT * FROM minecraft_build_jobs WHERE build_job_id = ?',
      [stateJobId],
    );
    expect(row).toMatchObject({
      status: 'completed',
      attempt_count: 1,
      retry_count: 1,
      failure_code: null,
      failed_at: null,
    });
    expect(row?.lease_token_hash).not.toBeNull();
    expect(row?.completed_at).not.toBeNull();
  });
});
