import { createHash } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createApp } from '../src/app.js';
import {
  createClient,
  createTestApp,
  expectStatus,
  type TestApp,
  type TestClient,
} from './helpers.js';

const originToken = 'm'.repeat(64);

describe('Minecraft link code issue API', () => {
  let test: TestApp;
  let seller: TestClient;

  beforeAll(async () => {
    test = await createTestApp();
  });

  beforeEach(async () => {
    await test.reset();
    seller = createClient(test.app);
    await expectStatus(await seller.login('seller'), 200);
  });

  afterAll(async () => {
    await test?.close();
  });

  it('issues a one-time code and stores only its SHA-256 digest', async () => {
    const response = await seller.request('/api/v1/minecraft-links/codes', {
      method: 'POST',
    });
    await expectStatus(response, 201);
    const result = await response.json();
    expect(result.data).toMatchObject({
      status: 'pending',
      codeId: expect.stringMatching(
        /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
      ),
      code: /^[23456789ABCDEFGHJKMNPQRSTUVWXYZ]{4}(?:-[23456789ABCDEFGHJKMNPQRSTUVWXYZ]{4}){2}$/,
    });

    const issued = result.data as {
      codeId: string;
      code: string;
      expiresAt: string;
    };
    const rows = await test.db.query<{
      user_id: string;
      code_hash: Buffer;
      expires_at: string;
      consumed_at: string | null;
      created_at: string;
    }>(
      `SELECT user_id, code_hash, expires_at, consumed_at, created_at
         FROM minecraft_link_codes WHERE code_id = ?`,
      [issued.codeId],
    );
    expect(rows).toHaveLength(1);
    expect(rows[0]?.user_id).toBe('user-seller');
    expect(rows[0]?.code_hash).toEqual(
      createHash('sha256')
        .update(issued.code.replaceAll('-', ''), 'ascii')
        .digest(),
    );
    expect(rows[0]?.consumed_at).toBeNull();
    expect(rows[0]?.code_hash.toString('ascii')).not.toContain(issued.code);
    expect(Date.parse(issued.expiresAt)).toBeGreaterThan(Date.now());
  });

  it('requires login and rejects request data instead of accepting a caller identity', async () => {
    const guest = createClient(test.app);
    await expectStatus(await guest.request('/api/v1/auth/csrf-cookie'), 204);
    await expectStatus(
      await guest.request('/api/v1/minecraft-links/codes', { method: 'POST' }),
      401,
    );
    await expectStatus(
      await seller.json('/api/v1/minecraft-links/codes', 'POST', {
        username: 'buyer',
        displayName: 'someone else',
      }),
      422,
    );
    const count = await test.db.query<{ count: number }>(
      'SELECT COUNT(*) AS count FROM minecraft_link_codes',
    );
    expect(Number(count[0]?.count)).toBe(0);
  });

  it('requires a valid CSRF token', async () => {
    const response = await test.app.request(
      'http://localhost/api/v1/minecraft-links/codes',
      {
        method: 'POST',
        headers: {
          Cookie: [...seller.cookies]
            .map(([key, value]) => `${key}=${value}`)
            .join('; '),
        },
      },
    );
    await expectStatus(response, 419);
  });

  it('does not issue another code when the account already has a Minecraft link', async () => {
    await test.db.execute(
      `INSERT INTO minecraft_links (user_id, minecraft_uuid)
       VALUES (?, 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa')`,
      ['user-seller'],
    );
    const response = await seller.request('/api/v1/minecraft-links/codes', {
      method: 'POST',
    });
    await expectStatus(response, 409);
    expect(await response.json()).toEqual({
      message: 'Minecraftアカウントはすでに連携されています。',
      code: 'MINECRAFT_ACCOUNT_ALREADY_LINKED',
    });
    const rows = await test.db.query<{ count: number }>(
      'SELECT COUNT(*) AS count FROM minecraft_link_codes',
    );
    expect(Number(rows[0]?.count)).toBe(0);
  });

  it('replaces a prior code and serializes simultaneous issuance to one active code', async () => {
    const first = await seller.request('/api/v1/minecraft-links/codes', {
      method: 'POST',
    });
    await expectStatus(first, 201);
    const firstCodeId = (await first.json()).data.codeId as string;

    const secondClient = createClient(test.app);
    await expectStatus(await secondClient.login('seller'), 200);
    const [second, third] = await Promise.all([
      seller.request('/api/v1/minecraft-links/codes', { method: 'POST' }),
      secondClient.request('/api/v1/minecraft-links/codes', { method: 'POST' }),
    ]);
    await expectStatus(second, 201);
    await expectStatus(third, 201);

    const oldRows = await test.db.query<{ expires_at: string }>(
      'SELECT expires_at FROM minecraft_link_codes WHERE code_id = ?',
      [firstCodeId],
    );
    const activeRows = await test.db.query<{ code_id: string }>(
      `SELECT code_id FROM minecraft_link_codes
        WHERE user_id = 'user-seller' AND consumed_at IS NULL
          AND expires_at > UTC_TIMESTAMP(6)`,
    );
    expect(Date.parse(oldRows[0]!.expires_at)).toBeLessThanOrEqual(Date.now());
    expect(activeRows).toHaveLength(1);
  });

  it('allows only this exact POST in public tunnel mode', async () => {
    const app = createApp({
      db: test.db,
      config: {
        ...test.config,
        publicTunnel: true,
        originToken,
        debug: false,
      },
    });
    const client = createClient({
      request(input, init, bindings) {
        const headers = new Headers(init?.headers);
        headers.set('X-MineTenant-Origin-Token', originToken);
        return app.request(input, { ...init, headers }, bindings);
      },
    });
    await expectStatus(await client.login('seller'), 200);
    await expectStatus(
      await client.request('/api/v1/minecraft-links/codes', { method: 'POST' }),
      201,
    );
    await expectStatus(
      await app.request('http://localhost/api/v1/minecraft-links/codes', {
        method: 'GET',
        headers: { 'X-MineTenant-Origin-Token': originToken },
      }),
      405,
    );
    for (const [path, method] of [
      [
        '/api/v1/minecraft-links/codes/9dc797a3-c48d-4a87-bf5a-b0be676dc723',
        'GET',
      ],
      ['/api/v1/minecraft/links/consume', 'POST'],
      ['/api/v1/unknown', 'GET'],
    ] as const) {
      const rejected = await app.request(`http://localhost${path}`, {
        method,
        headers: { 'X-MineTenant-Origin-Token': originToken },
      });
      await expectStatus(rejected, 404);
    }
  });
});
