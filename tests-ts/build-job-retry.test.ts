import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  createClient,
  createTestApp,
  expectStatus,
  type TestApp,
  type TestClient,
} from './helpers.js';

describe('owner-requested build-job retry', () => {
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
    try {
      await test?.reset();
    } finally {
      await test?.close();
    }
  });

  async function insertJob(
    status: 'pending' | 'leased' | 'completed' | 'failed',
    storeId = 'store-mine',
  ) {
    const jobId = randomUUID();
    const leased = status !== 'pending';
    const failureCode = status === 'failed' ? 'WORLD_APPLY_FAILED' : null;
    const completedAt = status === 'completed';
    const failedAt = status === 'failed';
    await test.db.execute(
      `INSERT INTO minecraft_build_jobs
        (build_job_id, store_id, job_kind, target_level, template_id,
         trigger_kind, trigger_request_id, status, lease_token_hash,
         lease_expires_at, attempt_count, failure_code, completed_at, failed_at)
       VALUES (?, ?, 'initial_build', 1, 'minetenant:store/lv1',
         'manual_request', ?, ?, ?,
         ${leased ? 'DATE_ADD(UTC_TIMESTAMP(6), INTERVAL 1 MINUTE)' : 'NULL'},
         ?, ?, ${completedAt ? 'UTC_TIMESTAMP(6)' : 'NULL'},
         ${failedAt ? 'UTC_TIMESTAMP(6)' : 'NULL'})`,
      [
        jobId,
        storeId,
        `retry-${jobId}`,
        status,
        leased ? Buffer.alloc(32, 3) : null,
        failedAt ? 5 : leased ? 1 : 0,
        failureCode,
      ],
    );
    return jobId;
  }

  function retry(jobId: string, client = seller) {
    return client.request(`/api/v1/build-jobs/${jobId}/retry`, {
      method: 'POST',
    });
  }

  it('returns a failed job to pending under the same ID and increments retryCount once', async () => {
    const jobId = await insertJob('failed');

    const response = await retry(jobId);
    await expectStatus(response, 200);
    const firstBody = await response.json();
    expect(firstBody).toMatchObject({
      data: {
        id: jobId,
        status: 'waiting',
        failureCode: null,
        targetLevel: 1,
      },
    });

    const replay = await retry(jobId);
    await expectStatus(replay, 200);
    expect(await replay.json()).toEqual(firstBody);

    const [stored] = await test.db.query<{
      build_job_id: string;
      status: string;
      lease_token_hash: Buffer | null;
      lease_expires_at: Date | string | null;
      attempt_count: number;
      retry_count: number;
      failure_code: string | null;
      completed_at: Date | string | null;
      failed_at: Date | string | null;
    }>(
      `SELECT build_job_id, status, lease_token_hash, lease_expires_at,
              attempt_count, retry_count, failure_code, completed_at, failed_at
         FROM minecraft_build_jobs WHERE build_job_id = ?`,
      [jobId],
    );
    expect(stored).toMatchObject({
      build_job_id: jobId,
      status: 'pending',
      lease_token_hash: null,
      lease_expires_at: null,
      attempt_count: 0,
      retry_count: 1,
      failure_code: null,
      completed_at: null,
      failed_at: null,
    });
  });

  it('serializes simultaneous retries and increments retryCount only once', async () => {
    const jobId = await insertJob('failed');
    const requests = await Promise.all([retry(jobId), retry(jobId)]);
    for (const response of requests) await expectStatus(response, 200);
    const bodies = await Promise.all(
      requests.map((response) => response.json()),
    );
    expect(bodies[0]).toEqual(bodies[1]);
    expect(bodies[0].data).toMatchObject({ id: jobId, status: 'waiting' });

    const [stored] = await test.db.query<{
      status: string;
      retry_count: number;
      attempt_count: number;
    }>(
      'SELECT status, retry_count, attempt_count FROM minecraft_build_jobs WHERE build_job_id = ?',
      [jobId],
    );
    expect(stored).toEqual({
      status: 'pending',
      retry_count: 1,
      attempt_count: 0,
    });
  });

  it('requires login and CSRF and forbids retrying another Store job', async () => {
    const jobId = await insertJob('failed');
    const guest = createClient(test.app);
    await expectStatus(await guest.request('/api/v1/auth/csrf-cookie'), 204);
    await expectStatus(await retry(jobId, guest), 401);

    const csrfFailure = await seller.request(
      `/api/v1/build-jobs/${jobId}/retry`,
      { method: 'POST', headers: { 'X-XSRF-TOKEN': 'invalid' } },
    );
    await expectStatus(csrfFailure, 419);

    const buyer = createClient(test.app);
    await expectStatus(await buyer.login('demo'), 200);
    const forbidden = await retry(jobId, buyer);
    await expectStatus(forbidden, 403);
    expect(await forbidden.json()).toMatchObject({
      code: 'BUILD_JOB_FORBIDDEN',
    });

    const [stored] = await test.db.query<{
      status: string;
      retry_count: number;
      failure_code: string | null;
    }>(
      'SELECT status, retry_count, failure_code FROM minecraft_build_jobs WHERE build_job_id = ?',
      [jobId],
    );
    expect(stored).toEqual({
      status: 'failed',
      retry_count: 0,
      failure_code: 'WORLD_APPLY_FAILED',
    });
  });

  it('returns 404 for invalid or missing jobs and 409 for leased or completed jobs', async () => {
    await expectStatus(await retry('not-a-uuid'), 404);
    const missing = await retry(randomUUID());
    await expectStatus(missing, 404);
    expect(await missing.json()).toMatchObject({ code: 'BUILD_JOB_NOT_FOUND' });

    const leased = await insertJob('leased');
    const leasedConflict = await retry(leased);
    await expectStatus(leasedConflict, 409);
    expect(await leasedConflict.json()).toMatchObject({
      code: 'BUILD_JOB_STATE_CONFLICT',
    });

    const buyer = createClient(test.app);
    await expectStatus(await buyer.login('demo'), 200);
    const completed = await insertJob('completed', 'store-yamada');
    const completedConflict = await retry(completed, buyer);
    await expectStatus(completedConflict, 409);
    expect(await completedConflict.json()).toMatchObject({
      code: 'BUILD_JOB_STATE_CONFLICT',
    });
  });

  it('replays pending state without updating timestamps or retry count', async () => {
    const jobId = await insertJob('pending');
    const first = await retry(jobId);
    await expectStatus(first, 200);
    const firstBody = await first.json();
    const replay = await retry(jobId);
    await expectStatus(replay, 200);
    expect(await replay.json()).toEqual(firstBody);

    const [stored] = await test.db.query<{
      status: string;
      attempt_count: number;
      retry_count: number;
    }>(
      'SELECT status, attempt_count, retry_count FROM minecraft_build_jobs WHERE build_job_id = ?',
      [jobId],
    );
    expect(stored).toEqual({
      status: 'pending',
      attempt_count: 0,
      retry_count: 0,
    });
  });

  it('rejects request bodies and exposes only the exact Web retry path in public mode', async () => {
    const jobId = await insertJob('failed');
    const withBody = await seller.request(`/api/v1/build-jobs/${jobId}/retry`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{}',
    });
    await expectStatus(withBody, 422);

    const originToken = 'o'.repeat(32);
    const publicTest = await createTestApp({
      publicTunnel: true,
      originToken,
    });
    try {
      const headers = { 'X-MineTenant-Origin-Token': originToken };
      const validPath = await publicTest.app.request(
        `http://localhost/api/v1/build-jobs/${jobId}/retry`,
        { method: 'POST', headers },
      );
      await expectStatus(validPath, 419);

      const invalidUuid = await publicTest.app.request(
        'http://localhost/api/v1/build-jobs/A0000000-0000-4000-8000-000000000001/retry',
        { method: 'POST', headers },
      );
      await expectStatus(invalidUuid, 404);

      const fabricPath = await publicTest.app.request(
        `http://localhost/api/v1/minecraft/build-jobs/${jobId}/ack`,
        { method: 'POST', headers },
      );
      await expectStatus(fabricPath, 404);
    } finally {
      await publicTest.close();
    }
  });
});
