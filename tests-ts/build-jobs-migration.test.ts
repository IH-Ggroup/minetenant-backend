import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { migrate } from '../scripts/migrate.js';
import type { BuildJobRow } from '../src/domain/types.js';
import { createTestApp, type TestApp } from './helpers.js';

describe('0004 build job schema', () => {
  let test: TestApp;
  const jobId = '218f936a-97f4-49b6-87ba-6f2997c4bc81';

  beforeAll(async () => {
    test = await createTestApp();
  });
  afterAll(async () => {
    if (test) {
      await test.db.execute(
        'DELETE FROM minecraft_build_jobs WHERE build_job_id = ?',
        [jobId],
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
    ).rejects.toMatchObject({ code: 'ER_DUP_ENTRY' });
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
        'wrong level',
        2,
      ),
    ).rejects.toMatchObject({ code: 'ER_CHECK_CONSTRAINT_VIOLATED' });
  });
});
