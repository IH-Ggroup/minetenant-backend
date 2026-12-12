import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from 'vitest';
import { createApp } from '../src/app.js';
import type { Database, SqlExecutor } from '../src/db.js';
import { consumeMinecraftLinkCode } from '../src/services/minecraft-link-consume.js';
import {
  createClient,
  createTestApp,
  expectStatus,
  type TestApp,
  type TestClient,
} from './helpers.js';

const uuidA = '7e780d76-3a6c-4c68-a88f-9c379ba38fef';
const uuidB = '8e780d76-3a6c-4c68-a88f-9c379ba38fef';

describe('Minecraft link consume API', () => {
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

  async function issueCode(client = seller): Promise<string> {
    const response = await client.request('/api/v1/minecraft-links/codes', {
      method: 'POST',
    });
    await expectStatus(response, 201);
    return ((await response.json()).data as { code: string }).code;
  }

  function consume(client: TestClient, code: string, minecraftUuid = uuidA) {
    return client.json('/api/v1/minecraft/links/consume', 'POST', {
      code,
      minecraftUuid,
    });
  }

  it('authenticates the Fabric server before reading the request or database', async () => {
    const response = await test.app.request('/api/v1/minecraft/links/consume', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ code: 'not-a-code', minecraftUuid: uuidA }),
    });
    await expectStatus(response, 401);
    expect(await response.json()).toMatchObject({
      code: 'FABRIC_AUTHENTICATION_FAILED',
    });
  });

  it('links the connected UUID once and returns no user or UUID details', async () => {
    const code = await issueCode();
    const response = await consume(seller, code.toLowerCase());
    await expectStatus(response, 201);
    expect(await response.json()).toEqual({ data: { status: 'linked' } });

    const links = await test.db.query<{
      user_id: string;
      minecraft_uuid: string;
    }>('SELECT user_id, minecraft_uuid FROM minecraft_links');
    expect(links).toEqual([{ user_id: 'user-seller', minecraft_uuid: uuidA }]);
    expect(
      (
        await test.db.query<{ consumed_at: Date | string | null }>(
          'SELECT consumed_at FROM minecraft_link_codes',
        )
      )[0]?.consumed_at,
    ).not.toBeNull();
  });

  it('accepts only the exact fields and canonical UUID/code formats', async () => {
    const code = await issueCode();
    for (const input of [
      { code: `${code.slice(0, 4)}--${code.slice(5)}`, minecraftUuid: uuidA },
      { code: ` ${code}`, minecraftUuid: uuidA },
      { code, minecraftUuid: uuidA.toUpperCase() },
      { code, minecraftUuid: uuidA, userId: 'user-buyer' },
    ]) {
      const response = await seller.json(
        '/api/v1/minecraft/links/consume',
        'POST',
        input,
      );
      await expectStatus(response, 422);
    }
    const rows = await test.db.query<{ count: number }>(
      'SELECT COUNT(*) AS count FROM minecraft_links',
    );
    expect(Number(rows[0]?.count)).toBe(0);
  });

  it('returns the same not-found contract for unknown valid codes', async () => {
    const response = await consume(seller, '2345-6789-ABCD');
    await expectStatus(response, 404);
    expect(await response.json()).toEqual({
      message: 'Minecraft連携コードが見つかりません。',
      code: 'MINECRAFT_LINK_CODE_NOT_FOUND',
    });
  });

  it('rejects expired and used codes without changing either row', async () => {
    const expiredCode = await issueCode();
    await test.db.execute(
      `UPDATE minecraft_link_codes SET expires_at = UTC_TIMESTAMP(6)
        WHERE user_id = 'user-seller'`,
    );
    const expired = await consume(seller, expiredCode);
    await expectStatus(expired, 410);
    expect((await expired.json()).code).toBe('MINECRAFT_LINK_CODE_EXPIRED');
    expect(
      (
        await test.db.query<{ count: number }>(
          'SELECT COUNT(*) AS count FROM minecraft_links',
        )
      )[0]?.count,
    ).toBe(0);

    await test.reset();
    seller = createClient(test.app);
    await expectStatus(await seller.login('seller'), 200);
    const usedCode = await issueCode();
    await expectStatus(await consume(seller, usedCode), 201);
    const repeated = await consume(seller, usedCode, uuidB);
    await expectStatus(repeated, 409);
    expect((await repeated.json()).code).toBe('MINECRAFT_LINK_CODE_USED');
    expect(
      await test.db.query<{ user_id: string; minecraft_uuid: string }>(
        'SELECT user_id, minecraft_uuid FROM minecraft_links',
      ),
    ).toEqual([{ user_id: 'user-seller', minecraft_uuid: uuidA }]);
  });

  it('returns user-link and UUID-link conflicts without consuming the code', async () => {
    const accountConflictCode = await issueCode();
    await test.db.execute(
      'INSERT INTO minecraft_links (user_id, minecraft_uuid) VALUES (?, ?)',
      ['user-seller', uuidB],
    );
    const accountConflict = await consume(seller, accountConflictCode);
    await expectStatus(accountConflict, 409);
    expect((await accountConflict.json()).code).toBe(
      'MINECRAFT_ACCOUNT_ALREADY_LINKED',
    );

    await test.reset();
    seller = createClient(test.app);
    await expectStatus(await seller.login('seller'), 200);
    const uuidConflictCode = await issueCode();
    await test.db.execute(
      'INSERT INTO minecraft_links (user_id, minecraft_uuid) VALUES (?, ?)',
      ['user-buyer', uuidA],
    );
    const uuidConflict = await consume(seller, uuidConflictCode);
    await expectStatus(uuidConflict, 409);
    expect((await uuidConflict.json()).code).toBe(
      'MINECRAFT_UUID_ALREADY_LINKED',
    );
    expect(
      (
        await test.db.query<{ consumed_at: Date | string | null }>(
          `SELECT consumed_at FROM minecraft_link_codes WHERE user_id = 'user-seller'`,
        )
      )[0]?.consumed_at,
    ).toBeNull();
  });

  it('allows exactly one success for simultaneous consumption of a code', async () => {
    const code = await issueCode();
    const first = createClient(test.app);
    const second = createClient(test.app);
    const responses = await Promise.all([
      consume(first, code, uuidA),
      consume(second, code, uuidB),
    ]);
    const statuses = responses.map((response) => response.status).sort();
    expect(statuses).toEqual([201, 409]);
    const links = await test.db.query<{ minecraft_uuid: string }>(
      'SELECT minecraft_uuid FROM minecraft_links',
    );
    expect(links).toHaveLength(1);
  });

  it('retries one deadlocked consume transaction when no link conflict was committed', async () => {
    const code = '2345-6789-ABCD';
    const dbQuery = vi.fn(async (sql: string, _params?: unknown[]) => {
      if (sql.includes('FROM minecraft_link_codes WHERE code_hash')) {
        return [{ code_id: 'code-id', user_id: 'user-seller' }];
      }
      return [];
    });
    const txQuery = vi.fn(async (sql: string, _params?: unknown[]) => {
      if (sql.includes('FROM users')) return [{ user_id: 'user-seller' }];
      if (sql.includes('FROM minecraft_link_codes')) {
        return [
          {
            code_id: 'code-id',
            user_id: 'user-seller',
            consumed_at: null,
            is_expired: 0,
          },
        ];
      }
      return [];
    });
    const tx: SqlExecutor = {
      query: (sql, params) => txQuery(sql, params) as never,
      execute: vi.fn(async () => ({ affectedRows: 1 })),
    };
    let transactionCount = 0;
    const db = {
      query: (sql: string, params: unknown[]) => dbQuery(sql, params) as never,
      execute: vi.fn(),
      withConnection: vi.fn(),
      close: vi.fn(),
      transaction: vi.fn(
        async (callback: (executor: SqlExecutor) => Promise<void>) => {
          transactionCount += 1;
          if (transactionCount === 1) {
            throw Object.assign(new Error('Deadlock.'), {
              code: 'ER_LOCK_DEADLOCK',
            });
          }
          return callback(tx);
        },
      ),
    } as unknown as Database;

    await consumeMinecraftLinkCode(db, { code, minecraftUuid: uuidA });

    expect(transactionCount).toBe(2);
    expect(tx.execute).toHaveBeenCalledTimes(2);
  });

  it('rolls back the link insert if consuming the code fails', async () => {
    const code = await issueCode();
    const consoleError = vi
      .spyOn(console, 'error')
      .mockImplementation(() => undefined);
    const failingDb: Database = {
      query: (...args) => test.db.query(...args),
      execute: (...args) => test.db.execute(...args),
      withConnection: (...args) => test.db.withConnection(...args),
      close: () => test.db.close(),
      transaction: (fn) =>
        test.db.transaction((tx) => {
          const failingExecutor: SqlExecutor = {
            query: (...args) => tx.query(...args),
            execute: async (sql, params) => {
              if (sql.includes('SET consumed_at = UTC_TIMESTAMP(6)'))
                throw new Error('Injected database failure.');
              return tx.execute(sql, params);
            },
          };
          return fn(failingExecutor);
        }),
    };
    try {
      const app = createApp({ db: failingDb, config: test.config });
      const client = createClient(app);
      const login = await client.login('seller');
      await expectStatus(login, 200);
      await expectStatus(await consume(client, code), 500);
    } finally {
      consoleError.mockRestore();
    }

    expect(
      await test.db.query<{ user_id: string }>(
        'SELECT user_id FROM minecraft_links',
      ),
    ).toHaveLength(0);
    expect(
      (
        await test.db.query<{ consumed_at: Date | string | null }>(
          'SELECT consumed_at FROM minecraft_link_codes',
        )
      )[0]?.consumed_at,
    ).toBeNull();
  });
});
