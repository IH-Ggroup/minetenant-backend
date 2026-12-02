import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  createClient,
  createTestApp,
  expectStatus,
  type TestApp,
  type TestClient,
} from './helpers.js';

describe('owner-requested Minecraft build jobs', () => {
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

  function create(payload: unknown, client = seller) {
    return client.json('/api/v1/build-jobs', 'POST', payload);
  }

  async function jobs() {
    return test.db.query<{
      build_job_id: string;
      store_id: string;
      job_kind: string;
      target_level: number;
      template_id: string;
      trigger_kind: string;
      trigger_request_id: string;
      status: string;
      failure_code: string | null;
    }>(
      `SELECT build_job_id, store_id, job_kind, target_level, template_id,
              trigger_kind, trigger_request_id, status, failure_code
         FROM minecraft_build_jobs WHERE store_id = 'store-mine'
        ORDER BY target_level`,
    );
  }

  async function addCompletedJob(level: 1 | 2) {
    const initial = level === 1;
    const jobId =
      level === 1
        ? '123e4567-e89b-42d3-a456-426614174001'
        : '123e4567-e89b-42d3-a456-426614174002';
    await test.db.execute(
      `INSERT INTO minecraft_build_jobs
        (build_job_id, store_id, job_kind, target_level, template_id,
         trigger_kind, trigger_request_id, status, lease_token_hash,
         lease_expires_at, completed_at)
       VALUES (?, 'store-mine', ?, ?, ?, ?, ?, 'completed',
         ?, DATE_ADD(UTC_TIMESTAMP(6), INTERVAL 1 MINUTE), UTC_TIMESTAMP(6))`,
      [
        jobId,
        initial ? 'initial_build' : 'level_upgrade',
        level,
        initial ? 'minetenant:store/lv1' : 'minetenant:store/lv2_upgrade',
        initial ? 'initial_listing' : 'manual_request',
        `completed-${level}`,
        Buffer.alloc(32, level),
      ],
    );
  }

  it('creates the allowed Lv1 fallback and does not change points or Store level', async () => {
    const before = await test.db.query<{ points: number; level: number }>(
      "SELECT points, level FROM stores WHERE store_id = 'store-mine'",
    );
    const response = await create({ requestId: 'manual-initial-build' });
    await expectStatus(response, 201);
    const body = await response.json();

    expect(body.data).toMatchObject({
      id: expect.any(String),
      kind: 'initial_build',
      targetLevel: 1,
      templateName: 'Lv.1 店舗建築',
      status: 'waiting',
      failureCode: null,
    });
    expect(body.data).not.toHaveProperty('templateId');
    expect(await jobs()).toMatchObject([
      {
        job_kind: 'initial_build',
        target_level: 1,
        template_id: 'minetenant:store/lv1',
        trigger_kind: 'manual_request',
        trigger_request_id: 'manual-initial-build',
        status: 'pending',
      },
    ]);
    expect(
      await test.db.query<{ points: number; level: number }>(
        "SELECT points, level FROM stores WHERE store_id = 'store-mine'",
      ),
    ).toEqual(before);
  });

  it('replays the same request after terminal state without creating another job', async () => {
    const first = await create({ requestId: 'replay-build' });
    await expectStatus(first, 201);
    const firstBody = await first.json();
    await test.db.execute(
      `UPDATE minecraft_build_jobs
          SET status = 'failed', failure_code = 'WORLD_APPLY_FAILED',
              lease_token_hash = ?,
              lease_expires_at = DATE_ADD(UTC_TIMESTAMP(6), INTERVAL 1 MINUTE),
              failed_at = UTC_TIMESTAMP(6)
        WHERE store_id = 'store-mine'`,
      [Buffer.alloc(32, 1)],
    );

    const retry = await create({ requestId: 'replay-build' });
    await expectStatus(retry, 200);
    expect(await retry.json()).toMatchObject({
      data: {
        id: firstBody.data.id,
        kind: firstBody.data.kind,
        targetLevel: firstBody.data.targetLevel,
        templateName: firstBody.data.templateName,
        createdAt: firstBody.data.createdAt,
        status: 'failed',
        failureCode: 'WORLD_APPLY_FAILED',
      },
    });
    expect(await jobs()).toHaveLength(1);
  });

  it('rejects unknown fields and malformed request IDs', async () => {
    await expectStatus(
      await create({ requestId: 'unknown-field', targetLevel: 2 }),
      422,
    );
    await expectStatus(await create({ requestId: 'has space' }), 422);
    await expectStatus(await create({ requestId: 'x'.repeat(101) }), 422);
    expect(await jobs()).toHaveLength(0);
  });

  it('requires a JSON request body', async () => {
    const response = await seller.request('/api/v1/build-jobs', {
      method: 'POST',
      headers: { 'Content-Type': 'text/plain' },
      body: '{"requestId":"not-json-media-type"}',
    });
    await expectStatus(response, 415);
    expect(await jobs()).toHaveLength(0);
  });

  it('requires a logged-in session and a valid CSRF token', async () => {
    const guest = createClient(test.app);
    await expectStatus(await guest.request('/api/v1/auth/csrf-cookie'), 204);
    await expectStatus(await create({ requestId: 'guest-build' }, guest), 401);

    const invalidCsrf = await seller.request('/api/v1/build-jobs', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-XSRF-TOKEN': 'incorrect',
      },
      body: JSON.stringify({ requestId: 'invalid-csrf-build' }),
    });
    await expectStatus(invalidCsrf, 419);
    expect(await jobs()).toHaveLength(0);
  });

  it('allows only the Web build-job path in public mode', async () => {
    const originToken = 'o'.repeat(32);
    const publicTest = await createTestApp({
      publicTunnel: true,
      originToken,
    });
    try {
      const allowed = await publicTest.app.request(
        'http://localhost/api/v1/build-jobs',
        {
          method: 'POST',
          headers: { 'X-MineTenant-Origin-Token': originToken },
        },
      );
      await expectStatus(allowed, 419);

      const privateMinecraftPath = await publicTest.app.request(
        'http://localhost/api/v1/minecraft/build-jobs/claim',
        {
          method: 'POST',
          headers: { 'X-MineTenant-Origin-Token': originToken },
        },
      );
      await expectStatus(privateMinecraftPath, 404);
    } finally {
      await publicTest.close();
    }
  });

  it('returns active and retry-required conflicts for different requests', async () => {
    await expectStatus(await create({ requestId: 'active-build-1' }), 201);
    const active = await create({ requestId: 'active-build-2' });
    await expectStatus(active, 409);
    expect(await active.json()).toMatchObject({
      code: 'BUILD_JOB_ALREADY_ACTIVE',
    });

    await test.db.execute(
      `UPDATE minecraft_build_jobs
          SET status = 'failed', failure_code = 'WORLD_APPLY_FAILED',
              lease_token_hash = ?,
              lease_expires_at = DATE_ADD(UTC_TIMESTAMP(6), INTERVAL 1 MINUTE),
              failed_at = UTC_TIMESTAMP(6)
        WHERE store_id = 'store-mine'`,
      [Buffer.alloc(32, 1)],
    );
    const failed = await create({ requestId: 'after-failure-build' });
    await expectStatus(failed, 409);
    expect(await failed.json()).toMatchObject({
      code: 'BUILD_JOB_RETRY_REQUIRED',
    });
  });

  it('creates only the next completed level when the Store has reached it', async () => {
    await addCompletedJob(1);
    await test.db.execute(
      "UPDATE stores SET points = 300, level = 1 WHERE store_id = 'store-mine'",
    );

    const response = await create({ requestId: 'manual-level-two' });
    await expectStatus(response, 201);
    expect(await response.json()).toMatchObject({
      data: {
        kind: 'level_upgrade',
        targetLevel: 2,
        templateName: 'Lv.2 店舗増築',
        status: 'waiting',
      },
    });
    expect(await jobs()).toMatchObject([
      { target_level: 1, status: 'completed' },
      {
        job_kind: 'level_upgrade',
        target_level: 2,
        template_id: 'minetenant:store/lv2_upgrade',
        status: 'pending',
      },
    ]);
  });

  it('does not create a new job before level or product-history prerequisites', async () => {
    await addCompletedJob(1);
    await test.db.execute(
      "UPDATE stores SET points = 99 WHERE store_id = 'store-mine'",
    );
    const level = await create({ requestId: 'not-ready' });
    await expectStatus(level, 409);
    expect(await level.json()).toMatchObject({ code: 'STORE_LEVEL_NOT_READY' });

    await test.db.execute('DELETE FROM purchase_transactions');
    await test.db.execute('DELETE FROM products');
    await test.db.execute('DELETE FROM minecraft_build_jobs');
    await test.db.execute(
      "UPDATE stores SET points = 420 WHERE store_id = 'store-mine'",
    );
    const noHistory = await create({ requestId: 'no-listing-history' });
    await expectStatus(noHistory, 409);
    expect(await noHistory.json()).toMatchObject({
      code: 'BUILD_PREREQUISITE_NOT_COMPLETED',
    });
    expect(await jobs()).toHaveLength(0);
  });

  it('does not request a template above Lv2', async () => {
    await addCompletedJob(1);
    await addCompletedJob(2);
    await test.db.execute(
      "UPDATE stores SET points = 600 WHERE store_id = 'store-mine'",
    );

    const response = await create({ requestId: 'no-level-three-template' });
    await expectStatus(response, 409);
    expect(await response.json()).toMatchObject({
      code: 'BUILD_TEMPLATE_NOT_AVAILABLE',
    });
    expect(await jobs()).toHaveLength(2);
  });

  it('serializes simultaneous same-request and different-request operations', async () => {
    const same = await Promise.all(
      Array.from({ length: 8 }, () => create({ requestId: 'same-build' })),
    );
    expect(same.map(({ status }) => status).sort()).toEqual([
      200, 200, 200, 200, 200, 200, 200, 201,
    ]);
    expect(
      new Set(
        await Promise.all(same.map(async (r) => (await r.json()).data.id)),
      ).size,
    ).toBe(1);
    expect(await jobs()).toHaveLength(1);

    await test.reset();
    seller = createClient(test.app);
    await expectStatus(await seller.login('seller'), 200);
    const different = await Promise.all(
      Array.from({ length: 8 }, (_, index) =>
        create({ requestId: `different-build-${index}` }),
      ),
    );
    expect(different.map(({ status }) => status).sort()).toEqual([
      201, 409, 409, 409, 409, 409, 409, 409,
    ]);
    expect(await jobs()).toHaveLength(1);
  });

  it('rolls back the requested job when the insert fails', async () => {
    await test.db.execute(`
      CREATE TRIGGER hono_test_fail_manual_build BEFORE INSERT ON minecraft_build_jobs
      FOR EACH ROW BEGIN
        SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'Intentional manual build failure';
      END
    `);
    try {
      await expectStatus(
        await create({ requestId: 'failed-build-insert' }),
        500,
      );
      expect(await jobs()).toHaveLength(0);
    } finally {
      await test.db.execute('DROP TRIGGER hono_test_fail_manual_build');
    }
    await expectStatus(await create({ requestId: 'failed-build-insert' }), 201);
    expect(await jobs()).toHaveLength(1);
  });
});
