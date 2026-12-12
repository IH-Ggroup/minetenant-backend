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
    await expectStatus(
      await app.request(
        'http://localhost/api/v1/minecraft-links/codes/9dc797a3-c48d-4a87-bf5a-b0be676dc723',
        { headers: { 'X-MineTenant-Origin-Token': originToken } },
      ),
      401,
    );
    for (const [path, method] of [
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

  it('returns pending, linked and expired from the saved code state', async () => {
    const issue = await seller.request('/api/v1/minecraft-links/codes', {
      method: 'POST',
    });
    await expectStatus(issue, 201);
    const { codeId } = (await issue.json()).data as { codeId: string };
    const path = `/api/v1/minecraft-links/codes/${codeId}`;

    const pending = await seller.request(path);
    await expectStatus(pending, 200);
    expect((await pending.json()).data).toMatchObject({
      codeId,
      status: 'pending',
      expiresAt: expect.any(String),
    });

    await test.db.execute(
      'UPDATE minecraft_link_codes SET consumed_at = UTC_TIMESTAMP(6) WHERE code_id = ?',
      [codeId],
    );
    const linked = await seller.request(path);
    await expectStatus(linked, 200);
    expect((await linked.json()).data.status).toBe('linked');
  });

  it('returns expired without mutating the code and does not reveal another user code', async () => {
    const issue = await seller.request('/api/v1/minecraft-links/codes', {
      method: 'POST',
    });
    await expectStatus(issue, 201);
    const { codeId } = (await issue.json()).data as { codeId: string };
    await test.db.execute(
      'UPDATE minecraft_link_codes SET expires_at = UTC_TIMESTAMP(6) WHERE code_id = ?',
      [codeId],
    );
    const path = `/api/v1/minecraft-links/codes/${codeId}`;
    const before = await test.db.query(
      `SELECT code_id, expires_at, consumed_at, created_at
         FROM minecraft_link_codes WHERE code_id = ?`,
      [codeId],
    );

    for (let attempt = 0; attempt < 10; attempt += 1) {
      const expired = await seller.request(path);
      await expectStatus(expired, 200);
      expect((await expired.json()).data.status).toBe('expired');
    }

    const after = await test.db.query(
      `SELECT code_id, expires_at, consumed_at, created_at
         FROM minecraft_link_codes WHERE code_id = ?`,
      [codeId],
    );
    expect(after).toEqual(before);

    const other = createClient(test.app);
    await expectStatus(await other.login(), 200);
    const unauthorized = await other.request(path);
    const missing = await seller.request(
      '/api/v1/minecraft-links/codes/9dc797a3-c48d-4a87-bf5a-b0be676dc723',
    );
    const invalid = await seller.request(
      '/api/v1/minecraft-links/codes/not-a-uuid',
    );
    for (const response of [unauthorized, missing, invalid]) {
      await expectStatus(response, 404);
      expect(await response.json()).toEqual({
        message: 'Minecraft連携コードが見つかりません。',
        code: 'MINECRAFT_LINK_CODE_NOT_FOUND',
      });
    }
  });

  it('allows only UUID v4 status paths through public tunnel mode', async () => {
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
    const issue = await client.request('/api/v1/minecraft-links/codes', {
      method: 'POST',
    });
    await expectStatus(issue, 201);
    const { codeId } = (await issue.json()).data as { codeId: string };
    await expectStatus(
      await client.request(`/api/v1/minecraft-links/codes/${codeId}`),
      200,
    );

    for (const path of [
      '/api/v1/minecraft-links/codes/not-a-uuid',
      '/api/v1/minecraft/links/consume',
      '/api/v1/unknown',
    ]) {
      await expectStatus(
        await app.request(`http://localhost${path}`, {
          headers: { 'X-MineTenant-Origin-Token': originToken },
        }),
        404,
      );
    }
  });
});
