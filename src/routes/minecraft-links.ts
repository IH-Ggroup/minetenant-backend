import { Hono, type MiddlewareHandler } from 'hono';
import { HttpError } from '../domain/errors.js';
import { parseJsonBody, Validator } from '../domain/validation.js';
import {
  consumeMinecraftLinkCode,
  normalizeMinecraftLinkCode,
} from '../services/minecraft-link-consume.js';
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

  routes.post('/minecraft/links/consume', async (c) => {
    const data = await parseJsonBody(c.req.raw);
    const validator = new Validator(data);
    for (const field of Object.keys(data)) {
      if (field !== 'code' && field !== 'minecraftUuid')
        validator.add(field, 'この項目は指定できません。');
    }
    const code = validator.string('code', {
      required: true,
      max: 14,
      messages: {
        required: '連携コードを入力してください。',
        max: '連携コードの形式が正しくありません。',
      },
    });
    if (code !== undefined && !normalizeMinecraftLinkCode(code))
      validator.add('code', '連携コードの形式が正しくありません。');
    const minecraftUuid = validator.string('minecraftUuid', {
      required: true,
      max: 36,
      messages: {
        required: 'Minecraft UUIDを指定してください。',
        max: 'Minecraft UUIDの形式が正しくありません。',
      },
    });
    if (
      minecraftUuid !== undefined &&
      !/^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(minecraftUuid)
    )
      validator.add(
        'minecraftUuid',
        'Minecraft UUIDの形式が正しくありません。',
      );
    validator.throwIfInvalid();

    await consumeMinecraftLinkCode(db, {
      code: code!,
      minecraftUuid: minecraftUuid!,
    });
    return c.json({ data: { status: 'linked' as const } }, 201);
  });

  return routes;
}
