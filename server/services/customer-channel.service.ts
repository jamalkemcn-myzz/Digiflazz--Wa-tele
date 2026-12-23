import crypto from 'node:crypto';
import { config } from '../config/env';
import { getDb, withTransaction } from '../database/connection';
import { recordAuditLog } from './audit.service';
import {
  getEffectiveBotDisplayHandle,
  getEffectiveTelegramBotUsername,
  enqueueNotification,
  processPendingNotifications,
} from './notification.service';
import {
  renderChannelCardPng,
  type ChannelRenderSpec,
  type InfoCardRow,
  type InfoCardVariant,
  type PriceChangeCardItem,
} from './channel-image.service';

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

export interface ChannelProductEventItem {
  sku: string;
  name: string;
  categoryName?: string | null;
  brand?: string | null;
  sellingPrice: number;
}

export interface ChannelPriceChangeItem {
  sku: string;
  name: string;
  categoryName?: string | null;
  brand?: string | null;
  oldPrice: number;
  newPrice: number;
}

export interface ChannelCouponReleaseItem {
  id: number;
  code: string;
  name: string;
  description?: string | null;
  discountType: 'FIXED' | 'PERCENT';
  discountValue: number;
  minPurchase: number;
  maxDiscount?: number | null;
  claimLimit?: number | null;
  scopeType: 'ALL' | 'CATEGORY' | 'PRODUCT';
  scopeId?: number | null;
  startsAt: string;
  expiresAt: string;
  status: 'ACTIVE' | 'INACTIVE';
}

const CUSTOMER_CHANNELS_SETTING_KEY = 'customer_channels_config';
const LAST_DAILY_PRICELIST_KEY = 'customer_channels_last_daily_pricelist';
const TIME_PATTERN = /^([01]\d|2[0-3]):([0-5]\d)$/;
const MAX_ITEMS_PER_INFO_SECTION = 25;
// Stay comfortably under sendTelegramText's 3200-char limit so pre-numbered (1/N) chunks never double-split.
const MAX_CHUNK_CHARS = 3100;
const MAX_PRICELIST_ROWS_PER_CARD = 18;
const MAX_PRICE_CHANGES_PER_CARD = 12;
const TELEGRAM_CAPTION_SAFE_LIMIT = 980;

type TelegramInlineButton = Array<Array<{ text: string; callbackData?: string; url?: string }>>;

function formatRp(amount: number): string {
  return `Rp${Math.round(amount).toLocaleString('id-ID')}`;
}

function getTimezoneShortLabel(): string {
  const tz = config.timezone || 'Asia/Jakarta';
  if (tz === 'Asia/Jakarta') return 'WIB';
  if (tz === 'Asia/Makassar') return 'WITA';
  if (tz === 'Asia/Jayapura') return 'WIT';
  return '';
}

export function formatChannelTimestamp(isoDate?: string): string {
  const date = isoDate ? new Date(isoDate) : new Date();
  const safeDate = Number.isNaN(date.getTime()) ? new Date() : date;
  const tz = config.timezone || 'Asia/Jakarta';
  const tzLabel = getTimezoneShortLabel();
  try {
    const datePart = new Intl.DateTimeFormat('id-ID', {
      timeZone: tz,
      day: '2-digit',
      month: 'short',
      year: 'numeric',
    }).format(safeDate);
    const timePart = new Intl.DateTimeFormat('id-ID', {
      timeZone: tz,
      hour: '2-digit',
      minute: '2-digit',
      hour12: false,
    }).format(safeDate);
    return tzLabel ? `${datePart} · ${timePart} ${tzLabel}` : `${datePart} · ${timePart}`;
  } catch {
    return safeDate.toISOString().slice(0, 16).replace('T', ' ');
  }
}

function formatChannelDateShort(isoDate?: string): string {
  const date = isoDate ? new Date(isoDate) : new Date();
  const safeDate = Number.isNaN(date.getTime()) ? new Date() : date;
  try {
    return new Intl.DateTimeFormat('id-ID', {
      timeZone: config.timezone || 'Asia/Jakarta',
      day: '2-digit',
      month: 'short',
      year: 'numeric',
    }).format(safeDate);
  } catch {
    return safeDate.toISOString().slice(0, 10);
  }
}

function formatChannelTimeShort(isoDate?: string): string {
  const date = isoDate ? new Date(isoDate) : new Date();
  const safeDate = Number.isNaN(date.getTime()) ? new Date() : date;
  const tzLabel = getTimezoneShortLabel();
  try {
    const timePart = new Intl.DateTimeFormat('id-ID', {
      timeZone: config.timezone || 'Asia/Jakarta',
      hour: '2-digit',
      minute: '2-digit',
      hour12: false,
    }).format(safeDate);
    return tzLabel ? `${timePart} ${tzLabel}` : timePart;
  } catch {
    return safeDate.toISOString().slice(11, 16);
  }
}

function buildOrderCtaButtons(): TelegramInlineButton | undefined {
  const username = getEffectiveTelegramBotUsername();
  if (!username) return undefined;
  return [[{ text: 'Order via Bot', url: `https://t.me/${username}` }]];
}

function resolveBrandCardShopName(): string {
  return (config.shopName || 'Pulsa Sync').trim() || 'Pulsa Sync';
}

function listAvailableCategoriesForChannels(): Array<{ id: number; name: string }> {
  try {
    const db = getDb();
    return db
      .prepare(
        `SELECT c.id, c.name
         FROM categories c
         WHERE c.status = 'ACTIVE'
         ORDER BY c.name ASC`
      )
      .all() as Array<{ id: number; name: string }>;
  } catch {
    return [];
  }
}

function getDefaultConfig(): CustomerChannelsConfig {
  return {
    requireInfoJoin: true,
    notifyMaintenance: true,
    notifyNewProducts: true,
    notifyUnavailableProducts: true,
    notifyRestoredProducts: true,
    notifyPriceChanges: true,
    dailyPricelistEnabled: true,
    dailyPricelistTime: '07:00',
    useImageCards: true,
    excludedPricelistCategoryIds: [],
    updatedAt: null,
  };
}

function getRawSetting(key: string): string | null {
  const db = getDb();
  const row = db
    .prepare('SELECT setting_value FROM settings WHERE setting_key = ?')
    .get(key) as { setting_value: string } | undefined;
  return row ? row.setting_value : null;
}

function normalizeCategoryIdList(raw: unknown): number[] {
  if (!Array.isArray(raw)) return [];
  const unique = new Set<number>();
  for (const v of raw) {
    const num = Number(v);
    if (Number.isInteger(num) && num > 0) unique.add(num);
  }
  return Array.from(unique);
}

export function getCustomerChannelsConfig(): CustomerChannelsConfig {
  const defaults = getDefaultConfig();
  const raw = getRawSetting(CUSTOMER_CHANNELS_SETTING_KEY);
  if (!raw) return defaults;

  try {
    const parsed = JSON.parse(raw) as Partial<CustomerChannelsConfig>;
    return {
      requireInfoJoin:
        typeof parsed.requireInfoJoin === 'boolean' ? parsed.requireInfoJoin : defaults.requireInfoJoin,
      notifyMaintenance:
        typeof parsed.notifyMaintenance === 'boolean' ? parsed.notifyMaintenance : defaults.notifyMaintenance,
      notifyNewProducts:
        typeof parsed.notifyNewProducts === 'boolean' ? parsed.notifyNewProducts : defaults.notifyNewProducts,
      notifyUnavailableProducts:
        typeof parsed.notifyUnavailableProducts === 'boolean'
          ? parsed.notifyUnavailableProducts
          : defaults.notifyUnavailableProducts,
      notifyRestoredProducts:
        typeof parsed.notifyRestoredProducts === 'boolean'
          ? parsed.notifyRestoredProducts
          : defaults.notifyRestoredProducts,
      notifyPriceChanges:
        typeof parsed.notifyPriceChanges === 'boolean' ? parsed.notifyPriceChanges : defaults.notifyPriceChanges,
      dailyPricelistEnabled:
        typeof parsed.dailyPricelistEnabled === 'boolean'
          ? parsed.dailyPricelistEnabled
          : defaults.dailyPricelistEnabled,
      dailyPricelistTime:
        typeof parsed.dailyPricelistTime === 'string' && TIME_PATTERN.test(parsed.dailyPricelistTime.trim())
          ? parsed.dailyPricelistTime.trim()
          : defaults.dailyPricelistTime,
      useImageCards:
        typeof parsed.useImageCards === 'boolean' ? parsed.useImageCards : defaults.useImageCards,
      excludedPricelistCategoryIds: normalizeCategoryIdList(parsed.excludedPricelistCategoryIds),
      updatedAt: typeof parsed.updatedAt === 'string' ? parsed.updatedAt : null,
    };
  } catch {
    return defaults;
  }
}

export function getEffectiveInfoChatId(): { chatId: string | null; source: 'ENV' | 'UNCONFIGURED' } {
  const envId = (config.telegram.infoChatId || '').trim();
  if (envId) {
    return { chatId: envId, source: 'ENV' };
  }
  return { chatId: null, source: 'UNCONFIGURED' };
}

export function getEffectivePricelistChatId(): {
  chatId: string | null;
  source: 'ENV' | 'UNCONFIGURED';
} {
  const envId = (config.telegram.pricelistChatId || '').trim();
  if (envId) {
    return { chatId: envId, source: 'ENV' };
  }
  return { chatId: null, source: 'UNCONFIGURED' };
}

function resolveInfoJoinUrlWithSource(
  effectiveInfoId = getEffectiveInfoChatId().chatId
): { url: string | null; source: 'ENV' | 'AUTO' | 'UNCONFIGURED' } {
  const envInvite = (config.telegram.infoInviteUrl || '').trim();
  if (envInvite && /^https?:\/\/t\.me\//i.test(envInvite)) {
    return { url: envInvite, source: 'ENV' };
  }
  if (!effectiveInfoId) return { url: null, source: 'UNCONFIGURED' };
  const baseTarget = effectiveInfoId.split(':')[0].trim();
  if (baseTarget.startsWith('@') && /^@[A-Za-z0-9_]{4,}$/.test(baseTarget)) {
    return { url: `https://t.me/${baseTarget.slice(1)}`, source: 'AUTO' };
  }
  return { url: null, source: 'UNCONFIGURED' };
}

export function resolveInfoChannelJoinUrl(
  effectiveInfoId = getEffectiveInfoChatId().chatId
): string | null {
  return resolveInfoJoinUrlWithSource(effectiveInfoId).url;
}

export function isInfoChannelForceJoinActive(): boolean {
  const cfg = getCustomerChannelsConfig();
  if (!cfg.requireInfoJoin) return false;
  return Boolean(getEffectiveInfoChatId().chatId);
}

export function getCustomerChannelsOverview(): CustomerChannelsOverview {
  const cfg = getCustomerChannelsConfig();
  const info = getEffectiveInfoChatId();
  const pricelist = getEffectivePricelistChatId();
  const invite = resolveInfoJoinUrlWithSource(info.chatId);
  return {
    config: cfg,
    effective: {
      infoChatId: info.chatId,
      infoSource: info.source,
      infoJoinUrl: invite.url,
      infoInviteUrlSource: invite.source,
      forceJoinActive: cfg.requireInfoJoin && Boolean(info.chatId),
      pricelistChatId: pricelist.chatId,
      pricelistSource: pricelist.source,
    },
    availableCategories: listAvailableCategoriesForChannels(),
    lastDailyPricelistSentAt: getRawSetting(LAST_DAILY_PRICELIST_KEY),
  };
}

export function updateCustomerChannelsConfig(
  input: Partial<CustomerChannelsConfig>,
  actor: { id: string; role: string }
): CustomerChannelsOverview {
  const current = getCustomerChannelsConfig();

  let dailyPricelistTime = current.dailyPricelistTime;
  if (input.dailyPricelistTime !== undefined) {
    const cleanTime = String(input.dailyPricelistTime ?? '').trim();
    if (!TIME_PATTERN.test(cleanTime)) {
      throw new Error('Jam kirim pricelist harian tidak valid (gunakan format JJ:MM, contoh 07:00)');
    }
    dailyPricelistTime = cleanTime;
  }

  const now = new Date().toISOString();
  const next: CustomerChannelsConfig = {
    requireInfoJoin:
      typeof input.requireInfoJoin === 'boolean' ? input.requireInfoJoin : current.requireInfoJoin,
    notifyMaintenance:
      typeof input.notifyMaintenance === 'boolean' ? input.notifyMaintenance : current.notifyMaintenance,
    notifyNewProducts:
      typeof input.notifyNewProducts === 'boolean' ? input.notifyNewProducts : current.notifyNewProducts,
    notifyUnavailableProducts:
      typeof input.notifyUnavailableProducts === 'boolean'
        ? input.notifyUnavailableProducts
        : current.notifyUnavailableProducts,
    notifyRestoredProducts:
      typeof input.notifyRestoredProducts === 'boolean'
        ? input.notifyRestoredProducts
        : current.notifyRestoredProducts,
    notifyPriceChanges:
      typeof input.notifyPriceChanges === 'boolean' ? input.notifyPriceChanges : current.notifyPriceChanges,
    dailyPricelistEnabled:
      typeof input.dailyPricelistEnabled === 'boolean'
        ? input.dailyPricelistEnabled
        : current.dailyPricelistEnabled,
    dailyPricelistTime,
    useImageCards:
      typeof input.useImageCards === 'boolean' ? input.useImageCards : current.useImageCards,
    excludedPricelistCategoryIds:
      input.excludedPricelistCategoryIds !== undefined
        ? normalizeCategoryIdList(input.excludedPricelistCategoryIds)
        : current.excludedPricelistCategoryIds,
    updatedAt: now,
  };

  withTransaction((txDb) => {
    txDb
      .prepare(
        `INSERT INTO settings (setting_key, setting_value, updated_at)
         VALUES (?, ?, ?)
         ON CONFLICT(setting_key) DO UPDATE SET setting_value = excluded.setting_value, updated_at = excluded.updated_at`
      )
      .run(CUSTOMER_CHANNELS_SETTING_KEY, JSON.stringify(next), now);
  });

  recordAuditLog({
    actorId: actor.id,
    actorRole: actor.role,
    action: 'CUSTOMER_CHANNELS_CONFIG_UPDATED',
    targetType: 'SYSTEM_SETTINGS',
    targetId: CUSTOMER_CHANNELS_SETTING_KEY,
    details: {
      requireInfoJoin: next.requireInfoJoin,
      dailyPricelistEnabled: next.dailyPricelistEnabled,
      dailyPricelistTime: next.dailyPricelistTime,
      useImageCards: next.useImageCards,
      excludedCategoriesCount: next.excludedPricelistCategoryIds.length,
    },
  });

  return getCustomerChannelsOverview();
}

export function resolveDailyPricelistCron(cfg = getCustomerChannelsConfig()): string | null {
  if (!cfg.dailyPricelistEnabled) return null;
  const match = TIME_PATTERN.exec(cfg.dailyPricelistTime);
  if (!match) return null;
  return `${Number(match[2])} ${Number(match[1])} * * *`;
}

export function splitTelegramMessageChunks(blocks: string[], maxLen = MAX_CHUNK_CHARS): string[] {
  const chunks: string[] = [];
  let current = '';

  const pushBlock = (block: string) => {
    if (!block) return;
    if (!current) {
      if (block.length <= maxLen) {
        current = block;
      } else {
        // Fallback line-level splitting for very large blocks
        for (const line of block.split('\n')) {
          if (!current) {
            current = line.slice(0, maxLen);
          } else if (current.length + 1 + line.length <= maxLen) {
            current += `\n${line}`;
          } else {
            chunks.push(current);
            current = line.slice(0, maxLen);
          }
        }
      }
      return;
    }

    if (current.length + 2 + block.length <= maxLen) {
      current += `\n\n${block}`;
    } else {
      chunks.push(current);
      current = '';
      pushBlock(block);
    }
  };

  for (const block of blocks) {
    pushBlock(block);
  }
  if (current) {
    chunks.push(current);
  }
  return chunks;
}

function buildInfoFooter(): string {
  const botHandle = getEffectiveBotDisplayHandle();
  return `🤖 Order otomatis: ${botHandle}`;
}

function formatProductBullet(item: ChannelProductEventItem, prefix: string): string {
  const catTag = item.categoryName ? ` (${item.categoryName})` : '';
  return `${prefix} ${item.name}${catTag} — ${formatRp(item.sellingPrice)}`;
}

function enqueueToInfoChannel(
  text: string,
  dedupeKey: string,
  opts?: { renderSpec?: ChannelRenderSpec; buttons?: TelegramInlineButton }
): boolean {
  const target = getEffectiveInfoChatId().chatId;
  if (!config.telegram.enabled || !target) return false;
  enqueueNotification({
    dedupeKey,
    platform: 'TELEGRAM',
    recipientId: target,
    messageType: 'INFO_CHANNEL',
    payload: {
      text,
      ...(opts?.renderSpec ? { renderSpec: opts.renderSpec } : {}),
      ...(opts?.buttons ? { buttons: opts.buttons } : {}),
    },
    urgent: true,
  });
  return true;
}

function enqueueToPricelistChannel(
  text: string,
  dedupeKey: string,
  opts?: { renderSpec?: ChannelRenderSpec; buttons?: TelegramInlineButton; urgent?: boolean }
): boolean {
  const target = getEffectivePricelistChatId().chatId;
  if (!config.telegram.enabled || !target) return false;
  enqueueNotification({
    dedupeKey,
    platform: 'TELEGRAM',
    recipientId: target,
    messageType: 'PRICELIST_CHANNEL',
    payload: {
      text,
      ...(opts?.renderSpec ? { renderSpec: opts.renderSpec } : {}),
      ...(opts?.buttons ? { buttons: opts.buttons } : {}),
    },
    urgent: opts?.urgent ?? false,
  });
  return true;
}

export function emitMaintenanceInfoToChannel(enabled: boolean, eventId?: string): boolean {
  const cfg = getCustomerChannelsConfig();
  if (!cfg.notifyMaintenance) return false;
  const target = getEffectiveInfoChatId().chatId;
  if (!config.telegram.enabled || !target) return false;

  const stamp = formatChannelTimestamp();
  const botHandle = getEffectiveBotDisplayHandle();
  const shopName = resolveBrandCardShopName();

  const text = enabled
    ? `🛠️ *INFO MAINTENANCE — ${config.shopName}*\n\n` +
      `Saat ini layanan pemesanan sedang dalam tahap pemeliharaan sementara.\n` +
      `• Transaksi baru sementara ditunda.\n` +
      `• Transaksi yang sudah dibayar tetap diproses aman hingga selesai.\n\n` +
      `🕒 ${stamp}\n` +
      `Mohon menunggu informasi pembukaan kembali di saluran ini ya.\n\n` +
      buildInfoFooter()
    : `✅ *LAYANAN KEMBALI NORMAL — ${config.shopName}*\n\n` +
      `Pemeliharaan telah selesai. Sekarang Kakak sudah bisa melakukan pemesanan seperti biasa.\n\n` +
      `🕒 ${stamp}\n` +
      `Terima kasih sudah sabar menunggu 🙏\n\n` +
      buildInfoFooter();

  const renderSpec: ChannelRenderSpec | undefined = cfg.useImageCards
    ? {
        type: 'INFO_CARD',
        variant: enabled ? 'MAINTENANCE_ON' : 'MAINTENANCE_OFF',
        shopName,
        badgeText: enabled ? 'Maintenance' : 'Normal',
        title: enabled ? 'Pemeliharaan Layanan' : 'Layanan Kembali Normal',
        subtitle: enabled
          ? 'Pemesanan baru dijeda sementara untuk peningkatan sistem.'
          : 'Pemeliharaan selesai. Transaksi sudah dapat dilakukan seperti biasa.',
        rows: enabled
          ? [
              { label: 'Transaksi baru', value: 'Sementara ditunda', tone: 'warn' },
              { label: 'Order sudah dibayar', value: 'Tetap diproses aman', tone: 'good' },
              { label: 'Pembukaan kembali', value: 'Diinformasikan di sini', tone: 'muted' },
            ]
          : [
              { label: 'Status layanan', value: 'Aktif & Normal', tone: 'good' },
              { label: 'Order otomatis', value: 'Berjalan 24 jam', tone: 'default' },
            ],
        extraNote: enabled
          ? 'Terima kasih atas pengertian dan kesabarannya.'
          : 'Layanan sudah siap digunakan kembali melalui bot.',
        timestamp: stamp,
        botHandle,
      }
    : undefined;

  const key = `info-maint-${enabled ? 'on' : 'off'}-${eventId || crypto.randomBytes(6).toString('hex')}`;
  return enqueueToInfoChannel(text, key, { renderSpec });
}

export function formatSyncEventsInfoMessage(params: {
  added: ChannelProductEventItem[];
  restored: ChannelProductEventItem[];
  unavailable: ChannelProductEventItem[];
}): string | null {
  const sections: string[] = [];

  if (params.added.length > 0) {
    const shown = params.added.slice(0, MAX_ITEMS_PER_INFO_SECTION);
    const lines = shown.map((p) => formatProductBullet(p, '•'));
    if (params.added.length > shown.length) {
      lines.push(`• ... dan ${params.added.length - shown.length} produk baru lainnya`);
    }
    sections.push(`🆕 *Produk Baru (${params.added.length})*\n${lines.join('\n')}`);
  }

  if (params.restored.length > 0) {
    const shown = params.restored.slice(0, MAX_ITEMS_PER_INFO_SECTION);
    const lines = shown.map((p) => formatProductBullet(p, '•'));
    if (params.restored.length > shown.length) {
      lines.push(`• ... dan ${params.restored.length - shown.length} produk lainnya`);
    }
    sections.push(`✅ *Kembali Tersedia (${params.restored.length})*\n${lines.join('\n')}`);
  }

  if (params.unavailable.length > 0) {
    const shown = params.unavailable.slice(0, MAX_ITEMS_PER_INFO_SECTION);
    const lines = shown.map((p) => {
      const catTag = p.categoryName ? ` (${p.categoryName})` : '';
      return `• ${p.name}${catTag} — sementara tidak tersedia`;
    });
    if (params.unavailable.length > shown.length) {
      lines.push(`• ... dan ${params.unavailable.length - shown.length} produk lainnya`);
    }
    sections.push(`⏸️ *Produk Nonaktif / Tidak Tersedia (${params.unavailable.length})*\n${lines.join('\n')}`);
  }

  if (sections.length === 0) return null;

  const stamp = formatChannelTimestamp();
  return (
    `📢 *UPDATE INFO LAYANAN — ${config.shopName}*\n` +
    `🕒 ${stamp}\n\n` +
    `${sections.join('\n\n')}\n\n` +
    buildInfoFooter()
  );
}

function buildProductEventsInfoCardSpec(params: {
  added: ChannelProductEventItem[];
  restored: ChannelProductEventItem[];
  unavailable: ChannelProductEventItem[];
  timestamp: string;
}): ChannelRenderSpec {
  const hasAdded = params.added.length > 0;
  const hasRestored = params.restored.length > 0;
  const hasUnavailable = params.unavailable.length > 0;
  const activeKinds = [hasAdded, hasRestored, hasUnavailable].filter(Boolean).length;

  let variant: InfoCardVariant = 'CATALOG_UPDATE';
  let badgeText = 'Update Katalog';
  let title = 'Pembaruan Katalog Layanan';
  let subtitle = 'Ringkasan status produk yang baru diperbarui secara otomatis.';
  const rows: InfoCardRow[] = [];

  if (activeKinds === 1 && hasAdded) {
    variant = 'PRODUCT_ADDED';
    badgeText = 'Produk Baru';
    title = 'Produk Baru Tersedia';
    subtitle = `${params.added.length} produk baru telah ditambahkan ke katalog.`;
    for (const p of params.added.slice(0, 6)) {
      rows.push({ label: p.name, value: formatRp(p.sellingPrice), tone: 'good' });
    }
  } else if (activeKinds === 1 && hasRestored) {
    variant = 'PRODUCT_RESTORED';
    badgeText = 'Kembali Aktif';
    title = 'Produk Kembali Tersedia';
    subtitle = `${params.restored.length} produk sudah bisa dipesan kembali.`;
    for (const p of params.restored.slice(0, 6)) {
      rows.push({ label: p.name, value: formatRp(p.sellingPrice), tone: 'good' });
    }
  } else if (activeKinds === 1 && hasUnavailable) {
    variant = 'PRODUCT_UNAVAILABLE';
    badgeText = 'Status Layanan';
    title = 'Produk Sementara Tidak Tersedia';
    subtitle = `${params.unavailable.length} produk dinonaktifkan sementara.`;
    for (const p of params.unavailable.slice(0, 6)) {
      rows.push({ label: p.name, value: 'Tidak tersedia', tone: 'muted' });
    }
  } else {
    if (hasAdded) {
      rows.push({ label: 'Produk baru ditambahkan', value: `${params.added.length} produk`, tone: 'default' });
    }
    if (hasRestored) {
      rows.push({ label: 'Produk kembali tersedia', value: `${params.restored.length} produk`, tone: 'good' });
    }
    if (hasUnavailable) {
      rows.push({ label: 'Sementara tidak tersedia', value: `${params.unavailable.length} produk`, tone: 'muted' });
    }
  }

  const totalItems = params.added.length + params.restored.length + params.unavailable.length;
  const extraNote =
    activeKinds === 1 && totalItems > 6
      ? `Menampilkan 6 dari ${totalItems} produk. Rincian lengkap ada di caption.`
      : 'Rincian lengkap produk dapat dilihat pada caption.';

  return {
    type: 'INFO_CARD',
    variant,
    shopName: resolveBrandCardShopName(),
    badgeText,
    title,
    subtitle,
    rows,
    extraNote,
    timestamp: params.timestamp,
    botHandle: getEffectiveBotDisplayHandle(),
  };
}

export function emitProductEventsToInfoChannel(params: {
  added?: ChannelProductEventItem[];
  restored?: ChannelProductEventItem[];
  unavailable?: ChannelProductEventItem[];
  eventKey?: string;
}): boolean {
  const cfg = getCustomerChannelsConfig();
  const target = getEffectiveInfoChatId().chatId;
  if (!config.telegram.enabled || !target) return false;

  const filteredAdded = cfg.notifyNewProducts ? (params.added || []) : [];
  const filteredRestored = cfg.notifyRestoredProducts ? (params.restored || []) : [];
  const filteredUnavailable = cfg.notifyUnavailableProducts ? (params.unavailable || []) : [];

  const text = formatSyncEventsInfoMessage({
    added: filteredAdded,
    restored: filteredRestored,
    unavailable: filteredUnavailable,
  });
  if (!text) return false;

  const renderSpec = cfg.useImageCards
    ? buildProductEventsInfoCardSpec({
        added: filteredAdded,
        restored: filteredRestored,
        unavailable: filteredUnavailable,
        timestamp: formatChannelTimestamp(),
      })
    : undefined;

  const key = `info-prod-${params.eventKey || crypto.randomBytes(6).toString('hex')}`;
  return enqueueToInfoChannel(text, key, { renderSpec });
}

function resolveCouponScopeLabel(scopeType: ChannelCouponReleaseItem['scopeType'], scopeId?: number | null): string {
  if (scopeType === 'ALL' || !scopeId) return 'Semua produk';
  try {
    const db = getDb();
    if (scopeType === 'CATEGORY') {
      const cat = db.prepare('SELECT name FROM categories WHERE id = ?').get(scopeId) as { name: string } | undefined;
      return cat?.name ? `Kategori ${cat.name}` : 'Kategori tertentu';
    }
    const prod = db.prepare('SELECT name FROM products WHERE id = ?').get(scopeId) as { name: string } | undefined;
    return prod?.name ? prod.name : 'Produk tertentu';
  } catch {
    return scopeType === 'CATEGORY' ? 'Kategori tertentu' : 'Produk tertentu';
  }
}

export function emitCouponReleasedToInfoChannel(
  coupon: ChannelCouponReleaseItem,
  eventKey?: string
): boolean {
  if (coupon.status !== 'ACTIVE') return false;
  const target = getEffectiveInfoChatId().chatId;
  if (!config.telegram.enabled || !target) return false;

  const cfg = getCustomerChannelsConfig();
  const stamp = formatChannelTimestamp();
  const shopName = resolveBrandCardShopName();
  const botHandle = getEffectiveBotDisplayHandle();

  const discountLabel =
    coupon.discountType === 'PERCENT'
      ? `${coupon.discountValue}%${coupon.maxDiscount ? ` (maks. ${formatRp(coupon.maxDiscount)})` : ''}`
      : formatRp(coupon.discountValue);
  const minPurchaseLabel = coupon.minPurchase > 0 ? formatRp(coupon.minPurchase) : 'Tanpa minimal';
  const quotaLabel = coupon.claimLimit && coupon.claimLimit > 0 ? `${coupon.claimLimit} klaim` : 'Tanpa batas';
  const scopeLabel = resolveCouponScopeLabel(coupon.scopeType, coupon.scopeId);
  const startsLabel = formatChannelTimestamp(coupon.startsAt);
  const expiresLabel = formatChannelTimestamp(coupon.expiresAt);
  const startsMs = new Date(coupon.startsAt).getTime();
  const startsSoon = Number.isFinite(startsMs) && startsMs > Date.now() + 60_000;
  const cleanDesc = coupon.description?.replace(/\s+/g, ' ').trim();
  const shortDesc = cleanDesc
    ? cleanDesc.length > 160
      ? `${cleanDesc.slice(0, 159).trimEnd()}…`
      : cleanDesc
    : '';

  const text =
    `🎟️ *KUPON PROMO BARU — ${shopName}*\n\n` +
    `*${coupon.name}*\n` +
    (shortDesc ? `${shortDesc}\n` : '') +
    `\n` +
    `• Kode Kupon: ${coupon.code}\n` +
    `• Diskon: *${discountLabel}*\n` +
    `• Min. Belanja: ${minPurchaseLabel}\n` +
    `• Kuota: ${quotaLabel} (1× / pengguna)\n` +
    `• Berlaku untuk: ${scopeLabel}\n` +
    (startsSoon ? `• Mulai: ${startsLabel}\n` : '') +
    `• Berakhir: ${expiresLabel}\n\n` +
    `Masukkan kode kupon saat checkout di bot sebelum konfirmasi pembayaran.\n\n` +
    `🕒 ${stamp}\n` +
    buildInfoFooter();

  const cardRows: InfoCardRow[] = [
    { label: 'Kode Kupon', value: coupon.code, tone: 'good' },
    { label: 'Diskon', value: discountLabel, tone: 'good' },
    { label: 'Min. Belanja', value: minPurchaseLabel, tone: 'default' },
    { label: 'Kuota', value: `${quotaLabel} · 1×/user`, tone: 'warn' },
    { label: 'Berlaku untuk', value: scopeLabel, tone: 'default' },
    { label: 'Berakhir', value: expiresLabel, tone: 'muted' },
  ];

  const renderSpec: ChannelRenderSpec | undefined = cfg.useImageCards
    ? {
        type: 'INFO_CARD',
        variant: 'COUPON_RELEASED',
        shopName,
        badgeText: startsSoon ? 'Promo Mendatang' : 'Kupon Baru',
        title: shortenCaptionName(coupon.name, 42),
        subtitle: startsSoon
          ? `Aktif mulai ${startsLabel}. Siapkan kode kuponmu.`
          : 'Gunakan kode kupon saat checkout di bot sebelum konfirmasi pembayaran.',
        rows: cardRows,
        extraNote: 'Berlaku 1× per akun selama kuota dan periode masih tersedia.',
        timestamp: stamp,
        botHandle,
      }
    : undefined;

  const key = `info-coupon-${coupon.code}-${eventKey || coupon.id}`;
  return enqueueToInfoChannel(text, key, { renderSpec });
}

function sortPriceChanges(changes: ChannelPriceChangeItem[]): ChannelPriceChangeItem[] {
  return [...changes].sort((a, b) => {
    const aDiff = a.newPrice - a.oldPrice;
    const bDiff = b.newPrice - b.oldPrice;
    if (aDiff < 0 && bDiff >= 0) return -1;
    if (aDiff >= 0 && bDiff < 0) return 1;
    return a.name.localeCompare(b.name, 'id');
  });
}

export function formatPriceChangesMessage(changes: ChannelPriceChangeItem[]): string | null {
  if (changes.length === 0) return null;

  const sorted = sortPriceChanges(changes);
  const shown = sorted.slice(0, 40);
  const lines = shown.map((item) => {
    const diff = item.newPrice - item.oldPrice;
    const arrow = diff < 0 ? '🔽' : '🔼';
    const trend = diff < 0 ? `Turun ${formatRp(Math.abs(diff))}` : `Naik ${formatRp(diff)}`;
    const meta = [item.categoryName, item.brand].filter(Boolean).join(' · ');
    const metaTag = meta ? ` (${meta})` : '';
    return `${arrow} *${item.name}*${metaTag}\n   ${formatRp(item.oldPrice)} → *${formatRp(item.newPrice)}* _(${trend})_`;
  });

  if (sorted.length > shown.length) {
    lines.push(`• ... dan ${sorted.length - shown.length} perubahan harga lainnya. Cek harga lengkap di bot.`);
  }

  const stamp = formatChannelTimestamp();
  return (
    `💹 *UPDATE PERUBAHAN HARGA — ${config.shopName}*\n` +
    `🕒 ${stamp}\n` +
    `Total perubahan: *${sorted.length} produk*\n\n` +
    `${lines.join('\n')}\n\n` +
    buildInfoFooter()
  );
}

function shortenCaptionName(name: string, maxLen: number): string {
  const clean = name.replace(/\s+/g, ' ').trim();
  if (clean.length <= maxLen) return clean;
  return `${clean.slice(0, Math.max(8, maxLen - 1)).trimEnd()}…`;
}

function buildPriceChangeCaption(
  pageItems: ChannelPriceChangeItem[],
  page: number,
  totalPages: number,
  totalChanges: number,
  timestamp: string
): string {
  const header =
    `*Update Perubahan Harga*${totalPages > 1 ? ` (${page}/${totalPages})` : ''}\n` +
    `${totalChanges} produk diperbarui · ${timestamp}`;
  const shown = pageItems.slice(0, MAX_PRICE_CHANGES_PER_CARD);
  const avail = Math.max(180, TELEGRAM_CAPTION_SAFE_LIMIT - header.length - 2);
  const perLineBudget = Math.floor(avail / Math.max(1, shown.length));
  const lines = shown.map((item) => {
    const diff = item.newPrice - item.oldPrice;
    const sign = diff < 0 ? '-' : '+';
    const tail = `: *${formatRp(item.newPrice)}* (${sign}${formatRp(Math.abs(diff))})`;
    const maxName = Math.max(12, perLineBudget - tail.length - 3);
    return `• ${shortenCaptionName(item.name, maxName)}${tail}`;
  });
  return `${header}\n\n${lines.join('\n')}`;
}

export function emitPriceChangesToPricelistChannel(
  changes: ChannelPriceChangeItem[],
  eventKey?: string
): boolean {
  const cfg = getCustomerChannelsConfig();
  if (!cfg.notifyPriceChanges) return false;
  const target = getEffectivePricelistChatId().chatId;
  if (!config.telegram.enabled || !target) return false;

  const validChanges = changes.filter(
    (c) => Number.isFinite(c.oldPrice) && Number.isFinite(c.newPrice) && Math.round(c.oldPrice) !== Math.round(c.newPrice)
  );
  if (validChanges.length === 0) return false;

  const baseKey = `pricelist-chg-${eventKey || crypto.randomBytes(6).toString('hex')}`;
  const buttons = buildOrderCtaButtons();

  const shouldFlushNow = validChanges.length <= MAX_PRICE_CHANGES_PER_CARD * 2;

  if (!cfg.useImageCards) {
    const text = formatPriceChangesMessage(validChanges);
    if (!text) return false;
    return enqueueToPricelistChannel(text, baseKey, { buttons, urgent: shouldFlushNow });
  }

  const sorted = sortPriceChanges(validChanges);
  const stamp = formatChannelTimestamp();
  const timeShort = formatChannelTimeShort();
  const totalPages = Math.ceil(sorted.length / MAX_PRICE_CHANGES_PER_CARD);
  const shopName = resolveBrandCardShopName();
  const botHandle = getEffectiveBotDisplayHandle();

  let enqueuedAny = false;
  for (let p = 0; p < totalPages; p++) {
    const pageItems = sorted.slice(p * MAX_PRICE_CHANGES_PER_CARD, (p + 1) * MAX_PRICE_CHANGES_PER_CARD);
    const specItems: PriceChangeCardItem[] = pageItems.map((i) => ({
      name: i.name,
      categoryName: i.categoryName,
      brand: i.brand,
      oldPrice: i.oldPrice,
      newPrice: i.newPrice,
    }));
    const renderSpec: ChannelRenderSpec = {
      type: 'PRICE_CHANGES_CARD',
      shopName,
      totalChanges: sorted.length,
      page: p + 1,
      totalPages,
      items: specItems,
      timestamp: stamp,
      timeShort,
      botHandle,
    };
    const caption = buildPriceChangeCaption(pageItems, p + 1, totalPages, sorted.length, stamp);
    const ok = enqueueToPricelistChannel(caption, totalPages > 1 ? `${baseKey}-${p + 1}` : baseKey, {
      renderSpec,
      buttons: p === totalPages - 1 ? buttons : undefined,
      urgent: shouldFlushNow,
    });
    if (ok) enqueuedAny = true;
  }
  return enqueuedAny;
}

interface ActivePricelistRow {
  sku: string;
  name: string;
  brand: string | null;
  type: string | null;
  selling_price: number;
  category_id: number;
  category_name: string;
}

const GENERIC_PRODUCT_TYPES = new Set([
  '',
  'umum',
  'reguler',
  'regular',
  'prepaid',
  'prabayar',
  'default',
  'standard',
  'standar',
  'lainnya',
  'other',
  'data',
  'paket data',
  'pulsa',
  'pulsa reguler',
  'e-wallet',
  'ewallet',
  'token pln',
  'pln',
]);

// Known Indonesian telco data/package series ordered longest-first for precise matching
const DATA_SERIES_PATTERNS: Array<{ pattern: RegExp; label: string }> = [
  { pattern: /\b(?:xtra\s+combo\s+flex\s*max|flex\s*max)\b/i, label: 'FlexMax' },
  { pattern: /\bxtra\s+combo\s+flex\b/i, label: 'Xtra Combo Flex' },
  { pattern: /\bxtra\s+combo\s+mini\b/i, label: 'Xtra Combo Mini' },
  { pattern: /\bxtra\s+combo\s+plus\b/i, label: 'Xtra Combo Plus' },
  { pattern: /\bxtra\s+combo\s+vip\b/i, label: 'Xtra Combo VIP' },
  { pattern: /\bxtra\s+combo\b/i, label: 'Xtra Combo' },
  { pattern: /\bxtra\s+kuota\b/i, label: 'Xtra Kuota' },
  { pattern: /\bxtra\s+on\b/i, label: 'Xtra On' },
  { pattern: /\bcombo\s+sakti\b/i, label: 'Combo Sakti' },
  { pattern: /\binternet\s+sakti\b/i, label: 'Internet Sakti' },
  { pattern: /\bsuper\s+seru\b/i, label: 'Super Seru' },
  { pattern: /\bhot\s*promo\b/i, label: 'HotPromo' },
  { pattern: /\borbit\b/i, label: 'Orbit' },
  { pattern: /\bketengan\b/i, label: 'Ketengan' },
  { pattern: /\bomg!?\b/i, label: 'OMG!' },
  { pattern: /\bfreedom\s+internet\b/i, label: 'Freedom Internet' },
  { pattern: /\bfreedom\s+apps\b/i, label: 'Freedom Apps' },
  { pattern: /\bfreedom\s+combo\b/i, label: 'Freedom Combo' },
  { pattern: /\bfreedom\s+u\b/i, label: 'Freedom U' },
  { pattern: /\bfreedom\b/i, label: 'Freedom' },
  { pattern: /\bsensasi\b/i, label: 'Sensasi' },
  { pattern: /\byellow\b/i, label: 'Yellow' },
  { pattern: /\bbronet\b/i, label: 'Bronet' },
  { pattern: /\bowsem\b/i, label: 'Owsem' },
  { pattern: /\bwarnet\b/i, label: 'Warnet' },
  { pattern: /\baigo\b/i, label: 'AIGO' },
  { pattern: /\bboster\b|\bbooster\b/i, label: 'Booster' },
  { pattern: /\balways\s*on\b|\baon\b/i, label: 'AlwaysOn' },
  { pattern: /\bhappy\b/i, label: 'Happy' },
  { pattern: /\bget\s+more\b/i, label: 'Get More' },
  { pattern: /\bunlimited\s+nonstop\b/i, label: 'Unlimited Nonstop' },
  { pattern: /\bnonstop\b/i, label: 'Nonstop' },
  { pattern: /\bunlimited\b/i, label: 'Unlimited' },
  { pattern: /\bvolume\b/i, label: 'Volume' },
  { pattern: /\b1on\b|\b1\s*on\b/i, label: '1ON+' },
  { pattern: /\broaming\b/i, label: 'Roaming' },
  { pattern: /\bstream(?:ing)?\b/i, label: 'Streaming' },
  { pattern: /\bgames?\b/i, label: 'Games' },
  { pattern: /\bsosmed\b/i, label: 'Sosmed' },
  { pattern: /\bedu(?:kasi)?\b/i, label: 'Edukasi' },
  { pattern: /\bmalam\b/i, label: 'Malam' },
  { pattern: /\bharian\b/i, label: 'Harian' },
  { pattern: /\bmingguan\b/i, label: 'Mingguan' },
  { pattern: /\bbulanan\b/i, label: 'Bulanan' },
  { pattern: /\bmini\b/i, label: 'Mini' },
  { pattern: /\bflash\b/i, label: 'Flash' },
  { pattern: /\bmax\b/i, label: 'Max' },
  { pattern: /\blokal\b/i, label: 'Lokal' },
  { pattern: /\bnasional\b/i, label: 'Nasional' },
];

function resolveCategoryDisplayLabel(categoryName: string): string {
  const clean = categoryName.replace(/\s+/g, ' ').trim();
  if (/^paket\s+data$/i.test(clean)) return 'Data';
  return clean || 'Lainnya';
}

function isDataCategoryName(categoryName: string): boolean {
  return /\b(data|internet|kuota)\b/i.test(categoryName);
}

function cleanSeriesTitle(raw: string): string {
  return raw
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/\b[a-z]/g, (ch) => ch.toUpperCase());
}

export function resolveProductSeries(
  categoryName: string,
  brandName: string,
  productType: string | null | undefined,
  productName: string
): string {
  const cleanType = (productType || '').replace(/\s+/g, ' ').trim();
  const typeLower = cleanType.toLowerCase();
  const catLower = categoryName.trim().toLowerCase();
  const brandLower = brandName.trim().toLowerCase();

  // 1. Prefer explicit product.type from supplier/DB when it is specific & meaningful
  if (
    cleanType &&
    !GENERIC_PRODUCT_TYPES.has(typeLower) &&
    typeLower !== catLower &&
    typeLower !== brandLower
  ) {
    return cleanSeriesTitle(cleanType);
  }

  // 2. For Data / Internet categories, detect clean telco series from product name
  if (isDataCategoryName(categoryName)) {
    for (const entry of DATA_SERIES_PATTERNS) {
      if (entry.pattern.test(productName)) {
        return entry.label;
      }
    }
    // Lightweight heuristic fallback: strip brand, category words, and numeric quota/price/validity tokens
    const escapedBrand = brandName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const remainder = productName
      .replace(new RegExp(`\\b${escapedBrand}\\b`, 'gi'), ' ')
      .replace(/\b(paket|data|kuota|internet|promo|special|spesial|isi\s+ulang|voucher)\b/gi, ' ')
      .replace(/\b\d+([.,]\d+)?\s*(gb|mb|kb|tb|hari|hr|day|days|bln|bulan|jam|rb|k)\b/gi, ' ')
      .replace(/\b(rp\s*)?\d+([.,]\d+)?\b/gi, ' ')
      .replace(/[()\-+/|.,:]+/g, ' ')
      .replace(/\s+/g, ' ')
      .trim();
    const words = remainder.split(' ').filter((w) => w.length >= 2 && /[a-z]/i.test(w));
    if (words.length >= 1 && words.length <= 2) {
      return cleanSeriesTitle(words.join(' '));
    }
    return 'Reguler';
  }

  // 3. For non-Data categories without specific product.type, keep clean 2-level hierarchy
  return '';
}

function queryActivePricelistRows(excludedCategoryIds: number[] = []): ActivePricelistRow[] {
  const db = getDb();
  const rows = db
    .prepare(
      `SELECT
         p.sku,
         p.name,
         p.brand,
         p.type,
         p.selling_price,
         c.id as category_id,
         COALESCE(c.name, 'Lainnya') as category_name
       FROM products p
       JOIN categories c ON c.id = p.category_id
       WHERE p.status = 'ACTIVE'
         AND p.is_available = 1
         AND c.status = 'ACTIVE'
       ORDER BY c.name ASC, COALESCE(NULLIF(TRIM(p.brand), ''), 'ZZZ') ASC, p.selling_price ASC, p.name ASC`
    )
    .all() as ActivePricelistRow[];

  if (excludedCategoryIds.length === 0) return rows;
  const excludedSet = new Set(excludedCategoryIds);
  return rows.filter((r) => !excludedSet.has(r.category_id));
}

function groupRowsByHierarchy(
  rows: ActivePricelistRow[]
): Map<string, Map<string, Map<string, ActivePricelistRow[]>>> {
  const byCategory = new Map<string, Map<string, Map<string, ActivePricelistRow[]>>>();
  for (const row of rows) {
    const catName = resolveCategoryDisplayLabel(row.category_name);
    const brandName = (row.brand || '').trim() || 'Lainnya';
    const seriesName = resolveProductSeries(row.category_name, brandName, row.type, row.name);

    let brandsMap = byCategory.get(catName);
    if (!brandsMap) {
      brandsMap = new Map<string, Map<string, ActivePricelistRow[]>>();
      byCategory.set(catName, brandsMap);
    }
    let seriesMap = brandsMap.get(brandName);
    if (!seriesMap) {
      seriesMap = new Map<string, ActivePricelistRow[]>();
      brandsMap.set(brandName, seriesMap);
    }
    const list = seriesMap.get(seriesName) || [];
    list.push(row);
    seriesMap.set(seriesName, list);
  }
  return byCategory;
}

export function buildDailyPricelistMessages(): string[] {
  const cfg = getCustomerChannelsConfig();
  const rows = queryActivePricelistRows(cfg.excludedPricelistCategoryIds);
  if (rows.length === 0) return [];

  const byCategory = groupRowsByHierarchy(rows);
  const stamp = formatChannelTimestamp();
  const headerBlock =
    `📋 *DAFTAR HARGA TERBARU — ${config.shopName}*\n` +
    `🕒 Update: ${stamp}\n` +
    `Total produk tersedia: *${rows.length}*`;

  const blocks: string[] = [headerBlock];
  for (const [categoryName, brandsMap] of byCategory.entries()) {
    let catTotal = 0;
    for (const seriesMap of brandsMap.values()) {
      for (const list of seriesMap.values()) catTotal += list.length;
    }
    blocks.push(`📂 *${categoryName}* (${catTotal})`);
    for (const [brandName, seriesMap] of brandsMap.entries()) {
      const sortedSeries = Array.from(seriesMap.entries()).sort((a, b) => a[0].localeCompare(b[0], 'id'));
      for (const [seriesName, items] of sortedSeries) {
        const showBrandHeading = brandsMap.size > 1 || brandName.toLowerCase() !== categoryName.toLowerCase();
        const headingParts: string[] = [];
        if (showBrandHeading) headingParts.push(brandName);
        if (seriesName) headingParts.push(seriesName);
        const heading = headingParts.length > 0 ? `▸ *${headingParts.join(' · ')}*` : '';
        const itemLines = items.map((i) => `• ${i.name} — *${formatRp(i.selling_price)}*`);
        blocks.push(heading ? `${heading}\n${itemLines.join('\n')}` : itemLines.join('\n'));
      }
    }
  }
  blocks.push(`${buildInfoFooter()}\n_Harga dapat berubah sewaktu-waktu dan selalu diperbarui otomatis._`);

  const rawChunks = splitTelegramMessageChunks(blocks, MAX_CHUNK_CHARS);
  if (rawChunks.length <= 1) return rawChunks;

  return rawChunks.map((chunk, idx) => `(${idx + 1}/${rawChunks.length})\n${chunk}`);
}

export interface PricelistCardPayload {
  renderSpec: ChannelRenderSpec;
  caption: string;
  buttons?: TelegramInlineButton;
}

function buildPricelistCardCaption(
  headingPath: string,
  page: number,
  totalPages: number,
  timestamp: string,
  pageItems: ActivePricelistRow[]
): string {
  const header =
    `*${headingPath}*${totalPages > 1 ? ` (${page}/${totalPages})` : ''}\n` +
    `Update: ${timestamp}`;
  const avail = Math.max(200, TELEGRAM_CAPTION_SAFE_LIMIT - header.length - 2);
  const perLineBudget = Math.floor(avail / Math.max(1, pageItems.length));
  const lines = pageItems.map((it) => {
    const tail = ` — *${formatRp(it.selling_price)}*`;
    const maxName = Math.max(12, perLineBudget - tail.length - 3);
    return `• ${shortenCaptionName(it.name, maxName)}${tail}`;
  });
  return `${header}\n\n${lines.join('\n')}`;
}

export function buildDailyPricelistCards(): PricelistCardPayload[] {
  const cfg = getCustomerChannelsConfig();
  const rows = queryActivePricelistRows(cfg.excludedPricelistCategoryIds);
  if (rows.length === 0) return [];

  const byCategory = groupRowsByHierarchy(rows);
  const stamp = formatChannelTimestamp();
  const dateShort = formatChannelDateShort();
  const shopName = resolveBrandCardShopName();
  const botHandle = getEffectiveBotDisplayHandle();
  const buttons = buildOrderCtaButtons();

  const cards: PricelistCardPayload[] = [];

  // 1. Index Summary Card
  const indexCategories = Array.from(byCategory.entries()).map(([catName, brandsMap]) => {
    let productCount = 0;
    let seriesCount = 0;
    for (const seriesMap of brandsMap.values()) {
      seriesCount += seriesMap.size;
      for (const list of seriesMap.values()) productCount += list.length;
    }
    return {
      name: catName,
      brandCount: brandsMap.size,
      seriesCount,
      productCount,
    };
  });
  const indexCaption =
    `*Daftar Harga Terbaru — ${shopName}*\n` +
    `Update: ${stamp}\n` +
    `Total: *${rows.length} produk* dari *${indexCategories.length} kategori*.\n\n` +
    `_Geser ke bawah untuk melihat daftar harga per kategori, operator, dan seri produk._`;
  cards.push({
    renderSpec: {
      type: 'PRICELIST_INDEX_CARD',
      shopName,
      totalProducts: rows.length,
      categories: indexCategories,
      timestamp: stamp,
      dateShort,
      botHandle,
    },
    caption: indexCaption,
    buttons,
  });

  // 2. Category | Brand | Series Cards (max 18 compact single-line rows per card)
  for (const [categoryName, brandsMap] of byCategory.entries()) {
    for (const [brandName, seriesMap] of brandsMap.entries()) {
      const sortedSeries = Array.from(seriesMap.entries()).sort((a, b) => a[0].localeCompare(b[0], 'id'));
      for (const [seriesName, items] of sortedSeries) {
        const totalPages = Math.ceil(items.length / MAX_PRICELIST_ROWS_PER_CARD);
        const headingPath = seriesName
          ? `${categoryName} · ${brandName} · ${seriesName}`
          : `${categoryName} · ${brandName}`;

        for (let p = 0; p < totalPages; p++) {
          const pageItems = items.slice(
            p * MAX_PRICELIST_ROWS_PER_CARD,
            (p + 1) * MAX_PRICELIST_ROWS_PER_CARD
          );
          const caption = buildPricelistCardCaption(headingPath, p + 1, totalPages, stamp, pageItems);

          cards.push({
            renderSpec: {
              type: 'PRICELIST_CARD',
              shopName,
              categoryName,
              brandName,
              ...(seriesName ? { seriesName } : {}),
              page: p + 1,
              totalPages,
              items: pageItems.map((it) => ({
                name: it.name,
                sellingPrice: it.selling_price,
              })),
              timestamp: stamp,
              dateShort,
              botHandle,
            },
            caption,
            buttons: p === totalPages - 1 ? buttons : undefined,
          });
        }
      }
    }
  }

  return cards;
}

export async function sendDailyPricelistBroadcast(
  trigger: 'CRON' | 'MANUAL' = 'CRON'
): Promise<{ ok: boolean; chunksSent: number; errorMessage?: string }> {
  const target = getEffectivePricelistChatId().chatId;
  if (!config.telegram.enabled || !target) {
    return {
      ok: false,
      chunksSent: 0,
      errorMessage: 'Saluran Pricelist Telegram belum dikonfigurasi atau bot Telegram belum aktif.',
    };
  }

  const cfg = getCustomerChannelsConfig();
  const batchId = `${trigger.toLowerCase()}-${crypto.randomBytes(4).toString('hex')}`;
  let chunksSent = 0;

  if (cfg.useImageCards) {
    const cards = buildDailyPricelistCards();
    if (cards.length === 0) {
      return {
        ok: false,
        chunksSent: 0,
        errorMessage: 'Belum ada produk aktif dan tersedia untuk dikirim ke Saluran Pricelist.',
      };
    }
    for (let i = 0; i < cards.length; i++) {
      enqueueToPricelistChannel(cards[i].caption, `pricelist-daily-${batchId}-${i + 1}`, {
        renderSpec: cards[i].renderSpec,
        buttons: cards[i].buttons,
        urgent: trigger === 'MANUAL',
      });
    }
    chunksSent = cards.length;
  } else {
    const chunks = buildDailyPricelistMessages();
    if (chunks.length === 0) {
      return {
        ok: false,
        chunksSent: 0,
        errorMessage: 'Belum ada produk aktif dan tersedia untuk dikirim ke Saluran Pricelist.',
      };
    }
    const buttons = buildOrderCtaButtons();
    for (let i = 0; i < chunks.length; i++) {
      enqueueToPricelistChannel(chunks[i], `pricelist-daily-${batchId}-${i + 1}`, {
        buttons: i === chunks.length - 1 ? buttons : undefined,
        urgent: trigger === 'MANUAL',
      });
    }
    chunksSent = chunks.length;
  }

  const now = new Date().toISOString();
  withTransaction((txDb) => {
    txDb
      .prepare(
        `INSERT INTO settings (setting_key, setting_value, updated_at)
         VALUES (?, ?, ?)
         ON CONFLICT(setting_key) DO UPDATE SET setting_value = excluded.setting_value, updated_at = excluded.updated_at`
      )
      .run(LAST_DAILY_PRICELIST_KEY, now, now);
  });

  if (trigger === 'MANUAL') {
    await processPendingNotifications().catch(() => undefined);
  }

  return { ok: true, chunksSent };
}

export async function sendInfoChannelTestMessage(): Promise<{ ok: boolean; errorMessage?: string }> {
  const target = getEffectiveInfoChatId().chatId;
  if (!config.telegram.enabled || !target) {
    return {
      ok: false,
      errorMessage: 'Saluran Info Telegram belum dikonfigurasi atau bot Telegram belum aktif.',
    };
  }

  const cfg = getCustomerChannelsConfig();
  const stamp = formatChannelTimestamp();
  const text =
    `📢 *TES SALURAN INFO — ${config.shopName}*\n\n` +
    `Koneksi ke Saluran Info berhasil! Pemberitahuan otomatis seperti maintenance, kupon promo baru, produk baru, produk nonaktif/tidak tersedia, dan produk kembali tersedia akan dikirim ke sini.\n\n` +
    `🕒 ${stamp}\n` +
    buildInfoFooter();

  const renderSpec: ChannelRenderSpec | undefined = cfg.useImageCards
    ? {
        type: 'INFO_CARD',
        variant: 'TEST_INFO',
        shopName: resolveBrandCardShopName(),
        badgeText: 'Tes Koneksi',
        title: 'Saluran Info Terhubung',
        subtitle: 'Pengumuman otomatis siap dikirim dengan tampilan Dark Slate resmi.',
        rows: [
          { label: 'Maintenance ON/OFF', value: cfg.notifyMaintenance ? 'Aktif' : 'Nonaktif', tone: cfg.notifyMaintenance ? 'good' : 'muted' },
          { label: 'Info Produk Baru', value: cfg.notifyNewProducts ? 'Aktif' : 'Nonaktif', tone: cfg.notifyNewProducts ? 'good' : 'muted' },
          { label: 'Produk Tidak Tersedia', value: cfg.notifyUnavailableProducts ? 'Aktif' : 'Nonaktif', tone: cfg.notifyUnavailableProducts ? 'good' : 'muted' },
        ],
        extraNote: 'Ini adalah pesan uji coba dari Dashboard Admin.',
        timestamp: stamp,
        botHandle: getEffectiveBotDisplayHandle(),
      }
    : undefined;

  enqueueToInfoChannel(text, `info-test-${crypto.randomBytes(5).toString('hex')}`, {
    renderSpec,
  });

  await processPendingNotifications().catch(() => undefined);
  return { ok: true };
}

export async function renderCustomerChannelPreview(
  kind: 'info-maintenance' | 'info-product' | 'pricelist' | 'price-changes'
): Promise<Buffer> {
  const shopName = resolveBrandCardShopName();
  const botHandle = getEffectiveBotDisplayHandle();
  const stamp = formatChannelTimestamp();
  const dateShort = formatChannelDateShort();
  const timeShort = formatChannelTimeShort();

  if (kind === 'info-maintenance') {
    return renderChannelCardPng({
      type: 'INFO_CARD',
      variant: 'MAINTENANCE_ON',
      shopName,
      badgeText: 'Maintenance',
      title: 'Pemeliharaan Layanan',
      subtitle: 'Pemesanan baru dijeda sementara untuk peningkatan sistem.',
      rows: [
        { label: 'Transaksi baru', value: 'Sementara ditunda', tone: 'warn' },
        { label: 'Order sudah dibayar', value: 'Tetap diproses aman', tone: 'good' },
        { label: 'Pembukaan kembali', value: 'Diinformasikan di sini', tone: 'muted' },
      ],
      extraNote: 'Contoh pratinjau dari Dashboard Admin.',
      timestamp: stamp,
      botHandle,
    });
  }

  if (kind === 'info-product') {
    return renderChannelCardPng({
      type: 'INFO_CARD',
      variant: 'PRODUCT_ADDED',
      shopName,
      badgeText: 'Produk Baru',
      title: 'Produk Baru Tersedia',
      subtitle: 'Contoh pratinjau pembaruan katalog otomatis.',
      rows: [
        { label: 'Telkomsel Data 10GB 30 Hari', value: 'Rp52.500', tone: 'good' },
        { label: 'XL Xtra Combo Flex S 15GB', value: 'Rp38.900', tone: 'good' },
        { label: 'DANA 50.000', value: 'Rp51.200', tone: 'good' },
      ],
      extraNote: 'Rincian lengkap produk dapat dilihat pada caption.',
      timestamp: stamp,
      botHandle,
    });
  }

  if (kind === 'price-changes') {
    return renderChannelCardPng({
      type: 'PRICE_CHANGES_CARD',
      shopName,
      totalChanges: 4,
      page: 1,
      totalPages: 1,
      timeShort,
      timestamp: stamp,
      botHandle,
      items: [
        { name: 'Telkomsel 10.000', categoryName: 'Pulsa', brand: 'Telkomsel', oldPrice: 11300, newPrice: 11150 },
        { name: 'DANA 20.000', categoryName: 'E-Wallet', brand: 'DANA', oldPrice: 21000, newPrice: 20800 },
        { name: 'PLN Token 50.000', categoryName: 'Token PLN', brand: 'PLN', oldPrice: 51200, newPrice: 51350 },
        { name: 'XL 25.000', categoryName: 'Pulsa', brand: 'XL', oldPrice: 25900, newPrice: 26050 },
      ],
    });
  }

  // pricelist: use real active products if available, otherwise tasteful sample preview
  const liveCards = buildDailyPricelistCards();
  const firstProductCard = liveCards.find((c) => c.renderSpec.type === 'PRICELIST_CARD');
  if (firstProductCard) {
    return renderChannelCardPng(firstProductCard.renderSpec);
  }

  return renderChannelCardPng({
    type: 'PRICELIST_CARD',
    shopName,
    categoryName: 'Data',
    brandName: 'XL',
    seriesName: 'FlexMax',
    page: 1,
    totalPages: 1,
    dateShort,
    timestamp: stamp,
    botHandle,
    items: [
      { name: 'XL FlexMax 12GB 30 Hari', sellingPrice: 36500 },
      { name: 'XL FlexMax 25GB 30 Hari', sellingPrice: 58900 },
      { name: 'XL FlexMax 45GB 30 Hari', sellingPrice: 82500 },
      { name: 'XL FlexMax 70GB 30 Hari', sellingPrice: 112000 },
      { name: 'XL FlexMax 100GB 30 Hari', sellingPrice: 148500 },
      { name: 'XL FlexMax 150GB 30 Hari', sellingPrice: 199000 },
    ],
  });
}
