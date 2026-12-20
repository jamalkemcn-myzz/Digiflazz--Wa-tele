import crypto from 'node:crypto';
import { config } from '../config/env';
import { getDb, withTransaction } from '../database/connection';
import { recordAuditLog } from './audit.service';
import {
  enqueueNotification,
  getEffectiveBotDisplayHandle,
  formatGroupLogTimestamp,
  processPendingNotifications,
} from './notification.service';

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
const MAX_CHUNK_CHARS = 3800;

function formatRp(amount: number): string {
  return `Rp${Math.round(amount).toLocaleString('id-ID')}`;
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

function enqueueToInfoChannel(text: string, dedupeKey: string): boolean {
  const target = getEffectiveInfoChatId().chatId;
  if (!config.telegram.enabled || !target) return false;
  enqueueNotification({
    dedupeKey,
    platform: 'TELEGRAM',
    recipientId: target,
    messageType: 'INFO_CHANNEL',
    payload: { text },
    urgent: true,
  });
  return true;
}

function enqueueToPricelistChannel(text: string, dedupeKey: string): boolean {
  const target = getEffectivePricelistChatId().chatId;
  if (!config.telegram.enabled || !target) return false;
  enqueueNotification({
    dedupeKey,
    platform: 'TELEGRAM',
    recipientId: target,
    messageType: 'PRICELIST_CHANNEL',
    payload: { text },
    urgent: false,
  });
  return true;
}

export function emitMaintenanceInfoToChannel(enabled: boolean, eventId?: string): boolean {
  const cfg = getCustomerChannelsConfig();
  if (!cfg.notifyMaintenance) return false;
  const target = getEffectiveInfoChatId().chatId;
  if (!config.telegram.enabled || !target) return false;

  const stamp = formatGroupLogTimestamp();
  const text = enabled
    ? `🛠️ *INFO MAINTENANCE — ${config.shopName}*\n\n` +
      `Saat ini layanan pemesanan sedang dalam tahap pemeliharaan sementara.\n` +
      `• Transaksi baru sementara ditunda.\n` +
      `• Transaksi yang sudah dibayar tetap diproses aman hingga selesai.\n\n` +
      `🕒 Waktu: ${stamp} WIB\n` +
      `Mohon menunggu informasi pembukaan kembali di saluran ini ya.\n\n` +
      buildInfoFooter()
    : `✅ *LAYANAN KEMBALI NORMAL — ${config.shopName}*\n\n` +
      `Pemeliharaan telah selesai. Sekarang Kakak sudah bisa melakukan pemesanan seperti biasa.\n\n` +
      `🕒 Waktu: ${stamp} WIB\n` +
      `Terima kasih sudah sabar menunggu 🙏\n\n` +
      buildInfoFooter();

  const key = `info-maint-${enabled ? 'on' : 'off'}-${eventId || crypto.randomBytes(6).toString('hex')}`;
  return enqueueToInfoChannel(text, key);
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

  const stamp = formatGroupLogTimestamp();
  return (
    `📢 *UPDATE INFO LAYANAN — ${config.shopName}*\n` +
    `🕒 ${stamp} WIB\n\n` +
    `${sections.join('\n\n')}\n\n` +
    buildInfoFooter()
  );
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

  const key = `info-prod-${params.eventKey || crypto.randomBytes(6).toString('hex')}`;
  return enqueueToInfoChannel(text, key);
}

export function formatPriceChangesMessage(changes: ChannelPriceChangeItem[]): string | null {
  if (changes.length === 0) return null;

  const sorted = [...changes].sort((a, b) => {
    const aDiff = a.newPrice - a.oldPrice;
    const bDiff = b.newPrice - b.oldPrice;
    if (aDiff < 0 && bDiff >= 0) return -1;
    if (aDiff >= 0 && bDiff < 0) return 1;
    return a.name.localeCompare(b.name, 'id');
  });

  const shown = sorted.slice(0, 40);
  const lines = shown.map((item) => {
    const diff = item.newPrice - item.oldPrice;
    const arrow = diff < 0 ? '🔽' : '🔼';
    const trend = diff < 0 ? `Turun ${formatRp(Math.abs(diff))}` : `Naik ${formatRp(diff)}`;
    const catTag = item.categoryName ? ` (${item.categoryName})` : '';
    return `${arrow} *${item.name}*${catTag}\n   ${formatRp(item.oldPrice)} → *${formatRp(item.newPrice)}* _(${trend})_`;
  });

  if (sorted.length > shown.length) {
    lines.push(`• ... dan ${sorted.length - shown.length} perubahan harga lainnya. Cek harga lengkap di bot.`);
  }

  const stamp = formatGroupLogTimestamp();
  return (
    `💹 *UPDATE PERUBAHAN HARGA — ${config.shopName}*\n` +
    `🕒 ${stamp} WIB\n` +
    `Total perubahan: *${sorted.length} produk*\n\n` +
    `${lines.join('\n')}\n\n` +
    buildInfoFooter()
  );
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
  const text = formatPriceChangesMessage(validChanges);
  if (!text) return false;

  const key = `pricelist-chg-${eventKey || crypto.randomBytes(6).toString('hex')}`;
  return enqueueToPricelistChannel(text, key);
}

export function buildDailyPricelistMessages(): string[] {
  const db = getDb();
  const rows = db
    .prepare(
      `SELECT
         p.name,
         p.brand,
         p.selling_price,
         COALESCE(c.name, 'Lainnya') as category_name
       FROM products p
       JOIN categories c ON c.id = p.category_id
       WHERE p.status = 'ACTIVE'
         AND p.is_available = 1
         AND c.status = 'ACTIVE'
       ORDER BY c.name ASC, COALESCE(NULLIF(TRIM(p.brand), ''), 'ZZZ') ASC, p.selling_price ASC, p.name ASC`
    )
    .all() as Array<{
    name: string;
    brand: string | null;
    selling_price: number;
    category_name: string;
  }>;

  if (rows.length === 0) return [];

  const grouped = new Map<string, Array<{ name: string; brand: string; sellingPrice: number }>>();
  for (const row of rows) {
    const list = grouped.get(row.category_name) || [];
    list.push({
      name: row.name,
      brand: (row.brand || '').trim() || 'Lainnya',
      sellingPrice: row.selling_price,
    });
    grouped.set(row.category_name, list);
  }

  const stamp = formatGroupLogTimestamp();
  const headerBlock =
    `📋 *DAFTAR HARGA TERBARU — ${config.shopName}*\n` +
    `🕒 Update: ${stamp} WIB\n` +
    `Total produk tersedia: *${rows.length}*`;

  const blocks: string[] = [headerBlock];
  for (const [categoryName, items] of grouped.entries()) {
    const catHeader = `📂 *${categoryName}* (${items.length})`;
    const itemLines = items.map((i) => `• ${i.name} — *${formatRp(i.sellingPrice)}*`);
    blocks.push(`${catHeader}\n${itemLines.join('\n')}`);
  }
  blocks.push(`${buildInfoFooter()}\n_Harga dapat berubah sewaktu-waktu dan selalu diperbarui otomatis._`);

  const rawChunks = splitTelegramMessageChunks(blocks, MAX_CHUNK_CHARS);
  if (rawChunks.length <= 1) return rawChunks;

  return rawChunks.map((chunk, idx) => `(${idx + 1}/${rawChunks.length})\n${chunk}`);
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

  const chunks = buildDailyPricelistMessages();
  if (chunks.length === 0) {
    return {
      ok: false,
      chunksSent: 0,
      errorMessage: 'Belum ada produk aktif dan tersedia untuk dikirim ke Saluran Pricelist.',
    };
  }

  const batchId = `${trigger.toLowerCase()}-${crypto.randomBytes(4).toString('hex')}`;
  for (let i = 0; i < chunks.length; i++) {
    enqueueNotification({
      dedupeKey: `pricelist-daily-${batchId}-${i + 1}`,
      platform: 'TELEGRAM',
      recipientId: target,
      messageType: 'PRICELIST_CHANNEL',
      payload: { text: chunks[i] },
      urgent: trigger === 'MANUAL',
    });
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

  return { ok: true, chunksSent: chunks.length };
}

export async function sendInfoChannelTestMessage(): Promise<{ ok: boolean; errorMessage?: string }> {
  const target = getEffectiveInfoChatId().chatId;
  if (!config.telegram.enabled || !target) {
    return {
      ok: false,
      errorMessage: 'Saluran Info Telegram belum dikonfigurasi atau bot Telegram belum aktif.',
    };
  }

  const stamp = formatGroupLogTimestamp();
  const text =
    `📢 *TES SALURAN INFO — ${config.shopName}*\n\n` +
    `Koneksi ke Saluran Info berhasil! Pemberitahuan otomatis seperti maintenance, produk baru, produk nonaktif/tidak tersedia, dan produk kembali tersedia akan dikirim ke sini.\n\n` +
    `🕒 ${stamp} WIB\n` +
    buildInfoFooter();

  enqueueNotification({
    dedupeKey: `info-test-${crypto.randomBytes(5).toString('hex')}`,
    platform: 'TELEGRAM',
    recipientId: target,
    messageType: 'INFO_CHANNEL',
    payload: { text },
    urgent: true,
  });

  await processPendingNotifications().catch(() => undefined);
  return { ok: true };
}
