import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { Database } from '../src/db.js';
import { getBuildJobOverview } from '../src/services/build-jobs.js';
import {
  createClient,
  createTestApp,
  expectStatus,
  type TestApp,
  type TestClient,
} from './helpers.js';

describe('Web build-job overview', () => {
  let test: TestApp;
  let seller: TestClient;

  beforeAll(async () => {
    test = await createTestApp();
  });
  beforeEach(async () => {
    await test.reset();
    seller = createClient(test.app);
    await expectStatus(await seller.login('seller'), 200);
  });
  afterAll(async () => {
    await test?.close();
  });

  function get(client = seller) {
    return client.request('/api/v1/build-jobs/latest');
  }

  function create(requestId: string) {
    return seller.json('/api/v1/build-jobs', 'POST', { requestId });
  }

  it('returns the owner Store summary without changing Store or job rows', async () => {
    const beforeStore = await test.db.query(
      "SELECT points, level, updated_at FROM stores WHERE store_id = 'store-mine'",
    );
    const response = await get();
    await expectStatus(response, 200);
    expect(await response.json()).toEqual({
      data: {
        storeLevel: 3,
        builtLevel: 0,
        nextBuildableLevel: 1,
        canRequestBuild: true,
        job: null,
      },
    });
    expect(
      await test.db.query(
        "SELECT points, level, updated_at FROM stores WHERE store_id = 'store-mine'",
      ),
    ).toEqual(beforeStore);
    expect(
      await test.db.query('SELECT build_job_id FROM minecraft_build_jobs'),
    ).toEqual([]);
  });

  it('shows waiting, processing, and completed states with the next level', async () => {
    const created = await create('overview-first-build');
    await expectStatus(created, 201);
    const { data: createdJob } = await created.json();

    let response = await get();
    await expectStatus(response, 200);
    expect(await response.json()).toMatchObject({
      data: {
        storeLevel: 3,
        builtLevel: 0,
        nextBuildableLevel: 1,
        canRequestBuild: false,
        job: {
          id: createdJob.id,
          kind: 'initial_build',
          targetLevel: 1,
          templateName: 'Lv.1 店舗建築',
          status: 'waiting',
          failureCode: null,
        },
      },
    });

    await test.db.execute(
      `UPDATE minecraft_build_jobs
          SET status = 'leased', lease_token_hash = ?,
              lease_expires_at = DATE_ADD(UTC_TIMESTAMP(6), INTERVAL 1 MINUTE),
              attempt_count = 1
        WHERE build_job_id = ?`,
      [Buffer.alloc(32, 9), createdJob.id],
    );
    response = await get();
    await expectStatus(response, 200);
    const processing = await response.json();
    expect(processing.data.job.status).toBe('processing');
    expect(JSON.stringify(processing)).not.toMatch(
      /leaseToken|leaseExpiresAt|attemptCount|templateId/,
    );

    await test.db.execute(
      `UPDATE minecraft_build_jobs
          SET status = 'completed', completed_at = UTC_TIMESTAMP(6)
        WHERE build_job_id = ?`,
      [createdJob.id],
    );
    response = await get();
    await expectStatus(response, 200);
    expect(await response.json()).toMatchObject({
      data: {
        builtLevel: 1,
        nextBuildableLevel: 2,
        canRequestBuild: true,
        job: { id: createdJob.id, status: 'completed' },
      },
    });
  });

  it('keeps one response consistent when a job completes after its read', async () => {
    const created = await create('overview-snapshot');
    await expectStatus(created, 201);
    const { data: job } = await created.json();
    let reads = 0;
    const observingDb: Database = {
      ...test.db,
      async query<T extends object>(sql: string, params?: unknown[]) {
        reads += 1;
        const snapshot = await test.db.query<T>(sql, params);
        if (reads === 1) {
          await test.db.execute(
            `UPDATE minecraft_build_jobs
                SET status = 'completed', lease_token_hash = ?,
                    lease_expires_at = DATE_ADD(UTC_TIMESTAMP(6), INTERVAL 1 MINUTE),
                    attempt_count = 1, completed_at = UTC_TIMESTAMP(6)
              WHERE build_job_id = ?`,
            [Buffer.alloc(32, 4), job.id],
          );
        }
        return snapshot;
      },
    };

    const overview = await getBuildJobOverview(observingDb, 'user-seller');
    expect(reads).toBe(1);
    expect(overview).toMatchObject({
      builtLevel: 0,
      nextBuildableLevel: 1,
      canRequestBuild: false,
      job: { id: job.id, status: 'waiting' },
    });
    const [saved] = await test.db.query<{ status: string }>(
      'SELECT status FROM minecraft_build_jobs WHERE build_job_id = ?',
      [job.id],
    );
    expect(saved?.status).toBe('completed');
  });

  it('shows the latest failed job and blocks another request until retry', async () => {
    const created = await create('overview-failed-build');
    const { data: createdJob } = await created.json();
    await test.db.execute(
      `UPDATE minecraft_build_jobs
          SET status = 'failed', failure_code = 'WORLD_APPLY_FAILED',
              lease_token_hash = ?,
              lease_expires_at = DATE_ADD(UTC_TIMESTAMP(6), INTERVAL 1 MINUTE),
              failed_at = UTC_TIMESTAMP(6)
        WHERE build_job_id = ?`,
      [Buffer.alloc(32, 7), createdJob.id],
    );

    const response = await get();
    await expectStatus(response, 200);
    expect(await response.json()).toMatchObject({
      data: {
        nextBuildableLevel: 1,
        canRequestBuild: false,
        job: {
          id: createdJob.id,
          status: 'failed',
          failureCode: 'WORLD_APPLY_FAILED',
        },
      },
    });
  });

  it('does not expose Lv2 as buildable before the Store reaches its threshold', async () => {
    const created = await create('overview-level-threshold');
    const { data: createdJob } = await created.json();
    await test.db.execute(
      `UPDATE minecraft_build_jobs
          SET status = 'completed', lease_token_hash = ?,
              lease_expires_at = DATE_ADD(UTC_TIMESTAMP(6), INTERVAL 1 MINUTE),
              attempt_count = 1, completed_at = UTC_TIMESTAMP(6)
        WHERE build_job_id = ?`,
      [Buffer.alloc(32, 5), createdJob.id],
    );
    await test.db.execute(
      "UPDATE stores SET points = 99, level = 1 WHERE store_id = 'store-mine'",
    );

    const response = await get();
    await expectStatus(response, 200);
    expect(await response.json()).toMatchObject({
      data: {
        storeLevel: 1,
        builtLevel: 1,
        nextBuildableLevel: null,
        canRequestBuild: false,
        job: { id: createdJob.id, status: 'completed' },
      },
    });
  });

  it('returns only the logged-in owner Store build state', async () => {
    const created = await create('seller-private-build');
    const { data: createdJob } = await created.json();
    const buyer = createClient(test.app);
    await expectStatus(await buyer.login('demo'), 200);

    const response = await get(buyer);
    await expectStatus(response, 200);
    const body = await response.json();
    expect(body).toMatchObject({
      data: {
        storeLevel: 1,
        builtLevel: 0,
        nextBuildableLevel: 1,
        canRequestBuild: true,
        job: null,
      },
    });
    expect(JSON.stringify(body)).not.toContain(createdJob.id);
  });

  it('requires a session and keeps the Fabric endpoint private in public mode', async () => {
    const guest = createClient(test.app);
    await expectStatus(await get(guest), 401);

    const originToken = 'o'.repeat(32);
    const publicTest = await createTestApp({
      publicTunnel: true,
      originToken,
    });
    try {
      const webPath = await publicTest.app.request(
        'http://localhost/api/v1/build-jobs/latest',
        { headers: { 'X-MineTenant-Origin-Token': originToken } },
      );
      await expectStatus(webPath, 401);

      const fabricPath = await publicTest.app.request(
        'http://localhost/api/v1/minecraft/build-jobs/claim',
        {
          method: 'POST',
          headers: { 'X-MineTenant-Origin-Token': originToken },
        },
      );
      await expectStatus(fabricPath, 404);
    } finally {
      await publicTest.close();
    }
  });
});
