import { createHash, randomUUID } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  createClient,
  createTestApp,
  expectStatus,
  type TestApp,
  type TestClient,
} from './helpers.js';

describe('expired Minecraft build-job lease recovery', () => {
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
    try {
      await test?.reset();
    } finally {
      await test?.close();
    }
  });

  async function insertLeasedJob() {
    const jobId = randomUUID();
    const oldToken = `bjl_${Buffer.alloc(32, 7).toString('base64url')}`;
    const oldTokenHash = createHash('sha256').update(oldToken, 'utf8').digest();
    await test.db.execute(
      `INSERT INTO minecraft_build_jobs
        (build_job_id, store_id, job_kind, target_level, template_id,
         trigger_kind, trigger_request_id, status, lease_token_hash,
         lease_expires_at, attempt_count)
       VALUES (?, 'store-mine', 'initial_build', 1, 'minetenant:store/lv1',
         'initial_listing', ?, 'leased', ?,
         DATE_ADD(UTC_TIMESTAMP(6), INTERVAL 1 MINUTE), 1)`,
      [jobId, `lease-retry-${jobId}`, oldTokenHash],
    );
    return { jobId, oldToken, oldTokenHash };
  }

  function claim() {
    return server.request('/api/v1/minecraft/build-jobs/claim', {
      method: 'POST',
    });
  }

  function acknowledge(jobId: string, leaseToken: string) {
    return server.json(`/api/v1/minecraft/build-jobs/${jobId}/ack`, 'POST', {
      leaseToken,
      result: 'completed',
    });
  }

  it('reclaims the same job after expiry and only the new lease can complete it', async () => {
    const { jobId, oldToken, oldTokenHash } = await insertLeasedJob();

    const beforeExpiry = await claim();
    await expectStatus(beforeExpiry, 200);
    expect(await beforeExpiry.json()).toEqual({ data: null });
    const [unchanged] = await test.db.query<{
      status: string;
      attempt_count: number;
      lease_token_hash: Buffer;
    }>(
      'SELECT status, attempt_count, lease_token_hash FROM minecraft_build_jobs WHERE build_job_id = ?',
      [jobId],
    );
    expect(unchanged).toMatchObject({ status: 'leased', attempt_count: 1 });
    expect(unchanged?.lease_token_hash.equals(oldTokenHash)).toBe(true);

    // Advance the database lease clock deterministically instead of sleeping.
    await test.db.execute(
      `UPDATE minecraft_build_jobs
          SET lease_expires_at = DATE_SUB(UTC_TIMESTAMP(6), INTERVAL 1 SECOND)
        WHERE build_job_id = ?`,
      [jobId],
    );
    const afterExpiry = await claim();
    await expectStatus(afterExpiry, 200);
    const { data: newLease } = await afterExpiry.json();
    expect(newLease).toMatchObject({ jobId, storeId: 'store-mine' });
    expect(newLease.leaseToken).toMatch(/^bjl_[A-Za-z0-9_-]{43}$/);
    expect(newLease.leaseToken).not.toBe(oldToken);

    const [reclaimed] = await test.db.query<{
      status: string;
      attempt_count: number;
      lease_token_hash: Buffer;
    }>(
      'SELECT status, attempt_count, lease_token_hash FROM minecraft_build_jobs WHERE build_job_id = ?',
      [jobId],
    );
    expect(reclaimed).toMatchObject({ status: 'leased', attempt_count: 2 });
    expect(
      reclaimed?.lease_token_hash.equals(
        createHash('sha256').update(newLease.leaseToken, 'utf8').digest(),
      ),
    ).toBe(true);

    const staleAck = await acknowledge(jobId, oldToken);
    await expectStatus(staleAck, 409);
    expect(await staleAck.json()).toMatchObject({
      code: 'BUILD_JOB_LEASE_CONFLICT',
    });

    const currentAck = await acknowledge(jobId, newLease.leaseToken);
    await expectStatus(currentAck, 200);
    expect(await currentAck.json()).toMatchObject({
      data: { jobId, status: 'completed', failureCode: null },
    });

    const noCompletedReclaim = await claim();
    await expectStatus(noCompletedReclaim, 200);
    expect(await noCompletedReclaim.json()).toEqual({ data: null });
    const [completed] = await test.db.query<{
      status: string;
      attempt_count: number;
      completed_at: Date | string | null;
    }>(
      'SELECT status, attempt_count, completed_at FROM minecraft_build_jobs WHERE build_job_id = ?',
      [jobId],
    );
    expect(completed).toMatchObject({ status: 'completed', attempt_count: 2 });
    expect(completed?.completed_at).not.toBeNull();
  });
});
