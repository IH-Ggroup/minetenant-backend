import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  createClient,
  createTestApp,
  expectStatus,
  type TestApp,
  type TestClient,
} from './helpers.js';
import { purchase as createPurchase } from '../src/services/purchases.js';

const buyerUuid = 'a2b22222-2222-4222-8222-2222222222a2';

describe('Minecraft purchase API', () => {
  let test: TestApp;
  let buyer: TestClient;
  let server: TestClient;

  beforeAll(async () => {
    test = await createTestApp();
  });

  beforeEach(async () => {
    await test.reset();
    await test.db.execute(
      'INSERT INTO minecraft_links (user_id, minecraft_uuid) VALUES (?, ?)',
      ['user-buyer', buyerUuid],
    );
    buyer = createClient(test.app);
    server = createClient(test.app);
    await expectStatus(await buyer.login(), 200);
  });

  afterAll(async () => {
    await test?.close();
  });

  function purchase(payload: unknown, uuid = buyerUuid): Promise<Response> {
    return server.request('/api/v1/minecraft/purchases', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-MineTenant-Player-UUID': uuid,
      },
      body: JSON.stringify(payload),
    });
  }

  async function body(response: Response, status = 200) {
    await expectStatus(response, status);
    return response.json();
  }

  it('requires Fabric authentication before resolving player identity', async () => {
    await expectStatus(
      await test.app.request('/api/v1/minecraft/purchases', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ productId: 'product-hoodie', requestId: 'x' }),
      }),
      401,
    );
  });

  it('uses only the linked UUID and returns the minimal purchase DTO', async () => {
    const payload = {
      productId: 'product-hoodie',
      requestId: 'minecraft-purchase-1',
    };
    const created = await body(await purchase(payload), 201);
    expect(created.data).toMatchObject({
      requestId: payload.requestId,
      productId: payload.productId,
      amount: 6800,
      status: 'paid',
    });
    expect(Object.keys(created.data).sort()).toEqual([
      'amount',
      'createdAt',
      'id',
      'productId',
      'requestId',
      'status',
    ]);

    const replay = await body(await purchase(payload), 200);
    expect(replay).toEqual(created);
    expect(
      await test.db.query<{ count: number }>(
        `SELECT COUNT(*) AS count FROM purchase_transactions
          WHERE request_id = ? AND source = 'minecraft'`,
        [payload.requestId],
      ),
    ).toMatchObject([{ count: 1 }]);
    expect(
      (
        await test.db.query<{ points: number }>(
          `SELECT points FROM stores WHERE store_id = 'store-mine'`,
        )
      )[0]?.points,
    ).toBe(520);
  });

  it('rejects unlinked players and client supplied identity or purchase fields', async () => {
    const unlinked = await purchase(
      { productId: 'product-hoodie', requestId: 'unlinked' },
      '33333333-3333-4333-8333-333333333333',
    );
    await expectStatus(unlinked, 409);
    expect((await unlinked.json()).code).toBe('MINECRAFT_ACCOUNT_NOT_LINKED');

    for (const extra of [
      { buyerId: 'user-seller' },
      { source: 'web' },
      { minecraftUuid: buyerUuid },
      { price: 1 },
    ]) {
      const response = await purchase({
        productId: 'product-hoodie',
        requestId: 'untrusted-' + Object.keys(extra)[0],
        ...extra,
      });
      await expectStatus(response, 422);
    }

    const invalidHeader = await purchase(
      { productId: 'product-hoodie', requestId: 'invalid-uuid' },
      buyerUuid.toUpperCase(),
    );
    await expectStatus(invalidHeader, 422);
    expect((await invalidHeader.json()).errors).toHaveProperty('minecraftUuid');
    const rejectedRequestIds = [
      'unlinked',
      'untrusted-buyerId',
      'untrusted-source',
      'untrusted-minecraftUuid',
      'untrusted-price',
      'invalid-uuid',
    ];
    const transactions = await test.db.query<{ count: number }>(
      `SELECT COUNT(*) AS count FROM purchase_transactions
        WHERE request_id IN (${rejectedRequestIds.map(() => '?').join(', ')})`,
      rejectedRequestIds,
    );
    expect(Number(transactions[0]?.count)).toBe(0);
  });

  it('returns purchase domain errors from the shared purchase service', async () => {
    const selfPurchase = await purchase({
      productId: 'product-toolbag',
      requestId: 'minecraft-self-purchase',
    });
    await expectStatus(selfPurchase, 422);
    expect((await selfPurchase.json()).code).toBe('SELF_PURCHASE');

    const missing = await purchase({
      productId: 'missing-product',
      requestId: 'minecraft-missing',
    });
    await expectStatus(missing, 404);
    expect((await missing.json()).code).toBe('PRODUCT_NOT_FOUND');
  });

  it('replays matching legacy request IDs before applying the new ID format', async () => {
    const legacyRequestId = 'legacy / purchase';
    await createPurchase(test.db, {
      productId: 'product-hoodie',
      buyerId: 'user-buyer',
      source: 'minecraft',
      requestId: legacyRequestId,
    });

    const replay = await body(
      await purchase({
        productId: 'product-hoodie',
        requestId: legacyRequestId,
      }),
      200,
    );
    expect(replay.data.requestId).toBe(legacyRequestId);
    await expectStatus(
      await purchase({
        productId: 'product-stool',
        requestId: legacyRequestId,
      }),
      409,
    );
    const absent = await purchase({
      productId: 'product-hoodie',
      requestId: 'legacy / absent',
    });
    await expectStatus(absent, 422);
    expect((await absent.json()).errors).toHaveProperty('requestId');
  });

  it('does not allow web and Minecraft to both sell the same item', async () => {
    const responses = await Promise.all([
      buyer.json('/api/v1/products/product-hoodie/purchases', 'POST', {
        requestId: 'web-race',
      }),
      purchase({ productId: 'product-hoodie', requestId: 'mc-race' }),
    ]);
    expect(responses.map((response) => response.status).sort()).toEqual([
      201, 409,
    ]);
    expect(
      await test.db.query<{ count: number }>(
        `SELECT COUNT(*) AS count FROM purchase_transactions
          WHERE product_id = 'product-hoodie'`,
      ),
    ).toMatchObject([{ count: 1 }]);
    expect(
      (
        await test.db.query<{ status: string }>(
          `SELECT status FROM products WHERE product_id = 'product-hoodie'`,
        )
      )[0]?.status,
    ).toBe('sold');
  });
});
