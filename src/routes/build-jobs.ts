import { Hono, type MiddlewareHandler } from 'hono';
import type { Database } from '../db.js';
import { HttpError } from '../domain/errors.js';
import { parseJsonBody, Validator } from '../domain/validation.js';
import type { AppEnv } from '../types.js';
import {
  claimBuildJob,
  getBuildJobOverview,
  requestBuildJob,
  retryBuildJob,
  serializeBuildJobView,
} from '../services/build-jobs.js';

const requestIdPattern = /^[A-Za-z0-9._:-]{1,100}$/;
const buildJobIdPattern =
  /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

export function createBuildJobRoutes(
  db: Database,
  requireAuth: MiddlewareHandler<AppEnv>,
) {
  const routes = new Hono<AppEnv>();

  routes.post('/build-jobs/:jobId/retry', requireAuth, async (c) => {
    const jobId = c.req.param('jobId');
    if (!buildJobIdPattern.test(jobId))
      throw new HttpError(404, '建築jobが見つかりません。', {
        code: 'BUILD_JOB_NOT_FOUND',
      });
    if ((await c.req.text()) !== '')
      throw new HttpError(422, 'This endpoint does not accept a request body.');

    const job = await retryBuildJob(db, c.get('user')!.user_id, jobId);
    return c.json({ data: serializeBuildJobView(job) });
  });

  routes.get('/build-jobs/latest', requireAuth, async (c) => {
    const data = await getBuildJobOverview(db, c.get('user')!.user_id);
    return c.json({ data });
  });

  routes.post('/build-jobs', requireAuth, async (c) => {
    const data = await parseJsonBody(c.req.raw);
    const validator = new Validator(data);
    for (const field of Object.keys(data)) {
      if (field !== 'requestId')
        validator.add(field, 'この項目は指定できません。');
    }
    const requestId = validator.string('requestId', {
      required: true,
      max: 100,
      messages: {
        required: '建築リクエストIDを指定してください。',
        max: '建築リクエストIDは100文字以内で指定してください。',
      },
    });
    if (requestId !== undefined && !requestIdPattern.test(requestId))
      validator.add(
        'requestId',
        '建築リクエストIDは英数字と._:-のみで指定してください。',
      );
    validator.throwIfInvalid();

    const result = await requestBuildJob(
      db,
      c.get('user')!.user_id,
      requestId!,
    );
    return c.json(
      { data: serializeBuildJobView(result.job) },
      result.created ? 201 : 200,
    );
  });

  routes.post('/minecraft/build-jobs/claim', async (c) => {
    if ((await c.req.text()) !== '')
      throw new HttpError(422, 'This endpoint does not accept a request body.');
    return c.json({ data: await claimBuildJob(db) });
  });

  return routes;
}
