import type { Database } from '../db.js';
import { minecraftLinkCodeNotFound } from '../domain/errors.js';
import { serializeTimestamp } from '../domain/serializers.js';

const CODE_ID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

interface MinecraftLinkCodeStatusRow {
  code_id: string;
  status: 'pending' | 'linked' | 'expired';
  expires_at: string | Date;
}

export async function getMinecraftLinkCodeStatus(
  db: Database,
  input: { codeId: string; userId: string },
) {
  if (!CODE_ID_PATTERN.test(input.codeId)) minecraftLinkCodeNotFound();

  const [row] = await db.query<MinecraftLinkCodeStatusRow>(
    `SELECT code_id,
            CASE
              WHEN consumed_at IS NOT NULL THEN 'linked'
              WHEN expires_at <= UTC_TIMESTAMP(6) THEN 'expired'
              ELSE 'pending'
            END AS status,
            expires_at
       FROM minecraft_link_codes
      WHERE code_id = ? AND user_id = ?
      LIMIT 1`,
    [input.codeId, input.userId],
  );
  if (!row) minecraftLinkCodeNotFound();
  const expiresAt = serializeTimestamp(row.expires_at);
  if (!expiresAt) throw new Error('Minecraft link code expiry is invalid.');

  return { codeId: row.code_id, status: row.status, expiresAt };
}
