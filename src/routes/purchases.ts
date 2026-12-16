import { Hono, type Context, type MiddlewareHandler } from 'hono';
import type { Database } from '../db.js';
import {
  HttpError,
  minecraftAccountNotLinked,
  minecraftPurchaseResultNotFound,
  minecraftPurchaseProductNotFound,
  minecraftStoreNotFound,
  purchaseResultNotFound,
} from '../domain/errors.js';
import {
  serializeProduct,
  serializeTransaction,
  serializeTimestamp,
} from '../domain/serializers.js';
import type { TransactionRow } from '../domain/types.js';
import { parseBody, Validator } from '../domain/validation.js';
import {
  listMinecraftStoreProducts,
  listPublicProducts,
} from '../services/public-products.js';
import {
  findPurchaseResult,
  findMinecraftPurchaseResult,
  purchase,
  replayPurchase,
} from '../services/purchases.js';
import type { AppEnv } from '../types.js';

const purchaseRequestIdPattern = /^[A-Za-z0-9._:-]{1,100}$/;
const minecraftIdPattern = /^[A-Za-z0-9_-]{1,64}$/;
const minecraftUuidPattern = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;

function rejectUnexpectedFields(
  validator: Validator,
  data: Record<string, unknown>,
  allowedFields: ReadonlySet<string>,
): void {
  for (const field of Object.keys(data)) {
    if (!allowedFields.has(field))
      validator.add(field, 'この項目は指定できません。');
  }
}

function serializeMinecraftPurchase(transaction: TransactionRow) {
  return {
    id: transaction.transaction_id,
    requestId: transaction.request_id,
    productId: transaction.product_id,
    amount: Number(transaction.amount),
    status: transaction.status,
    createdAt: serializeTimestamp(transaction.created_at),
  };
}

export function createPurchaseRoutes(
  db: Database,
  requireAuth: MiddlewareHandler<AppEnv>,
) {
  const routes = new Hono<AppEnv>();

  const webPurchase = async (c: Context<AppEnv>, routeProductId?: string) => {
    const userId = c.get('user')!.user_id;
    const data = await parseBody(c.req.raw, {
      preserveStrings: ['requestId'],
    });
    const validator = new Validator(data);
    const canonicalRoute = routeProductId !== undefined;
    rejectUnexpectedFields(
      validator,
      data,
      new Set(canonicalRoute ? ['requestId'] : ['productId', 'requestId']),
    );
    const bodyProductId = canonicalRoute
      ? undefined
      : validator.string('productId', {
          required: true,
          messages: { required: '購入する商品を指定してください。' },
        });
    const requestId = validator.string('requestId', {
      required: true,
      max: 255,
      messages: {
        required: '購入リクエストIDを指定してください。',
        max: '購入リクエストIDは255文字以内で指定してください。',
      },
    });
    validator.throwIfInvalid();

    const requestedProductId = routeProductId ?? bodyProductId!;
    const input = {
      productId: requestedProductId,
      buyerId: userId,
      source: 'web' as const,
      requestId: requestId!,
    };

    if (!purchaseRequestIdPattern.test(requestId!)) {
      const transaction = await replayPurchase(db, input);
      if (transaction)
        return c.json({ data: serializeTransaction(transaction) }, 200);
      validator.add(
        'requestId',
        '新しい購入リクエストIDは英数字と._:-のみを使い、100文字以内で指定してください。',
      );
      validator.throwIfInvalid();
    }

    const result = await purchase(db, input);
    return c.json(
      { data: serializeTransaction(result.transaction) },
      result.created ? 201 : 200,
    );
  };

  routes.post('/purchases', requireAuth, (c) => webPurchase(c));
  routes.post('/products/:product/purchases', requireAuth, (c) =>
    webPurchase(c, c.req.param('product')),
  );
  routes.get('/purchases/requests/:requestId', requireAuth, async (c) => {
    const transaction = await findPurchaseResult(
      db,
      c.req.param('requestId'),
      c.get('user')!.user_id,
    );
    if (!transaction) purchaseResultNotFound();
    return c.json({ data: serializeTransaction(transaction) });
  });

  routes.get('/minecraft/catalog', async (c) => {
    const products = await listPublicProducts(db);
    return c.json({ data: products.map(serializeProduct) });
  });

  routes.get('/minecraft/stores/:storeId/products', async (c) => {
    const storeId = c.req.param('storeId');
    const [store] = await db.query<{ store_id: string }>(
      'SELECT store_id FROM stores WHERE store_id = ? LIMIT 1',
      [storeId],
    );
    if (!store) minecraftStoreNotFound();

    const products = await listMinecraftStoreProducts(db, store.store_id);
    return c.json({
      data: products.map((product) => ({
        id: product.product_id,
        storeId: product.store_id,
        name: product.name,
        price: Number(product.price),
        status: product.status,
      })),
    });
  });

  routes.post('/minecraft/purchases', async (c) => {
    const data = await parseBody(c.req.raw, {
      preserveStrings: ['productId', 'requestId'],
    });
    const validator = new Validator(data);
    rejectUnexpectedFields(
      validator,
      data,
      new Set(['productId', 'requestId']),
    );
    const productId = validator.string('productId', {
      required: true,
      max: 64,
      messages: { required: '購入する商品を指定してください。' },
    });
    const requestId = validator.string('requestId', {
      required: true,
      max: 255,
      messages: {
        required: '購入リクエストIDを指定してください。',
        max: '購入リクエストIDは255文字以内で指定してください。',
      },
    });
    if (productId !== undefined && !minecraftIdPattern.test(productId))
      validator.add('productId', '商品IDの形式が正しくありません。');
    const minecraftUuid = c.req.header('X-MineTenant-Player-UUID');
    if (!minecraftUuid || !minecraftUuidPattern.test(minecraftUuid))
      validator.add(
        'minecraftUuid',
        'Minecraft UUIDの形式が正しくありません。',
      );
    validator.throwIfInvalid();

    const [buyer] = await db.query<{ user_id: string }>(
      'SELECT user_id FROM minecraft_links WHERE minecraft_uuid = ? LIMIT 1',
      [minecraftUuid],
    );
    if (!buyer) minecraftAccountNotLinked();

    const input = {
      productId: productId!,
      buyerId: buyer.user_id,
      requestId: requestId!,
      source: 'minecraft' as const,
    };
    if (!purchaseRequestIdPattern.test(requestId!)) {
      const transaction = await replayPurchase(db, input);
      if (transaction)
        return c.json({ data: serializeMinecraftPurchase(transaction) }, 200);
      validator.add(
        'requestId',
        '新しい購入リクエストIDは英数字と._:-のみを使い、100文字以内で指定してください。',
      );
      validator.throwIfInvalid();
    }

    const result = await (async () => {
      try {
        return await purchase(db, input);
      } catch (error) {
        if (error instanceof HttpError && error.status === 404)
          minecraftPurchaseProductNotFound();
        throw error;
      }
    })();
    return c.json(
      { data: serializeMinecraftPurchase(result.transaction) },
      result.created ? 201 : 200,
    );
  });

  routes.get('/minecraft/purchases/requests/:requestId', async (c) => {
    const validator = new Validator({});
    const minecraftUuid = c.req.header('X-MineTenant-Player-UUID');
    if (!minecraftUuid || !minecraftUuidPattern.test(minecraftUuid))
      validator.add(
        'minecraftUuid',
        'Minecraft UUIDの形式が正しくありません。',
      );
    validator.throwIfInvalid();

    const requestId = c.req.param('requestId');
    if (requestId.length < 1 || requestId.length > 255)
      minecraftPurchaseResultNotFound();
    const [buyer] = await db.query<{ user_id: string }>(
      'SELECT user_id FROM minecraft_links WHERE minecraft_uuid = ? LIMIT 1',
      [minecraftUuid],
    );
    if (!buyer) minecraftAccountNotLinked();

    const transaction = await findMinecraftPurchaseResult(
      db,
      requestId,
      buyer.user_id,
    );
    if (!transaction) minecraftPurchaseResultNotFound();
    return c.json({ data: serializeMinecraftPurchase(transaction) });
  });

  return routes;
}
