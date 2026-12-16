export type ValidationErrors = Record<string, string[]>;

export class HttpError extends Error {
  readonly status: number;
  readonly code?: string;
  readonly errors?: ValidationErrors;

  constructor(
    status: number,
    message: string,
    options: { code?: string; errors?: ValidationErrors } = {},
  ) {
    super(message);
    this.name = 'HttpError';
    this.status = status;
    this.code = options.code;
    this.errors = options.errors;
  }
}

export class ValidationError extends HttpError {
  constructor(errors: ValidationErrors) {
    const messages = Object.values(errors).flat();
    const additional = messages.length - 1;
    const suffix =
      additional > 0
        ? ` (and ${additional} more error${additional === 1 ? '' : 's'})`
        : '';
    super(422, `${messages[0] ?? 'The given data was invalid.'}${suffix}`, {
      errors,
    });
    this.name = 'ValidationError';
  }
}

export function notFound(): never {
  throw new HttpError(404, 'Not Found');
}

export function minecraftStoreNotFound(): never {
  throw new HttpError(404, '店舗が見つかりません。', {
    code: 'MINECRAFT_STORE_NOT_FOUND',
  });
}

export function productNotFound(): never {
  throw new HttpError(404, '商品が見つかりません。');
}

export function purchaseResultNotFound(): never {
  throw new HttpError(404, '購入結果が見つかりません。');
}

export function minecraftLinkCodeNotFound(): never {
  throw new HttpError(404, 'Minecraft連携コードが見つかりません。', {
    code: 'MINECRAFT_LINK_CODE_NOT_FOUND',
  });
}

export function minecraftLinkCodeExpired(): never {
  throw new HttpError(410, 'Minecraft連携コードの有効期限が切れています。', {
    code: 'MINECRAFT_LINK_CODE_EXPIRED',
  });
}

export function minecraftLinkCodeUsed(): never {
  throw new HttpError(409, 'Minecraft連携コードはすでに使用されています。', {
    code: 'MINECRAFT_LINK_CODE_USED',
  });
}

export function minecraftAccountAlreadyLinked(): never {
  throw new HttpError(409, 'Minecraftアカウントはすでに連携されています。', {
    code: 'MINECRAFT_ACCOUNT_ALREADY_LINKED',
  });
}

export function minecraftUuidAlreadyLinked(): never {
  throw new HttpError(
    409,
    'このMinecraftアカウントはすでに連携されています。',
    {
      code: 'MINECRAFT_UUID_ALREADY_LINKED',
    },
  );
}

export function minecraftAccountNotLinked(): never {
  throw new HttpError(409, 'Minecraftアカウントが連携されていません。', {
    code: 'MINECRAFT_ACCOUNT_NOT_LINKED',
  });
}

export function minecraftPurchaseProductNotFound(): never {
  throw new HttpError(404, '商品が見つかりません。', {
    code: 'PRODUCT_NOT_FOUND',
  });
}

export function minecraftPurchaseResultNotFound(): never {
  throw new HttpError(404, '購入結果が見つかりません。', {
    code: 'MINECRAFT_PURCHASE_RESULT_NOT_FOUND',
  });
}

export function selfPurchase(): never {
  const message = '自分が出品した商品は購入できません。';
  throw new HttpError(422, message, {
    code: 'SELF_PURCHASE',
    errors: { buyerId: [message] },
  });
}

export function outOfStock(): never {
  throw new HttpError(409, 'この商品は売り切れのため購入できません。', {
    code: 'OUT_OF_STOCK',
  });
}

export function requestIdConflict(): never {
  const message = '同じrequestIdが別の購入内容ですでに使用されています。';
  throw new HttpError(409, message, {
    code: 'REQUEST_ID_CONFLICT',
    errors: { requestId: [message] },
  });
}

export function listingRequestIdConflict(): never {
  const message = '同じrequestIdが別の出品内容ですでに使用されています。';
  throw new HttpError(409, message, {
    code: 'REQUEST_ID_CONFLICT',
    errors: {
      requestId: ['別の出品操作には新しいrequestIdを使用してください。'],
    },
  });
}

export function listingRequestRetired(): never {
  throw new HttpError(
    409,
    'このrequestIdで作成した商品は削除済みです。新しい出品操作を開始してください。',
    { code: 'LISTING_REQUEST_RETIRED' },
  );
}

export function userStoreNotReady(): never {
  throw new HttpError(409, '出品できる店舗が準備されていません。', {
    code: 'USER_STORE_NOT_READY',
  });
}

export function purchaseStoreNotReady(): never {
  throw new HttpError(409, '購入に必要な店舗が準備されていません。', {
    code: 'USER_STORE_NOT_READY',
  });
}
