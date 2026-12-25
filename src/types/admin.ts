export type AdminRole = 'OWNER' | 'ADMIN' | 'OPERATOR';

export interface AdminSession {
  id: number;
  username: string;
  name: string;
  role: AdminRole;
  permissions: string[];
}

export interface PaginationInfo {
  page: number;
  limit: number;
  total: number;
  totalPages: number;
}

export interface OverviewData {
  metrics: {
    todayCount: number;
    monthCount: number;
    successCount: number;
    failedCount: number;
    pendingCount: number;
    expiredCount: number;
    totalRevenue: number;
    totalRefunds: number;
    refundCount: number;
    pendingSupplierJobs: number;
    lastPriceSync: {
      id: number;
      started_at: string;
      completed_at: string | null;
      status: string;
      success_count: number;
      failure_count: number;
    } | null;
    lastBackup: {
      id: number;
      file_name: string;
      file_size_bytes: number;
      status: string;
      created_at: string;
      completed_at: string | null;
    } | null;
  };
  maintenanceMode: boolean;
  services: {
    backend: { status: string };
    database: { status: string };
    whatsapp: {
      enabled: boolean;
      state: string;
      hasSavedSession: boolean;
      reconnectAttempts: number;
      lastError: string | null;
      connectedAt: string | null;
    };
    telegram: {
      enabled: boolean;
      tokenConfigured: boolean;
      state: string;
      mode?: string;
      webhookUrl?: string | null;
      webhookPath?: string;
      botUsername: string | null;
      lastError: string | null;
      startedAt: string | null;
    };
    scheduler: {
      running: boolean;
      startedAt: string | null;
      lastPaymentPollAt: string | null;
      lastSupplierPollAt: string | null;
      lastReconciliationAt: string | null;
      lastNotificationRunAt: string | null;
      lastMemoryCleanupAt?: string | null;
      lastProductSyncAt?: string | null;
      productAutoRefreshSummary?: string;
    };
    digiflazz: { configured: boolean; syncRunning: boolean };
    notifications: { pending: number | null; sent: number | null; failed: number | null };
  };
  config: SafeConfigSummary;
}

export interface SafeConfigSummary {
  nodeEnv: string;
  port: number;
  timezone: string;
  logLevel: string;
  transaction: {
    invoiceExpiryMinutes: number;
    cooldownSeconds: number;
  };
  accountLinking: {
    codeExpiryMinutes: number;
    maxAttempts: number;
  };
  scheduler: {
    paymentPollIntervalSeconds: number;
    supplierPollIntervalSeconds: number;
    reconciliationIntervalSeconds: number;
    notificationRetryIntervalSeconds: number;
  };
  backup: {
    enabled: boolean;
    cron: string;
    retentionDays: number;
    telegramChatConfigured?: boolean;
    telegramReady?: boolean;
    encryptionConfigured?: boolean;
    encryptionSource?: 'BACKUP_PASSWORD' | 'DASHBOARD_AUTH_PASSWORD' | 'NONE';
  };
  digiflazz: {
    baseUrl: string;
    timeoutMs: number;
    priceSyncCron: string;
    priceSyncIntervalMinutes?: number | null;
    webhookPath?: string;
    webhookUrl?: string;
    webhookConfigured?: boolean;
  };
  paymentGateway: {
    baseUrl: string;
    timeoutMs: number;
  };
  readiness: {
    dashboardAuthConfigured: boolean;
    myzzstore: {
      configured: boolean;
      apiSpecConfigured: boolean;
      baseUrl: string;
      missingFields: string[];
    };
    digiflazz: {
      configured: boolean;
      baseUrl: string;
      missingFields: string[];
    };
    whatsapp: { enabled: boolean; sessionDir: string };
    telegram: { enabled: boolean; tokenConfigured: boolean };
  };
  logChannels?: {
    whatsapp?: {
      serviceLog?: boolean;
      transactionLog?: boolean;
      successLog?: boolean;
      failedLog?: boolean;
      testimony?: boolean;
      outboundIpLog?: boolean;
    };
    telegram?: {
      serviceLog?: boolean;
      transactionLog?: boolean;
      successLog?: boolean;
      failedLog?: boolean;
      testimony?: boolean;
      outboundIpLog?: boolean;
      backupLog?: boolean;
      infoChannel?: boolean;
      pricelistChannel?: boolean;
    };
  };
}

export interface DigiflazzBalanceResult {
  configured: boolean;
  ok: boolean;
  balance?: number | null;
  errorMessage?: string | null;
  checkedAt: string;
}

export interface DigiflazzDepositTicket {
  id: number;
  ticket_id: string;
  requested_amount: number;
  transfer_amount: number;
  bank: string;
  payment_method: string | null;
  account_no: string | null;
  notes: string | null;
  owner_name: string;
  rc: string | null;
  actor_id: string;
  actor_role: string;
  source_platform: 'DASHBOARD' | 'TELEGRAM';
  created_at: string;
}

export interface DigiflazzDepositChannel {
  code: string;
  label: string;
  fullLabel: string;
  category: 'PERUSAHAAN' | 'PERORANGAN';
}

export interface DigiflazzDepositInfo {
  configured: boolean;
  supportedBanks: string[];
  channels?: DigiflazzDepositChannel[];
  savedOwnerName: string | null;
  defaultOwnerName?: string;
  tickets: DigiflazzDepositTicket[];
}

export interface BalanceAdjustmentRequestItem {
  id: number;
  request_id: string;
  customer_id: number;
  customer_display_id?: string;
  transaction_id: string | null;
  entry_type: 'MANUAL_ADJUSTMENT_CREDIT' | 'MANUAL_ADJUSTMENT_DEBIT';
  amount: number;
  reason: string;
  requested_by_actor: string;
  requested_by_role: string;
  requested_platform: string;
  status: 'PENDING' | 'APPROVED' | 'REJECTED';
  approved_by: string | null;
  decision_note: string | null;
  ledger_id: string | null;
  created_at: string;
  decided_at: string | null;
}

export interface TransactionItem {
  id: number;
  transaction_id: string;
  customer_id: number;
  customer_code: string;
  customer_display_id?: string;
  platform: string;
  product_sku_snapshot: string;
  product_name_snapshot: string;
  supplier_price_snapshot: number;
  margin_snapshot: number;
  coupon_code_snapshot: string | null;
  discount_snapshot: number;
  payment_amount: number;
  payment_status: string;
  supplier_status: string;
  transaction_status: string;
  gateway_reference: string | null;
  supplier_reference: string | null;
  supplier_sn: string | null;
  supplier_message: string | null;
  destination: string;
  destination_masked: string;
  created_at: string;
  updated_at: string;
  expired_at: string | null;
  paid_at: string | null;
  completed_at: string | null;
}

export interface MarginTierItem {
  maxCost: number | null;
  type: 'FIXED' | 'PERCENT';
  value: number;
  maxMargin?: number | null;
}

export interface CategoryItem {
  id: number;
  name: string;
  slug: string;
  margin_type: 'FIXED' | 'PERCENT' | null;
  margin_value: number | null;
  max_margin: number | null;
  margin_tiers_json?: string | null;
  status: 'ACTIVE' | 'INACTIVE';
}

export interface ProductItem {
  id: number;
  sku: string;
  name: string;
  description?: string | null;
  category_id: number | null;
  category_name?: string | null;
  brand: string | null;
  supplier_price: number;
  selling_price: number;
  margin_type: 'FIXED' | 'PERCENT' | null;
  margin_value: number | null;
  max_margin: number | null;
  status: 'ACTIVE' | 'INACTIVE';
  is_available: number;
  last_price_sync_at: string | null;
}

export type ProductAutoRefreshMode = 'DISABLED' | 'INTERVAL' | 'DAILY_TIME' | 'CRON';

export interface ProductAutoRefreshConfig {
  mode: ProductAutoRefreshMode;
  intervalMinutes: number;
  dailyTime: string;
  cronExpression: string;
  updatedAt: string | null;
}

export interface ProductAutoRefreshState {
  config: ProductAutoRefreshConfig;
  summary: string;
  timezone: string;
  digiflazzConfigured: boolean;
  syncRunning: boolean;
  lastProductSyncAt: string | null;
}

export interface CouponItem {
  id: number;
  code: string;
  name: string;
  description: string | null;
  discount_type: 'FIXED' | 'PERCENT';
  discount_value: number;
  min_purchase: number;
  max_discount: number | null;
  claim_limit: number | null;
  claimed_count: number;
  per_customer_limit: number;
  scope_type: 'ALL' | 'CATEGORY' | 'PRODUCT';
  starts_at: string;
  expires_at: string;
  status: 'ACTIVE' | 'INACTIVE';
}

export interface CouponRequestItem {
  id: number;
  request_id: string;
  coupon_code: string;
  requested_by_actor: string;
  requested_by_role: string;
  requested_platform: string;
  status: 'PENDING' | 'APPROVED' | 'REJECTED';
  approved_by: string | null;
  decision_note: string | null;
  created_coupon_id: number | null;
  created_at: string;
  decided_at: string | null;
  payload?: {
    name?: string;
    discountType?: 'FIXED' | 'PERCENT';
    discountValue?: number;
    minPurchase?: number;
    maxDiscount?: number | null;
    claimLimit?: number | null;
    expiresAt?: string;
  };
}

export interface RefundItem {
  id: number;
  transaction_id: string;
  customer_id: number;
  customer_code: string;
  customer_display_id?: string;
  product_name_snapshot: string;
  amount: number;
  reason: string;
  status: string;
  approved_by: string;
  processed_at: string;
}

export interface RefundLedgerItem {
  id: number;
  ledger_id: string;
  customer_id: number;
  customer_code: string;
  customer_display_id?: string;
  transaction_id: string | null;
  entry_type: string;
  amount: number;
  description: string;
  actor_id: string;
  actor_source: string;
  created_at: string;
}

export interface CustomerIdentityItem {
  id: number;
  customer_id: number;
  platform: 'WHATSAPP' | 'TELEGRAM' | 'DASHBOARD';
  platform_user_id: string;
  platform_username: string | null;
  linked_at: string;
  created_at: string;
}

export interface CustomerUserItem {
  id: number;
  customer_code: string;
  display_user_id?: string;
  status: 'ACTIVE' | 'SUSPENDED';
  created_at: string;
  updated_at: string;
  total_transactions: number;
  success_transactions: number;
  total_spent: number;
  last_transaction_at: string | null;
  refund_balance: number;
  identities: CustomerIdentityItem[];
}

export interface OutboundIpHistoryEntry {
  ip: string;
  firstSeenAt: string;
  lastSeenAt: string;
  hitCount: number;
}

export interface OutboundIpMonitorSummary {
  enabled: boolean;
  intervalSeconds: number;
  state: {
    currentIp: string | null;
    previousIp: string | null;
    knownIps: OutboundIpHistoryEntry[];
    lastCheckedAt: string | null;
    lastChangedAt: string | null;
    lastError: string | null;
    changeCount: number;
  };
  target: {
    mode: 'GROUP' | 'ADMIN_DM_FALLBACK';
    platform: 'TELEGRAM' | 'WHATSAPP';
    recipientId: string | null;
    recipientCount: number;
    source: 'OVERRIDE' | 'ENV_DEDICATED' | 'ENV_SERVICE_LOG' | 'ADMIN_DM_FALLBACK';
    hasOverride: boolean;
  };
}

export interface ReferralConfig {
  enabled: boolean;
  commissionMode: 'PERCENT_MARGIN' | 'FIXED';
  commissionPercent: number;
  commissionFixed: number;
  minMargin: number;
  maxCommissionPerTx: number;
  maxRewardedTxPerInvitee: number;
  claimWindowHours: number;
  updatedAt: string | null;
}

export interface ReferralCommissionItem {
  commission_id: string;
  referrer_customer_id: number;
  referred_customer_id: number;
  referrer_display_id: string;
  referred_display_id: string;
  transaction_id: string;
  transaction_amount: number;
  margin_snapshot: number;
  commission_amount: number;
  ledger_id: string;
  product_name_snapshot: string | null;
  created_at: string;
}

export interface ReferralAdminOverview {
  config: ReferralConfig;
  stats: {
    totalReferrers: number;
    totalReferredCustomers: number;
    totalCommissionTransactions: number;
    totalCommissionPaid: number;
  };
  recentCommissions: ReferralCommissionItem[];
}

export type LoyaltyTier = 'Member' | 'Silver' | 'Gold' | 'Platinum';

export interface LoyaltyTierRule {
  maintainAmount: number;
  upgradeAmount: number;
  earnPer1000: number;
}

export interface LoyaltyConfig {
  enabled: boolean;
  pointValueRupiah: number;
  minRedeemPoints: number;
  maxRedeemMarginPercent: number;
  resetMonth: number;
  resetDay: number;
  tiers: Record<LoyaltyTier, LoyaltyTierRule>;
  updatedAt: string;
}

export interface LoyaltyAdminOverview {
  config: LoyaltyConfig;
  stats: {
    totalActivePoints: number;
    totalEarnedPoints: number;
    totalRedeemedPoints: number;
    tierCounts: Record<LoyaltyTier, number>;
  };
}

export interface CustomerChannelsConfig {
  requireInfoJoin: boolean;
  notifyMaintenance: boolean;
  notifyNewProducts: boolean;
  notifyUnavailableProducts: boolean;
  notifyRestoredProducts: boolean;
  notifyPriceChanges: boolean;
  dailyPricelistEnabled: boolean;
  dailyPricelistTime: string;
  useImageCards: boolean;
  excludedPricelistCategoryIds: number[];
  updatedAt: string | null;
}

export interface CustomerChannelsOverview {
  config: CustomerChannelsConfig;
  effective: {
    infoChatId: string | null;
    infoSource: 'ENV' | 'UNCONFIGURED';
    infoJoinUrl: string | null;
    infoInviteUrlSource: 'ENV' | 'AUTO' | 'UNCONFIGURED';
    forceJoinActive: boolean;
    pricelistChatId: string | null;
    pricelistSource: 'ENV' | 'UNCONFIGURED';
  };
  availableCategories: Array<{ id: number; name: string }>;
  lastDailyPricelistSentAt: string | null;
}

export interface ForceJoinStatusResponse {
  active: boolean;
  requireInfoJoin: boolean;
  infoChatId: string | null;
  infoJoinUrl: string | null;
  infoInviteUrlSource: 'ENV' | 'AUTO' | 'UNCONFIGURED';
  botConnected: boolean;
  botUsername: string | null;
  checked: boolean;
  isAdmin: boolean;
  status: string | null;
  errorMessage?: string;
  checkedAt: string;
}
