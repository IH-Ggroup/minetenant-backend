import { createHash, randomUUID } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  createClient,
  createTestApp,
  expectStatus,
  type TestApp,
  type TestClient,
} from './helpers.js';

describe('Fabric build-job claim', () => {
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

  async function insertJob(
    storeId: string,
    level: 1 | 2,
    status: 'pending' | 'leased' | 'completed' = 'pending',
    attemptCount = 0,
    expires: 'past' | 'future' = 'future',
  ) {
    const jobId = randomUUID();
    const initial = level === 1;
    const leaseValues =
      status === 'pending'
        ? [null, null, null]
        : [
            Buffer.alloc(32, level),
            expires === 'past'
              ? 'DATE_SUB(UTC_TIMESTAMP(6), INTERVAL 1 SECOND)'
              : 'DATE_ADD(UTC_TIMESTAMP(6), INTERVAL 1 MINUTE)',
            status === 'completed' ? 'UTC_TIMESTAMP(6)' : null,
          ];
    const [leaseHash, expirySql, completedAt] = leaseValues;
    const expiryExpression = typeof expirySql === 'string' ? expirySql : 'NULL';
    await test.db.execute(
      `INSERT INTO minecraft_build_jobs
        (build_job_id, store_id, job_kind, target_level, template_id,
         trigger_kind, trigger_request_id, status, lease_token_hash,
         lease_expires_at, attempt_count, completed_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ${expiryExpression}, ?, ${completedAt ? 'UTC_TIMESTAMP(6)' : 'NULL'})`,
      [
        jobId,
        storeId,
        initial ? 'initial_build' : 'level_upgrade',
        level,
        initial ? 'minetenant:store/lv1' : 'minetenant:store/lv2_upgrade',
        initial ? 'initial_listing' : 'manual_request',
        `claim-${jobId}`,
        status,
        leaseHash,
        attemptCount,
      ],
    );
    return jobId;
  }

  async function claim(client = server, body?: string) {
    return client.request('/api/v1/minecraft/build-jobs/claim', {
      method: 'POST',
      ...(body === undefined
        ? {}
        : {
            headers: { 'Content-Type': 'application/json' },
            body,
          }),
    });
  }

  it('returns data null when there is no executable job', async () => {
    await expectStatus(await claim(), 200);
    expect(await (await claim()).json()).toEqual({ data: null });
  });

  it('leases one approved job and stores only the token hash', async () => {
    const jobId = await insertJob('store-mine', 1);

    const response = await claim();
    await expectStatus(response, 200);
    const { data } = await response.json();
    expect(data).toMatchObject({
      jobId,
      storeId: 'store-mine',
      kind: 'initial_build',
      targetLevel: 1,
      templateId: 'minetenant:store/lv1',
      leaseToken: expect.stringMatching(/^bjl_[A-Za-z0-9_-]{43}$/),
      leaseExpiresAt: expect.any(String),
    });
    expect(Object.keys(data).sort()).toEqual(
      [
        'jobId',
        'storeId',
        'kind',
        'targetLevel',
        'templateId',
        'leaseToken',
        'leaseExpiresAt',
      ].sort(),
    );
    expect(new Date(data.leaseExpiresAt).getTime()).toBeGreaterThan(Date.now());

    const [stored] = await test.db.query<{
      lease_token_hash: Buffer;
      attempt_count: number;
      status: string;
    }>(
      'SELECT lease_token_hash, attempt_count, status FROM minecraft_build_jobs WHERE build_job_id = ?',
      [jobId],
    );
    expect(stored).toMatchObject({ attempt_count: 1, status: 'leased' });
    expect(
      stored?.lease_token_hash.equals(
        createHash('sha256').update(data.leaseToken, 'utf8').digest(),
      ),
    ).toBe(true);
  });

  it('does not lease a level before its previous build is completed', async () => {
    const first = await insertJob('store-mine', 1);
    const second = await insertJob('store-mine', 2);

    const firstClaim = await claim();
    await expectStatus(firstClaim, 200);
    expect((await firstClaim.json()).data.jobId).toBe(first);
    expect((await (await claim()).json()).data).toBeNull();

    await test.db.execute(
      `UPDATE minecraft_build_jobs
          SET status = 'completed', completed_at = UTC_TIMESTAMP(6)
        WHERE build_job_id = ?`,
      [first],
    );
    const secondClaim = await claim();
    await expectStatus(secondClaim, 200);
    expect((await secondClaim.json()).data.jobId).toBe(second);
  });

  it('releases an expired lease with a new token and increments the attempt', async () => {
    const jobId = await insertJob('store-mine', 1, 'leased', 2, 'past');

    const response = await claim();
    await expectStatus(response, 200);
    const { data } = await response.json();
    expect(data.jobId).toBe(jobId);
    expect(data.leaseToken).toMatch(/^bjl_[A-Za-z0-9_-]{43}$/);
    const [stored] = await test.db.query<{
      attempt_count: number;
      status: string;
      lease_expires_at_is_future: number;
    }>(
      `SELECT attempt_count, status,
              lease_expires_at > UTC_TIMESTAMP(6) AS lease_expires_at_is_future
         FROM minecraft_build_jobs WHERE build_job_id = ?`,
      [jobId],
    );
    expect(stored?.attempt_count).toBe(3);
    expect(stored?.status).toBe('leased');
    expect(stored?.lease_expires_at_is_future).toBe(1);
  });

  it('fails an expired fifth lease and claims the next eligible Store job', async () => {
    const exhausted = await insertJob('store-mine', 1, 'leased', 5, 'past');
    const next = await insertJob('store-yamada', 1);

    const response = await claim();
    await expectStatus(response, 200);
    expect((await response.json()).data.jobId).toBe(next);
    const [failed] = await test.db.query<{
      status: string;
      failure_code: string | null;
    }>(
      'SELECT status, failure_code FROM minecraft_build_jobs WHERE build_job_id = ?',
      [exhausted],
    );
    expect(failed).toEqual({
      status: 'failed',
      failure_code: 'LEASE_RETRY_EXHAUSTED',
    });
  });

  it('allows the fifth lease attempt but never issues a sixth attempt', async () => {
    const jobId = await insertJob('store-mine', 1, 'leased', 4, 'past');

    const fifthLease = await claim();
    await expectStatus(fifthLease, 200);
    expect((await fifthLease.json()).data.jobId).toBe(jobId);
    const [leased] = await test.db.query<{
      attempt_count: number;
      status: string;
    }>(
      'SELECT attempt_count, status FROM minecraft_build_jobs WHERE build_job_id = ?',
      [jobId],
    );
    expect(leased).toEqual({ attempt_count: 5, status: 'leased' });

    await test.db.execute(
      `UPDATE minecraft_build_jobs
          SET lease_expires_at = DATE_SUB(UTC_TIMESTAMP(6), INTERVAL 1 SECOND)
        WHERE build_job_id = ?`,
      [jobId],
    );
    expect((await (await claim()).json()).data).toBeNull();
    const [failed] = await test.db.query<{
      attempt_count: number;
      status: string;
      failure_code: string | null;
    }>(
      'SELECT attempt_count, status, failure_code FROM minecraft_build_jobs WHERE build_job_id = ?',
      [jobId],
    );
    expect(failed).toEqual({
      attempt_count: 5,
      status: 'failed',
      failure_code: 'LEASE_RETRY_EXHAUSTED',
    });
  });

  it('serializes two pollers so only one can lease a job', async () => {
    const jobId = await insertJob('store-mine', 1);
    const pollers = [createClient(test.app), createClient(test.app)];
    const responses = await Promise.all(pollers.map((poller) => claim(poller)));
    for (const response of responses) await expectStatus(response, 200);
    const payloads = await Promise.all(
      responses.map((response) => response.json()),
    );
    expect(payloads.filter(({ data }) => data?.jobId === jobId)).toHaveLength(
      1,
    );
    expect(payloads.filter(({ data }) => data === null)).toHaveLength(1);
    const [stored] = await test.db.query<{ attempt_count: number }>(
      'SELECT attempt_count FROM minecraft_build_jobs WHERE build_job_id = ?',
      [jobId],
    );
    expect(stored?.attempt_count).toBe(1);
  });

  it('does not duplicate a concurrent lease and claims remaining work next', async () => {
    const first = await insertJob('store-mine', 1);
    const second = await insertJob('store-yamada', 1);
    const pollers = [createClient(test.app), createClient(test.app)];
    const responses = await Promise.all(pollers.map((poller) => claim(poller)));
    for (const response of responses) await expectStatus(response, 200);
    const payloads = await Promise.all(
      responses.map((response) => response.json()),
    );

    const claimedIds = payloads
      .flatMap(({ data }) => (data === null ? [] : [data.jobId]))
      .sort();
    expect(claimedIds.length).toBeGreaterThanOrEqual(1);
    expect(new Set(claimedIds).size).toBe(claimedIds.length);
    expect([first, second]).toContain(claimedIds[0]);
    if (claimedIds.length === 1) {
      const nextResponse = await claim();
      await expectStatus(nextResponse, 200);
      claimedIds.push((await nextResponse.json()).data.jobId);
      claimedIds.sort();
    }
    expect(claimedIds).toEqual([first, second].sort());
    const rows = await test.db.query<{
      build_job_id: string;
      attempt_count: number;
      status: string;
    }>(
      `SELECT build_job_id, attempt_count, status FROM minecraft_build_jobs
        WHERE build_job_id IN (?, ?) ORDER BY build_job_id`,
      [first, second],
    );
    expect(rows).toMatchObject([
      { attempt_count: 1, status: 'leased' },
      { attempt_count: 1, status: 'leased' },
    ]);
  });

  it('requires Fabric authentication and rejects request bodies', async () => {
    const invalidServer = createClient(test.app, 'x'.repeat(64));
    const unauthorized = await claim(invalidServer);
    await expectStatus(unauthorized, 401);
    expect(await unauthorized.json()).toMatchObject({
      code: 'FABRIC_AUTHENTICATION_FAILED',
    });

    const withBody = await claim(server, '{}');
    await expectStatus(withBody, 422);
    expect(await (await claim()).json()).toEqual({ data: null });
  });
});
