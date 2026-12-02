import assert from 'node:assert/strict';
import { config as loadEnv } from 'dotenv';
import type { Hono } from 'hono';
import { createApp } from '../src/app.js';
import { readConfig, type AppConfig } from '../src/config.js';
import { createDatabase } from '../src/db.js';
import type { AppEnv } from '../src/types.js';
import { migrate } from '../scripts/migrate.js';
import { seedDemo } from '../scripts/seed.js';

const TEST_DATABASE = 'minetenant_test';
export const TEST_FABRIC_SERVER_TOKEN = 'f'.repeat(64);

loadEnv({ path: '.env', quiet: true });

/** Real MySQL, always isolated from the development database. */
export async function createTestApp(overrides: Partial<AppConfig> = {}) {
  assertTestDatabaseIsolation(process.env);
  const config = {
    ...readConfig({
      ...process.env,
      NODE_ENV: 'test',
      APP_ENV: 'testing',
      APP_URL: 'http://localhost:8787',
      APP_DEBUG: 'false',
      DB_CONNECTION: 'mysql',
      DB_URL: undefined,
      DB_HOST: process.env.TEST_DB_HOST ?? '127.0.0.1',
      DB_PORT: process.env.TEST_DB_PORT ?? '3306',
      DB_DATABASE: TEST_DATABASE,
      DB_USERNAME:
        process.env.TEST_DB_USERNAME ?? process.env.DB_USERNAME ?? 'minetenant',
      DB_PASSWORD:
        process.env.TEST_DB_PASSWORD ?? process.env.DB_PASSWORD ?? 'minetenant',
      BCRYPT_ROUNDS: '4',
      SESSION_SECURE_COOKIE: 'false',
      SESSION_SAME_SITE: 'lax',
      SESSION_DOMAIN: 'null',
      CORS_ALLOWED_ORIGINS: 'http://localhost:5173,http://127.0.0.1:5173',
      MINETENANT_PUBLIC_TUNNEL: 'false',
      MINETENANT_FABRIC_SERVER_TOKEN: TEST_FABRIC_SERVER_TOKEN,
    }),
    ...overrides,
  };
  assert.equal(
    config.dbDatabase,
    TEST_DATABASE,
    'Test database overrides must remain isolated.',
  );
  const db = createDatabase(config);
  const database = await db.query<{ name: string }>(
    'SELECT DATABASE() AS name',
  );
  assert.equal(
    database[0]?.name,
    TEST_DATABASE,
    'Tests may only reset their dedicated MySQL database.',
  );
  await migrate(db);
  const app = createApp({ db, config });

  return {
    app,
    db,
    config,
    async reset() {
      await db.transaction(async (tx) => {
        // Production rejects hard deletion for idempotent/tombstoned listings.
        // Test cleanup clears the listing identity explicitly before deleting the
        // disposable fixture rows instead of weakening that database invariant.
        await tx.execute(`UPDATE products
          SET listing_request_id = NULL, listing_request_fingerprint = NULL
          WHERE listing_request_id IS NOT NULL
             OR listing_request_fingerprint IS NOT NULL`);
        for (const table of [
          'minecraft_build_jobs',
          'product_status_migration_request_audit',
          'product_status_migration_product_audit',
          'hono_rate_limits',
          'hono_sessions',
          'purchase_transactions',
          'products',
          'stores',
          'users',
        ]) {
          await tx.execute(`DELETE FROM ${table}`);
        }
      });
      await seedDemo(db, 4);
    },
    close: () => db.close(),
  };
}

export function assertTestDatabaseIsolation(
  environment: NodeJS.ProcessEnv,
): void {
  if (environment.DB_DATABASE?.toLowerCase() === TEST_DATABASE.toLowerCase()) {
    throw new Error(
      'DB_DATABASE must not point at minetenant_test because npm test resets that database.',
    );
  }
}

export type TestApp = Awaited<ReturnType<typeof createTestApp>>;

export function createClient(
  app: Pick<Hono<AppEnv>, 'request'>,
  fabricServerToken = TEST_FABRIC_SERVER_TOKEN,
) {
  const cookies = new Map<string, string>();

  async function request(path: string, init: RequestInit = {}) {
    const headers = new Headers(init.headers);
    const pathname = new URL(path, 'http://localhost').pathname;
    if (
      pathname.startsWith('/api/v1/minecraft/') &&
      !headers.has('Authorization')
    ) {
      headers.set('Authorization', `Bearer ${fabricServerToken}`);
    }
    if (!headers.has('Cookie') && cookies.size > 0) {
      headers.set(
        'Cookie',
        [...cookies].map(([key, value]) => `${key}=${value}`).join('; '),
      );
    }
    const method = (init.method ?? 'GET').toUpperCase();
    if (
      !['GET', 'HEAD', 'OPTIONS'].includes(method) &&
      !headers.has('X-XSRF-TOKEN')
    ) {
      const token = cookies.get('XSRF-TOKEN');
      if (token) headers.set('X-XSRF-TOKEN', decodeURIComponent(token));
    }
    headers.set('Accept', 'application/json');
    const response = await app.request(`http://localhost${path}`, {
      ...init,
      headers,
    });
    for (const cookie of response.headers.getSetCookie()) {
      const pair = cookie.split(';', 1)[0]!;
      const equals = pair.indexOf('=');
      const key = pair.slice(0, equals);
      const value = pair.slice(equals + 1);
      if (/;\s*max-age=0(?:;|$)/i.test(cookie)) cookies.delete(key);
      else cookies.set(key, value);
    }
    return response;
  }

  function json(path: string, method: string, payload?: unknown) {
    return request(path, {
      method,
      headers: { 'Content-Type': 'application/json' },
      ...(payload === undefined ? {} : { body: JSON.stringify(payload) }),
    });
  }

  return {
    cookies,
    request,
    json,
    async login(username = 'demo', password = 'password') {
      const csrf = await request('/api/v1/auth/csrf-cookie');
      assert.equal(csrf.status, 204);
      return json('/api/v1/auth/login', 'POST', { username, password });
    },
  };
}

export type TestClient = ReturnType<typeof createClient>;

export async function expectStatus(response: Response, status: number) {
  assert.equal(response.status, status, await response.clone().text());
  return response;
}
