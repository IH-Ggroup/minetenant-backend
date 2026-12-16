import { createHash } from 'node:crypto';
import type { Database, SqlExecutor } from '../db.js';
import {
  minecraftAccountAlreadyLinked,
  minecraftLinkCodeExpired,
  minecraftLinkCodeNotFound,
  minecraftLinkCodeUsed,
  minecraftUuidAlreadyLinked,
} from '../domain/errors.js';

const CODE_ALPHABET = '23456789ABCDEFGHJKMNPQRSTUVWXYZ';
const CODE_PATTERN = new RegExp(
  `^(?:[${CODE_ALPHABET}]{12}|[${CODE_ALPHABET}]{4}(?:-[${CODE_ALPHABET}]{4}){2})$`,
);
const UUID_PATTERN = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const DEADLOCK_ATTEMPTS = 2;

interface CodeIdentityRow {
  code_id: string;
  user_id: string;
}

interface LockedCodeRow {
  code_id: string;
  user_id: string;
  consumed_at: string | Date | null;
  is_expired: number | boolean;
}

interface LinkedUserRow {
  user_id: string;
}

export function normalizeMinecraftLinkCode(code: string): string | null {
  const upper = code.replace(/[a-z]/g, (letter) => letter.toUpperCase());
  if (!CODE_PATTERN.test(upper)) return null;
  return upper.replaceAll('-', '');
}

function codeHash(code: string): Buffer {
  return createHash('sha256').update(code, 'ascii').digest();
}

function mysqlErrorCode(error: unknown): string | undefined {
  if (typeof error !== 'object' || error === null || !('code' in error))
    return undefined;
  const code = error.code;
  return typeof code === 'string' ? code : undefined;
}

async function consumeInTransaction(
  tx: SqlExecutor,
  identity: CodeIdentityRow,
  digest: Buffer,
  minecraftUuid: string,
): Promise<void> {
  const [user] = await tx.query<{ user_id: string }>(
    'SELECT user_id FROM users WHERE user_id = ? FOR UPDATE',
    [identity.user_id],
  );
  if (!user) minecraftLinkCodeNotFound();

  const [code] = await tx.query<LockedCodeRow>(
    `SELECT code_id, user_id, consumed_at,
            (expires_at <= UTC_TIMESTAMP(6)) AS is_expired
       FROM minecraft_link_codes
      WHERE code_id = ? AND user_id = ? AND code_hash = ?
      FOR UPDATE`,
    [identity.code_id, identity.user_id, digest],
  );
  if (!code) minecraftLinkCodeNotFound();
  if (code.consumed_at !== null) minecraftLinkCodeUsed();
  if (code.is_expired) minecraftLinkCodeExpired();

  const [userLink] = await tx.query<LinkedUserRow>(
    'SELECT user_id FROM minecraft_links WHERE user_id = ? LIMIT 1',
    [identity.user_id],
  );
  if (userLink) minecraftAccountAlreadyLinked();

  const [uuidLink] = await tx.query<LinkedUserRow>(
    'SELECT user_id FROM minecraft_links WHERE minecraft_uuid = ? LIMIT 1',
    [minecraftUuid],
  );
  if (uuidLink) minecraftUuidAlreadyLinked();

  await tx.execute(
    'INSERT INTO minecraft_links (user_id, minecraft_uuid) VALUES (?, ?)',
    [identity.user_id, minecraftUuid],
  );
  const consumed = await tx.execute(
    `UPDATE minecraft_link_codes
        SET consumed_at = UTC_TIMESTAMP(6)
      WHERE code_id = ? AND user_id = ? AND code_hash = ?
        AND consumed_at IS NULL AND expires_at > UTC_TIMESTAMP(6)`,
    [identity.code_id, identity.user_id, digest],
  );
  if (consumed.affectedRows !== 1) {
    const [latest] = await tx.query<LockedCodeRow>(
      `SELECT code_id, user_id, consumed_at,
              (expires_at <= UTC_TIMESTAMP(6)) AS is_expired
         FROM minecraft_link_codes
        WHERE code_id = ? FOR UPDATE`,
      [identity.code_id],
    );
    if (latest && latest.consumed_at !== null) minecraftLinkCodeUsed();
    if (latest?.is_expired) minecraftLinkCodeExpired();
    minecraftLinkCodeNotFound();
  }
}

export async function consumeMinecraftLinkCode(
  db: Database,
  input: { code: string; minecraftUuid: string },
): Promise<void> {
  const normalizedCode = normalizeMinecraftLinkCode(input.code);
  if (!normalizedCode || !UUID_PATTERN.test(input.minecraftUuid)) {
    throw new Error('Minecraft link consume input must be validated first.');
  }
  const digest = codeHash(normalizedCode);
  const [identity] = await db.query<CodeIdentityRow>(
    'SELECT code_id, user_id FROM minecraft_link_codes WHERE code_hash = ? LIMIT 1',
    [digest],
  );
  if (!identity) minecraftLinkCodeNotFound();

  for (let attempt = 1; ; attempt += 1) {
    try {
      await db.transaction((tx) =>
        consumeInTransaction(tx, identity, digest, input.minecraftUuid),
      );
      return;
    } catch (error) {
      const errorCode = mysqlErrorCode(error);
      if (errorCode === 'ER_DUP_ENTRY' || errorCode === 'ER_LOCK_DEADLOCK') {
        const [accountLink] = await db.query<LinkedUserRow>(
          'SELECT user_id FROM minecraft_links WHERE user_id = ? LIMIT 1',
          [identity.user_id],
        );
        if (accountLink) minecraftAccountAlreadyLinked();
        const [linkedUser] = await db.query<LinkedUserRow>(
          'SELECT user_id FROM minecraft_links WHERE minecraft_uuid = ? LIMIT 1',
          [input.minecraftUuid],
        );
        if (linkedUser) minecraftUuidAlreadyLinked();
      }
      if (errorCode === 'ER_LOCK_DEADLOCK' && attempt < DEADLOCK_ATTEMPTS) {
        continue;
      }
      throw error;
    }
  }
}
