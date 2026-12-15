import { getDb } from '../database/connection';
import { TRANSACTION_STATUSES } from '../domain/state-machine';
import { checkAdminPermission, resolveAdminByPlatform } from './admin.service';

export class ReceiptApiError extends Error {
  public readonly statusCode: 400 | 401 | 403 | 404 | 429 | 500;

  constructor(statusCode: 400 | 401 | 403 | 404 | 429 | 500, message: string) {
    super(message);
    this.name = 'ReceiptApiError';
    this.statusCode = statusCode;
  }
}

export type NormalizedReceiptStatus = 'SUCCESS' | 'PENDING' | 'FAILED';

export const BOT_USAGE_EVENT_TYPES = [
  'RECEIPT_LOOKUP',
  'HISTORY_VIEW',
  'RECEIPT_IMAGE_RENDER',
  'ADMIN_LOOKUP',
  'ADMIN_STATS_VIEW',
] as const;

export type BotUsageEventType = (typeof BOT_USAGE_EVENT_TYPES)[number];

const BOT_USAGE_EVENT_SET = new Set<string>(BOT_USAGE_EVENT_TYPES);
const RAW_TX_STATUS_SET = new Set<string>(TRANSACTION_STATUSES);

const FAILED_GROUP_STATUSES = [
  'FAILED',
  'EXPIRED',
  'CANCELLED',
  'REFUNDED',
  'REFUND_PENDING',
] as const;

const PENDING_GROUP_STATUSES = [
  'CREATED',
  'PENDING_PAYMENT',
  'PAYMENT_PROCESSING',
  'PAID',
  'PAID_PROCESSING',
  'SUPPLIER_PENDING',
  'SUPPLIER_PROCESSING',
  'UNKNOWN',
] as const;

const FAILED_GROUP_SET = new Set<string>(FAILED_GROUP_STATUSES);

export interface ReceiptItemDto {
  transactionId: string;
  status: NormalizedReceiptStatus;
  rawStatus: string;
  paymentStatus: string;
  supplierStatus: string;
  platform: 'WHATSAPP' | 'TELEGRAM' | 'DASHBOARD';
  productName: string;
  sku: string;
  targetNumber: string;
  paymentMethod: string;
  totalAmount: number;
  discountAmount: number;
  couponCode: string | null;
  sn: string | null;
  supplierMessage: string | null;
  createdAt: string;
  paidAt: string | null;
  completedAt: string | null;
  expiredAt: string | null;
}

export interface AdminReceiptItemDto extends ReceiptItemDto {
  userId: string;
  telegramUserId: string | null;
  telegramUsername: string | null;
}

export interface ReceiptPaginationDto {
  cursor: string | null;
  nextCursor: string | null;
  prevCursor: string | null;
  hasMore: boolean;
  limit: number;
}

interface SqlReceiptRow {
  id: number;
  transaction_id: string;
  customer_id: number;
  platform: 'WHATSAPP' | 'TELEGRAM' | 'DASHBOARD';
  product_sku_snapshot: string;
  product_name_snapshot: string;
  coupon_code_snapshot: string | null;
  discount_snapshot: number;
  payment_amount: number;
  payment_method: string;
  payment_status: string;
  supplier_status: string;
  transaction_status: string;
  supplier_sn: string | null;
  supplier_message: string | null;
  destination: string;
  created_at: string;
  expired_at: string | null;
  paid_at: string | null;
  completed_at: string | null;
  telegram_user_id?: string | null;
  telegram_username?: string | null;
}

export function normalizeReceiptStatus(rawStatus: string): NormalizedReceiptStatus {
  if (rawStatus === 'SUCCESS') return 'SUCCESS';
  if (FAILED_GROUP_SET.has(rawStatus)) return 'FAILED';
  return 'PENDING';
}

function toCustomerReceiptDto(row: SqlReceiptRow): ReceiptItemDto {
  return {
    transactionId: row.transaction_id,
    status: normalizeReceiptStatus(row.transaction_status),
    rawStatus: row.transaction_status,
    paymentStatus: row.payment_status,
    supplierStatus: row.supplier_status,
    platform: row.platform,
    productName: row.product_name_snapshot,
    sku: row.product_sku_snapshot,
    targetNumber: row.destination,
    paymentMethod: row.payment_method,
    totalAmount: row.payment_amount,
    discountAmount: row.discount_snapshot ?? 0,
    couponCode: row.coupon_code_snapshot ?? null,
    sn: row.supplier_sn ?? null,
    supplierMessage: row.supplier_message ?? null,
    createdAt: row.created_at,
    paidAt: row.paid_at ?? null,
    completedAt: row.completed_at ?? null,
    expiredAt: row.expired_at ?? null,
  };
}

function toAdminReceiptDto(row: SqlReceiptRow): AdminReceiptItemDto {
  const cleanTgUsername = row.telegram_username ? row.telegram_username.replace(/^@+/, '') : null;
  return {
    ...toCustomerReceiptDto(row),
    userId: String(row.customer_id),
    telegramUserId: row.telegram_user_id ?? null,
    telegramUsername: cleanTgUsername || null,
  };
}

export function parseTelegramNumericId(value: unknown, fieldName: string): string {
  let raw = '';
  if (typeof value === 'string') {
    raw = value.trim();
  } else if (typeof value === 'number' && Number.isSafeInteger(value) && value > 0) {
    raw = String(value);
  }
  if (!raw || !/^\d{1,30}$/.test(raw)) {
    throw new ReceiptApiError(400, `Parameter ${fieldName} wajib diisi dengan ID Telegram numerik yang valid.`);
  }
  return raw;
}

function parseOptionalTelegramNumericId(value: unknown, fieldName: string): string | null {
  if (value === undefined || value === null || value === '') return null;
  return parseTelegramNumericId(value, fieldName);
}

function parseTransactionId(value: unknown): string {
  if (typeof value !== 'string') {
    throw new ReceiptApiError(400, 'Parameter transactionId wajib diisi.');
  }
  const clean = value.trim().toUpperCase();
  if (!clean || clean.length < 4 || clean.length > 64 || !/^[A-Z0-9_-]+$/.test(clean)) {
    throw new ReceiptApiError(400, 'Format transactionId tidak valid.');
  }
  return clean;
}

function parseUserId(value: unknown): number {
  let raw = '';
  if (typeof value === 'number' && Number.isSafeInteger(value) && value > 0) {
    raw = String(value);
  } else if (typeof value === 'string') {
    raw = value.trim();
  }
  if (!raw || !/^\d{1,15}$/.test(raw)) {
    throw new ReceiptApiError(400, 'Format userId tidak valid.');
  }
  const parsed = Number.parseInt(raw, 10);
  if (!Number.isSafeInteger(parsed) || parsed <= 0) {
    throw new ReceiptApiError(400, 'Format userId tidak valid.');
  }
  return parsed;
}

function parseCursor(value: unknown): { raw: string; id: number } | null {
  if (value === undefined || value === null || value === '') return null;
  let raw = '';
  if (typeof value === 'string') {
    raw = value.trim();
  } else if (typeof value === 'number' && Number.isSafeInteger(value) && value > 0) {
    raw = String(value);
  }
  if (!raw || raw.length > 40 || !/^\d{1,15}$/.test(raw)) {
    throw new ReceiptApiError(400, 'Parameter cursor tidak valid.');
  }
  const id = Number.parseInt(raw, 10);
  if (!Number.isSafeInteger(id) || id <= 0) {
    throw new ReceiptApiError(400, 'Parameter cursor tidak valid.');
  }
  return { raw: String(id), id };
}

function parseLimit(value: unknown, defaultLimit: number, maxLimit: number): number {
  if (value === undefined || value === null || value === '') return defaultLimit;
  const parsed =
    typeof value === 'number'
      ? value
      : typeof value === 'string' && /^-?\d+$/.test(value.trim())
        ? Number.parseInt(value.trim(), 10)
        : Number.NaN;
  if (!Number.isSafeInteger(parsed) || parsed < 1) {
    throw new ReceiptApiError(400, 'Parameter limit harus berupa bilangan bulat positif.');
  }
  return Math.min(maxLimit, parsed);
}

function parseDateOnly(value: unknown, fieldName: string): string | null {
  if (value === undefined || value === null || value === '') return null;
  if (typeof value !== 'string') {
    throw new ReceiptApiError(400, `Format ${fieldName} harus YYYY-MM-DD.`);
  }
  const clean = value.trim();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(clean)) {
    throw new ReceiptApiError(400, `Format ${fieldName} harus YYYY-MM-DD.`);
  }
  const [yStr, mStr, dStr] = clean.split('-');
  const y = Number.parseInt(yStr, 10);
  const m = Number.parseInt(mStr, 10);
  const d = Number.parseInt(dStr, 10);
  const dt = new Date(Date.UTC(y, m - 1, d));
  if (dt.getUTCFullYear() !== y || dt.getUTCMonth() !== m - 1 || dt.getUTCDate() !== d) {
    throw new ReceiptApiError(400, `Tanggal ${fieldName} tidak valid.`);
  }
  return clean;
}

function validateDateRange(dateFromRaw: unknown, dateToRaw: unknown): {
  dateFrom: string | null;
  dateTo: string | null;
  startUtcIso: string | null;
  endUtcIso: string | null;
} {
  const dateFrom = parseDateOnly(dateFromRaw, 'dateFrom');
  const dateTo = parseDateOnly(dateToRaw, 'dateTo');
  if (dateFrom && dateTo && dateFrom > dateTo) {
    throw new ReceiptApiError(400, 'Rentang tanggal tidak valid: dateFrom melebihi dateTo.');
  }
  return {
    dateFrom,
    dateTo,
    // Store timezone is Asia/Jakarta (UTC+07:00 fixed)
    startUtcIso: dateFrom ? new Date(`${dateFrom}T00:00:00.000+07:00`).toISOString() : null,
    endUtcIso: dateTo ? new Date(`${dateTo}T23:59:59.999+07:00`).toISOString() : null,
  };
}

function toJakartaDateKey(isoUtc: string): string {
  const ms = Date.parse(isoUtc);
  if (!Number.isFinite(ms)) return isoUtc.slice(0, 10);
  return new Date(ms + 7 * 60 * 60 * 1000).toISOString().slice(0, 10);
}

function escapeSqlLike(raw: string): string {
  return raw.replace(/[\\%_]/g, '\\$&');
}

function assertAuthorizedReceiptAdmin(rawAdminTelegramId: unknown) {
  const adminTelegramId = parseTelegramNumericId(rawAdminTelegramId, 'adminTelegramId');
  const admin = resolveAdminByPlatform('TELEGRAM', adminTelegramId);
  if (
    !admin ||
    (!checkAdminPermission(admin, 'transactions:read') &&
      !checkAdminPermission(admin, 'overview:read'))
  ) {
    throw new ReceiptApiError(403, 'Akses admin ditolak.');
  }
  return admin;
}

const CUSTOMER_RECEIPT_COLUMNS = `
  t.id,
  t.transaction_id,
  t.customer_id,
  t.platform,
  t.product_sku_snapshot,
  t.product_name_snapshot,
  t.coupon_code_snapshot,
  t.discount_snapshot,
  t.payment_amount,
  t.payment_method,
  t.payment_status,
  t.supplier_status,
  t.transaction_status,
  t.supplier_sn,
  t.supplier_message,
  t.destination,
  t.created_at,
  t.expired_at,
  t.paid_at,
  t.completed_at
`;

const ADMIN_RECEIPT_COLUMNS = `
  ${CUSTOMER_RECEIPT_COLUMNS},
  ci.platform_user_id AS telegram_user_id,
  ci.platform_username AS telegram_username
`;

const CUSTOMER_OWNERSHIP_NOT_FOUND_MESSAGE =
  'Transaksi tidak ditemukan atau bukan milik akun Telegram Anda.';

/**
 * A. POST /api/internal/receipt/lookup
 */
export function lookupCustomerReceipt(input: {
  transactionId: unknown;
  telegramUserId: unknown;
}): { ok: true; receipt: ReceiptItemDto } {
  const transactionId = parseTransactionId(input.transactionId);
  const telegramUserId = parseTelegramNumericId(input.telegramUserId, 'telegramUserId');
  const db = getDb();

  const row = db
    .prepare(
      `SELECT ${CUSTOMER_RECEIPT_COLUMNS}
       FROM transactions t
       INNER JOIN customer_identities ci
         ON ci.customer_id = t.customer_id
       WHERE t.transaction_id = ?
         AND ci.platform = 'TELEGRAM'
         AND ci.platform_user_id = ?
       LIMIT 1`
    )
    .get(transactionId, telegramUserId) as SqlReceiptRow | undefined;

  if (!row) {
    throw new ReceiptApiError(404, CUSTOMER_OWNERSHIP_NOT_FOUND_MESSAGE);
  }

  return {
    ok: true,
    receipt: toCustomerReceiptDto(row),
  };
}

/**
 * B. POST /api/internal/receipt/history
 */
export function listCustomerReceiptHistory(input: {
  telegramUserId: unknown;
  limit?: unknown;
  cursor?: unknown;
}): { ok: true; items: ReceiptItemDto[]; pagination: ReceiptPaginationDto } {
  const telegramUserId = parseTelegramNumericId(input.telegramUserId, 'telegramUserId');
  const limit = parseLimit(input.limit, 5, 25);
  const cursor = parseCursor(input.cursor);
  const db = getDb();

  const where: string[] = [
    "ci.platform = 'TELEGRAM'",
    'ci.platform_user_id = ?',
  ];
  const args: unknown[] = [telegramUserId];

  if (cursor) {
    where.push('t.id < ?');
    args.push(cursor.id);
  }

  const rows = db
    .prepare(
      `SELECT ${CUSTOMER_RECEIPT_COLUMNS}
       FROM transactions t
       INNER JOIN customer_identities ci
         ON ci.customer_id = t.customer_id
       WHERE ${where.join(' AND ')}
       ORDER BY t.id DESC
       LIMIT ?`
    )
    .all(...args, limit + 1) as SqlReceiptRow[];

  const hasMore = rows.length > limit;
  const sliced = hasMore ? rows.slice(0, limit) : rows;
  const nextCursor =
    hasMore && sliced.length > 0 ? String(sliced[sliced.length - 1].id) : null;

  return {
    ok: true,
    items: sliced.map(toCustomerReceiptDto),
    pagination: {
      cursor: cursor ? cursor.raw : null,
      nextCursor,
      prevCursor: null,
      hasMore,
      limit,
    },
  };
}

/**
 * C. POST /api/internal/receipt/admin/lookup
 */
export function lookupAdminReceipts(input: {
  adminTelegramId: unknown;
  transactionId?: unknown;
  userId?: unknown;
  telegramUserId?: unknown;
}): {
  ok: true;
  matchType: 'transactionId' | 'userId' | 'telegramUserId';
  items: AdminReceiptItemDto[];
} {
  assertAuthorizedReceiptAdmin(input.adminTelegramId);

  const hasTx =
    input.transactionId !== undefined && input.transactionId !== null && String(input.transactionId).trim() !== '';
  const hasUserId =
    input.userId !== undefined && input.userId !== null && String(input.userId).trim() !== '';
  const hasTgId =
    input.telegramUserId !== undefined && input.telegramUserId !== null && String(input.telegramUserId).trim() !== '';

  const activeModes = [hasTx, hasUserId, hasTgId].filter(Boolean).length;
  if (activeModes !== 1) {
    throw new ReceiptApiError(
      400,
      'Admin lookup wajib menyertakan tepat satu parameter pencarian: transactionId, userId, atau telegramUserId.'
    );
  }

  const db = getDb();

  if (hasTx) {
    const transactionId = parseTransactionId(input.transactionId);
    const rows = db
      .prepare(
        `SELECT ${ADMIN_RECEIPT_COLUMNS}
         FROM transactions t
         LEFT JOIN customer_identities ci
           ON ci.customer_id = t.customer_id AND ci.platform = 'TELEGRAM'
         WHERE t.transaction_id = ?
         LIMIT 1`
      )
      .all(transactionId) as SqlReceiptRow[];

    if (rows.length === 0) {
      throw new ReceiptApiError(404, 'Transaksi tidak ditemukan.');
    }

    return {
      ok: true,
      matchType: 'transactionId',
      items: rows.map(toAdminReceiptDto),
    };
  }

  if (hasUserId) {
    const customerId = parseUserId(input.userId);
    const rows = db
      .prepare(
        `SELECT ${ADMIN_RECEIPT_COLUMNS}
         FROM transactions t
         LEFT JOIN customer_identities ci
           ON ci.customer_id = t.customer_id AND ci.platform = 'TELEGRAM'
         WHERE t.customer_id = ?
         ORDER BY t.id DESC
         LIMIT 25`
      )
      .all(customerId) as SqlReceiptRow[];

    if (rows.length === 0) {
      throw new ReceiptApiError(404, 'Transaksi untuk userId tersebut tidak ditemukan.');
    }

    return {
      ok: true,
      matchType: 'userId',
      items: rows.map(toAdminReceiptDto),
    };
  }

  const telegramUserId = parseTelegramNumericId(input.telegramUserId, 'telegramUserId');
  const rows = db
    .prepare(
      `SELECT ${ADMIN_RECEIPT_COLUMNS}
       FROM transactions t
       INNER JOIN customer_identities ci
         ON ci.customer_id = t.customer_id AND ci.platform = 'TELEGRAM'
       WHERE ci.platform_user_id = ?
       ORDER BY t.id DESC
       LIMIT 25`
    )
    .all(telegramUserId) as SqlReceiptRow[];

  if (rows.length === 0) {
    throw new ReceiptApiError(404, 'Transaksi untuk telegramUserId tersebut tidak ditemukan.');
  }

  return {
    ok: true,
    matchType: 'telegramUserId',
    items: rows.map(toAdminReceiptDto),
  };
}

/**
 * D. POST /api/internal/receipt/admin/history
 */
export function listAdminReceiptHistory(input: {
  adminTelegramId: unknown;
  limit?: unknown;
  cursor?: unknown;
  status?: unknown;
  dateFrom?: unknown;
  dateTo?: unknown;
  query?: unknown;
  userId?: unknown;
  telegramUserId?: unknown;
}): { ok: true; items: AdminReceiptItemDto[]; pagination: ReceiptPaginationDto } {
  assertAuthorizedReceiptAdmin(input.adminTelegramId);

  const limit = parseLimit(input.limit, 10, 25);
  const cursor = parseCursor(input.cursor);
  const range = validateDateRange(input.dateFrom, input.dateTo);

  const where: string[] = [];
  const args: unknown[] = [];

  if (cursor) {
    where.push('t.id < ?');
    args.push(cursor.id);
  }

  if (input.status !== undefined && input.status !== null && String(input.status).trim() !== '') {
    if (typeof input.status !== 'string') {
      throw new ReceiptApiError(400, 'Filter status tidak valid.');
    }
    const cleanStatus = input.status.trim().toUpperCase();
    if (cleanStatus === 'SUCCESS') {
      where.push("t.transaction_status = 'SUCCESS'");
    } else if (cleanStatus === 'FAILED') {
      where.push(
        `t.transaction_status IN (${FAILED_GROUP_STATUSES.map(() => '?').join(', ')})`
      );
      args.push(...FAILED_GROUP_STATUSES);
    } else if (cleanStatus === 'PENDING') {
      where.push(
        `t.transaction_status IN (${PENDING_GROUP_STATUSES.map(() => '?').join(', ')})`
      );
      args.push(...PENDING_GROUP_STATUSES);
    } else if (RAW_TX_STATUS_SET.has(cleanStatus)) {
      where.push('t.transaction_status = ?');
      args.push(cleanStatus);
    } else {
      throw new ReceiptApiError(400, 'Filter status tidak valid.');
    }
  }

  if (range.startUtcIso) {
    where.push('t.created_at >= ?');
    args.push(range.startUtcIso);
  }
  if (range.endUtcIso) {
    where.push('t.created_at <= ?');
    args.push(range.endUtcIso);
  }

  if (input.userId !== undefined && input.userId !== null && String(input.userId).trim() !== '') {
    const customerId = parseUserId(input.userId);
    where.push('t.customer_id = ?');
    args.push(customerId);
  }

  const tgFilter = parseOptionalTelegramNumericId(input.telegramUserId, 'telegramUserId');
  if (tgFilter) {
    where.push('ci.platform_user_id = ?');
    args.push(tgFilter);
  }

  if (input.query !== undefined && input.query !== null && String(input.query).trim() !== '') {
    if (typeof input.query !== 'string') {
      throw new ReceiptApiError(400, 'Parameter query tidak valid.');
    }
    const cleanQuery = input.query.trim();
    if (cleanQuery.length > 100) {
      throw new ReceiptApiError(400, 'Parameter query maksimal 100 karakter.');
    }
    const likeTerm = `%${escapeSqlLike(cleanQuery)}%`;
    where.push(
      `(t.transaction_id LIKE ? ESCAPE '\\' OR t.destination LIKE ? ESCAPE '\\' OR t.product_sku_snapshot LIKE ? ESCAPE '\\' OR t.product_name_snapshot LIKE ? ESCAPE '\\' OR COALESCE(ci.platform_user_id, '') LIKE ? ESCAPE '\\' OR COALESCE(ci.platform_username, '') LIKE ? ESCAPE '\\')`
    );
    args.push(likeTerm, likeTerm, likeTerm, likeTerm, likeTerm, likeTerm);
  }

  const whereSql = where.length > 0 ? `WHERE ${where.join(' AND ')}` : '';
  const db = getDb();

  const rows = db
    .prepare(
      `SELECT ${ADMIN_RECEIPT_COLUMNS}
       FROM transactions t
       LEFT JOIN customer_identities ci
         ON ci.customer_id = t.customer_id AND ci.platform = 'TELEGRAM'
       ${whereSql}
       ORDER BY t.id DESC
       LIMIT ?`
    )
    .all(...args, limit + 1) as SqlReceiptRow[];

  const hasMore = rows.length > limit;
  const sliced = hasMore ? rows.slice(0, limit) : rows;
  const nextCursor =
    hasMore && sliced.length > 0 ? String(sliced[sliced.length - 1].id) : null;

  return {
    ok: true,
    items: sliced.map(toAdminReceiptDto),
    pagination: {
      cursor: cursor ? cursor.raw : null,
      nextCursor,
      prevCursor: null,
      hasMore,
      limit,
    },
  };
}

/**
 * E. POST /api/internal/receipt/admin/statistics
 */
export function getAdminTransactionStatistics(input: {
  adminTelegramId: unknown;
  dateFrom?: unknown;
  dateTo?: unknown;
}): {
  ok: true;
  statistics: {
    totalTransactions: number;
    successCount: number;
    failedCount: number;
    pendingCount: number;
    totalAmount: number;
    byPeriod: Array<{
      period: string;
      totalTransactions: number;
      successCount: number;
      failedCount: number;
      pendingCount: number;
      totalAmount: number;
    }>;
    byStatus: Array<{
      status: string;
      count: number;
      totalAmount: number;
    }>;
  };
} {
  assertAuthorizedReceiptAdmin(input.adminTelegramId);
  const range = validateDateRange(input.dateFrom, input.dateTo);

  const where: string[] = [];
  const args: unknown[] = [];
  if (range.startUtcIso) {
    where.push('created_at >= ?');
    args.push(range.startUtcIso);
  }
  if (range.endUtcIso) {
    where.push('created_at <= ?');
    args.push(range.endUtcIso);
  }
  const whereSql = where.length > 0 ? `WHERE ${where.join(' AND ')}` : '';

  const db = getDb();
  const rows = db
    .prepare(
      `SELECT transaction_status, payment_amount, created_at
       FROM transactions
       ${whereSql}`
    )
    .all(...args) as Array<{
    transaction_status: string;
    payment_amount: number;
    created_at: string;
  }>;

  let totalTransactions = 0;
  let successCount = 0;
  let failedCount = 0;
  let pendingCount = 0;
  let totalAmount = 0;

  const periodMap = new Map<
    string,
    {
      period: string;
      totalTransactions: number;
      successCount: number;
      failedCount: number;
      pendingCount: number;
      totalAmount: number;
    }
  >();

  const statusMap = new Map<string, { status: string; count: number; totalAmount: number }>();

  for (const row of rows) {
    const amount = Number(row.payment_amount) || 0;
    const normalized = normalizeReceiptStatus(row.transaction_status);
    const period = toJakartaDateKey(row.created_at);

    totalTransactions += 1;
    totalAmount += amount;
    if (normalized === 'SUCCESS') successCount += 1;
    else if (normalized === 'FAILED') failedCount += 1;
    else pendingCount += 1;

    let pBucket = periodMap.get(period);
    if (!pBucket) {
      pBucket = {
        period,
        totalTransactions: 0,
        successCount: 0,
        failedCount: 0,
        pendingCount: 0,
        totalAmount: 0,
      };
      periodMap.set(period, pBucket);
    }
    pBucket.totalTransactions += 1;
    pBucket.totalAmount += amount;
    if (normalized === 'SUCCESS') pBucket.successCount += 1;
    else if (normalized === 'FAILED') pBucket.failedCount += 1;
    else pBucket.pendingCount += 1;

    let sBucket = statusMap.get(row.transaction_status);
    if (!sBucket) {
      sBucket = {
        status: row.transaction_status,
        count: 0,
        totalAmount: 0,
      };
      statusMap.set(row.transaction_status, sBucket);
    }
    sBucket.count += 1;
    sBucket.totalAmount += amount;
  }

  const byPeriod = Array.from(periodMap.values()).sort((a, b) =>
    a.period.localeCompare(b.period)
  );
  const byStatus = Array.from(statusMap.values()).sort(
    (a, b) => b.count - a.count || a.status.localeCompare(b.status)
  );

  return {
    ok: true,
    statistics: {
      totalTransactions,
      successCount,
      failedCount,
      pendingCount,
      totalAmount,
      byPeriod,
      byStatus,
    },
  };
}

/**
 * F. POST /api/internal/receipt/bot-usage/track
 */
export function trackBotUsageEvent(input: {
  eventType: unknown;
  telegramUserId: unknown;
  isAdmin?: unknown;
  transactionId?: unknown;
  metadata?: unknown;
}): { ok: true } {
  if (typeof input.eventType !== 'string' || !BOT_USAGE_EVENT_SET.has(input.eventType.trim())) {
    throw new ReceiptApiError(
      400,
      'Parameter eventType tidak valid. Gunakan: RECEIPT_LOOKUP, HISTORY_VIEW, RECEIPT_IMAGE_RENDER, ADMIN_LOOKUP, atau ADMIN_STATS_VIEW.'
    );
  }
  const eventType = input.eventType.trim() as BotUsageEventType;
  const telegramUserId = parseTelegramNumericId(input.telegramUserId, 'telegramUserId');
  const isAdmin = Boolean(input.isAdmin) ? 1 : 0;

  let transactionId: string | null = null;
  if (
    input.transactionId !== undefined &&
    input.transactionId !== null &&
    String(input.transactionId).trim() !== ''
  ) {
    transactionId = parseTransactionId(input.transactionId);
  }

  let metadataJson: string | null = null;
  if (input.metadata !== undefined && input.metadata !== null) {
    if (typeof input.metadata !== 'object' || Array.isArray(input.metadata)) {
      throw new ReceiptApiError(400, 'Parameter metadata harus berupa objek JSON.');
    }
    metadataJson = JSON.stringify(input.metadata);
    if (metadataJson.length > 2048) {
      throw new ReceiptApiError(400, 'Ukuran metadata melebihi batas 2048 karakter.');
    }
  }

  const db = getDb();
  db.prepare(
    `INSERT INTO bot_receipt_usage_events (
       event_type, telegram_user_id, is_admin, transaction_id, metadata_json, created_at
     ) VALUES (?, ?, ?, ?, ?, ?)`
  ).run(
    eventType,
    telegramUserId,
    isAdmin,
    transactionId,
    metadataJson,
    new Date().toISOString()
  );

  return { ok: true };
}

/**
 * G. POST /api/internal/receipt/admin/bot-statistics
 */
export function getAdminBotStatistics(input: {
  adminTelegramId: unknown;
  dateFrom?: unknown;
  dateTo?: unknown;
}): {
  ok: true;
  statistics: {
    totalReceiptRequests: number;
    totalSearches: number;
    totalImagesGenerated: number;
    totalUniqueUsers: number;
    byPeriod: Array<{
      period: string;
      totalEvents: number;
      receiptLookups: number;
      imageRenders: number;
      uniqueUsers: number;
    }>;
    byEventType: Record<string, number>;
  };
} {
  assertAuthorizedReceiptAdmin(input.adminTelegramId);
  const range = validateDateRange(input.dateFrom, input.dateTo);

  const where: string[] = [];
  const args: unknown[] = [];
  if (range.startUtcIso) {
    where.push('created_at >= ?');
    args.push(range.startUtcIso);
  }
  if (range.endUtcIso) {
    where.push('created_at <= ?');
    args.push(range.endUtcIso);
  }
  const whereSql = where.length > 0 ? `WHERE ${where.join(' AND ')}` : '';

  const db = getDb();
  const rows = db
    .prepare(
      `SELECT event_type, telegram_user_id, created_at
       FROM bot_receipt_usage_events
       ${whereSql}`
    )
    .all(...args) as Array<{
    event_type: BotUsageEventType;
    telegram_user_id: string;
    created_at: string;
  }>;

  let totalReceiptRequests = 0;
  let totalSearches = 0;
  let totalImagesGenerated = 0;
  const uniqueUsersSet = new Set<string>();
  const byEventType: Record<string, number> = {};

  const periodBuckets = new Map<
    string,
    {
      period: string;
      totalEvents: number;
      receiptLookups: number;
      imageRenders: number;
      users: Set<string>;
    }
  >();

  for (const row of rows) {
    uniqueUsersSet.add(row.telegram_user_id);
    byEventType[row.event_type] = (byEventType[row.event_type] ?? 0) + 1;

    if (row.event_type === 'RECEIPT_LOOKUP') totalReceiptRequests += 1;
    if (row.event_type === 'HISTORY_VIEW' || row.event_type === 'ADMIN_LOOKUP') totalSearches += 1;
    if (row.event_type === 'RECEIPT_IMAGE_RENDER') totalImagesGenerated += 1;

    const period = toJakartaDateKey(row.created_at);
    let bucket = periodBuckets.get(period);
    if (!bucket) {
      bucket = {
        period,
        totalEvents: 0,
        receiptLookups: 0,
        imageRenders: 0,
        users: new Set<string>(),
      };
      periodBuckets.set(period, bucket);
    }
    bucket.totalEvents += 1;
    if (row.event_type === 'RECEIPT_LOOKUP') bucket.receiptLookups += 1;
    if (row.event_type === 'RECEIPT_IMAGE_RENDER') bucket.imageRenders += 1;
    bucket.users.add(row.telegram_user_id);
  }

  const byPeriod = Array.from(periodBuckets.values())
    .sort((a, b) => a.period.localeCompare(b.period))
    .map((b) => ({
      period: b.period,
      totalEvents: b.totalEvents,
      receiptLookups: b.receiptLookups,
      imageRenders: b.imageRenders,
      uniqueUsers: b.users.size,
    }));

  return {
    ok: true,
    statistics: {
      totalReceiptRequests,
      totalSearches,
      totalImagesGenerated,
      totalUniqueUsers: uniqueUsersSet.size,
      byPeriod,
      byEventType,
    },
  };
}
