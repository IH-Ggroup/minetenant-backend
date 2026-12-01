export const productCategories = [
  'fashion',
  'interior',
  'hobby',
  'accessory',
  'tool',
] as const;
export const productThemes = [
  'ocean',
  'forest',
  'amethyst',
  'sunset',
  'sand',
  'moss',
] as const;

export type ProductCategory = (typeof productCategories)[number];
export type ProductTheme = (typeof productThemes)[number];
export type ProductStatus = 'available' | 'sold';
export type PurchaseSource = 'web' | 'minecraft';
export type Timestamp = string | Date | null;
export type UserRole = 'buyer' | 'seller';

/** Canonical lowercase UUID values stored for Minecraft account linking. */
export type MinecraftUuid = string & { readonly __brand: 'MinecraftUuid' };
/** UUID v4 used to look up a one-time link code. */
export type MinecraftLinkCodeId = string & {
  readonly __brand: 'MinecraftLinkCodeId';
};
/** SHA-256 digest stored as exactly 32 binary bytes, never as a raw code. */
export type MinecraftLinkCodeHash = Uint8Array & {
  readonly __brand: 'MinecraftLinkCodeHash';
};
export type MinecraftLinkTimestamp = string | Date;

export interface MinecraftLinkRow {
  user_id: string;
  minecraft_uuid: MinecraftUuid;
  created_at: MinecraftLinkTimestamp;
}

export interface MinecraftLinkCodeRow {
  code_id: MinecraftLinkCodeId;
  user_id: string;
  code_hash: MinecraftLinkCodeHash;
  expires_at: MinecraftLinkTimestamp;
  consumed_at: MinecraftLinkTimestamp | null;
  created_at: MinecraftLinkTimestamp;
}

/** Transitional auth row used only by username-based session endpoints. */
export interface SessionUserRow {
  user_id: string;
  username: string | null;
  display_name: string | null;
  password_hash: string | null;
  role: UserRole;
  store_id: string | null;
}

/** Public user contract shared by register, login and me. */
export interface SessionUser {
  readonly id: string;
  readonly username: string;
  readonly displayName: string;
  readonly role: UserRole;
  readonly roleLabel: '購入者' | '出品者';
  readonly avatarInitial: string;
  readonly storeId: string | null;
}

export interface StoreRow {
  store_id: string;
  user_id: string;
  name: string;
  description: string;
  level: number;
  points: number;
  sync_status: 'connected' | 'syncing' | 'offline';
  created_at?: Timestamp;
  updated_at?: Timestamp;
}

export interface ProductRow {
  product_id: string;
  store_id: string;
  user_id: string;
  name: string;
  description: string;
  price: number;
  /** @deprecated Remove after all readers and writers migrate in #93. */
  stock: number;
  status: ProductStatus;
  category: ProductCategory;
  theme: ProductTheme;
  emoji: string;
  listing_request_id: string | null;
  listing_request_fingerprint: string | null;
  deleted_at: Timestamp;
  created_at: Timestamp;
  updated_at?: Timestamp;
}

export interface TransactionRow {
  transaction_id: string;
  request_id: string;
  product_id: string;
  buyer_user_id: string;
  seller_user_id: string;
  source: PurchaseSource;
  amount: number;
  status: 'paid' | 'shipping' | 'complete';
  created_at: Timestamp;
  updated_at?: Timestamp;
}

export type BuildJobStatus = 'pending' | 'leased' | 'completed' | 'failed';
export type BuildJobFailureCode =
  | 'TEMPLATE_NOT_AVAILABLE'
  | 'PLOT_NOT_REGISTERED'
  | 'PLOT_NOT_READY'
  | 'WORLD_APPLY_FAILED'
  | 'SERVER_STATE_CONFLICT'
  | 'LEASE_RETRY_EXHAUSTED';

export interface BuildJobRow {
  build_job_id: string;
  store_id: string;
  job_kind: 'initial_build' | 'level_upgrade';
  target_level: number;
  template_id: 'minetenant:store/lv1' | 'minetenant:store/lv2_upgrade';
  trigger_kind: 'initial_listing' | 'manual_request';
  trigger_request_id: string;
  status: BuildJobStatus;
  lease_token_hash: Buffer | null;
  lease_expires_at: Timestamp;
  attempt_count: number;
  retry_count: number;
  failure_code: BuildJobFailureCode | null;
  completed_at: Timestamp;
  failed_at: Timestamp;
  created_at: Timestamp;
  updated_at: Timestamp;
}

export interface CreateProductInput {
  requestId: string;
  sellerId: string;
  name: string;
  description: string;
  price: number;
  category: ProductCategory;
  theme: ProductTheme;
  emoji: string;
}

export interface PurchaseInput {
  productId: string;
  buyerId: string;
  source: PurchaseSource;
  requestId: string;
}
