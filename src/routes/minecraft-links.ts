import { Hono, type MiddlewareHandler } from 'hono';
import { HttpError } from '../domain/errors.js';
import type { Database } from '../db.js';
import { issueMinecraftLinkCode } from '../services/minecraft-links.js';
import { getMinecraftLinkCodeStatus } from '../services/minecraft-link-status.js';
import type { AppEnv } from '../types.js';

export function createMinecraftLinkRoutes(
  db: Database,
  requireAuth: MiddlewareHandler<AppEnv>,
) {
  const routes = new Hono<AppEnv>();

  routes.post('/minecraft-links/codes', requireAuth, async (c) => {
    if ((await c.req.text()).length > 0) {
      throw new HttpError(422, 'このAPIにrequest bodyは指定できません。', {
        errors: { body: ['request bodyは指定できません。'] },
      });
    }
    const issued = await issueMinecraftLinkCode(db, c.get('user')!.user_id);
    return c.json(
      {
        data: {
          codeId: issued.codeId,
          code: issued.code,
          status: 'pending' as const,
          expiresAt: issued.expiresAt,
        },
      },
      201,
    );
  });

  routes.get('/minecraft-links/codes/:codeId', requireAuth, async (c) => {
    const data = await getMinecraftLinkCodeStatus(db, {
      codeId: c.req.param('codeId'),
      userId: c.get('user')!.user_id,
    });
    return c.json({ data });
  });

  return routes;
}
