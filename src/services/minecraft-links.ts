import { createHash, randomBytes, randomUUID } from 'node:crypto';
import type { Database, SqlExecutor } from '../db.js';
import { HttpError } from '../domain/errors.js';
import { serializeTimestamp } from '../domain/serializers.js';

const CODE_ALPHABET = '23456789ABCDEFGHJKMNPQRSTUVWXYZ';
const CODE_LENGTH = 12;
const CODE_EXPIRY_MINUTES = 10;
const RANDOM_BYTE_LIMIT =
  Math.floor(256 / CODE_ALPHABET.length) * CODE_ALPHABET.length;

export interface IssuedMinecraftLinkCode {
  codeId: string;
  code: string;
  expiresAt: string;
}

function generateCode(): string {
  let normalized = '';
  while (normalized.length < CODE_LENGTH) {
    for (const byte of randomBytes(32)) {
      if (byte >= RANDOM_BYTE_LIMIT) continue;
      normalized += CODE_ALPHABET[byte % CODE_ALPHABET.length];
      if (normalized.length === CODE_LENGTH) break;
    }
  }
  return `${normalized.slice(0, 4)}-${normalized.slice(4, 8)}-${normalized.slice(8)}`;
}

function hashCode(code: string): Buffer {
  return createHash('sha256')
    .update(code.replaceAll('-', ''), 'ascii')
    .digest();
}

async function issueInTransaction(
  tx: SqlExecutor,
  userId: string,
): Promise<IssuedMinecraftLinkCode> {
  const [user] = await tx.query<{ user_id: string }>(
    'SELECT user_id FROM users WHERE user_id = ? FOR UPDATE',
    [userId],
  );
  if (!user) throw new HttpError(401, 'Unauthenticated.');

  const [link] = await tx.query<{ user_id: string }>(
    'SELECT user_id FROM minecraft_links WHERE user_id = ? LIMIT 1',
    [userId],
  );
  if (link) {
    throw new HttpError(409, 'Minecraftアカウントはすでに連携されています。', {
      code: 'MINECRAFT_ACCOUNT_ALREADY_LINKED',
    });
  }

  // Lock the user row before replacing codes. The consume operation uses the
  // same lock order so link completion cannot race a fresh code into existence.
  await tx.execute(
    `UPDATE minecraft_link_codes
        SET expires_at = UTC_TIMESTAMP(6)
      WHERE user_id = ? AND consumed_at IS NULL
        AND expires_at > UTC_TIMESTAMP(6)`,
    [userId],
  );

  const codeId = randomUUID();
  const code = generateCode();
  await tx.execute(
    `INSERT INTO minecraft_link_codes
      (code_id, user_id, code_hash, expires_at, created_at)
     VALUES (?, ?, ?, DATE_ADD(UTC_TIMESTAMP(6), INTERVAL ? MINUTE), UTC_TIMESTAMP(6))`,
    [codeId, userId, hashCode(code), CODE_EXPIRY_MINUTES],
  );
  const [row] = await tx.query<{ expiresAt: string | Date }>(
    'SELECT expires_at AS expiresAt FROM minecraft_link_codes WHERE code_id = ?',
    [codeId],
  );
  if (!row) throw new Error('Issued Minecraft link code was not found.');
  const expiresAt = serializeTimestamp(row.expiresAt);
  if (!expiresAt)
    throw new Error('Issued Minecraft link code expiry is invalid.');

  return { codeId, code, expiresAt };
}

export function issueMinecraftLinkCode(
  db: Database,
  userId: string,
): Promise<IssuedMinecraftLinkCode> {
  return db.transaction((tx) => issueInTransaction(tx, userId));
}
