import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  createClient,
  createTestApp,
  expectStatus,
  type TestApp,
  type TestClient,
} from './helpers.js';

const productPayload = {
  requestId: 'api-listing-request',
  name: 'テスト用ツールセット',
  description: 'APIの出品フローを確認するための商品です。',
  price: 2500,
  category: 'tool',
  theme: 'moss',
  emoji: '🧰',
};
const minecraftPlayerBuyer = '22222222-2222-4222-8222-222222222222';
const minecraftPlayerSeller = '11111111-1111-4111-8111-111111111111';

async function body(response: Response, status = 200) {
  await expectStatus(response, status);
  return response.json();
}

describe('Hono API on MySQL', () => {
  let test: TestApp;
  let buyer: TestClient;
  let seller: TestClient;
  let guest: TestClient;

  beforeAll(async () => {
    test = await createTestApp();
  });
  beforeEach(async () => {
    await test.reset();
    await test.db.execute(
      `INSERT INTO minecraft_links (user_id, minecraft_uuid)
       VALUES ('user-buyer', ?), ('user-seller', ?)`,
      [minecraftPlayerBuyer, minecraftPlayerSeller],
    );
    buyer = createClient(test.app);
    seller = createClient(test.app);
    guest = createClient(test.app);
    await expectStatus(await buyer.login(), 200);
    await expectStatus(await seller.login('seller'), 200);
  });
  afterAll(async () => {
    await test?.close();
  });

  function minecraftPurchase(
    payload: unknown,
    minecraftUuid = minecraftPlayerBuyer,
  ) {
    return guest.request('/api/v1/minecraft/purchases', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-MineTenant-Player-UUID': minecraftUuid,
      },
      body: JSON.stringify(payload),
    });
  }

  it('rejects bracketed multipart identity/source fields instead of replacing them with defaults', async () => {
    const listing = new FormData();
    for (const [key, value] of Object.entries(productPayload)) {
      listing.set(key, String(value));
    }
    listing.set('sellerId[]', 'user-buyer');
    const invalidSeller = await body(
      await seller.request('/api/v1/products', {
        method: 'POST',
        body: listing,
      }),
      422,
    );
    expect(invalidSeller.errors).toHaveProperty('sellerId');

    const purchase = new FormData();
    purchase.set('productId', 'product-stool');
    purchase.set('requestId', 'multipart-source');
    purchase.set('source[]', 'minecraft');
    const invalidSource = await body(
      await buyer.request('/api/v1/purchases', {
        method: 'POST',
        body: purchase,
      }),
      422,
    );
    expect(invalidSource.errors).toHaveProperty('source');
    expect(
      (await body(await guest.request('/api/v1/products'))).data,
    ).toHaveLength(6);
    expect(
      (await body(await guest.request('/api/v1/products/product-stool'))).data
        .status,
    ).toBe('sold');
  });

  it('uses last-value precedence for duplicate scalar and bracketed query fields', async () => {
    const scalarLast = await body(
      await guest.request('/api/v1/products?keyword[]=x&keyword=stool'),
    );
    expect(scalarLast.data).toEqual([]);
    const arrayLast = await body(
      await guest.request('/api/v1/products?keyword=stool&keyword[]=x'),
      422,
    );
    expect(arrayLast.errors).toHaveProperty('keyword');
  });

  it('canonicalizes case-insensitive MySQL route IDs before comparing purchase retries', async () => {
    const payload = { requestId: 'uppercase-route' };
    const first = await body(
      await buyer.json(
        '/api/v1/products/PRODUCT-HOODIE/purchases',
        'POST',
        payload,
      ),
      201,
    );
    expect(first.data.productId).toBe('product-hoodie');
    expect(
      await body(
        await buyer.json(
          '/api/v1/products/PRODUCT-HOODIE/purchases',
          'POST',
          payload,
        ),
      ),
    ).toEqual(first);
    expect(
      await body(
        await buyer.json(
          '/api/v1/products/product-hoodie/purchases',
          'POST',
          payload,
        ),
      ),
    ).toEqual(first);
    expect(
      (await body(await guest.request('/api/v1/products/product-hoodie'))).data
        .status,
    ).toBe('sold');
  });

  it('rejects client-supplied Minecraft buyer and purchase source fields', async () => {
    for (const payload of [
      {
        productId: 'product-hoodie',
        requestId: 'extra-buyer',
        buyerId: 'user-buyer',
      },
      {
        productId: 'product-hoodie',
        requestId: 'extra-source',
        source: 'minecraft',
      },
    ]) {
      const response = await minecraftPurchase(payload);
      expect((await body(response, 422)).errors).toBeDefined();
    }
    expect(
      (await body(await guest.request('/api/v1/products/product-hoodie'))).data
        .status,
    ).toBe('available');
  });

  it('preserves the Fabric health endpoint and credentialed CORS preflight', async () => {
    const hello = await guest.request('/api/hello');
    expect(hello.status).toBe(200);
    expect(hello.headers.get('Content-Type')?.toLowerCase()).toBe(
      'text/plain; charset=utf-8',
    );
    expect(await hello.text()).toBe('MineTenant API is running.');
    const preflight = await guest.request('/api/v1/products', {
      method: 'OPTIONS',
      headers: {
        Origin: 'http://localhost:5173',
        'Access-Control-Request-Method': 'POST',
        'Access-Control-Request-Headers': 'Content-Type,X-XSRF-TOKEN',
      },
    });
    expect(preflight.status).toBe(204);
    expect(preflight.headers.get('Access-Control-Allow-Origin')).toBe(
      'http://localhost:5173',
    );
    expect(preflight.headers.get('Access-Control-Allow-Credentials')).toBe(
      'true',
    );
    expect(preflight.headers.get('Access-Control-Allow-Methods')).toContain(
      'POST',
    );
  });

  it('returns one-item status without exposing compatibility stock', async () => {
    const { data } = await body(await guest.request('/api/v1/products'));
    expect(
      data.every((product: Record<string, unknown>) => !('stock' in product)),
    ).toBe(true);
    expect(data.map((product: { id: string }) => product.id)).toEqual([
      'product-hoodie',
      'product-stool',
      'product-notebook',
      'product-pendant',
      'product-toolbag',
      'product-lamp',
    ]);
    const soldDetail = await body(
      await guest.request('/api/v1/products/product-stool'),
    );
    expect(soldDetail.data).toEqual({
      id: 'product-stool',
      storeId: 'store-mine',
      sellerId: 'user-seller',
      name: '森の木製スツール',
      description:
        '天然木の表情を残して仕上げた小さなスツールです。椅子としても飾り台としても使えます。',
      price: 4200,
      status: 'sold',
      category: 'interior',
      theme: 'forest',
      emoji: '🪵',
      createdAt: '2026-07-17T04:30:00.000000Z',
    });
    const availableDetail = await body(
      await guest.request('/api/v1/products/product-hoodie'),
    );
    expect(availableDetail.data.status).toBe('available');
    expect(Object.keys(availableDetail.data)).toEqual(
      Object.keys(soldDetail.data),
    );
    expect(
      await body(await guest.request('/api/v1/minecraft/catalog')),
    ).toEqual({ data });
    expect(
      data.find((product: { id: string }) => product.id === 'product-notebook')
        .status,
    ).toBe('sold');
    expect(
      await body(await guest.request('/api/v1/products/missing'), 404),
    ).toEqual({ message: '商品が見つかりません。' });
  });

  it('excludes soft-deleted products from every public list filter', async () => {
    await test.db.execute(
      'UPDATE products SET deleted_at = CURRENT_TIMESTAMP(6) WHERE product_id = ?',
      ['product-lamp'],
    );

    const checks = [
      [
        '/api/v1/products',
        [
          'product-hoodie',
          'product-stool',
          'product-notebook',
          'product-pendant',
          'product-toolbag',
        ],
      ],
      [
        '/api/v1/minecraft/catalog',
        [
          'product-hoodie',
          'product-stool',
          'product-notebook',
          'product-pendant',
          'product-toolbag',
        ],
      ],
      [
        '/api/v1/products?storeId=store-yamada',
        ['product-pendant', 'product-toolbag'],
      ],
      ['/api/v1/products?keyword=%E6%9A%96%E8%89%B2', []],
      ['/api/v1/products?storeId=store-yamada&keyword=%E6%A3%AE', []],
    ] as const;

    for (const [path, expectedIds] of checks) {
      const { data } = await body(await guest.request(path));
      expect(data.map((product: { id: string }) => product.id)).toEqual(
        expectedIds,
      );
    }

    const { data } = await body(await guest.request('/api/v1/products'));
    expect(
      data
        .filter((product: { status: string }) => product.status === 'sold')
        .map((product: { id: string }) => product.id),
    ).toEqual(['product-stool', 'product-notebook']);
    expect(
      await body(await guest.request('/api/v1/products/product-lamp'), 404),
    ).toEqual({ message: '商品が見つかりません。' });
  });

  it('returns an empty Minecraft catalog when no products exist', async () => {
    await test.db.execute('DELETE FROM purchase_transactions');
    await test.db.execute('DELETE FROM products');
    expect(
      await body(await guest.request('/api/v1/minecraft/catalog')),
    ).toEqual({ data: [] });
  });

  it('returns a scoped, minimal Minecraft product summary for a store', async () => {
    const result = await body(
      await guest.request('/api/v1/minecraft/stores/store-mine/products'),
    );
    expect(result.data).toEqual([
      {
        id: 'product-hoodie',
        storeId: 'store-mine',
        name: 'コバルトブルーのパーカー',
        price: 6800,
        status: 'available',
      },
      {
        id: 'product-stool',
        storeId: 'store-mine',
        name: '森の木製スツール',
        price: 4200,
        status: 'sold',
      },
      {
        id: 'product-notebook',
        storeId: 'store-mine',
        name: 'エンチャント風ノート',
        price: 1800,
        status: 'sold',
      },
    ]);
    for (const product of result.data) {
      expect(Object.keys(product).sort()).toEqual(
        ['id', 'storeId', 'name', 'price', 'status'].sort(),
      );
    }

    const otherStore = await body(
      await guest.request('/api/v1/minecraft/stores/store-yamada/products'),
    );
    expect(otherStore.data).toHaveLength(3);
    expect(
      otherStore.data.every(
        (product: { storeId: string }) => product.storeId === 'store-yamada',
      ),
    ).toBe(true);

    await test.db.execute(
      'UPDATE products SET deleted_at = CURRENT_TIMESTAMP(6) WHERE product_id = ?',
      ['product-lamp'],
    );
    const withoutDeletedProduct = await body(
      await guest.request('/api/v1/minecraft/stores/store-yamada/products'),
    );
    expect(withoutDeletedProduct.data.map((p: { id: string }) => p.id)).toEqual(
      ['product-pendant', 'product-toolbag'],
    );
  });

  it('returns an empty list for an existing empty store and 404 for unknown stores', async () => {
    await test.db.execute('DELETE FROM products WHERE store_id = ?', [
      'store-yamada',
    ]);
    expect(
      await body(
        await guest.request('/api/v1/minecraft/stores/store-yamada/products'),
      ),
    ).toEqual({ data: [] });
    expect(
      await body(
        await guest.request('/api/v1/minecraft/stores/store-missing/products'),
        404,
      ),
    ).toEqual({
      message: '店舗が見つかりません。',
      code: 'MINECRAFT_STORE_NOT_FOUND',
    });
  });

  it('limits Minecraft store products to 256 with stable product ID ordering for equal timestamps', async () => {
    const ids = Array.from(
      { length: 254 },
      (_, index) => `boundary-${String(index).padStart(3, '0')}`,
    );
    await test.db.execute(
      `INSERT INTO products
        (product_id, store_id, user_id, name, description, price, stock,
         status, category, theme, emoji, created_at, updated_at)
       VALUES ${ids
         .map(
           () =>
             "(?, 'store-mine', 'user-seller', ?, '', 1000, 1, 'available', 'hobby', 'forest', '📦', '2026-11-01 00:00:00', '2026-11-01 00:00:00')",
         )
         .join(', ')}`,
      ids.flatMap((id) => [id, id]),
    );

    const result = await body(
      await guest.request('/api/v1/minecraft/stores/store-mine/products'),
    );
    expect(result.data).toHaveLength(256);
    expect(
      result.data.slice(0, 254).map((product: { id: string }) => product.id),
    ).toEqual(ids);
    expect(
      result.data.slice(254).map((product: { id: string }) => product.id),
    ).toEqual(['product-hoodie', 'product-stool']);
  });

  it('requires Fabric authentication before querying Minecraft store products', async () => {
    await expectStatus(
      await test.app.request('/api/v1/minecraft/stores/store-mine/products'),
      401,
    );
    await expectStatus(
      await createClient(test.app, 'w'.repeat(64)).request(
        '/api/v1/minecraft/stores/store-mine/products',
      ),
      401,
    );
  });

  it('combines trimmed name/description keyword search with store filtering', async () => {
    const checks = [
      [{ keyword: '  スツール  ' }, ['product-stool']],
      [{ keyword: '暖色' }, ['product-lamp']],
      [{ keyword: '森', storeId: 'store-mine' }, ['product-stool']],
      [{ keyword: '森', storeId: 'store-yamada' }, ['product-lamp']],
      [
        { storeId: 'store-yamada' },
        ['product-pendant', 'product-toolbag', 'product-lamp'],
      ],
      [{ keyword: 'not-present' }, []],
    ] as const;
    for (const [query, expected] of checks) {
      const { data } = await body(
        await guest.request(`/api/v1/products?${new URLSearchParams(query)}`),
      );
      expect(data.map((product: { id: string }) => product.id)).toEqual(
        expected,
      );
    }
    for (const keyword of ['', '   ']) {
      const { data } = await body(
        await guest.request(
          `/api/v1/products?${new URLSearchParams({ keyword })}`,
        ),
      );
      expect(data).toHaveLength(6);
      expect(data[0].id).toBe('product-hoodie');
    }
  });

  it('treats SQL wildcards, the escape character and quotes as literal search text', async () => {
    for (const [index, [name, keyword]] of [
      ['100% cotton', '%'],
      ['tool_bag', '_'],
      ['hello!', '!'],
      ["O'Reilly book", "O'Reilly"],
    ].entries()) {
      const created = await body(
        await seller.json('/api/v1/products', 'POST', {
          ...productPayload,
          requestId: `wildcard-listing-${index}`,
          name,
        }),
        201,
      );
      const found = await body(
        await guest.request(
          `/api/v1/products?${new URLSearchParams({ keyword: keyword! })}`,
        ),
      );
      expect(found.data.map((product: { id: string }) => product.id)).toEqual([
        created.data.id,
      ]);
    }
  });

  it('validates search query scalar types, Unicode length and store existence', async () => {
    for (const [query, field] of [
      [`keyword=${encodeURIComponent('あ'.repeat(121))}`, 'keyword'],
      ['keyword[]=stool', 'keyword'],
      ['storeId[]=store-mine', 'storeId'],
      ['storeId=missing', 'storeId'],
    ]) {
      const result = await body(
        await guest.request(`/api/v1/products?${query}`),
        422,
      );
      expect(result.errors).toHaveProperty(field!);
    }
    await expectStatus(
      await guest.request(
        `/api/v1/products?keyword=${encodeURIComponent('あ'.repeat(120))}`,
      ),
      200,
    );
  });

  it('creates products under the signed-in user and their store, including buyer-role users', async () => {
    const created = await body(
      await buyer.json('/api/v1/products', 'POST', productPayload),
      201,
    );
    expect(created.data).toMatchObject({
      name: productPayload.name,
      description: productPayload.description,
      price: productPayload.price,
      category: productPayload.category,
      theme: productPayload.theme,
      emoji: productPayload.emoji,
      status: 'available',
      sellerId: 'user-buyer',
      storeId: 'store-yamada',
    });
    expect(created.data).not.toHaveProperty('stock');
    expect(created.data.id).toEqual(expect.any(String));
    expect(
      await body(await guest.request(`/api/v1/products/${created.data.id}`)),
    ).toEqual(created);
    const listed = await body(await guest.request('/api/v1/products'));
    expect(listed.data[0].id).toBe(created.data.id);
  });

  it('rejects client-provided ownership, state and quantity fields even when empty', async () => {
    const result = await body(
      await seller.json('/api/v1/products', 'POST', {
        ...productPayload,
        storeId: '',
        sellerId: null,
        status: 'available',
        stock: 1,
      }),
      422,
    );
    for (const field of ['storeId', 'sellerId', 'status', 'stock'])
      expect(result.errors).toHaveProperty(field);
  });

  it('rejects invalid listing fields together without storing anything', async () => {
    const result = await body(
      await seller.json('/api/v1/products', 'POST', {
        requestId: '',
        storeId: '',
        sellerId: '',
        name: '',
        description: '',
        price: 0,
        stock: -1,
        category: 'unknown',
        theme: 'unknown',
        emoji: '',
      }),
      422,
    );
    expect(Object.keys(result.errors).sort()).toEqual(
      [
        'requestId',
        'storeId',
        'sellerId',
        'name',
        'description',
        'price',
        'stock',
        'category',
        'theme',
        'emoji',
      ].sort(),
    );
    expect(
      (await body(await guest.request('/api/v1/products'))).data,
    ).toHaveLength(6);
  });

  it('enforces listing field maximums and uses Unicode character counts', async () => {
    const valid = {
      ...productPayload,
      name: 'あ'.repeat(120),
      description: '文'.repeat(2000),
      emoji: '🧰'.repeat(16),
      price: 99999999,
      requestId: 'listing-field-maximums',
    };
    await expectStatus(
      await seller.json('/api/v1/products', 'POST', valid),
      201,
    );
    const invalid = {
      ...valid,
      requestId: 'a'.repeat(101),
      name: 'あ'.repeat(121),
      description: '文'.repeat(2001),
      emoji: '🧰'.repeat(17),
      price: 100000000,
      stock: 2,
    };
    const result = await body(
      await seller.json('/api/v1/products', 'POST', invalid),
      422,
    );
    for (const field of [
      'requestId',
      'name',
      'description',
      'emoji',
      'price',
      'stock',
    ])
      expect(result.errors).toHaveProperty(field);
  });

  it.each([0, 2, 5, 99_999])(
    'rejects legacy stock=%i instead of silently changing the requested quantity',
    async (stock) => {
      const result = await body(
        await seller.json('/api/v1/products', 'POST', {
          ...productPayload,
          stock,
        }),
        422,
      );
      expect(result.errors).toHaveProperty('stock');
      expect(
        (await body(await guest.request('/api/v1/products'))).data,
      ).toHaveLength(6);
    },
  );

  it('requires a JSON integer price and preserves requestId bytes while normalizing listing text', async () => {
    for (const price of ['2500', true]) {
      const invalid = await body(
        await seller.json('/api/v1/products', 'POST', {
          ...productPayload,
          price,
        }),
        422,
      );
      expect(invalid.errors).toHaveProperty('price');
    }
    const invalidRequest = await body(
      await seller.json('/api/v1/products', 'POST', {
        ...productPayload,
        requestId: ' listing-with-spaces ',
      }),
      422,
    );
    expect(invalidRequest.errors).toHaveProperty('requestId');
    const created = await body(
      await seller.json('/api/v1/products', 'POST', {
        ...productPayload,
        requestId: 'normalized-listing',
        name: '  Cafe\u0301  ',
      }),
      201,
    );
    expect(created.data.name).toBe('Café');
    expect(
      await body(
        await seller.json('/api/v1/products', 'POST', {
          ...productPayload,
          requestId: 'normalized-listing',
          name: 'Café',
        }),
      ),
    ).toEqual(created);
    expect(
      (await body(await guest.request('/api/v1/products'))).data,
    ).toHaveLength(7);
  });

  it('requires login on every private web route with JSON responses', async () => {
    await expectStatus(await guest.request('/api/v1/auth/csrf-cookie'), 204);
    for (const path of [
      '/auth/me',
      '/transactions',
      '/transactions/transaction-demo',
      '/stores/store-mine/dashboard',
    ]) {
      const response = await guest.request(`/api/v1${path}`);
      await expectStatus(response, 401);
      expect(response.headers.get('Content-Type')).toContain(
        'application/json',
      );
    }
    for (const path of [
      '/products',
      '/purchases',
      '/products/product-stool/purchases',
      '/auth/logout',
    ]) {
      await expectStatus(await guest.json(`/api/v1${path}`, 'POST', {}), 401);
    }
    await expectStatus(
      await guest.json('/api/v1/products/product-stool', 'DELETE'),
      401,
    );
  });

  it('allows only the seller to delete products with no transaction history', async () => {
    await expectStatus(
      await buyer.json('/api/v1/products/product-hoodie', 'DELETE'),
      403,
    );
    await test.db.execute(
      `UPDATE products
        SET listing_request_id = 'delete-request',
            listing_request_fingerprint = ?
        WHERE product_id = 'product-hoodie'`,
      ['a'.repeat(64)],
    );
    const deleted = await seller.json(
      '/api/v1/products/product-hoodie',
      'DELETE',
    );
    expect(deleted.status).toBe(204);
    expect(await deleted.text()).toBe('');
    await expectStatus(
      await guest.request('/api/v1/products/product-hoodie'),
      404,
    );
    expect(
      (await body(await guest.request('/api/v1/products'))).data,
    ).toHaveLength(5);
    expect(
      (await body(await guest.request('/api/v1/minecraft/catalog'))).data,
    ).toHaveLength(5);
    const [tombstone] = await test.db.query<{
      deleted_at: Date | string | null;
      listing_request_id: string | null;
      listing_request_fingerprint: string | null;
    }>(
      `SELECT deleted_at, listing_request_id, listing_request_fingerprint
        FROM products WHERE product_id = 'product-hoodie'`,
    );
    expect(tombstone).toMatchObject({
      listing_request_id: 'delete-request',
      listing_request_fingerprint: 'a'.repeat(64),
    });
    expect(tombstone?.deleted_at).not.toBeNull();
    await expectStatus(
      await seller.json('/api/v1/products/product-hoodie', 'DELETE'),
      404,
    );
    await expectStatus(
      await seller.json('/api/v1/products/missing', 'DELETE'),
      404,
    );
  });

  it('preserves a historically purchased product, its transaction and store on deletion conflict', async () => {
    const result = await body(
      await seller.json('/api/v1/products/product-stool', 'DELETE'),
      409,
    );
    expect(result).toEqual({ message: '売却済みの商品は削除できません。' });
    expect(
      await body(
        await seller.json('/api/v1/products/product-notebook', 'DELETE'),
        409,
      ),
    ).toEqual({ message: '売却済みの商品は削除できません。' });
    expect(
      (await body(await guest.request('/api/v1/products/product-stool'))).data
        .status,
    ).toBe('sold');
    expect(
      (await body(await guest.request('/api/v1/stores/store-mine'))).data
        .points,
    ).toBe(420);
    expect(
      (await body(await buyer.request('/api/v1/transactions'))).data,
    ).toHaveLength(1);
    expect(
      (await body(await buyer.request('/api/v1/transactions/transaction-demo')))
        .data,
    ).toMatchObject({
      productId: 'product-stool',
      buyerId: 'user-buyer',
      sellerId: 'user-seller',
      amount: 4200,
    });
  });

  it('purchases one available item, rewards both stores and marks it sold', async () => {
    const result = await body(
      await buyer.json('/api/v1/products/product-hoodie/purchases', 'POST', {
        requestId: 'web-purchase',
      }),
      201,
    );
    expect(result.data).toMatchObject({
      productId: 'product-hoodie',
      buyerId: 'user-buyer',
      sellerId: 'user-seller',
      source: 'web',
      amount: 6800,
      status: 'paid',
    });
    expect(Object.keys(result.data).sort()).toEqual(
      [
        'id',
        'productId',
        'buyerId',
        'sellerId',
        'source',
        'amount',
        'status',
        'createdAt',
      ].sort(),
    );
    expect(
      (await body(await guest.request('/api/v1/products/product-hoodie'))).data
        .status,
    ).toBe('sold');
    expect(
      (await body(await guest.request('/api/v1/stores/store-mine'))).data,
    ).toMatchObject({ points: 520, level: 3 });
    expect(
      (await body(await guest.request('/api/v1/stores/store-yamada'))).data,
    ).toMatchObject({ points: 90, level: 1 });
  });

  it('uses session defaults and deduplicates retries across both web purchase URLs', async () => {
    const payload = {
      productId: 'product-hoodie',
      requestId: 'web-alias-request',
    };
    const first = await body(
      await buyer.json('/api/v1/purchases', 'POST', payload),
      201,
    );
    const retry = await body(
      await buyer.json('/api/v1/purchases', 'POST', payload),
    );
    const alternate = await body(
      await buyer.json('/api/v1/products/product-hoodie/purchases', 'POST', {
        requestId: payload.requestId,
      }),
    );
    expect(retry).toEqual(first);
    expect(alternate).toEqual(first);
    expect(first.data).toMatchObject({
      buyerId: 'user-buyer',
      source: 'web',
    });
    expect(
      (await body(await guest.request('/api/v1/products/product-hoodie'))).data
        .status,
    ).toBe('sold');
    expect(
      (await body(await guest.request('/api/v1/stores/store-mine'))).data
        .points,
    ).toBe(520);
    expect(
      (await body(await guest.request('/api/v1/stores/store-yamada'))).data
        .points,
    ).toBe(90);
    expect(
      (await body(await buyer.request('/api/v1/transactions'))).data,
    ).toHaveLength(2);
  });

  it('rejects requestId reuse for a different product, buyer or source without stock changes', async () => {
    await expectStatus(
      await buyer.json('/api/v1/purchases', 'POST', {
        productId: 'product-hoodie',
        requestId: 'shared-id',
      }),
      201,
    );
    const requests = [
      buyer.json('/api/v1/purchases', 'POST', {
        productId: 'product-stool',
        requestId: 'shared-id',
      }),
      minecraftPurchase({
        productId: 'product-hoodie',
        requestId: 'shared-id',
      }),
      minecraftPurchase(
        {
          productId: 'product-hoodie',
          requestId: 'shared-id',
        },
        minecraftPlayerSeller,
      ),
    ];
    for (const response of await Promise.all(requests))
      expect((await body(response, 409)).code).toBe('REQUEST_ID_CONFLICT');
    expect(
      (await body(await guest.request('/api/v1/products/product-hoodie'))).data
        .status,
    ).toBe('sold');
    expect(
      (await body(await guest.request('/api/v1/stores/store-mine'))).data
        .points,
    ).toBe(520);
  });

  it('rejects self-purchase and sold-out items without inventory or growth changes', async () => {
    const self = await body(
      await seller.json('/api/v1/purchases', 'POST', {
        productId: 'product-hoodie',
        requestId: 'self',
      }),
      422,
    );
    expect(self.code).toBe('SELF_PURCHASE');
    expect(self.errors).toHaveProperty('buyerId');
    expect(
      (
        await body(
          await buyer.json('/api/v1/purchases', 'POST', {
            productId: 'product-notebook',
            requestId: 'sold-out',
          }),
          409,
        )
      ).code,
    ).toBe('OUT_OF_STOCK');
    expect(
      (await body(await guest.request('/api/v1/products/product-hoodie'))).data
        .status,
    ).toBe('available');
    expect(
      (await body(await guest.request('/api/v1/products/product-notebook')))
        .data.status,
    ).toBe('sold');
    expect(
      (await body(await guest.request('/api/v1/stores/store-mine'))).data
        .points,
    ).toBe(420);
    expect(
      (await body(await guest.request('/api/v1/stores/store-yamada'))).data
        .points,
    ).toBe(40);
  });

  it('validates purchase aliases, identities, source and request IDs', async () => {
    const empty = await body(
      await buyer.json('/api/v1/purchases', 'POST', {}),
      422,
    );
    expect(empty.errors).toHaveProperty('productId');
    expect(empty.errors).toHaveProperty('requestId');
    const forged = await body(
      await buyer.json('/api/v1/purchases', 'POST', {
        productId: 'product-stool',
        requestId: 'forged',
        buyerId: 'user-seller',
        source: 'minecraft',
      }),
      422,
    );
    expect(forged.errors).toHaveProperty('buyerId');
    expect(forged.errors).toHaveProperty('source');
    expect(
      await body(
        await buyer.json('/api/v1/purchases', 'POST', {
          productId: 'missing',
          requestId: 'missing',
        }),
        404,
      ),
    ).toEqual({ message: '商品が見つかりません。' });
    const invalidProductId = await body(
      await buyer.json('/api/v1/purchases', 'POST', {
        productId: {},
        requestId: 'invalid-product-id',
      }),
      422,
    );
    expect(invalidProductId.errors).toHaveProperty('productId');
    const mismatch = await body(
      await buyer.json('/api/v1/products/product-stool/purchases', 'POST', {
        productId: 'product-hoodie',
        requestId: 'mismatch',
      }),
      422,
    );
    expect(mismatch.errors).toHaveProperty('productId');
    const long = await body(
      await buyer.json('/api/v1/purchases', 'POST', {
        productId: 'product-stool',
        requestId: 'あ'.repeat(101),
      }),
      422,
    );
    expect(long.errors).toHaveProperty('requestId');
    await expectStatus(
      await buyer.json('/api/v1/products/missing/purchases', 'POST', {
        requestId: 'missing-url',
      }),
      404,
    );
  });

  it('keeps Fabric-authenticated purchases source-fixed, idempotent and shared with web', async () => {
    const payload = {
      productId: 'product-hoodie',
      requestId: 'minecraft-purchase',
    };
    const first = await body(await minecraftPurchase(payload), 201);
    expect(first.data).toMatchObject({
      requestId: 'minecraft-purchase',
      productId: 'product-hoodie',
      status: 'paid',
    });
    expect(Object.keys(first.data).sort()).toEqual([
      'amount',
      'createdAt',
      'id',
      'productId',
      'requestId',
      'status',
    ]);
    expect(await body(await minecraftPurchase(payload))).toEqual(first);
    expect(
      (await body(await guest.request('/api/v1/products/product-hoodie'))).data
        .status,
    ).toBe('sold');
    expect(
      (await body(await guest.request('/api/v1/stores/store-mine'))).data,
    ).toMatchObject({ points: 520, level: 3 });
    expect(
      (await body(await guest.request('/api/v1/stores/store-yamada'))).data,
    ).toMatchObject({ points: 90, level: 1 });
    const wrongSource = await body(
      await minecraftPurchase({
        ...payload,
        source: 'web',
      }),
      422,
    );
    expect(wrongSource.errors).toHaveProperty('source');
    const invalid = await body(
      await minecraftPurchase({
        productId: {},
        buyerId: 'missing',
        requestId: '',
      }),
      422,
    );
    for (const field of ['productId', 'buyerId', 'requestId'])
      expect(invalid.errors).toHaveProperty(field);
  });

  it('increments growth across level thresholds and caps progress at level five', async () => {
    await expectStatus(
      await seller.json('/api/v1/purchases', 'POST', {
        productId: 'product-toolbag',
        requestId: 'level-two',
      }),
      201,
    );
    expect(
      (await body(await guest.request('/api/v1/stores/store-yamada'))).data,
    ).toMatchObject({ points: 140, level: 2 });
    expect(
      (
        await body(
          await seller.json('/api/v1/purchases', 'POST', {
            productId: 'product-toolbag',
            requestId: 'after-sold-out',
          }),
          409,
        )
      ).code,
    ).toBe('OUT_OF_STOCK');
    await test.db.execute(
      "UPDATE stores SET points = 950, level = 4 WHERE store_id = 'store-mine'",
    );
    await expectStatus(
      await buyer.json('/api/v1/purchases', 'POST', {
        productId: 'product-hoodie',
        requestId: 'level-five',
      }),
      201,
    );
    const dashboard = await body(
      await seller.request('/api/v1/stores/store-mine/dashboard'),
    );
    expect(dashboard.data.store).toMatchObject({ points: 1050, level: 5 });
    expect(dashboard.data.stats).toMatchObject({
      nextLevelPoints: 0,
      levelProgressPercent: 100,
    });
  });

  it('returns public store data and owner-only dashboard with exact aggregates', async () => {
    const store = await body(await guest.request('/api/v1/stores/store-mine'));
    expect(store.data).toEqual({
      id: 'store-mine',
      ownerId: 'user-seller',
      name: 'BLUE ORE STUDIO',
      description: '青い鉱石を目印に、暮らしの道具と出会う店。',
      level: 3,
      points: 420,
      syncStatus: 'connected',
    });
    await test.db.execute(
      `INSERT INTO products
        (product_id, store_id, user_id, name, description, price, stock,
         status, category, theme, emoji, deleted_at, created_at, updated_at)
       VALUES ('dashboard-deleted', 'store-mine', 'user-seller',
               '削除済み商品', '', 1000, 1, 'available', 'hobby', 'forest',
               '📦', UTC_TIMESTAMP(6), UTC_TIMESTAMP(6), UTC_TIMESTAMP(6))`,
    );
    const dashboard = await body(
      await seller.request('/api/v1/stores/store-mine/dashboard'),
    );
    expect(dashboard.data.store).toEqual(store.data);
    expect(dashboard.data.products).toHaveLength(3);
    expect(dashboard.data.products[0].id).toBe('product-hoodie');
    expect(
      dashboard.data.products.every(
        (product: Record<string, unknown>) => !('stock' in product),
      ),
    ).toBe(true);
    expect(dashboard.data.stats).toEqual({
      productCount: 3,
      availableProductCount: 1,
      soldOutProductCount: 2,
      totalStock: 1,
      salesCount: 1,
      salesAmount: 4200,
      webSalesCount: 0,
      minecraftSalesCount: 1,
      nextLevelPoints: 180,
      levelProgressPercent: 40,
      maxLevel: 5,
      isMaxLevel: false,
    });
    expect(dashboard.data.recentTransactions).toHaveLength(1);
    expect(dashboard.data.recentTransactions[0].id).toBe('transaction-demo');
    await expectStatus(
      await buyer.request('/api/v1/stores/store-mine/dashboard'),
      403,
    );
    await expectStatus(
      await buyer.request('/api/v1/stores/store-yamada/dashboard'),
      200,
    );
    await expectStatus(await guest.request('/api/v1/stores/missing'), 404);
  });

  it('limits recent transactions to five while counting all historical statuses in sales totals', async () => {
    for (let index = 0; index < 6; index++) {
      await test.db.execute(
        `INSERT INTO products
          (product_id, store_id, user_id, name, description, price, stock,
           status, category, theme, emoji, created_at, updated_at)
         VALUES (?, 'store-mine', 'user-seller', ?, '', 1000, 0,
                 'sold', 'hobby', 'forest', '📦', ?, ?)`,
        [
          `history-product-${index}`,
          `履歴商品 ${index}`,
          `2026-08-0${index + 1} 00:00:00`,
          `2026-08-0${index + 1} 00:00:00`,
        ],
      );
      await test.db.execute(
        'INSERT INTO purchase_transactions (transaction_id, request_id, product_id, buyer_user_id, seller_user_id, source, amount, status, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
        [
          `history-${index}`,
          `history-request-${index}`,
          `history-product-${index}`,
          'user-buyer',
          'user-seller',
          'web',
          1000,
          'paid',
          `2026-08-0${index + 1} 00:00:00`,
          `2026-08-0${index + 1} 00:00:00`,
        ],
      );
    }
    const { data } = await body(
      await seller.request('/api/v1/stores/store-mine/dashboard'),
    );
    expect(data.stats).toMatchObject({
      salesCount: 7,
      salesAmount: 10200,
      webSalesCount: 6,
      minecraftSalesCount: 1,
    });
    expect(
      data.recentTransactions.map(
        (transaction: { id: string }) => transaction.id,
      ),
    ).toEqual([
      'history-5',
      'history-4',
      'history-3',
      'history-2',
      'history-1',
    ]);
  });

  it('scopes transactions to the current buyer or seller and protects unrelated detail', async () => {
    for (const [client, userId] of [
      [buyer, 'user-buyer'],
      [seller, 'user-seller'],
    ] as const) {
      const result = await body(
        await client.request(`/api/v1/transactions?userId=${userId}`),
      );
      expect(result.data).toHaveLength(1);
      expect(result.data[0]).toMatchObject({
        id: 'transaction-demo',
        source: 'minecraft',
        status: 'shipping',
        createdAt: '2026-07-21T08:30:00.000000Z',
      });
      expect(
        (
          await body(
            await client.request('/api/v1/transactions/transaction-demo'),
          )
        ).data,
      ).toEqual(result.data[0]);
    }
    expect(
      (
        await body(
          await buyer.request('/api/v1/transactions?userId=user-seller'),
          422,
        )
      ).errors,
    ).toHaveProperty('userId');
    expect(
      (
        await body(
          await buyer.request('/api/v1/transactions?userId=missing'),
          422,
        )
      ).errors,
    ).toHaveProperty('userId');
    await expectStatus(await guest.request('/api/v1/auth/csrf-cookie'), 204);
    await expectStatus(
      await guest.json('/api/v1/auth/register', 'POST', {
        username: 'other_user',
        displayName: 'Other User',
        password: 'password-123',
      }),
      201,
    );
    expect(
      (await body(await guest.request('/api/v1/transactions'))).data,
    ).toEqual([]);
    await expectStatus(
      await guest.request('/api/v1/transactions/transaction-demo'),
      403,
    );
    await expectStatus(
      await guest.request('/api/v1/transactions/missing'),
      404,
    );
  });

  it('returns 404 for the removed user directory with or without authentication', async () => {
    for (const target of [guest, buyer]) {
      const response = await target.request('/api/v1/users');
      await expectStatus(response, 404);
      expect(await response.json()).toEqual({ message: 'Not found.' });
    }
  });
});
