import {
  createHash,
  randomBytes,
  randomUUID,
  timingSafeEqual,
} from 'node:crypto';
import type { Database, SqlExecutor } from '../db.js';
import { HttpError, userStoreNotReady } from '../domain/errors.js';
import { serializeTimestamp } from '../domain/serializers.js';
import type {
  BuildJobFailureCode,
  BuildJobRow,
  StoreRow,
} from '../domain/types.js';
import { levelForPoints } from './store-growth.js';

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

export interface BuildJobView {
  id: string;
  kind: BuildJobRow['job_kind'];
  targetLevel: number;
  templateName: string;
  status: 'waiting' | 'processing' | 'completed' | 'failed';
  failureCode: BuildJobRow['failure_code'];
  createdAt: string;
  updatedAt: string;
}

function requiredTimestamp(value: BuildJobRow['created_at']): string {
  const timestamp = serializeTimestamp(value);
  if (!timestamp) throw new Error('Build job timestamp is missing.');
  return timestamp;
}

export function serializeBuildJobView(job: BuildJobRow): BuildJobView {
  const templateNames = {
    'minetenant:store/lv1': 'Lv.1 店舗建築',
    'minetenant:store/lv2_upgrade': 'Lv.2 店舗増築',
  } as const;
  const status = {
    pending: 'waiting',
    leased: 'processing',
    completed: 'completed',
    failed: 'failed',
  } as const;
  return {
    id: job.build_job_id,
    kind: job.job_kind,
    targetLevel: Number(job.target_level),
    templateName: templateNames[job.template_id],
    status: status[job.status],
    failureCode: job.failure_code,
    createdAt: requiredTimestamp(job.created_at),
    updatedAt: requiredTimestamp(job.updated_at),
  };
}

function buildConflict(code: string, message: string): never {
  throw new HttpError(409, message, { code });
}

async function completedBuildLevel(
  db: SqlExecutor,
  storeId: string,
): Promise<number> {
  const rows = await db.query<{ target_level: number }>(
    `SELECT target_level FROM minecraft_build_jobs
      WHERE store_id = ? AND status = 'completed'
      ORDER BY target_level`,
    [storeId],
  );
  const completed = new Set(
    rows.map(({ target_level }) => Number(target_level)),
  );
  let level = 0;
  while (completed.has(level + 1)) level += 1;
  return level;
}

export async function requestBuildJob(
  db: Database,
  userId: string,
  requestId: string,
): Promise<{ job: BuildJobRow; created: boolean }> {
  return db.transaction(async (tx) => {
    const [store] = await tx.query<StoreRow>(
      'SELECT * FROM stores WHERE user_id = ? FOR UPDATE',
      [userId],
    );
    if (!store) userStoreNotReady();

    const [replay] = await tx.query<BuildJobRow>(
      `SELECT * FROM minecraft_build_jobs
        WHERE store_id = ? AND trigger_kind = 'manual_request'
          AND trigger_request_id = ?
        LIMIT 1 FOR UPDATE`,
      [store.store_id, requestId],
    );
    if (replay) return { job: replay, created: false };

    const jobs = await tx.query<BuildJobRow>(
      `SELECT * FROM minecraft_build_jobs
        WHERE store_id = ? AND status IN ('pending', 'leased', 'failed')
        ORDER BY CASE WHEN status IN ('pending', 'leased') THEN 0 ELSE 1 END,
                 created_at DESC, build_job_id DESC
        LIMIT 1 FOR UPDATE`,
      [store.store_id],
    );
    const outstanding = jobs[0];
    if (outstanding?.status === 'pending' || outstanding?.status === 'leased')
      buildConflict(
        'BUILD_JOB_ALREADY_ACTIVE',
        'A build job is already active.',
      );
    if (outstanding?.status === 'failed')
      buildConflict(
        'BUILD_JOB_RETRY_REQUIRED',
        'Retry the failed build job before requesting another build.',
      );

    const builtLevel = await completedBuildLevel(tx, store.store_id);
    const targetLevel = builtLevel + 1;
    const storeLevel = levelForPoints(Number(store.points));
    if (targetLevel > storeLevel)
      buildConflict(
        'STORE_LEVEL_NOT_READY',
        'The Store has not reached the next build level.',
      );
    if (targetLevel > 2)
      buildConflict(
        'BUILD_TEMPLATE_NOT_AVAILABLE',
        'No approved template is available for the next level.',
      );
    if (targetLevel > 1 && builtLevel < targetLevel - 1)
      buildConflict(
        'BUILD_PREREQUISITE_NOT_COMPLETED',
        'The previous build level is not completed.',
      );
    if (targetLevel === 1) {
      const [history] = await tx.query<{ product_id: string }>(
        'SELECT product_id FROM products WHERE store_id = ? LIMIT 1',
        [store.store_id],
      );
      if (!history)
        buildConflict(
          'BUILD_PREREQUISITE_NOT_COMPLETED',
          'The Store has no product listing history.',
        );
    }

    const buildJobId = randomUUID();
    const templateId =
      targetLevel === 1
        ? INITIAL_BUILD_TEMPLATE_ID
        : 'minetenant:store/lv2_upgrade';
    await tx.execute(
      `INSERT INTO minecraft_build_jobs
        (build_job_id, store_id, job_kind, target_level, template_id,
         trigger_kind, trigger_request_id, status)
       VALUES (?, ?, ?, ?, ?, 'manual_request', ?, 'pending')`,
      [
        buildJobId,
        store.store_id,
        targetLevel === 1 ? 'initial_build' : 'level_upgrade',
        targetLevel,
        templateId,
        requestId,
      ],
    );
    const [job] = await tx.query<BuildJobRow>(
      'SELECT * FROM minecraft_build_jobs WHERE build_job_id = ?',
      [buildJobId],
    );
    if (!job) throw new Error('Created build job was not found.');
    return { job, created: true };
  });
}

export interface ClaimedBuildJob {
  jobId: string;
  storeId: string;
  kind: BuildJobRow['job_kind'];
  targetLevel: number;
  templateId: BuildJobRow['template_id'];
  leaseToken: string;
  leaseExpiresAt: string;
}

export type BuildJobAckFailureCode = Exclude<
  BuildJobFailureCode,
  'LEASE_RETRY_EXHAUSTED'
>;

export interface BuildJobAckResult {
  jobId: string;
  status: 'completed' | 'failed';
  failureCode: BuildJobAckFailureCode | null;
  updatedAt: string;
}

function buildJobAckConflict(
  code:
    | 'BUILD_JOB_LEASE_EXPIRED'
    | 'BUILD_JOB_LEASE_CONFLICT'
    | 'BUILD_JOB_STATE_CONFLICT',
  message: string,
): never {
  throw new HttpError(409, message, { code });
}

function buildJobNotFound(): never {
  throw new HttpError(404, '建築jobが見つかりません。', {
    code: 'BUILD_JOB_NOT_FOUND',
  });
}

function matchesLeaseToken(
  storedHash: Buffer | null,
  providedHash: Buffer,
): boolean {
  return (
    storedHash instanceof Buffer &&
    storedHash.length === providedHash.length &&
    timingSafeEqual(storedHash, providedHash)
  );
}

export async function acknowledgeBuildJob(
  db: Database,
  jobId: string,
  leaseToken: string,
  result: 'completed' | 'failed',
  failureCode: BuildJobAckFailureCode | null,
): Promise<BuildJobAckResult> {
  const leaseTokenHash = createHash('sha256')
    .update(leaseToken, 'utf8')
    .digest();

  return db.transaction(async (tx) => {
    const [job] = await tx.query<BuildJobRow>(
      'SELECT * FROM minecraft_build_jobs WHERE build_job_id = ? FOR UPDATE',
      [jobId],
    );
    if (!job) buildJobNotFound();

    if (!matchesLeaseToken(job.lease_token_hash, leaseTokenHash))
      buildJobAckConflict(
        'BUILD_JOB_LEASE_CONFLICT',
        'The lease token does not match the current build job lease.',
      );

    const sameTerminalResult =
      job.status === result && job.failure_code === failureCode;
    if (job.status === 'completed' || job.status === 'failed') {
      if (sameTerminalResult)
        return {
          jobId: job.build_job_id,
          status: job.status,
          failureCode: job.failure_code as BuildJobAckFailureCode | null,
          updatedAt: requiredTimestamp(job.updated_at),
        };
      buildJobAckConflict(
        'BUILD_JOB_STATE_CONFLICT',
        'A terminal build job result cannot be changed.',
      );
    }

    if (job.status !== 'leased')
      buildJobAckConflict(
        'BUILD_JOB_STATE_CONFLICT',
        'Only a leased build job can be acknowledged.',
      );

    const [expiry] = await tx.query<{ expired: number }>(
      `SELECT lease_expires_at <= UTC_TIMESTAMP(6) AS expired
         FROM minecraft_build_jobs WHERE build_job_id = ?`,
      [jobId],
    );
    if (!expiry || Number(expiry.expired) === 1)
      buildJobAckConflict(
        'BUILD_JOB_LEASE_EXPIRED',
        'The build job lease has expired.',
      );

    const updated = await tx.execute(
      `UPDATE minecraft_build_jobs
          SET status = ?, failure_code = ?,
              completed_at = IF(? = 'completed', UTC_TIMESTAMP(6), NULL),
              failed_at = IF(? = 'failed', UTC_TIMESTAMP(6), NULL)
        WHERE build_job_id = ? AND status = 'leased'
          AND lease_token_hash = ?
          AND lease_expires_at > UTC_TIMESTAMP(6)`,
      [result, failureCode, result, result, jobId, leaseTokenHash],
    );
    if (updated.affectedRows !== 1)
      buildJobAckConflict(
        'BUILD_JOB_LEASE_EXPIRED',
        'The build job lease has expired.',
      );

    const [acknowledged] = await tx.query<BuildJobRow>(
      'SELECT * FROM minecraft_build_jobs WHERE build_job_id = ?',
      [jobId],
    );
    if (!acknowledged) throw new Error('Acknowledged build job was not found.');

    return {
      jobId: acknowledged.build_job_id,
      status: acknowledged.status as 'completed' | 'failed',
      failureCode: acknowledged.failure_code as BuildJobAckFailureCode | null,
      updatedAt: requiredTimestamp(acknowledged.updated_at),
    };
  });
}

export async function claimBuildJob(
  db: Database,
): Promise<ClaimedBuildJob | null> {
  return db.transaction(async (tx) => {
    await tx.execute(
      `UPDATE minecraft_build_jobs
          SET status = 'failed', failure_code = 'LEASE_RETRY_EXHAUSTED',
              failed_at = UTC_TIMESTAMP(6)
        WHERE status = 'leased' AND attempt_count >= 5
          AND lease_expires_at <= UTC_TIMESTAMP(6)`,
    );

    const [job] = await tx.query<BuildJobRow>(
      `SELECT job.* FROM minecraft_build_jobs AS job
        WHERE (job.status = 'pending' OR
              (job.status = 'leased'
               AND job.lease_expires_at <= UTC_TIMESTAMP(6)
               AND job.attempt_count < 5))
          AND (job.target_level = 1 OR EXISTS (
                SELECT 1 FROM minecraft_build_jobs AS previous
                 WHERE previous.store_id = job.store_id
                   AND previous.target_level = job.target_level - 1
                   AND previous.status = 'completed'
              ))
        ORDER BY job.created_at, job.build_job_id
        LIMIT 1 FOR UPDATE SKIP LOCKED`,
    );
    if (!job) return null;

    const leaseToken = `bjl_${randomBytes(32).toString('base64url')}`;
    const leaseTokenHash = createHash('sha256')
      .update(leaseToken, 'utf8')
      .digest();
    const updated = await tx.execute(
      `UPDATE minecraft_build_jobs
          SET status = 'leased', lease_token_hash = ?,
              lease_expires_at = DATE_ADD(UTC_TIMESTAMP(6), INTERVAL 60 SECOND),
              attempt_count = attempt_count + 1,
              failure_code = NULL, completed_at = NULL, failed_at = NULL
        WHERE build_job_id = ? AND
              (status = 'pending' OR
               (status = 'leased' AND lease_expires_at <= UTC_TIMESTAMP(6)
                AND attempt_count < 5))`,
      [leaseTokenHash, job.build_job_id],
    );
    if (updated.affectedRows !== 1)
      throw new Error('Build job lease did not update exactly one row.');

    const [leased] = await tx.query<BuildJobRow>(
      'SELECT * FROM minecraft_build_jobs WHERE build_job_id = ?',
      [job.build_job_id],
    );
    if (!leased?.lease_expires_at)
      throw new Error('Claimed build job lease expiry is missing.');
    return {
      jobId: leased.build_job_id,
      storeId: leased.store_id,
      kind: leased.job_kind,
      targetLevel: Number(leased.target_level),
      templateId: leased.template_id,
      leaseToken,
      leaseExpiresAt: requiredTimestamp(leased.lease_expires_at),
    };
  });
}
