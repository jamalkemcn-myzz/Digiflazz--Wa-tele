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
  infoChatId: string;
  infoChannelInviteUrl: string;
  requireInfoJoin: boolean;
  pricelistChatId: string;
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
    infoSource: 'SETTING' | 'ENV' | 'UNCONFIGURED';
    infoJoinUrl: string | null;
    forceJoinActive: boolean;
    pricelistChatId: string | null;
    pricelistSource: 'SETTING' | 'ENV' | 'UNCONFIGURED';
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

const CUSTOMER_CHANNELS_SETTING_KEY = 'customer_channels_config';
const LAST_DAILY_PRICELIST_KEY = 'customer_channels_last_daily_pricelist';
const TELEGRAM_TARGET_PATTERN = /^(-?\d+|@[A-Za-z0-9_]{4,})(:\d+)?$/;
const TIME_PATTERN = /^([01]\d|2[0-3]):([0-5]\d)$/;
const MAX_ITEMS_PER_INFO_SECTION = 25;
// Stay comfortably under sendTelegramText's 3200-char limit so pre-numbered (1/N) chunks never double-split.
const MAX_CHUNK_CHARS = 3100;
const MAX_PRICELIST_ROWS_PER_CARD = 14;
const MAX_PRICE_CHANGES_PER_CARD = 10;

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
    infoChatId: '',
    infoChannelInviteUrl: '',
    requireInfoJoin: true,
    pricelistChatId: '',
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
      infoChatId: typeof parsed.infoChatId === 'string' ? parsed.infoChatId.trim() : '',
      infoChannelInviteUrl:
        typeof parsed.infoChannelInviteUrl === 'string' ? parsed.infoChannelInviteUrl.trim() : '',
      requireInfoJoin:
        typeof parsed.requireInfoJoin === 'boolean' ? parsed.requireInfoJoin : defaults.requireInfoJoin,
      pricelistChatId: typeof parsed.pricelistChatId === 'string' ? parsed.pricelistChatId.trim() : '',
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

export function getEffectiveInfoChatId(): { chatId: string | null; source: 'SETTING' | 'ENV' | 'UNCONFIGURED' } {
  const cfg = getCustomerChannelsConfig();
  if (cfg.infoChatId) {
    return { chatId: cfg.infoChatId, source: 'SETTING' };
  }
  const envId = (config.telegram.infoChatId || '').trim();
  if (envId) {
    return { chatId: envId, source: 'ENV' };
  }
  return { chatId: null, source: 'UNCONFIGURED' };
}

export function getEffectivePricelistChatId(): {
  chatId: string | null;
  source: 'SETTING' | 'ENV' | 'UNCONFIGURED';
} {
  const cfg = getCustomerChannelsConfig();
  if (cfg.pricelistChatId) {
    return { chatId: cfg.pricelistChatId, source: 'SETTING' };
  }
  const envId = (config.telegram.pricelistChatId || '').trim();
  if (envId) {
    return { chatId: envId, source: 'ENV' };
  }
  return { chatId: null, source: 'UNCONFIGURED' };
}

export function resolveInfoChannelJoinUrl(
  cfg = getCustomerChannelsConfig(),
  effectiveInfoId = getEffectiveInfoChatId().chatId
): string | null {
  const customUrl = (cfg.infoChannelInviteUrl || '').trim();
  if (customUrl && /^https?:\/\/t\.me\//i.test(customUrl)) {
    return customUrl;
  }
  if (!effectiveInfoId) return null;
  const baseTarget = effectiveInfoId.split(':')[0].trim();
  if (baseTarget.startsWith('@') && /^@[A-Za-z0-9_]{4,}$/.test(baseTarget)) {
    return `https://t.me/${baseTarget.slice(1)}`;
  }
  return null;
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
  return {
    config: cfg,
    effective: {
      infoChatId: info.chatId,
      infoSource: info.source,
      infoJoinUrl: resolveInfoChannelJoinUrl(cfg, info.chatId),
      forceJoinActive: cfg.requireInfoJoin && Boolean(info.chatId),
      pricelistChatId: pricelist.chatId,
      pricelistSource: pricelist.source,
    },
    availableCategories: listAvailableCategoriesForChannels(),
    lastDailyPricelistSentAt: getRawSetting(LAST_DAILY_PRICELIST_KEY),
  };
}

function validateTelegramChannelTarget(raw: string, label: string): string {
  const clean = raw.trim();
  if (!clean) return '';
  if (!TELEGRAM_TARGET_PATTERN.test(clean)) {
    throw new Error(
      `${label} tidak valid. Gunakan format @username_channel, -1001234567890, atau -1001234567890:TOPIC_ID`
    );
  }
  return clean;
}

function validateTelegramInviteUrl(raw: string): string {
  const clean = raw.trim();
  if (!clean) return '';
  if (!/^https?:\/\/t\.me\/.+/i.test(clean)) {
    throw new Error('Link undangan Saluran Info tidak valid (harus diawali https://t.me/)');
  }
  return clean;
}

export function updateCustomerChannelsConfig(
  input: Partial<CustomerChannelsConfig>,
  actor: { id: string; role: string }
): CustomerChannelsOverview {
  const current = getCustomerChannelsConfig();

  const infoChatId =
    input.infoChatId !== undefined
      ? validateTelegramChannelTarget(String(input.infoChatId ?? ''), 'ID Saluran Info')
      : current.infoChatId;

  const infoChannelInviteUrl =
    input.infoChannelInviteUrl !== undefined
      ? validateTelegramInviteUrl(String(input.infoChannelInviteUrl ?? ''))
      : current.infoChannelInviteUrl;

  const pricelistChatId =
    input.pricelistChatId !== undefined
      ? validateTelegramChannelTarget(String(input.pricelistChatId ?? ''), 'ID Saluran Pricelist')
      : current.pricelistChatId;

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
    infoChatId,
    infoChannelInviteUrl,
    requireInfoJoin:
      typeof input.requireInfoJoin === 'boolean' ? input.requireInfoJoin : current.requireInfoJoin,
    pricelistChatId,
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
      infoConfigured: Boolean(infoChatId),
      pricelistConfigured: Boolean(pricelistChatId),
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
  const buttons = buildOrderCtaButtons();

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
          : 'Silakan tekan tombol di bawah untuk mulai bertransaksi.',
        timestamp: stamp,
        botHandle,
      }
    : undefined;

  const key = `info-maint-${enabled ? 'on' : 'off'}-${eventId || crypto.randomBytes(6).toString('hex')}`;
  return enqueueToInfoChannel(text, key, { renderSpec, buttons });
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
      ? `+${totalItems - 6} produk lainnya tercantum di caption.`
      : 'Rincian produk dan kode SKU dapat dilihat pada caption.';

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
  return enqueueToInfoChannel(text, key, { renderSpec, buttons: buildOrderCtaButtons() });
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

function buildPriceChangeCaption(
  pageItems: ChannelPriceChangeItem[],
  page: number,
  totalPages: number,
  totalChanges: number,
  timestamp: string
): string {
  const header =
    `*Update Perubahan Harga*${totalPages > 1 ? ` (${page}/${totalPages})` : ''}\n` +
    `${totalChanges} produk diperbarui · ${timestamp}\n\n` +
    `Ketuk kode untuk menyalin:`;
  const lines = pageItems.slice(0, MAX_PRICE_CHANGES_PER_CARD).map((item) => {
    const diff = item.newPrice - item.oldPrice;
    const sign = diff < 0 ? '-' : '+';
    return `• \`${item.sku}\` ${item.name}: *${formatRp(item.newPrice)}* (${sign}${formatRp(Math.abs(diff))})`;
  });
  return `${header}\n${lines.join('\n')}`;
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

  if (!cfg.useImageCards) {
    const text = formatPriceChangesMessage(validChanges);
    if (!text) return false;
    return enqueueToPricelistChannel(text, baseKey, { buttons });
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
    });
    if (ok) enqueuedAny = true;
  }
  return enqueuedAny;
}

interface ActivePricelistRow {
  sku: string;
  name: string;
  brand: string | null;
  selling_price: number;
  category_id: number;
  category_name: string;
}

function queryActivePricelistRows(excludedCategoryIds: number[] = []): ActivePricelistRow[] {
  const db = getDb();
  const rows = db
    .prepare(
      `SELECT
         p.sku,
         p.name,
         p.brand,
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

function groupRowsByCategoryAndBrand(
  rows: ActivePricelistRow[]
): Map<string, Map<string, ActivePricelistRow[]>> {
  const byCategory = new Map<string, Map<string, ActivePricelistRow[]>>();
  for (const row of rows) {
    const catName = row.category_name;
    const brandName = (row.brand || '').trim() || 'Lainnya';
    let brandsMap = byCategory.get(catName);
    if (!brandsMap) {
      brandsMap = new Map<string, ActivePricelistRow[]>();
      byCategory.set(catName, brandsMap);
    }
    const list = brandsMap.get(brandName) || [];
    list.push(row);
    brandsMap.set(brandName, list);
  }
  return byCategory;
}

export function buildDailyPricelistMessages(): string[] {
  const cfg = getCustomerChannelsConfig();
  const rows = queryActivePricelistRows(cfg.excludedPricelistCategoryIds);
  if (rows.length === 0) return [];

  const byCategory = groupRowsByCategoryAndBrand(rows);
  const stamp = formatChannelTimestamp();
  const headerBlock =
    `📋 *DAFTAR HARGA TERBARU — ${config.shopName}*\n` +
    `🕒 Update: ${stamp}\n` +
    `Total produk tersedia: *${rows.length}*`;

  const blocks: string[] = [headerBlock];
  for (const [categoryName, brandsMap] of byCategory.entries()) {
    const catTotal = Array.from(brandsMap.values()).reduce((sum, list) => sum + list.length, 0);
    blocks.push(`📂 *${categoryName}* (${catTotal})`);
    for (const [brandName, items] of brandsMap.entries()) {
      const showBrandHeading = brandsMap.size > 1 || brandName.toLowerCase() !== categoryName.toLowerCase();
      const brandHdr = showBrandHeading ? `▸ *${brandName}*` : '';
      const itemLines = items.map((i) => `• ${i.name} — *${formatRp(i.selling_price)}*`);
      blocks.push(brandHdr ? `${brandHdr}\n${itemLines.join('\n')}` : itemLines.join('\n'));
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

export function buildDailyPricelistCards(): PricelistCardPayload[] {
  const cfg = getCustomerChannelsConfig();
  const rows = queryActivePricelistRows(cfg.excludedPricelistCategoryIds);
  if (rows.length === 0) return [];

  const byCategory = groupRowsByCategoryAndBrand(rows);
  const stamp = formatChannelTimestamp();
  const dateShort = formatChannelDateShort();
  const shopName = resolveBrandCardShopName();
  const botHandle = getEffectiveBotDisplayHandle();
  const buttons = buildOrderCtaButtons();

  const cards: PricelistCardPayload[] = [];

  // 1. Index Summary Card
  const indexCategories = Array.from(byCategory.entries()).map(([catName, brandsMap]) => ({
    name: catName,
    brandCount: brandsMap.size,
    productCount: Array.from(brandsMap.values()).reduce((sum, list) => sum + list.length, 0),
  }));
  const indexCaption =
    `*Daftar Harga Terbaru — ${shopName}*\n` +
    `Update: ${stamp}\n` +
    `Total: *${rows.length} produk* dari *${indexCategories.length} kategori*.\n\n` +
    `_Geser ke bawah untuk melihat tabel harga lengkap per operator/brand._`;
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

  // 2. Category -> Brand Cards (max 14 rows per card)
  for (const [categoryName, brandsMap] of byCategory.entries()) {
    for (const [brandName, items] of brandsMap.entries()) {
      const totalPages = Math.ceil(items.length / MAX_PRICELIST_ROWS_PER_CARD);
      for (let p = 0; p < totalPages; p++) {
        const pageItems = items.slice(p * MAX_PRICELIST_ROWS_PER_CARD, (p + 1) * MAX_PRICELIST_ROWS_PER_CARD);
        const quickCopyLines = pageItems.slice(0, 10).map((it) => `• \`${it.sku}\` — ${formatRp(it.selling_price)}`);
        const extraHint = pageItems.length > 10 ? `\n_+${pageItems.length - 10} kode lainnya tertera di gambar._` : '';
        const caption =
          `*${categoryName} · ${brandName}*${totalPages > 1 ? ` (${p + 1}/${totalPages})` : ''}\n` +
          `Update: ${stamp}\n\n` +
          `Ketuk kode untuk menyalin:\n` +
          `${quickCopyLines.join('\n')}${extraHint}`;

        cards.push({
          renderSpec: {
            type: 'PRICELIST_CARD',
            shopName,
            categoryName,
            brandName,
            page: p + 1,
            totalPages,
            items: pageItems.map((it) => ({
              name: it.name,
              sku: it.sku,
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
    `Koneksi ke Saluran Info berhasil! Pemberitahuan otomatis seperti maintenance, produk baru, produk nonaktif/tidak tersedia, dan produk kembali tersedia akan dikirim ke sini.\n\n` +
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
    buttons: buildOrderCtaButtons(),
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
      extraNote: 'Rincian produk dan kode SKU dapat dilihat pada caption.',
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
    categoryName: 'Pulsa Reguler',
    brandName: 'Telkomsel',
    page: 1,
    totalPages: 1,
    dateShort,
    timestamp: stamp,
    botHandle,
    items: [
      { name: 'Telkomsel 5.000', sku: 'TSEL5', sellingPrice: 6200 },
      { name: 'Telkomsel 10.000', sku: 'TSEL10', sellingPrice: 11150 },
      { name: 'Telkomsel 20.000', sku: 'TSEL20', sellingPrice: 20900 },
      { name: 'Telkomsel 25.000', sku: 'TSEL25', sellingPrice: 25850 },
      { name: 'Telkomsel 50.000', sku: 'TSEL50', sellingPrice: 50400 },
      { name: 'Telkomsel 100.000', sku: 'TSEL100', sellingPrice: 99500 },
    ],
  });
}
