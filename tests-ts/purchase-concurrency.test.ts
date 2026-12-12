import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  createClient,
  createTestApp,
  expectStatus,
  TEST_FABRIC_SERVER_TOKEN,
  type TestApp,
} from './helpers.js';

describe('atomic MySQL purchases and deletion races', () => {
  let test: TestApp;
  const playerUuids: Record<string, string> = {
    'user-buyer': '22222222-2222-4222-8222-222222222222',
    'user-seller': '11111111-1111-4111-8111-111111111111',
    'user-without-store': 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
  };

  beforeAll(async () => {
    test = await createTestApp({ salePoints: 777 });
  });
  beforeEach(async () => {
    await test.reset();
    await test.db.execute(
      `INSERT INTO minecraft_links (user_id, minecraft_uuid)
       VALUES ('user-buyer', ?), ('user-seller', ?)`,
      [playerUuids['user-buyer'], playerUuids['user-seller']],
    );
  });
  afterAll(async () => {
    await test?.close();
  });

  function purchase(productId: string, buyerId: string, requestId: string) {
    return test.app.request('/api/v1/minecraft/purchases', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${TEST_FABRIC_SERVER_TOKEN}`,
        'Content-Type': 'application/json',
        Accept: 'application/json',
        'X-MineTenant-Player-UUID': playerUuids[buyerId]!,
      },
      body: JSON.stringify({ productId, requestId }),
    });
  }

  async function productState(productId: string) {
    const rows = await test.db.query<{ stock: number; status: string }>(
      'SELECT stock, status FROM products WHERE product_id = ?',
      [productId],
    );
    return rows[0];
  }

  async function createAvailableProduct(
    productId: string,
    storeId = 'store-mine',
    sellerId = 'user-seller',
  ) {
    await test.db.execute(
      `INSERT INTO products
        (product_id, store_id, user_id, name, description, price, stock,
         category, theme, emoji, created_at, updated_at)
       VALUES (?, ?, ?, ?, '', 1000, 1, 'hobby', 'forest', '📦',
               UTC_TIMESTAMP(6), UTC_TIMESTAMP(6))`,
      [productId, storeId, sellerId, productId],
    );
  }

  async function points(storeId: string) {
    const rows = await test.db.query<{ points: number }>(
      'SELECT points FROM stores WHERE store_id = ?',
      [storeId],
    );
    return rows[0]?.points;
  }

  async function transactions(requestId?: string) {
    return test.db.query<{
      transaction_id: string;
      product_id: string;
      buyer_user_id: string;
      source: string;
    }>(
      `SELECT transaction_id, product_id, buyer_user_id, source FROM purchase_transactions${requestId === undefined ? '' : ' WHERE request_id = ?'}`,
      requestId === undefined ? [] : [requestId],
    );
  }

  async function holdProductRow(productId: string) {
    let locked!: () => void;
    let unlock!: () => void;
    const lockAcquired = new Promise<void>((resolve) => {
      locked = resolve;
    });
    const releaseLock = new Promise<void>((resolve) => {
      unlock = resolve;
    });
    const done = test.db.withConnection((connection) =>
      connection.transaction(async (tx) => {
        await tx.query(
          'SELECT product_id FROM products WHERE product_id = ? FOR UPDATE',
          [productId],
        );
        locked();
        await releaseLock;
      }),
    );
    await lockAcquired;
    let released = false;
    return {
      async release() {
        if (released) return;
        released = true;
        unlock();
        await done;
      },
    };
  }

  async function waitForProductLockWaiters(
    productId: string,
    expected: number,
  ): Promise<void> {
    for (let attempt = 0; attempt < 100; attempt += 1) {
      const processes = await test.db.query<{
        Info: string | null;
      }>('SHOW PROCESSLIST');
      const waiters = processes.filter(
        ({ Info }) =>
          Info?.includes('FROM products') && Info.includes(productId),
      );
      if (waiters.length >= expected) return;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    throw new Error(
      `Timed out waiting for ${expected} product row lock waiter(s).`,
    );
  }

  it('moves an available product to sold exactly once for simultaneous distinct requests', async () => {
    const responses = await Promise.all(
      Array.from({ length: 8 }, (_, index) =>
        purchase('product-toolbag', 'user-seller', `last-stock-${index}`),
      ),
    );
    expect(
      responses.filter((response) => response.status === 201),
    ).toHaveLength(1);
    expect(
      responses.filter((response) => response.status === 409),
    ).toHaveLength(7);
    for (const response of responses.filter((item) => item.status === 409)) {
      expect((await response.json()).code).toBe('OUT_OF_STOCK');
    }
    expect(await productState('product-toolbag')).toEqual({
      stock: 0,
      status: 'sold',
    });
    expect(await points('store-yamada')).toBe(140);
    expect(await points('store-mine')).toBe(470);
    expect(await transactions()).toHaveLength(2);
  });

  it('deduplicates simultaneous retries when the first request sells the product', async () => {
    const responses = await Promise.all(
      Array.from({ length: 8 }, () =>
        purchase('product-toolbag', 'user-seller', 'concurrent-retry'),
      ),
    );
    expect(responses.map((response) => response.status).sort()).toEqual([
      200, 200, 200, 200, 200, 200, 200, 201,
    ]);
    const payloads = await Promise.all(
      responses.map((response) => response.json()),
    );
    expect(new Set(payloads.map((payload) => payload.data.id)).size).toBe(1);
    expect(await transactions('concurrent-retry')).toHaveLength(1);
    expect(await productState('product-toolbag')).toEqual({
      stock: 0,
      status: 'sold',
    });
    expect(await points('store-yamada')).toBe(140);
    expect(await points('store-mine')).toBe(470);
  });

  it('resolves simultaneous requestId reuse across different products as one purchase and one conflict', async () => {
    await createAvailableProduct('conflict-second');
    const responses = await Promise.all([
      purchase('product-hoodie', 'user-buyer', 'concurrent-conflict'),
      purchase('conflict-second', 'user-buyer', 'concurrent-conflict'),
    ]);
    expect(responses.map((response) => response.status).sort()).toEqual([
      201, 409,
    ]);
    expect(
      (await responses.find((response) => response.status === 409)!.json())
        .code,
    ).toBe('REQUEST_ID_CONFLICT');
    const history = await transactions('concurrent-conflict');
    expect(history).toHaveLength(1);
    const states = await Promise.all([
      productState('product-hoodie'),
      productState('conflict-second'),
    ]);
    expect(states.reduce((total, state) => total + state!.stock, 0)).toBe(1);
    expect(await points('store-mine')).toBe(520);
    expect(await points('store-yamada')).toBe(90);
    const winner = history[0]!.product_id;
    expect(await productState(winner)).toEqual({ stock: 0, status: 'sold' });
  });

  it('serializes growth for different products belonging to the same store without lost points', async () => {
    await createAvailableProduct('parallel-first');
    await createAvailableProduct('parallel-second');
    const responses = await Promise.all([
      purchase('parallel-first', 'user-buyer', 'parallel-first'),
      purchase('parallel-second', 'user-buyer', 'parallel-second'),
    ]);
    for (const response of responses) await expectStatus(response, 201);
    expect(await productState('parallel-first')).toEqual({
      stock: 0,
      status: 'sold',
    });
    expect(await productState('parallel-second')).toEqual({
      stock: 0,
      status: 'sold',
    });
    expect(await points('store-mine')).toBe(620);
    expect(await points('store-yamada')).toBe(140);
    const [store] = await test.db.query<{ level: number }>(
      "SELECT level FROM stores WHERE store_id = 'store-mine'",
    );
    expect(store?.level).toBe(4);
    expect(await transactions()).toHaveLength(3);
  });

  it('locks buyer and seller stores in one order for opposite purchases', async () => {
    const responses = await Promise.all([
      purchase('product-hoodie', 'user-buyer', 'opposite-first'),
      purchase('product-toolbag', 'user-seller', 'opposite-second'),
    ]);

    for (const response of responses) await expectStatus(response, 201);
    expect(await points('store-mine')).toBe(570);
    expect(await points('store-yamada')).toBe(190);
    expect(await transactions()).toHaveLength(3);
  });

  it('returns USER_STORE_NOT_READY and rolls back when the buyer has no store', async () => {
    await test.db.execute(`INSERT INTO users
      (user_id, role, username, display_name, password_hash,
       created_at, updated_at)
      SELECT 'user-without-store', 'buyer', 'buyer_without_store',
             '店舗なし購入者', password_hash, UTC_TIMESTAMP(6), UTC_TIMESTAMP(6)
        FROM users
       WHERE user_id = 'user-buyer'`);
    await test.db.execute(
      'INSERT INTO minecraft_links (user_id, minecraft_uuid) VALUES (?, ?)',
      ['user-without-store', playerUuids['user-without-store']],
    );

    const response = await purchase(
      'product-hoodie',
      'user-without-store',
      'buyer-store-missing',
    );

    await expectStatus(response, 409);
    expect(await response.json()).toEqual({
      message: '購入に必要な店舗が準備されていません。',
      code: 'USER_STORE_NOT_READY',
    });
    expect(await productState('product-hoodie')).toEqual({
      stock: 1,
      status: 'available',
    });
    expect(await transactions('buyer-store-missing')).toHaveLength(0);
    expect(await points('store-mine')).toBe(420);
  });

  it('rolls product status, transaction and store growth back when the transaction insert fails', async () => {
    // A real SQL failure after the status update verifies the actual transaction boundary.
    // The trigger exists only in the explicitly guarded disposable test database.
    await test.db.execute(`
      CREATE TRIGGER hono_test_fail_purchase BEFORE INSERT ON purchase_transactions
      FOR EACH ROW BEGIN
        IF NEW.request_id = 'forced-sql-failure' THEN
          SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'Intentional purchase rollback test';
        END IF;
      END
    `);
    try {
      const failed = await purchase(
        'product-hoodie',
        'user-buyer',
        'forced-sql-failure',
      );
      expect(failed.status).toBe(500);
      expect(await productState('product-hoodie')).toEqual({
        stock: 1,
        status: 'available',
      });
      expect(await points('store-mine')).toBe(420);
      expect(await points('store-yamada')).toBe(40);
      expect(await transactions('forced-sql-failure')).toHaveLength(0);
      expect(await transactions()).toHaveLength(1);
    } finally {
      await test.db.execute('DROP TRIGGER hono_test_fail_purchase');
    }
    await expectStatus(
      await purchase('product-hoodie', 'user-buyer', 'forced-sql-failure'),
      201,
    );
    expect(await productState('product-hoodie')).toEqual({
      stock: 0,
      status: 'sold',
    });
    expect(await points('store-mine')).toBe(520);
    expect(await points('store-yamada')).toBe(90);
  });

  it('rolls back the inserted transaction and product status when store growth fails', async () => {
    await test.db.execute(`
      CREATE TRIGGER hono_test_fail_growth BEFORE UPDATE ON stores
      FOR EACH ROW BEGIN
        IF NEW.store_id = 'store-yamada' AND NEW.points <> OLD.points THEN
          SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'Intentional growth rollback test';
        END IF;
      END
    `);
    try {
      expect(
        (await purchase('product-hoodie', 'user-buyer', 'growth-failure'))
          .status,
      ).toBe(500);
      expect(await productState('product-hoodie')).toEqual({
        stock: 1,
        status: 'available',
      });
      expect(await points('store-mine')).toBe(420);
      expect(await points('store-yamada')).toBe(40);
      expect(await transactions('growth-failure')).toHaveLength(0);
    } finally {
      await test.db.execute('DROP TRIGGER hono_test_fail_growth');
    }
  });

  it('returns 404 without side effects for a soft-deleted product', async () => {
    await test.db.execute(
      `UPDATE products SET deleted_at = UTC_TIMESTAMP(6)
        WHERE product_id = 'product-hoodie'`,
    );

    const response = await purchase(
      'product-hoodie',
      'user-buyer',
      'deleted-product',
    );
    await expectStatus(response, 404);
    expect(await response.json()).toEqual({
      message: '商品が見つかりません。',
      code: 'PRODUCT_NOT_FOUND',
    });
    expect(await productState('product-hoodie')).toEqual({
      stock: 1,
      status: 'available',
    });
    expect(await transactions('deleted-product')).toHaveLength(0);
    expect(await points('store-mine')).toBe(420);
    expect(await points('store-yamada')).toBe(40);
  });

  it('lets purchase finish first when it waits for the product lock before deletion', async () => {
    const seller = createClient(test.app);
    await expectStatus(await seller.login('seller'), 200);
    const held = await holdProductRow('product-hoodie');
    try {
      const bought = purchase(
        'product-hoodie',
        'user-buyer',
        'purchase-first-race',
      );
      await waitForProductLockWaiters('product-hoodie', 1);
      const deleted = seller.json('/api/v1/products/product-hoodie', 'DELETE');
      await waitForProductLockWaiters('product-hoodie', 2);
      await held.release();

      await expectStatus(await bought, 201);
      await expectStatus(await deleted, 409);
    } finally {
      await held.release();
    }
    expect(await productState('product-hoodie')).toEqual({
      stock: 0,
      status: 'sold',
    });
    expect(await transactions('purchase-first-race')).toHaveLength(1);
    expect(await points('store-mine')).toBe(520);
    expect(await points('store-yamada')).toBe(90);
    expect(await transactions('request-demo')).toHaveLength(1);
  });

  it('lets deletion finish first when it waits for the product lock before purchase', async () => {
    const seller = createClient(test.app);
    await expectStatus(await seller.login('seller'), 200);
    const held = await holdProductRow('product-hoodie');
    try {
      const deleted = seller.json('/api/v1/products/product-hoodie', 'DELETE');
      await waitForProductLockWaiters('product-hoodie', 1);
      const bought = purchase(
        'product-hoodie',
        'user-buyer',
        'deletion-first-race',
      );
      await waitForProductLockWaiters('product-hoodie', 2);
      await held.release();

      await expectStatus(await deleted, 204);
      await expectStatus(await bought, 404);
    } finally {
      await held.release();
    }
    expect(await productState('product-hoodie')).toEqual({
      stock: 1,
      status: 'available',
    });
    const [product] = await test.db.query<{
      deleted_at: Date | string | null;
    }>(
      `SELECT deleted_at FROM products
        WHERE product_id = 'product-hoodie'`,
    );
    expect(product?.deleted_at).not.toBeNull();
    expect(await transactions('deletion-first-race')).toHaveLength(0);
    expect(await points('store-mine')).toBe(420);
    expect(await points('store-yamada')).toBe(40);
    expect(await transactions('request-demo')).toHaveLength(1);
  });
});
