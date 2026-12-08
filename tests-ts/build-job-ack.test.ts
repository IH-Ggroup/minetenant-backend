import { createHash, randomUUID } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  createClient,
  createTestApp,
  expectStatus,
  type TestApp,
  type TestClient,
} from './helpers.js';

describe('Fabric build-job ACK', () => {
  let test: TestApp;
  let server: TestClient;

  beforeAll(async () => {
    test = await createTestApp();
  });
  beforeEach(async () => {
    await test.reset();
    server = createClient(test.app);
  });
  afterAll(async () => {
    await test?.close();
  });

  async function insertLeasedJob(
    leaseToken: string,
    expires: 'past' | 'future' = 'future',
  ) {
    const jobId = randomUUID();
    const leaseHash = createHash('sha256').update(leaseToken, 'utf8').digest();
    const expirySql =
      expires === 'past'
        ? 'DATE_SUB(UTC_TIMESTAMP(6), INTERVAL 1 SECOND)'
        : 'DATE_ADD(UTC_TIMESTAMP(6), INTERVAL 1 MINUTE)';
    await test.db.execute(
      `INSERT INTO minecraft_build_jobs
        (build_job_id, store_id, job_kind, target_level, template_id,
         trigger_kind, trigger_request_id, status, lease_token_hash,
         lease_expires_at, attempt_count)
       VALUES (?, 'store-mine', 'initial_build', 1, 'minetenant:store/lv1',
         'manual_request', ?, 'leased', ?, ${expirySql}, 1)`,
      [jobId, `ack-${jobId}`, leaseHash],
    );
    return jobId;
  }

  function ack(
    jobId: string,
    payload: unknown,
    client = server,
  ): Promise<Response> {
    return client.json(
      `/api/v1/minecraft/build-jobs/${jobId}/ack`,
      'POST',
      payload,
    );
  }

  async function claim() {
    return server.request('/api/v1/minecraft/build-jobs/claim', {
      method: 'POST',
    });
  }

  it('completes a leased job and treats concurrent identical ACKs as replay', async () => {
    const token = `bjl_${Buffer.alloc(32, 3).toString('base64url')}`;
    const jobId = await insertLeasedJob(token);
    const [first, replay] = await Promise.all([
      ack(jobId, { leaseToken: token, result: 'completed' }),
      ack(jobId, { leaseToken: token, result: 'completed' }),
    ]);
    await expectStatus(first, 200);
    await expectStatus(replay, 200);
    const firstBody = await first.json();
    const replayBody = await replay.json();
    expect(firstBody).toMatchObject({
      data: {
        jobId,
        status: 'completed',
        failureCode: null,
        updatedAt: expect.any(String),
      },
    });
    expect(replayBody).toEqual(firstBody);
    expect(JSON.stringify(firstBody)).not.toContain(token);
    expect(Object.keys(firstBody.data).sort()).toEqual(
      ['jobId', 'status', 'failureCode', 'updatedAt'].sort(),
    );

    const [stored] = await test.db.query<{
      status: string;
      failure_code: string | null;
      attempt_count: number;
      retry_count: number;
      lease_token_hash: Buffer;
      completed_at: Date | string | null;
    }>(
      `SELECT status, failure_code, attempt_count, retry_count,
              lease_token_hash, completed_at
         FROM minecraft_build_jobs WHERE build_job_id = ?`,
      [jobId],
    );
    expect(stored).toMatchObject({
      status: 'completed',
      failure_code: null,
      attempt_count: 1,
      retry_count: 0,
    });
    expect(stored?.completed_at).not.toBeNull();
    expect(
      stored?.lease_token_hash.equals(
        createHash('sha256').update(token, 'utf8').digest(),
      ),
    ).toBe(true);
  });

  it.each([
    'TEMPLATE_NOT_AVAILABLE',
    'PLOT_NOT_REGISTERED',
    'PLOT_NOT_READY',
    'WORLD_APPLY_FAILED',
    'SERVER_STATE_CONFLICT',
  ] as const)(
    'stores allowed failure code %s and replays the same terminal result',
    async (failureCode) => {
      const token = `bjl_${Buffer.alloc(32, 4).toString('base64url')}`;
      const jobId = await insertLeasedJob(token);
      const payload = {
        leaseToken: token,
        result: 'failed',
        failureCode,
      };

      const first = await ack(jobId, payload);
      await expectStatus(first, 200);
      const firstBody = await first.json();
      expect(firstBody).toMatchObject({
        data: {
          jobId,
          status: 'failed',
          failureCode,
        },
      });
      const replay = await ack(jobId, payload);
      await expectStatus(replay, 200);
      expect(await replay.json()).toEqual(firstBody);

      const [stored] = await test.db.query<{
        status: string;
        failure_code: string;
        completed_at: Date | string | null;
        failed_at: Date | string | null;
      }>(
        'SELECT status, failure_code, completed_at, failed_at FROM minecraft_build_jobs WHERE build_job_id = ?',
        [jobId],
      );
      expect(stored).toMatchObject({
        status: 'failed',
        failure_code: failureCode,
        completed_at: null,
      });
      expect(stored?.failed_at).not.toBeNull();
    },
  );

  it('rejects missing jobs, wrong tokens, and terminal result changes without mutation', async () => {
    const token = `bjl_${Buffer.alloc(32, 5).toString('base64url')}`;
    const wrongToken = `bjl_${Buffer.alloc(32, 6).toString('base64url')}`;
    const jobId = await insertLeasedJob(token);

    const missing = await ack(randomUUID(), {
      leaseToken: token,
      result: 'completed',
    });
    await expectStatus(missing, 404);
    expect(await missing.json()).toMatchObject({ code: 'BUILD_JOB_NOT_FOUND' });

    const wrong = await ack(jobId, {
      leaseToken: wrongToken,
      result: 'completed',
    });
    await expectStatus(wrong, 409);
    expect(await wrong.json()).toMatchObject({
      code: 'BUILD_JOB_LEASE_CONFLICT',
    });

    const completed = await ack(jobId, {
      leaseToken: token,
      result: 'completed',
    });
    await expectStatus(completed, 200);
    const changed = await ack(jobId, {
      leaseToken: token,
      result: 'failed',
      failureCode: 'WORLD_APPLY_FAILED',
    });
    await expectStatus(changed, 409);
    expect(await changed.json()).toMatchObject({
      code: 'BUILD_JOB_STATE_CONFLICT',
    });
    const [stored] = await test.db.query<{
      status: string;
      attempt_count: number;
      failure_code: string | null;
    }>(
      'SELECT status, attempt_count, failure_code FROM minecraft_build_jobs WHERE build_job_id = ?',
      [jobId],
    );
    expect(stored).toEqual({
      status: 'completed',
      attempt_count: 1,
      failure_code: null,
    });
  });

  it('rejects an expired lease, then accepts only the token from a new claim', async () => {
    const oldToken = `bjl_${Buffer.alloc(32, 7).toString('base64url')}`;
    const jobId = await insertLeasedJob(oldToken, 'past');

    const expired = await ack(jobId, {
      leaseToken: oldToken,
      result: 'completed',
    });
    await expectStatus(expired, 409);
    expect(await expired.json()).toMatchObject({
      code: 'BUILD_JOB_LEASE_EXPIRED',
    });

    const claimed = await claim();
    await expectStatus(claimed, 200);
    const { data: lease } = await claimed.json();
    expect(lease.jobId).toBe(jobId);
    expect(lease.leaseToken).not.toBe(oldToken);

    const stale = await ack(jobId, {
      leaseToken: oldToken,
      result: 'completed',
    });
    await expectStatus(stale, 409);
    expect(await stale.json()).toMatchObject({
      code: 'BUILD_JOB_LEASE_CONFLICT',
    });

    const current = await ack(jobId, {
      leaseToken: lease.leaseToken,
      result: 'completed',
    });
    await expectStatus(current, 200);
    expect(await current.json()).toMatchObject({
      data: { jobId, status: 'completed' },
    });
  });

  it('validates body, result combinations, failure codes, path IDs, and Fabric auth', async () => {
    const token = `bjl_${Buffer.alloc(32, 8).toString('base64url')}`;
    const jobId = await insertLeasedJob(token);
    const invalidServer = createClient(test.app, 'x'.repeat(64));

    const unauthorized = await ack(
      jobId,
      { leaseToken: token, result: 'completed' },
      invalidServer,
    );
    await expectStatus(unauthorized, 401);

    await expectStatus(
      await ack('not-a-uuid', { leaseToken: token, result: 'completed' }),
      404,
    );
    await expectStatus(await ack(jobId, { leaseToken: token }), 422);
    await expectStatus(
      await ack(jobId, { leaseToken: 'invalid-token', result: 'completed' }),
      422,
    );
    await expectStatus(
      await ack(jobId, {
        leaseToken: token,
        result: 'completed',
        failureCode: 'PLOT_NOT_READY',
      }),
      422,
    );
    await expectStatus(
      await ack(jobId, { leaseToken: token, result: 'failed' }),
      422,
    );
    await expectStatus(
      await ack(jobId, {
        leaseToken: token,
        result: 'failed',
        failureCode: 'LEASE_RETRY_EXHAUSTED',
      }),
      422,
    );
    await expectStatus(
      await ack(jobId, {
        leaseToken: token,
        result: 'completed',
        extra: true,
      }),
      422,
    );

    const wrongContentType = await server.request(
      `/api/v1/minecraft/build-jobs/${jobId}/ack`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'text/plain' },
        body: JSON.stringify({ leaseToken: token, result: 'completed' }),
      },
    );
    await expectStatus(wrongContentType, 415);
    const [stored] = await test.db.query<{ status: string }>(
      'SELECT status FROM minecraft_build_jobs WHERE build_job_id = ?',
      [jobId],
    );
    expect(stored?.status).toBe('leased');
  });

  it('does not expose the ACK path through public tunnel mode', async () => {
    const originToken = 'o'.repeat(32);
    const publicTest = await createTestApp({
      publicTunnel: true,
      originToken,
    });
    try {
      const response = await publicTest.app.request(
        `http://localhost/api/v1/minecraft/build-jobs/${randomUUID()}/ack`,
        {
          method: 'POST',
          headers: { 'X-MineTenant-Origin-Token': originToken },
        },
      );
      await expectStatus(response, 404);
    } finally {
      await publicTest.close();
    }
  });
});
