import { Markup, type Telegraf, type Context } from 'telegraf';
import { getEffectivePermissions, type AdminRole } from '../domain/rbac';
import { config } from '../config/env';
import { logger } from '../logging/logger';
import {
  listActiveCatalogCategories,
  getCategoryById,
  listActiveBrandsInCategory,
  analyzeBrandCatalog,
  listProducts,
  getProductBySkuOrId,
} from '../services/product.service';
import {
  detectOperatorFromPhone,
  matchBrandForDetectedOperator,
  isTelecomCategoryName,
} from '../domain/operator-prefix';
import {
  DURATION_BUCKET_META,
  shouldShowDurationPicker,
  shouldShowSeriesPicker,
  type DurationBucket,
} from '../domain/catalog-filter';
import {
  resolveOrCreateCustomer,
  findCustomerByPlatform,
  getCustomerIdentities,
  requestAccountLinkCode,
  verifyAndLinkAccount,
  unlinkPlatformIdentity,
  getCustomerRefundCreditTotal,
  getCustomerProfileSummary,
} from '../services/customer.service';
import { getCustomerBalanceLedgerPaginated } from '../services/refund.service';
import { previewVoucherRedeem } from '../services/coupon.service';
import {
  createOrder,
  previewOrderDryRun,
  cancelCustomerTransaction,
  getCustomerTransactions,
  getCustomerTransactionsPaginated,
  getTransactionDetail,
  saveQrMessageReference,
  processSingleSupplierJob,
  type CustomerHistoryStatusFilter,
  type PaymentMethod,
} from '../services/transaction.service';
import { digiflazzService } from '../integrations/digiflazz.service';
import {
  resolveAdminByPlatform,
  checkAdminPermission,
  type ResolvedAdmin,
} from '../services/admin.service';
import {
  getConfirmationDescription,
  setMaintenanceMode,
} from '../services/settings.service';
import {
  formatAdminTransactionDetailReport,
  formatSerialNumberLines,
} from '../services/notification.service';
import {
  checkOutboundIpChange,
  formatOutboundIpStatusReport,
  getOutboundIpMonitorState,
  resolveOutboundIpTarget,
  setOutboundIpTargetGroup,
} from '../services/outbound-ip-monitor.service';
import { getSupportForumChatId } from '../services/support-ticket.service';
import { getGuideBySlugOrId, listGuides } from '../services/guide.service';
import {
  claimReferralCode,
  extractReferralStartPayload,
  getCustomerReferralCommissionsPaginated,
  getCustomerReferralSummary,
  getCustomerReferredFriendsPaginated,
  getReferralConfig,
} from '../services/referral.service';
import {
  getEffectiveInfoChatId,
  isInfoChannelForceJoinActive,
  resolveInfoChannelJoinUrl,
} from '../services/customer-channel.service';
import {
  sendTelegramQrisInvoice,
  deleteTelegramMessageSafely,
  parseTelegramTarget,
} from './telegram.notification.service';
import {
  acquireOrderExecutionLock,
  clearBotSession,
  clearPendingVoucher,
  clearTelegramAdminSession,
  consumeTelegramBotMessageIds,
  getBotSession,
  getPendingVoucher,
  getTelegramAdminSession,
  markOrderConfirmedRecently,
  recordTelegramBotMessageId,
  releaseOrderExecutionLock,
  setBotSession,
  setPendingVoucher,
} from './bot-session';
import {
  formatBotTimeOnly,
  formatBotTimestamp,
  formatContactAdminMessage,
  formatCustomerTxStatusBadge,
  formatProfileMessage,
  formatRupiah,
  formatTelegramStartMessage,
  formatVoucherPromptMessage,
  formatVoucherSuccessMessage,
  resolveDisplayName,
  toTelegramHtml,
} from './bot-messages';
export { toTelegramHtml };
import {
  TG_ADMIN_MENU_BUTTONS,
  buildAdminSubmenuNavButtons,
  handleTelegramAdminConfigSlashCommand,
  handleTelegramAdminPendingSessionInput,
  sendMonitoringServiceStatus,
  sendMonitoringTodayReport,
  sendMonitoringTransactionsPage,
  sendTelegramAdminPanel,
} from './telegram.admin-config';
import {
  handleTelegramSetTicketGroupCommand,
  handleTelegramSupportTopicMessage,
  handleTelegramTicketCustomerMessage,
  sendTelegramTicketHub,
} from './telegram.ticket-handler';

export { TG_ADMIN_MENU_BUTTONS };

export interface TelegramInlineButton {
  text: string;
  callbackData?: string;
  url?: string;
}

export interface TelegramReplyTransport {
  reply(text: string, buttons?: TelegramInlineButton[][]): Promise<number | void>;
  supportsInPlaceEdit?: boolean;
  sendQris?(caption: string, qris?: { qrString?: string; qrUrl?: string }, buttons?: TelegramInlineButton[][]): Promise<number | null>;
  sendStatusMessage?(text: string): Promise<(() => Promise<void>) | void>;
  answerCbQuery?(text?: string, showAlert?: boolean): Promise<void>;
  deleteSourceMessage?(): Promise<void>;
  sendToChat?(
    chatId: string | number,
    text: string,
    opts?: { messageThreadId?: number; buttons?: TelegramInlineButton[][] }
  ): Promise<number | null>;
  sendPhoto?(
    chatId: string | number,
    photo: string,
    opts?: { caption?: string; messageThreadId?: number; buttons?: TelegramInlineButton[][] }
  ): Promise<number | null>;
  createForumTopic?(
    chatId: string | number,
    name: string
  ): Promise<{ messageThreadId: number } | null>;
  closeForumTopic?(
    chatId: string | number,
    messageThreadId: number
  ): Promise<boolean>;
  checkChannelMember?(
    chatId: string | number,
    userId: string | number
  ): Promise<{ status: string; isMember?: boolean } | null>;
}

export interface TelegramDispatchContext {
  userId: string;
  username?: string | null;
  displayName?: string | null;
  text: string;
  chatId?: string | null;
  chatType?: string | null;
  messageThreadId?: number | null;
  messageId?: number | null;
  mediaFileId?: string | null;
  isBot?: boolean;
  isChatAdmin?: boolean;
}

export interface TelegramCommandOptions {
  dryRun?: boolean;
  demoAdmin?: {
    role: AdminRole;
    platformUserId: string;
  } | null;
}

export const TG_MAIN_MENU_BUTTONS: TelegramInlineButton[][] = [
  [{ text: '💠 Katalog Produk', callbackData: 'CAT_LIST' }],
  [
    { text: '👤 Profil Saya', callbackData: 'MY_PROFILE' },
    { text: '💬 Tiket Bantuan', callbackData: 'TICKET_NEW' },
  ],
  [{ text: '📘 Panduan', callbackData: 'HELP' }],
];

export function getTelegramAdminProfileUrl(cfg = config): string | null {
  const cleanUsername = (cfg.auth.ownerTelegramUsername || '').replace(/^@+/, '').trim();
  if (cleanUsername && /^[a-zA-Z0-9_]{3,64}$/.test(cleanUsername)) {
    return `https://t.me/${cleanUsername}`;
  }
  const cleanId = (cfg.auth.ownerTelegramId || '').trim();
  if (cleanId && /^\d{4,20}$/.test(cleanId)) {
    return `tg://user?id=${cleanId}`;
  }
  return null;
}

export function getTelegramMainMenuButtons(_cfg = config): TelegramInlineButton[][] {
  return TG_MAIN_MENU_BUTTONS;
}

export const TG_NAV_BACK_BUTTONS: TelegramInlineButton[][] = [
  [
    { text: '💠 Beli Layanan', callbackData: 'CAT_LIST' },
    { text: '🏛️ Menu Utama', callbackData: 'MAIN_MENU' },
  ],
];

const MAX_TG_RATE_ENTRIES = 1500;
const tgRateMap = new Map<number, { count: number; resetAt: number }>();

export function pruneTelegramRateLimits(now = Date.now()): number {
  let evicted = 0;
  for (const [userId, entry] of tgRateMap) {
    if (now > entry.resetAt) {
      tgRateMap.delete(userId);
      evicted++;
    }
  }
  return evicted;
}

const PENDING_START_REF_TTL_MS = 30 * 60 * 1000;
const MAX_PENDING_START_REFS = 1500;
const pendingStartRefMap = new Map<string, { refCode: string; savedAt: number }>();

function prunePendingStartRefs(now = Date.now()): void {
  for (const [uid, entry] of pendingStartRefMap) {
    if (now - entry.savedAt > PENDING_START_REF_TTL_MS) {
      pendingStartRefMap.delete(uid);
    }
  }
}

export function savePendingReferralPayload(userId: string, refCode: string): void {
  const clean = refCode.trim();
  if (!clean) return;
  const now = Date.now();
  if (pendingStartRefMap.size >= MAX_PENDING_START_REFS) {
    prunePendingStartRefs(now);
  }
  pendingStartRefMap.set(userId, { refCode: clean, savedAt: now });
}

export function consumePendingReferralPayload(userId: string): string | null {
  const entry = pendingStartRefMap.get(userId);
  if (!entry) return null;
  pendingStartRefMap.delete(userId);
  if (Date.now() - entry.savedAt > PENDING_START_REF_TTL_MS) return null;
  return entry.refCode;
}

export function applyTelegramReferralStart(params: {
  userId: string;
  username?: string | null;
  rawCode: string;
}): string | null {
  const resolved = resolveOrCreateCustomer({
    platform: 'TELEGRAM',
    platformUserId: params.userId,
    platformUsername: params.username ?? null,
  });
  const claimRes = claimReferralCode({
    customerId: resolved.customer.id,
    rawCode: params.rawCode,
  });
  if (claimRes.ok) {
    return claimRes.alreadyBound
      ? `🤝 Tautan referral aktif: Anda terhubung dengan pengundang *${claimRes.referrerDisplayId}* (\`${claimRes.referralCode}\`).`
      : `✅ *Undangan Referral Diterima!* Akun Anda terhubung ke pengundang *${claimRes.referrerDisplayId}* (\`${claimRes.referralCode}\`).`;
  }
  if (claimRes.errorMessage) {
    return `ℹ️ *Catatan Referral:* ${claimRes.errorMessage}`;
  }
  return null;
}

export function isTelegramChannelMemberStatus(member: { status: string; isMember?: boolean }): boolean {
  if (
    member.status === 'creator' ||
    member.status === 'administrator' ||
    member.status === 'member'
  ) {
    return true;
  }
  if (member.status === 'restricted' && member.isMember === true) {
    return true;
  }
  return false;
}

export async function ensureInfoChannelMembership(
  transport: TelegramReplyTransport,
  params: {
    userId: string;
    dryRun?: boolean;
    pendingReferralCode?: string | null;
    silentWhenUnjoined?: boolean;
    isAdminOverride?: boolean;
  }
): Promise<{ allowed: boolean; checked: boolean; missingBotPermission?: boolean }> {
  if (params.dryRun) return { allowed: true, checked: false };
  if (!isInfoChannelForceJoinActive()) return { allowed: true, checked: false };
  if (params.isAdminOverride || resolveAdminByPlatform('TELEGRAM', params.userId)) {
    return { allowed: true, checked: false };
  }
  if (!transport.checkChannelMember) {
    return { allowed: true, checked: false };
  }

  const effectiveTarget = getEffectiveInfoChatId().chatId;
  if (!effectiveTarget) return { allowed: true, checked: false };

  const targetChatId = parseTelegramTarget(effectiveTarget).chatId;
  let member: { status: string; isMember?: boolean } | null = null;
  try {
    member = await transport.checkChannelMember(targetChatId, params.userId);
  } catch {
    member = null;
  }

  // Fail-open if bot cannot verify membership (e.g. bot not admin in channel yet)
  if (!member) {
    return { allowed: true, checked: false, missingBotPermission: true };
  }

  if (isTelegramChannelMemberStatus(member)) {
    return { allowed: true, checked: true };
  }

  if (params.pendingReferralCode) {
    savePendingReferralPayload(params.userId, params.pendingReferralCode);
  }

  if (!params.silentWhenUnjoined) {
    const joinUrl = resolveInfoChannelJoinUrl();
    const buttons: TelegramInlineButton[][] = [];
    if (joinUrl) {
      buttons.push([{ text: '📢 Gabung Saluran Info', url: joinUrl }]);
    }
    buttons.push([{ text: '✅ Saya Sudah Gabung', callbackData: 'CHECK_INFO_JOIN' }]);

    await transport.reply(
      `📢 *Gabung Saluran Info Dulu Yuk!*\n\n` +
        `Untuk mulai menggunakan layanan dan mendapatkan info pembaruan produk serta maintenance terbaru di *${config.shopName}*, silakan bergabung ke *Saluran Info* resmi kami terlebih dahulu.\n\n` +
        (joinUrl
          ? `1. Tap *Gabung Saluran Info* di bawah.\n2. Setelah bergabung, tap *Saya Sudah Gabung*.`
          : `1. Bergabung ke saluran resmi kami (${targetChatId}).\n2. Setelah bergabung, tap *Saya Sudah Gabung*.`) +
        (params.pendingReferralCode ? `\n\n_Tenang, kode referral undangan Anda tetap kami simpan otomatis._` : ''),
      buttons
    );
  }

  return { allowed: false, checked: true };
}

function checkTgRateLimit(userId: number, max = 25, windowMs = 60_000): boolean {
  const now = Date.now();
  const entry = tgRateMap.get(userId);
  if (!entry || now > entry.resetAt) {
    if (tgRateMap.size >= MAX_TG_RATE_ENTRIES) {
      pruneTelegramRateLimits(now);
      if (tgRateMap.size >= MAX_TG_RATE_ENTRIES) {
        const excess = tgRateMap.size - MAX_TG_RATE_ENTRIES + 1;
        let removed = 0;
        for (const k of tgRateMap.keys()) {
          tgRateMap.delete(k);
          removed++;
          if (removed >= excess) break;
        }
      }
    }
    tgRateMap.delete(userId);
    tgRateMap.set(userId, { count: 1, resetAt: now + windowMs });
    return true;
  }
  if (entry.count >= max) return false;
  entry.count++;
  return true;
}

export function toMarkupKeyboard(buttons?: TelegramInlineButton[][]) {
  if (!buttons || buttons.length === 0) return undefined;
  return Markup.inlineKeyboard(
    buttons.map((row) =>
      row.map((b) =>
        b.url
          ? Markup.button.url(b.text, b.url)
          : Markup.button.callback(b.text, b.callbackData || 'MAIN_MENU')
      )
    )
  );
}

export function buildBrandCallbackData(
  categoryId: number,
  brand: string,
  brandIndex: number,
  page = 1
): string {
  const direct = `CATBR_${categoryId}_${page}_${brand}`;
  return Buffer.byteLength(direct, 'utf8') <= 64 ? direct : `CATBI_${categoryId}_${brandIndex}_${page}`;
}

export async function clearTrackedTelegramMessages(bot: Telegraf, chatId: string | number): Promise<void> {
  const prevIds = consumeTelegramBotMessageIds(chatId);
  if (prevIds.length === 0) return;
  await Promise.allSettled(prevIds.map((msgId) => deleteTelegramMessageSafely(bot, chatId, msgId)));
}

function formatTelegramProductHighlightBlock(desc: string): string {
  const lines = desc
    .trim()
    .split(/\r?\n/)
    .map((line) => {
      const trimmed = line.trimEnd();
      return trimmed ? `┃ ${trimmed}` : '┃';
    });
  return (
    `📌 *PERHATIAN — KETERANGAN PRODUK:*\n` +
    `┏━━━━━━━━━━━━━━━━━━━━━━\n` +
    `${lines.join('\n')}\n` +
    `┗━━━━━━━━━━━━━━━━━━━━━━`
  );
}

export function createTelegrafForumTransportHelpers(
  bot: Telegraf
): Pick<
  TelegramReplyTransport,
  'sendToChat' | 'sendPhoto' | 'createForumTopic' | 'closeForumTopic' | 'checkChannelMember'
> {
  return {
    async sendToChat(targetChatId, text, opts) {
      const keyboard = toMarkupKeyboard(opts?.buttons);
      const threadExtra = opts?.messageThreadId ? { message_thread_id: opts.messageThreadId } : {};
      try {
        const sent = await bot.telegram.sendMessage(targetChatId, toTelegramHtml(text), {
          parse_mode: 'HTML',
          ...threadExtra,
          ...(keyboard ?? {}),
        });
        return sent.message_id;
      } catch {
        const sent = await bot.telegram
          .sendMessage(targetChatId, text, {
            ...threadExtra,
            ...(keyboard ?? {}),
          })
          .catch(() => null);
        return sent?.message_id ?? null;
      }
    },
    async sendPhoto(targetChatId, photo, opts) {
      const keyboard = toMarkupKeyboard(opts?.buttons);
      const threadExtra = opts?.messageThreadId ? { message_thread_id: opts.messageThreadId } : {};
      const safeRawCaption = opts?.caption
        ? opts.caption.length > 900
          ? `${opts.caption.slice(0, 897)}...`
          : opts.caption
        : undefined;
      try {
        const sent = await bot.telegram.sendPhoto(targetChatId, photo, {
          ...(safeRawCaption ? { caption: toTelegramHtml(safeRawCaption), parse_mode: 'HTML' as const } : {}),
          ...threadExtra,
          ...(keyboard ?? {}),
        });
        return sent.message_id;
      } catch {
        const sent = await bot.telegram
          .sendPhoto(targetChatId, photo, {
            ...(safeRawCaption ? { caption: safeRawCaption } : {}),
            ...threadExtra,
            ...(keyboard ?? {}),
          })
          .catch(() => null);
        return sent?.message_id ?? null;
      }
    },
    async createForumTopic(targetChatId, name) {
      try {
        const cleanName = name.trim().slice(0, 128) || 'Tiket Bantuan';
        const topic = await bot.telegram.createForumTopic(targetChatId, cleanName);
        return { messageThreadId: topic.message_thread_id };
      } catch {
        return null;
      }
    },
    async closeForumTopic(targetChatId, messageThreadId) {
      try {
        await bot.telegram.closeForumTopic(targetChatId, messageThreadId);
        return true;
      } catch {
        return false;
      }
    },
    async checkChannelMember(targetChatId, targetUserId) {
      try {
        const numericUserId = Number(targetUserId);
        if (!Number.isFinite(numericUserId)) return null;
        const member = await bot.telegram.getChatMember(targetChatId, numericUserId);
        const isMember =
          'is_member' in member && typeof member.is_member === 'boolean'
            ? member.is_member
            : undefined;
        return { status: member.status, isMember };
      } catch (err) {
        logger.warn('Failed to verify Telegram Info channel membership (fail-open)', {
          service: 'telegram',
          details: {
            targetChatId: String(targetChatId),
            error: err instanceof Error ? err.message : 'getChatMember error',
          },
        });
        return null;
      }
    },
  };
}

function createTelegrafTransport(bot: Telegraf, ctx: Context): TelegramReplyTransport {
  const chatId = ctx.chat?.id ?? ctx.from?.id;
  const threadId =
    ctx.message && 'message_thread_id' in ctx.message && typeof ctx.message.message_thread_id === 'number'
      ? ctx.message.message_thread_id
      : undefined;
  const threadExtra = threadId ? { message_thread_id: threadId } : {};

  return {
    ...createTelegrafForumTransportHelpers(bot),
    async reply(text: string, buttons?: TelegramInlineButton[][]) {
      const keyboard = toMarkupKeyboard(buttons);
      let sent;
      try {
        sent = await ctx.reply(toTelegramHtml(text), {
          parse_mode: 'HTML',
          ...threadExtra,
          ...(keyboard ?? {}),
        });
      } catch {
        sent = await ctx.reply(text, {
          ...threadExtra,
          ...(keyboard ?? {}),
        });
      }
      if (chatId && sent?.message_id && ctx.chat?.type === 'private') {
        recordTelegramBotMessageId(chatId, sent.message_id);
      }
      return sent?.message_id;
    },
    async sendQris(caption: string, qris?: { qrString?: string; qrUrl?: string }, buttons?: TelegramInlineButton[][]) {
      if (!chatId) return null;
      void bot.telegram.sendChatAction(chatId, 'upload_photo').catch(() => undefined);
      const msgId = await sendTelegramQrisInvoice(bot, chatId, caption, qris, toMarkupKeyboard(buttons));
      if (msgId) {
        recordTelegramBotMessageId(chatId, msgId);
      }
      return msgId;
    },
    async sendStatusMessage(text: string) {
      if (!chatId) return undefined;
      let sentMsgId: number | null = null;
      try {
        const sent = await bot.telegram.sendMessage(chatId, toTelegramHtml(text), { parse_mode: 'HTML' });
        sentMsgId = sent.message_id;
      } catch {
        const sent = await bot.telegram.sendMessage(chatId, text).catch(() => null);
        sentMsgId = sent?.message_id ?? null;
      }
      void bot.telegram.sendChatAction(chatId, 'upload_photo').catch(() => undefined);
      if (!sentMsgId) return undefined;
      let dismissed = false;
      return async () => {
        if (dismissed) return;
        dismissed = true;
        await deleteTelegramMessageSafely(bot, chatId, sentMsgId);
      };
    },
  };
}

function friendlyName(displayName?: string | null, username?: string | null): string {
  const clean = resolveDisplayName(displayName, username, '');
  return clean ? `Halo Kak ${clean}` : 'Halo Kak';
}

function formatProductButtonLabel(index: number, name: string, sellingPrice: number): string {
  const priceText = formatRupiah(sellingPrice);
  const maxNameLen = 24;
  const cleanName = name.trim();
  const shortName =
    cleanName.length > maxNameLen ? `${cleanName.slice(0, maxNameLen - 1).trimEnd()}…` : cleanName;
  return `💠 ${index}. ${shortName} • ${priceText}`;
}

export async function sendTelegramMainMenu(
  transport: TelegramReplyTransport,
  userId: string,
  username?: string | null,
  dryRun?: boolean,
  displayName?: string | null,
  demoAdmin?: { role: AdminRole; platformUserId: string } | null,
  noticeBanner?: string | null
): Promise<void> {
  clearBotSession('TELEGRAM', userId, dryRun);
  clearTelegramAdminSession(userId, dryRun);
  const summary = getCustomerProfileSummary({
    platform: 'TELEGRAM',
    platformUserId: userId,
    platformUsername: username ?? null,
    displayName: displayName ?? null,
    dryRun,
  });
  const isAdmin = dryRun ? Boolean(demoAdmin) : Boolean(resolveAdminByPlatform('TELEGRAM', userId));

  const welcomeText = formatTelegramStartMessage({
    displayName,
    username,
    shopName: config.shopName,
    userId: summary.userId,
    isAdmin,
  });

  const finalText = noticeBanner ? `${noticeBanner}\n\n${welcomeText}` : welcomeText;
  await transport.reply(finalText, getTelegramMainMenuButtons());
}

export async function sendTelegramProfile(
  transport: TelegramReplyTransport,
  params: { userId: string; displayName?: string | null; username?: string | null; dryRun?: boolean }
): Promise<void> {
  clearBotSession('TELEGRAM', params.userId, params.dryRun);
  const summary = getCustomerProfileSummary({
    platform: 'TELEGRAM',
    platformUserId: params.userId,
    platformUsername: params.username ?? null,
    displayName: params.displayName ?? null,
    dryRun: params.dryRun,
  });
  const isAdmin = Boolean(resolveAdminByPlatform('TELEGRAM', params.userId));

  await transport.reply(
    formatProfileMessage(summary, config.timezone, {
      displayName: params.displayName,
      isAdmin,
    }),
    [
      [
        { text: '🗂️ Riwayat Transaksi', callbackData: 'MY_HISTORY' },
        { text: '💳 Riwayat Saldo', callbackData: 'PROF_BALANCE_HIST' },
      ],
      [
        { text: '💠 Poin & Loyalitas', callbackData: 'PROF_LOYALTY' },
        { text: '🤝 Program Referral', callbackData: 'PROF_REFERRAL' },
      ],
      [{ text: '⚙️ Pengaturan Akun', callbackData: 'PROF_SETTINGS' }],
      [{ text: '🏛️ Menu Utama', callbackData: 'MAIN_MENU' }],
    ]
  );
}

export async function sendTelegramBalanceHistoryPage(
  transport: TelegramReplyTransport,
  params: { userId: string; username?: string | null; page?: number; dryRun?: boolean }
): Promise<void> {
  clearBotSession('TELEGRAM', params.userId, params.dryRun);
  const resolved = params.dryRun
    ? findCustomerByPlatform({ platform: 'TELEGRAM', platformUserId: params.userId })
    : resolveOrCreateCustomer({
        platform: 'TELEGRAM',
        platformUserId: params.userId,
        platformUsername: params.username ?? null,
      });

  if (!resolved) {
    await transport.reply(
      `💳 *Riwayat Saldo*\n\n• Saldo Saat Ini: ${formatRupiah(0)}\n\nBelum ada riwayat mutasi saldo pada akun Anda.`,
      [
        [
          { text: '👤 Kembali ke Profil', callbackData: 'MY_PROFILE' },
          { text: '🏛️ Menu Utama', callbackData: 'MAIN_MENU' },
        ],
      ]
    );
    return;
  }

  const ledger = getCustomerBalanceLedgerPaginated(resolved.customer.id, params.page ?? 1, 5);
  if (ledger.items.length === 0) {
    await transport.reply(
      `💳 *Riwayat Saldo*\n\n• Saldo Saat Ini: *${formatRupiah(ledger.balance)}*\n\nBelum ada riwayat mutasi saldo saat ini.`,
      [
        [
          { text: '👤 Kembali ke Profil', callbackData: 'MY_PROFILE' },
          { text: '🏛️ Menu Utama', callbackData: 'MAIN_MENU' },
        ],
      ]
    );
    return;
  }

  const startNum = (ledger.pagination.page - 1) * ledger.pagination.limit;
  const blocks = ledger.items.map((item, idx) => {
    const isCredit =
      item.entry_type === 'REFUND_CREDIT' ||
      item.entry_type === 'MANUAL_ADJUSTMENT_CREDIT' ||
      item.entry_type === 'REFERRAL_COMMISSION_CREDIT';
    const typeLabel =
      item.entry_type === 'REFUND_CREDIT'
        ? '↩️ Kredit Refund'
        : item.entry_type === 'REFERRAL_COMMISSION_CREDIT'
          ? '🤝 Komisi Referral'
          : item.entry_type === 'MANUAL_ADJUSTMENT_CREDIT'
            ? '➕ Kredit Saldo'
            : item.entry_type === 'ORDER_PAYMENT_DEBIT'
              ? '💳 Bayar Pesanan'
              : '➖ Koreksi Saldo';
    const amountLabel = `${isCredit ? '+' : '-'}${formatRupiah(item.amount)}`;
    const timeStr = formatBotTimestamp(item.created_at, config.timezone);
    return (
      `*${startNum + idx + 1}.* ${typeLabel} (${amountLabel})\n` +
      `   • ID Ledger: ${item.ledger_id}` +
      (item.transaction_id ? `\n   • Transaksi: ${item.transaction_id}` : '') +
      `\n   • Keterangan: ${item.description}\n` +
      `   • Waktu: ${timeStr}`
    );
  });

  const buttons: TelegramInlineButton[][] = [];
  if (ledger.pagination.totalPages > 1) {
    const navRow: TelegramInlineButton[] = [];
    if (ledger.pagination.page > 1) {
      navRow.push({
        text: '◀️ Prev',
        callbackData: `BAL_HIST_PAGE_${ledger.pagination.page - 1}`,
      });
    }
    navRow.push({
      text: `🗒️ ${ledger.pagination.page}/${ledger.pagination.totalPages}`,
      callbackData: `BAL_HIST_PAGE_${ledger.pagination.page}`,
    });
    if (ledger.pagination.page < ledger.pagination.totalPages) {
      navRow.push({
        text: 'Next ▶️',
        callbackData: `BAL_HIST_PAGE_${ledger.pagination.page + 1}`,
      });
    }
    buttons.push(navRow);
  }
  buttons.push([
    { text: '👤 Kembali ke Profil', callbackData: 'MY_PROFILE' },
    { text: '🏛️ Menu Utama', callbackData: 'MAIN_MENU' },
  ]);

  await transport.reply(
    `💳 *Riwayat Saldo*\n\n` +
      `• Saldo Saat Ini: *${formatRupiah(ledger.balance)}*\n` +
      `• Halaman *${ledger.pagination.page}/${ledger.pagination.totalPages}* (${ledger.pagination.total} mutasi)\n\n` +
      `${blocks.join('\n\n')}`,
    buttons
  );
}

export async function sendTelegramLoyaltyPage(
  transport: TelegramReplyTransport,
  params: { userId: string; username?: string | null; displayName?: string | null; dryRun?: boolean }
): Promise<void> {
  clearBotSession('TELEGRAM', params.userId, params.dryRun);
  const summary = getCustomerProfileSummary({
    platform: 'TELEGRAM',
    platformUserId: params.userId,
    platformUsername: params.username ?? null,
    displayName: params.displayName ?? null,
    dryRun: params.dryRun,
  });

  const loyalty = summary.loyalty;
  const maintainLine = !loyalty
    ? ''
    : loyalty.maintainTarget <= 0
      ? `• Target Pertahankan Bulan Ini: Tanpa syarat minimum`
      : loyalty.maintainGraceActive
        ? `• Status Bulan Ini: Aman hingga bulan berikutnya (masa awal naik tier)`
        : loyalty.maintainRemaining === 0
          ? `• Target Pertahankan Bulan Ini: *Tercapai* (${formatRupiah(loyalty.currentMonthSpend)} / ${formatRupiah(loyalty.maintainTarget)})`
          : `• Belanja Bulan Ini: ${formatRupiah(loyalty.currentMonthSpend)} / ${formatRupiah(loyalty.maintainTarget)} (kurang ${formatRupiah(loyalty.maintainRemaining)})`;

  const nextTierLine = !loyalty
    ? ''
    : loyalty.nextTier
      ? `• Progres Naik ke *${loyalty.nextTier}* (3 bulan): ${formatRupiah(loyalty.upgradeWindowSpend)} / ${formatRupiah(loyalty.upgradeTarget)} (kurang ${formatRupiah(loyalty.upgradeRemaining)})`
      : `• Anda berada di tier tertinggi (*Platinum*).`;

  const rateLine = loyalty ? `• Perolehan Aktif: *${loyalty.earnPer1000} poin* / Rp1.000\n` : '';
  const resetLine = loyalty ? `\n• Reset Poin Berikutnya: *${loyalty.nextResetDateLabel}*` : '';
  const worthLine =
    loyalty && loyalty.pointsBalance > 0
      ? ` (≈ ${formatRupiah(loyalty.pointsWorthRupiah)})`
      : '';

  await transport.reply(
    `💠 *Poin & Loyalitas*\n\n` +
      `*Ringkasan Aktual*\n` +
      `• Tier Saat Ini: *${summary.tier}*\n` +
      `• Koin Loyalitas: *${summary.loyaltyPoints.toLocaleString('id-ID')} poin*${worthLine}\n` +
      rateLine +
      `• Total Belanja Sukses: ${formatRupiah(summary.totalSpent)} (${summary.successCount} transaksi)\n` +
      `${maintainLine}\n` +
      `${nextTierLine}` +
      resetLine,
    [
      [
        { text: '👤 Kembali ke Profil', callbackData: 'MY_PROFILE' },
        { text: '🏛️ Menu Utama', callbackData: 'MAIN_MENU' },
      ],
    ]
  );
}

export async function sendTelegramReferralNotice(
  transport: TelegramReplyTransport,
  params?: { userId: string; username?: string | null; dryRun?: boolean }
): Promise<void> {
  if (!params?.userId) {
    const cfg = getReferralConfig();
    await transport.reply(
      `🤝 *Program Referral*\n\n` +
        `• Status: ${cfg.enabled ? 'Aktif' : 'Nonaktif Sementara'}\n\n` +
        `Buka menu ini melalui akun Anda untuk melihat program referral pribadi.`,
      [
        [
          { text: '👤 Kembali ke Profil', callbackData: 'MY_PROFILE' },
          { text: '🏛️ Menu Utama', callbackData: 'MAIN_MENU' },
        ],
      ]
    );
    return;
  }

  clearBotSession('TELEGRAM', params.userId, params.dryRun);
  const resolved = params.dryRun
    ? findCustomerByPlatform({ platform: 'TELEGRAM', platformUserId: params.userId })
    : resolveOrCreateCustomer({
        platform: 'TELEGRAM',
        platformUserId: params.userId,
        platformUsername: params.username ?? null,
      });

  if (!resolved) {
    const cfg = getReferralConfig();
    await transport.reply(
      `🤝 *Program Referral*\n\n` +
        `• Status Program: ${cfg.enabled ? 'Aktif' : 'Nonaktif Sementara'}\n\n` +
        `_[Mode Demo: akun uji belum memiliki data referral tersimpan]_`,
      [
        [
          { text: '👤 Kembali ke Profil', callbackData: 'MY_PROFILE' },
          { text: '🏛️ Menu Utama', callbackData: 'MAIN_MENU' },
        ],
      ]
    );
    return;
  }

  const summary = getCustomerReferralSummary(resolved.customer.id);
  const cfg = summary.config;

  const inviterLine = summary.referredBy
    ? `• Pengundang: *${summary.referredBy.displayId}*` +
      (summary.referredBy.referralCode ? ` (\`${summary.referredBy.referralCode}\`)` : '')
    : summary.canClaimCode
      ? `• Pengundang: Belum terhubung`
      : `• Status Klaim: ${summary.claimBlockedReason || 'Tidak tersedia'}`;

  const secondRow: TelegramInlineButton[] = [
    { text: '🗒️ Riwayat Komisi', callbackData: 'PROF_REFERRAL_HIST_1' },
  ];
  if (summary.canClaimCode && !params.dryRun) {
    secondRow.push({ text: '🎁 Klaim Kode', callbackData: 'PROF_REFERRAL_CLAIM' });
  }

  const buttons: TelegramInlineButton[][] = [
    [
      { text: '🔗 Link Referral', callbackData: 'PROF_REFERRAL_LINK' },
      { text: '👥 Daftar Teman', callbackData: 'PROF_REFERRAL_FRIENDS_1' },
    ],
    secondRow,
    [
      { text: '👤 Kembali ke Profil', callbackData: 'MY_PROFILE' },
      { text: '🏛️ Menu Utama', callbackData: 'MAIN_MENU' },
    ],
  ];

  await transport.reply(
    `🤝 *Program Referral*\n\n` +
      `• Status Program: *${cfg.enabled ? 'Aktif' : 'Nonaktif Sementara'}*\n` +
      `• Teman Terundang: *${summary.stats.totalInvited}* orang (${summary.stats.activeInvited} aktif transaksi)\n` +
      `• Total Komisi: *${formatRupiah(summary.stats.totalCommissionEarned)}* (${summary.stats.totalCommissionCount}x)\n` +
      `${inviterLine}`,
    buttons
  );
}

export async function sendTelegramReferralLinkPage(
  transport: TelegramReplyTransport,
  params: { userId: string; username?: string | null; dryRun?: boolean }
): Promise<void> {
  clearBotSession('TELEGRAM', params.userId, params.dryRun);
  const resolved = params.dryRun
    ? findCustomerByPlatform({ platform: 'TELEGRAM', platformUserId: params.userId })
    : resolveOrCreateCustomer({
        platform: 'TELEGRAM',
        platformUserId: params.userId,
        platformUsername: params.username ?? null,
      });

  if (!resolved) {
    await transport.reply(
      `🔗 *Link Referral*\n\n_[Mode Demo: akun uji belum memiliki link referral tersimpan]_`,
      [[{ text: '⬅️ Referral Saya', callbackData: 'PROF_REFERRAL' }]]
    );
    return;
  }

  const summary = getCustomerReferralSummary(resolved.customer.id);
  const copyTarget = summary.shareLink || summary.referralCode;
  const copyHint = summary.shareLink
    ? 'Tekan lama link di bawah untuk menyalin:'
    : 'Tekan lama kode di bawah untuk menyalin:';

  await transport.reply(
    `🔗 *Link Referral*\n\n` +
      `${copyHint}\n\n` +
      `\`${copyTarget}\``,
    [[{ text: '⬅️ Referral Saya', callbackData: 'PROF_REFERRAL' }]]
  );
}

export async function sendTelegramReferralFriendsPage(
  transport: TelegramReplyTransport,
  params: { userId: string; username?: string | null; page?: number; dryRun?: boolean }
): Promise<void> {
  clearBotSession('TELEGRAM', params.userId, params.dryRun);
  const resolved = params.dryRun
    ? findCustomerByPlatform({ platform: 'TELEGRAM', platformUserId: params.userId })
    : resolveOrCreateCustomer({
        platform: 'TELEGRAM',
        platformUserId: params.userId,
        platformUsername: params.username ?? null,
      });

  if (!resolved) {
    await transport.reply(
      `👥 *Daftar Teman Terundang*\n\nBelum ada teman yang terdaftar melalui undangan Anda.`,
      [
        [
          { text: '🔗 Link Referral', callbackData: 'PROF_REFERRAL_LINK' },
          { text: '◀️ Kembali ke Referral', callbackData: 'PROF_REFERRAL' },
        ],
        [{ text: '🏛️ Menu Utama', callbackData: 'MAIN_MENU' }],
      ]
    );
    return;
  }

  const friends = getCustomerReferredFriendsPaginated(resolved.customer.id, params.page ?? 1, 5);
  if (friends.items.length === 0) {
    await transport.reply(
      `👥 *Daftar Teman Terundang*\n\nBelum ada teman yang mendaftar menggunakan kode atau tautan referral Anda.\n\n🔹 Buka menu *Link Referral* untuk menyalin dan membagikan tautan undangan.`,
      [
        [
          { text: '🔗 Link Referral', callbackData: 'PROF_REFERRAL_LINK' },
          { text: '◀️ Kembali ke Referral', callbackData: 'PROF_REFERRAL' },
        ],
        [{ text: '🏛️ Menu Utama', callbackData: 'MAIN_MENU' }],
      ]
    );
    return;
  }

  const summary = getCustomerReferralSummary(resolved.customer.id);
  const startNum = (friends.pagination.page - 1) * friends.pagination.limit;
  const blocks = friends.items.map((item, idx) => {
    const statusLabel = item.success_tx_count > 0 ? '🔹 Aktif Transaksi' : '▫️ Belum Transaksi';
    const joinedStr = formatBotTimestamp(item.joined_at, config.timezone);
    return (
      `*${startNum + idx + 1}.* *${item.display_id}* — ${statusLabel}\n` +
      `   • Gabung: ${joinedStr}\n` +
      `   • Transaksi Sukses: ${item.success_tx_count}x\n` +
      `   • Komisi untuk Anda: *${formatRupiah(item.total_commission_earned)}*`
    );
  });

  const buttons: TelegramInlineButton[][] = [];
  if (friends.pagination.totalPages > 1) {
    const navRow: TelegramInlineButton[] = [];
    if (friends.pagination.page > 1) {
      navRow.push({
        text: '◀️ Prev',
        callbackData: `PROF_REFERRAL_FRIENDS_${friends.pagination.page - 1}`,
      });
    }
    navRow.push({
      text: `👥 ${friends.pagination.page}/${friends.pagination.totalPages}`,
      callbackData: `PROF_REFERRAL_FRIENDS_${friends.pagination.page}`,
    });
    if (friends.pagination.page < friends.pagination.totalPages) {
      navRow.push({
        text: 'Next ▶️',
        callbackData: `PROF_REFERRAL_FRIENDS_${friends.pagination.page + 1}`,
      });
    }
    buttons.push(navRow);
  }
  buttons.push([
    { text: '🔗 Link Referral', callbackData: 'PROF_REFERRAL_LINK' },
    { text: '🗒️ Riwayat Komisi', callbackData: 'PROF_REFERRAL_HIST_1' },
  ]);
  buttons.push([
    { text: '◀️ Kembali ke Referral', callbackData: 'PROF_REFERRAL' },
    { text: '🏛️ Menu Utama', callbackData: 'MAIN_MENU' },
  ]);

  await transport.reply(
    `👥 *Daftar Teman Terundang*\n\n` +
      `• Halaman *${friends.pagination.page}/${friends.pagination.totalPages}* (${summary.stats.totalInvited} teman · ${summary.stats.activeInvited} aktif)\n\n` +
      `${blocks.join('\n\n')}`,
    buttons
  );
}

export async function promptTelegramReferralClaim(
  transport: TelegramReplyTransport,
  params: { userId: string; username?: string | null; dryRun?: boolean }
): Promise<void> {
  if (params.dryRun) {
    await transport.reply(
      '🎁 *Masukkan Kode Pengundang*\n\n_[Mode Demo: pengklaiman kode referral dinonaktifkan pada pratinjau]_',
      [
        [
          { text: '◀️ Kembali ke Referral', callbackData: 'PROF_REFERRAL' },
          { text: '🏛️ Menu Utama', callbackData: 'MAIN_MENU' },
        ],
      ]
    );
    return;
  }

  const resolved = resolveOrCreateCustomer({
    platform: 'TELEGRAM',
    platformUserId: params.userId,
    platformUsername: params.username ?? null,
  });
  const summary = getCustomerReferralSummary(resolved.customer.id);
  if (!summary.canClaimCode) {
    await transport.reply(
      `🎁 *Klaim Kode Pengundang*\n\nAkun Anda saat ini belum dapat mengklaim kode pengundang: ${summary.claimBlockedReason || 'Tidak memenuhi syarat'}.`,
      [
        [
          { text: '◀️ Kembali ke Referral', callbackData: 'PROF_REFERRAL' },
          { text: '🏛️ Menu Utama', callbackData: 'MAIN_MENU' },
        ],
      ]
    );
    return;
  }

  setBotSession('TELEGRAM', params.userId, { mode: 'AWAITING_REFERRAL_CODE', updatedAt: Date.now() }, params.dryRun);
  await transport.reply(
    `🎁 *Masukkan Kode Pengundang*\n\n` +
      `Kirimkan *ID Telegram / kode referral* teman yang mengundang Anda sekarang (contoh: \`8306925526\`).\n\n` +
      `🔹 Hanya berlaku untuk pengguna baru sebelum transaksi pertama dan tidak boleh menggunakan kode sendiri.`,
    [
      [
        { text: '◀️ Batal', callbackData: 'PROF_REFERRAL' },
        { text: '🏛️ Menu Utama', callbackData: 'MAIN_MENU' },
      ],
    ]
  );
}

export async function handleTelegramReferralClaimCommand(
  transport: TelegramReplyTransport,
  params: { userId: string; username?: string | null; code?: string; dryRun?: boolean }
): Promise<void> {
  clearBotSession('TELEGRAM', params.userId, params.dryRun);
  if (!params.code || !params.code.trim()) {
    await sendTelegramReferralNotice(transport, {
      userId: params.userId,
      username: params.username,
      dryRun: params.dryRun,
    });
    return;
  }

  if (params.dryRun) {
    await transport.reply(
      `_[Mode Demo: pratinjau klaim kode referral \`${params.code.trim().toUpperCase()}\` tidak menyimpan perubahan ke database]_`,
      [
        [
          { text: '◀️ Kembali ke Referral', callbackData: 'PROF_REFERRAL' },
          { text: '🏛️ Menu Utama', callbackData: 'MAIN_MENU' },
        ],
      ]
    );
    return;
  }

  const resolved = resolveOrCreateCustomer({
    platform: 'TELEGRAM',
    platformUserId: params.userId,
    platformUsername: params.username ?? null,
  });
  const outcome = claimReferralCode({
    customerId: resolved.customer.id,
    rawCode: params.code,
  });

  if (!outcome.ok) {
    await transport.reply(
      `❌ *Gagal Memasang Kode Referral*\n\n${outcome.errorMessage || 'Kode referral tidak dapat digunakan.'}`,
      [
        [
          { text: '◀️ Kembali ke Referral', callbackData: 'PROF_REFERRAL' },
          { text: '🏛️ Menu Utama', callbackData: 'MAIN_MENU' },
        ],
      ]
    );
    return;
  }

  const statusLine = outcome.alreadyBound
    ? `Akun Anda memang sudah terhubung dengan pengundang *${outcome.referrerDisplayId}* (\`${outcome.referralCode}\`).`
    : `Kode referral \`${outcome.referralCode}\` berhasil dipasang! Pengundang Anda: *${outcome.referrerDisplayId}*.`;

  await transport.reply(
    `✅ *Referral Berhasil Terhubung*\n\n${statusLine}\n\nSelamat bertransaksi!`,
    [
      [
        { text: '💠 Beli Layanan', callbackData: 'CAT_LIST' },
        { text: '🤝 Lihat Program Referral', callbackData: 'PROF_REFERRAL' },
      ],
      [{ text: '🏛️ Menu Utama', callbackData: 'MAIN_MENU' }],
    ]
  );
}

export async function sendTelegramReferralHistoryPage(
  transport: TelegramReplyTransport,
  params: { userId: string; username?: string | null; page?: number; dryRun?: boolean }
): Promise<void> {
  clearBotSession('TELEGRAM', params.userId, params.dryRun);
  const resolved = params.dryRun
    ? findCustomerByPlatform({ platform: 'TELEGRAM', platformUserId: params.userId })
    : resolveOrCreateCustomer({
        platform: 'TELEGRAM',
        platformUserId: params.userId,
        platformUsername: params.username ?? null,
      });

  if (!resolved) {
    await transport.reply(
      `🗒️ *Riwayat Komisi Referral*\n\nBelum ada komisi referral yang tercatat.`,
      [
        [
          { text: '◀️ Kembali ke Referral', callbackData: 'PROF_REFERRAL' },
          { text: '🏛️ Menu Utama', callbackData: 'MAIN_MENU' },
        ],
      ]
    );
    return;
  }

  const history = getCustomerReferralCommissionsPaginated(resolved.customer.id, params.page ?? 1, 5);
  if (history.items.length === 0) {
    await transport.reply(
      `🗒️ *Riwayat Komisi Referral*\n\nBelum ada komisi referral masuk. Bagikan kode Anda dari menu *Program Referral* untuk mulai mengumpulkan komisi saldo.`,
      [
        [
          { text: '◀️ Kembali ke Referral', callbackData: 'PROF_REFERRAL' },
          { text: '🏛️ Menu Utama', callbackData: 'MAIN_MENU' },
        ],
      ]
    );
    return;
  }

  const startNum = (history.pagination.page - 1) * history.pagination.limit;
  const blocks = history.items.map((item, idx) => {
    const timeStr = formatBotTimestamp(item.created_at, config.timezone);
    return (
      `*${startNum + idx + 1}.* +*${formatRupiah(item.commission_amount)}*\n` +
      `   • Teman: ${item.referred_display_id}\n` +
      `   • Produk: ${item.product_name_snapshot || '-'}\n` +
      `   • Transaksi: ${item.transaction_id} · Ledger: ${item.ledger_id}\n` +
      `   • Waktu: ${timeStr}`
    );
  });

  const buttons: TelegramInlineButton[][] = [];
  if (history.pagination.totalPages > 1) {
    const navRow: TelegramInlineButton[] = [];
    if (history.pagination.page > 1) {
      navRow.push({
        text: '◀️ Prev',
        callbackData: `PROF_REFERRAL_HIST_${history.pagination.page - 1}`,
      });
    }
    navRow.push({
      text: `🗒️ ${history.pagination.page}/${history.pagination.totalPages}`,
      callbackData: `PROF_REFERRAL_HIST_${history.pagination.page}`,
    });
    if (history.pagination.page < history.pagination.totalPages) {
      navRow.push({
        text: 'Next ▶️',
        callbackData: `PROF_REFERRAL_HIST_${history.pagination.page + 1}`,
      });
    }
    buttons.push(navRow);
  }
  buttons.push([
    { text: '◀️ Kembali ke Referral', callbackData: 'PROF_REFERRAL' },
    { text: '🏛️ Menu Utama', callbackData: 'MAIN_MENU' },
  ]);

  await transport.reply(
    `🗒️ *Riwayat Komisi Referral*\n\n` +
      `• Halaman *${history.pagination.page}/${history.pagination.totalPages}* (${history.pagination.total} komisi)\n\n` +
      `${blocks.join('\n\n')}`,
    buttons
  );
}

export async function sendTelegramAccountSettings(
  transport: TelegramReplyTransport,
  params: { userId: string; username?: string | null; displayName?: string | null; dryRun?: boolean }
): Promise<void> {
  clearBotSession('TELEGRAM', params.userId, params.dryRun);
  const summary = getCustomerProfileSummary({
    platform: 'TELEGRAM',
    platformUserId: params.userId,
    platformUsername: params.username ?? null,
    displayName: params.displayName ?? null,
    dryRun: params.dryRun,
  });
  const resolved = findCustomerByPlatform({ platform: 'TELEGRAM', platformUserId: params.userId });
  const identities = resolved ? getCustomerIdentities(resolved.customer.id) : [];
  const waIdentity = identities.find((i) => i.platform === 'WHATSAPP');
  const tgIdentity = identities.find((i) => i.platform === 'TELEGRAM');
  const activeVoucher = getPendingVoucher('TELEGRAM', params.userId, params.dryRun);

  const actionRow: TelegramInlineButton[] = [];
  if (!waIdentity) {
    actionRow.push({ text: '🔗 Hubungkan WhatsApp', callbackData: 'LINK_ACCOUNT' });
  } else if (identities.length > 1) {
    actionRow.push({ text: '🔓 Putus Tautan Telegram', callbackData: 'UNLINK_TG_ASK' });
  }
  actionRow.push({ text: '🗒️ Redeem Voucher', callbackData: 'REDEEM_VOUCHER' });

  await transport.reply(
    `⚙️ *Pengaturan Akun*\n\n` +
      `• Status Akun: ${summary.accountStatus === 'SUSPENDED' ? 'Nonaktif (Suspended)' : 'Aktif'}\n` +
      `• ID Telegram: ${tgIdentity?.platform_user_id || params.userId}\n` +
      `• Tautan WhatsApp: ${waIdentity ? `Terhubung (${waIdentity.platform_user_id})` : 'Belum terhubung'}\n` +
      `• Voucher Aktif: ${activeVoucher ? `\`${activeVoucher}\`` : 'Tidak ada'}`,
    [
      actionRow,
      [
        { text: '👤 Kembali ke Profil', callbackData: 'MY_PROFILE' },
        { text: '🏛️ Menu Utama', callbackData: 'MAIN_MENU' },
      ],
    ]
  );
}

export async function sendTelegramAccountUnlinkPrompt(
  transport: TelegramReplyTransport
): Promise<void> {
  await transport.reply(
    `🔓 *Konfirmasi Putus Tautan Telegram*\n\n` +
      `Apakah Kakak yakin ingin memutus tautan akun Telegram ini dari akun WhatsApp terhubung?\n` +
      `Saldo dan riwayat transaksi tetap aman pada akun utama Anda.`,
    [
      [
        { text: '✔️ Ya, Putus Tautan', callbackData: 'UNLINK_TG_CONFIRM' },
        { text: '✖️ Batal', callbackData: 'PROF_SETTINGS' },
      ],
    ]
  );
}

export async function confirmTelegramAccountUnlink(
  transport: TelegramReplyTransport,
  params: { userId: string; dryRun?: boolean }
): Promise<void> {
  if (params.dryRun) {
    await transport.reply(
      '[Mode Demo] Simulasi putus tautan Telegram — identitas nyata tidak diubah.',
      [[{ text: '⚙️ Pengaturan Akun', callbackData: 'PROF_SETTINGS' }, { text: '🏛️ Menu Utama', callbackData: 'MAIN_MENU' }]]
    );
    return;
  }

  const res = unlinkPlatformIdentity({
    platform: 'TELEGRAM',
    platformUserId: params.userId,
  });
  await transport.reply(
    res.ok
      ? '💠 Tautan identitas Telegram berhasil diputus dari akun terhubung.'
      : `⚙️ ${res.errorMessage || 'Gagal memutus tautan akun.'}`,
    [
      [
        { text: '👤 Kembali ke Profil', callbackData: 'MY_PROFILE' },
        { text: '🏛️ Menu Utama', callbackData: 'MAIN_MENU' },
      ],
    ]
  );
}

export async function sendTelegramGuide(
  transport: TelegramReplyTransport
): Promise<void> {
  const guides = listGuides(true);
  if (guides.length === 0) {
    await transport.reply(
      `📘 *Pusat Panduan — ${config.shopName}*\n\nBelum ada topik panduan yang dipublikasikan saat ini.`,
      [[{ text: '🏛️ Menu Utama', callbackData: 'MAIN_MENU' }]]
    );
    return;
  }

  const summaryLines = guides.map((g, idx) => `${idx + 1}. *${g.title}*\n   ${g.summary}`);
  const buttons: TelegramInlineButton[][] = guides.map((g) => [
    { text: `${g.icon} ${g.title}`, callbackData: `GUIDE_${g.slug}` },
  ]);
  buttons.push([{ text: '🏛️ Menu Utama', callbackData: 'MAIN_MENU' }]);

  await transport.reply(
    `📘 *Pusat Panduan — ${config.shopName}*\n\n` +
      `Basis informasi resmi mengenai tata cara penggunaan layanan, pembayaran, loyalitas, dan ketentuan sistem.\n\n` +
      `${summaryLines.join('\n\n')}\n\n` +
      `🔹 Pilih topik panduan di bawah untuk membaca penjelasan lengkap.`,
    buttons
  );
}

export async function sendTelegramGuideDetail(
  transport: TelegramReplyTransport,
  slugOrId: string
): Promise<void> {
  const guide = getGuideBySlugOrId(slugOrId);
  if (!guide || guide.is_active !== 1) {
    await sendTelegramGuide(transport);
    return;
  }

  await transport.reply(
    `${guide.icon} *${guide.title}*\n\n${guide.content}`,
    [
      [
        { text: '📘 Daftar Panduan', callbackData: 'HELP' },
        { text: '🏛️ Menu Utama', callbackData: 'MAIN_MENU' },
      ],
    ]
  );
}

export async function sendTelegramHistoryPage(
  transport: TelegramReplyTransport,
  params: {
    userId: string;
    username?: string | null;
    page?: number;
    statusFilter?: CustomerHistoryStatusFilter;
    dryRun?: boolean;
  }
): Promise<void> {
  const statusFilter: CustomerHistoryStatusFilter = params.statusFilter ?? 'ALL';
  const resolved = params.dryRun
    ? findCustomerByPlatform({ platform: 'TELEGRAM', platformUserId: params.userId })
    : resolveOrCreateCustomer({
        platform: 'TELEGRAM',
        platformUserId: params.userId,
        platformUsername: params.username ?? null,
      });

  const filterMeta: Array<{ key: CustomerHistoryStatusFilter; label: string }> = [
    { key: 'ALL', label: 'Semua' },
    { key: 'SUCCESS', label: 'Berhasil' },
    { key: 'PENDING', label: 'Pending' },
    { key: 'FAILED', label: 'Gagal' },
  ];
  const filterRow: TelegramInlineButton[] = filterMeta.map((f) => ({
    text: f.key === statusFilter ? `▸ ${f.label}` : f.label,
    callbackData: `HIST_F_${f.key}_1`,
  }));
  const filterTitleLabel = filterMeta.find((f) => f.key === statusFilter)?.label || 'Semua';

  if (!resolved) {
    await transport.reply(
      `🗂️ *Riwayat Transaksi (${params.userId})*\n\n• Saldo: ${formatRupiah(0)}\n\nBelum ada riwayat transaksi ya Kak.`,
      [
        filterRow,
        [
          { text: '👤 Kembali ke Profil', callbackData: 'MY_PROFILE' },
          { text: '🏛️ Menu Utama', callbackData: 'MAIN_MENU' },
        ],
      ]
    );
    return;
  }

  const refundTotal = getCustomerRefundCreditTotal(resolved.customer.id);
  const pageData = getCustomerTransactionsPaginated(
    resolved.customer.id,
    params.page ?? 1,
    5,
    statusFilter
  );
  const { items, pagination } = pageData;

  if (items.length === 0) {
    const emptyMsg =
      statusFilter === 'ALL'
        ? `Belum ada riwayat transaksi saat ini.`
        : `Belum ada transaksi dengan status *${filterTitleLabel}* saat ini.`;
    await transport.reply(
      `🗂️ *Riwayat Transaksi (${params.userId})*\n\n` +
        `• Saldo: ${formatRupiah(refundTotal)}\n` +
        `• Filter: *${filterTitleLabel}*\n\n` +
        emptyMsg,
      [
        filterRow,
        [
          { text: '👤 Kembali ke Profil', callbackData: 'MY_PROFILE' },
          { text: '🏛️ Menu Utama', callbackData: 'MAIN_MENU' },
        ],
      ]
    );
    return;
  }

  const startNum = (pagination.page - 1) * pagination.limit;
  const blocks = items.map((t, idx) => {
    const num = startNum + idx + 1;
    const badge = formatCustomerTxStatusBadge(t.transaction_status);
    const timeStr = formatBotTimestamp(t.created_at, config.timezone);
    return (
      `*${num}.* ${badge}\n` +
      `   • Produk: ${t.product_name_snapshot}\n` +
      `   • ID: ${t.transaction_id}\n` +
      `   • Tujuan: ${t.destination}\n` +
      `   • Total: ${formatRupiah(t.payment_amount)} • ${timeStr}`
    );
  });

  const buttons: TelegramInlineButton[][] = [filterRow];
  for (let i = 0; i < items.length; i += 2) {
    buttons.push(
      items.slice(i, i + 2).map((t, offset) => {
        const num = startNum + i + offset + 1;
        const shortTx = t.transaction_id.length > 10 ? t.transaction_id.slice(-8) : t.transaction_id;
        return {
          text: `🗒️ #${num} · ${shortTx}`,
          callbackData: `HIST_TX_${t.transaction_id}`,
        };
      })
    );
  }

  if (pagination.totalPages > 1) {
    const navRow: TelegramInlineButton[] = [];
    if (pagination.page > 1) {
      navRow.push({
        text: '◀️ Prev',
        callbackData: `HIST_F_${statusFilter}_${pagination.page - 1}`,
      });
    }
    navRow.push({
      text: `🗒️ ${pagination.page}/${pagination.totalPages}`,
      callbackData: `HIST_F_${statusFilter}_${pagination.page}`,
    });
    if (pagination.page < pagination.totalPages) {
      navRow.push({
        text: 'Next ▶️',
        callbackData: `HIST_F_${statusFilter}_${pagination.page + 1}`,
      });
    }
    buttons.push(navRow);
  }

  buttons.push([
    { text: '👤 Kembali ke Profil', callbackData: 'MY_PROFILE' },
    { text: '🏛️ Menu Utama', callbackData: 'MAIN_MENU' },
  ]);

  await transport.reply(
    `🗂️ *Riwayat Transaksi (${params.userId})*\n\n` +
      `• Saldo: ${formatRupiah(refundTotal)} · Filter: *${filterTitleLabel}*\n` +
      `• Halaman *${pagination.page}/${pagination.totalPages}* (${pagination.total} transaksi)\n\n` +
      `${blocks.join('\n\n')}\n\n` +
      `🔹 Tap tombol di bawah untuk melihat detail atau memfilter status transaksi.`,
    buttons
  );
}

export async function sendTelegramTransactionDetail(
  transport: TelegramReplyTransport,
  params: { userId: string; transactionId: string; username?: string | null; dryRun?: boolean }
): Promise<void> {
  const resolved = params.dryRun
    ? findCustomerByPlatform({ platform: 'TELEGRAM', platformUserId: params.userId })
    : resolveOrCreateCustomer({
        platform: 'TELEGRAM',
        platformUserId: params.userId,
        platformUsername: params.username ?? null,
      });

  const detail = resolved ? getTransactionDetail(params.transactionId) : null;
  if (!detail || !resolved || detail.transaction.customer_id !== resolved.customer.id) {
    await transport.reply(
      'Maaf Kak, transaksi tersebut tidak ditemukan pada akun Anda.',
      [
        [
          { text: '🗂️ Riwayat Transaksi', callbackData: 'MY_HISTORY' },
          { text: '🏛️ Menu Utama', callbackData: 'MAIN_MENU' },
        ],
      ]
    );
    return;
  }

  const t = detail.transaction;
  const statusLabel = formatCustomerTxStatusBadge(t.transaction_status);
  const createdStr = formatBotTimestamp(t.created_at, config.timezone);
  const canCancel = ['CREATED', 'PENDING_PAYMENT', 'PAYMENT_PROCESSING'].includes(t.transaction_status);
  const isPaidProcessing = ['PAID', 'PAID_PROCESSING', 'SUPPLIER_PENDING', 'SUPPLIER_PROCESSING'].includes(
    t.transaction_status
  );

  const snLines = t.supplier_sn ? formatSerialNumberLines(t.supplier_sn) : [];
  const snBlock =
    snLines.length === 0
      ? ''
      : snLines.length === 1 && snLines[0].length <= 60
        ? `\n• SN/Token: ${snLines[0]}`
        : `\n\n📋 *KETERANGAN / SN PRODUK*\n${snLines.map((l) => (l.startsWith('  ') ? `  ${l.trim()}` : `• ${l}`)).join('\n')}`;

  const buttons: TelegramInlineButton[][] = [];
  if (canCancel) {
    buttons.push([
      { text: '🔍 Cek Status Pembayaran', callbackData: `STATUS_${t.transaction_id}` },
      { text: '✖️ Batalkan Pesanan', callbackData: `CANCEL_TX_${t.transaction_id}` },
    ]);
  } else if (isPaidProcessing) {
    buttons.push([{ text: '↺ Refresh Status Pesanan', callbackData: `STATUS_${t.transaction_id}` }]);
  }
  buttons.push([
    { text: '◀️ Kembali ke Riwayat', callbackData: 'MY_HISTORY' },
    { text: '🏛️ Menu Utama', callbackData: 'MAIN_MENU' },
  ]);

  await transport.reply(
    `🗒️ *Detail Transaksi*\n\n` +
      `• Status: ${statusLabel}\n` +
      `• ID Transaksi: ${t.transaction_id}\n` +
      `• Produk: ${t.product_name_snapshot}\n` +
      `• Nomor Tujuan: ${t.destination}\n` +
      `• Total Bayar: *${formatRupiah(t.payment_amount)}*\n` +
      `• Waktu: ${createdStr}` +
      snBlock,
    buttons
  );
}

export async function sendTelegramContactAdmin(transport: TelegramReplyTransport): Promise<void> {
  const adminUrl = getTelegramAdminProfileUrl();
  const rows: TelegramInlineButton[][] = [];
  if (adminUrl) {
    rows.push([{ text: '👤 Hubungi Admin', url: adminUrl }]);
  } else {
    rows.push([{ text: '👤 Hubungi Admin', callbackData: 'CONTACT_ADMIN' }]);
  }
  rows.push([
    { text: '💬 Tiket Bantuan', callbackData: 'TICKET_NEW' },
    { text: '🏛️ Menu Utama', callbackData: 'MAIN_MENU' },
  ]);
  await transport.reply(formatContactAdminMessage(config), rows);
}

export async function handleTelegramVoucherCommand(
  transport: TelegramReplyTransport,
  params: { userId: string; username?: string | null; code?: string | null; dryRun?: boolean }
): Promise<void> {
  const activeVoucher = getPendingVoucher('TELEGRAM', params.userId, params.dryRun);
  const code = (params.code || '').trim();
  if (!code) {
    setBotSession(
      'TELEGRAM',
      params.userId,
      { mode: 'AWAITING_VOUCHER_CODE', updatedAt: Date.now() },
      params.dryRun
    );
    await transport.reply(formatVoucherPromptMessage('TELEGRAM', activeVoucher), [
      [{ text: '❌ Batal', callbackData: 'MAIN_MENU' }],
    ]);
    return;
  }

  clearBotSession('TELEGRAM', params.userId, params.dryRun);
  const resolved = findCustomerByPlatform({ platform: 'TELEGRAM', platformUserId: params.userId });
  const check = previewVoucherRedeem({
    code,
    customerId: resolved?.customer.id ?? null,
  });

  if (!check.ok || !check.coupon) {
    await transport.reply(
      `✖️ *Voucher Tidak Valid*\n\n${check.errorMessage || 'Kode voucher tidak ditemukan atau sudah berakhir.'}`,
      [
        [
          { text: '🔄 Coba Lagi', callbackData: 'REDEEM_VOUCHER' },
          { text: '🏛️ Menu Utama', callbackData: 'MAIN_MENU' },
        ],
      ]
    );
    return;
  }

  setPendingVoucher('TELEGRAM', params.userId, check.coupon.code, params.dryRun);
  await transport.reply(formatVoucherSuccessMessage(check.coupon, config.timezone), [
    [
      { text: '💠 Daftar Produk', callbackData: 'PROD_PAGE_1' },
      { text: '🏛️ Menu Utama', callbackData: 'MAIN_MENU' },
    ],
  ]);
}

export async function sendTelegramCategoryList(transport: TelegramReplyTransport): Promise<void> {
  const cats = listActiveCatalogCategories();
  if (cats.length === 0) {
    await transport.reply(
      '💠 *Kategori Produk*\n\nMaaf Kak, belum ada kategori produk aktif saat ini. Silakan coba lagi nanti ya.',
      [[{ text: '🏛️ Menu Utama', callbackData: 'MAIN_MENU' }]]
    );
    return;
  }
  const shown = cats.slice(0, 12);
  const buttons: TelegramInlineButton[][] = [];
  for (let i = 0; i < shown.length; i += 2) {
    buttons.push(shown.slice(i, i + 2).map((c) => ({ text: `🔹 ${c.name}`, callbackData: `CAT_${c.id}_1` })));
  }
  buttons.push([
    { text: '🔍 Cari Produk', callbackData: 'CARI_PRODUK' },
    { text: '🗂️ Semua Produk', callbackData: 'PROD_PAGE_1' },
  ]);
  buttons.push([
    { text: '🏷️ Redeem Voucher', callbackData: 'REDEEM_VOUCHER' },
    { text: '🏛️ Menu Utama', callbackData: 'MAIN_MENU' },
  ]);
  await transport.reply(
    `💠 *Kategori Produk*\n\nPilih kategori produk yang ingin Kakak pesan:`,
    buttons
  );
}

function buildBrandPickerButtons(
  categoryId: number,
  brands: Array<{ brand: string; productCount?: number }>,
  isTelecom = true
): TelegramInlineButton[][] {
  const shown = brands.slice(0, 16);
  const icon = isTelecom ? '📶' : '🔹';
  const buttons: TelegramInlineButton[][] = [];
  for (let i = 0; i < shown.length; i += 2) {
    buttons.push(
      shown.slice(i, i + 2).map((b, offset) => ({
        text: `${icon} ${b.brand}`,
        callbackData: buildBrandCallbackData(categoryId, b.brand, i + offset, 1),
      }))
    );
  }
  buttons.push([
    { text: '🔍 Cari Produk', callbackData: 'CARI_PRODUK' },
    { text: '💠 Kategori Lain', callbackData: 'CAT_LIST' },
  ]);
  buttons.push([{ text: '🏛️ Menu Utama', callbackData: 'MAIN_MENU' }]);
  return buttons;
}

function buildSeriesPickerButtons(
  categoryId: number,
  brand: string,
  seriesSummaries: Array<{ series: string; productCount: number }>,
  canFilterDuration = false
): TelegramInlineButton[][] {
  const shown = seriesSummaries.slice(0, 16);
  const buttons: TelegramInlineButton[][] = [];
  for (let i = 0; i < shown.length; i += 2) {
    buttons.push(
      shown.slice(i, i + 2).map((s, offset) => ({
        text: `🔹 ${s.series}`,
        callbackData: `SELSER_${i + offset}`,
      }))
    );
  }
  if (canFilterDuration) {
    buttons.push([
      { text: '⏱️ Filter Durasi', callbackData: 'FILTER_DUR' },
      { text: `🗂️ Semua Produk ${brand}`, callbackData: 'SELALLSER' },
    ]);
  } else {
    buttons.push([{ text: `🗂️ Semua Produk ${brand}`, callbackData: 'SELALLSER' }]);
  }
  buttons.push([
    { text: '🔍 Cari Produk', callbackData: 'CARI_SCOPE' },
    { text: '🔄 Ganti Operator', callbackData: `CAT_${categoryId}_1` },
  ]);
  buttons.push([
    { text: '💠 Kategori Lain', callbackData: 'CAT_LIST' },
    { text: '🏛️ Menu Utama', callbackData: 'MAIN_MENU' },
  ]);
  return buttons;
}

function buildDurationPickerButtons(
  categoryId: number,
  durationSummaries: Array<{
    code: string;
    emoji: string;
    label: string;
    productCount: number;
  }>,
  totalFiltered: number,
  hasSeriesStep: boolean
): TelegramInlineButton[][] {
  const buttons: TelegramInlineButton[][] = durationSummaries.map((d) => [
    {
      text: `${d.emoji} ${d.label} • ${d.productCount} paket`,
      callbackData: `SELDUR_${d.code}`,
    },
  ]);
  buttons.push([{ text: `🗂️ Semua Durasi (${totalFiltered} paket)`, callbackData: 'SELDUR_ALL' }]);
  const navRow: TelegramInlineButton[] = [];
  if (hasSeriesStep) {
    navRow.push({ text: '◀️ Ganti Seri', callbackData: 'BACK_SERIES' });
  }
  navRow.push({ text: '🔄 Ganti Operator', callbackData: `CAT_${categoryId}_1` });
  buttons.push(navRow);
  buttons.push([
    { text: '🔍 Cari Produk', callbackData: 'CARI_SCOPE' },
    { text: '🏛️ Menu Utama', callbackData: 'MAIN_MENU' },
  ]);
  return buttons;
}

export async function enterTelegramSeriesCatalog(
  transport: TelegramReplyTransport,
  params: {
    userId: string;
    categoryId: number;
    categoryName?: string;
    brand?: string;
    series?: string;
    hasSeriesStep?: boolean;
    detectedDestination?: string;
    detectedOperatorLabel?: string;
    dryRun?: boolean;
  }
): Promise<void> {
  const catName = params.categoryName || getCategoryById(params.categoryId)?.name || 'Produk';
  const analysis = analyzeBrandCatalog(params.categoryId, params.brand, params.series);
  const hasSeriesStep = params.hasSeriesStep ?? shouldShowSeriesPicker(analysis.seriesSummaries);

  if (shouldShowDurationPicker(analysis.durationSummaries, analysis.filteredCount) && params.brand) {
    setBotSession(
      'TELEGRAM',
      params.userId,
      {
        mode: 'DURATION_LIST',
        categoryId: params.categoryId,
        categoryName: catName,
        brand: params.brand,
        series: params.series,
        hasSeriesStep,
        durationBuckets: analysis.durationSummaries.map((d) => d.bucket),
        detectedDestination: params.detectedDestination,
        detectedOperatorLabel: params.detectedOperatorLabel,
        updatedAt: Date.now(),
      },
      params.dryRun
    );

    const scopeLabel = params.series ? `*${params.brand} • ${params.series}*` : `*${params.brand}*`;
    const destHint = params.detectedDestination
      ? `📱 Nomor ${params.detectedDestination} (${params.detectedOperatorLabel || params.brand})\n`
      : '';
    const lines = analysis.durationSummaries.map(
      (d) => `${d.emoji} *${d.label}* — ${d.productCount} paket • mulai ${formatRupiah(d.minPrice)}`
    );
    await transport.reply(
      `⏱️ *Pilih Durasi Masa Aktif*\n` +
        `💠 ${scopeLabel} (${catName})\n` +
        `${destHint}\n` +
        `Pilih durasi paket yang ingin dilihat:\n` +
        `${lines.join('\n')}`,
      buildDurationPickerButtons(
        params.categoryId,
        analysis.durationSummaries,
        analysis.filteredCount,
        hasSeriesStep
      )
    );
    return;
  }

  await sendTelegramProductPage(transport, {
    page: 1,
    categoryId: params.categoryId,
    categoryName: catName,
    brand: params.brand,
    series: params.series,
    hasSeriesStep,
    hasDurationStep: false,
    detectedDestination: params.detectedDestination,
    detectedOperatorLabel: params.detectedOperatorLabel,
    userId: params.userId,
    dryRun: params.dryRun,
  });
}

export async function enterTelegramBrandCatalog(
  transport: TelegramReplyTransport,
  params: {
    userId: string;
    categoryId: number;
    categoryName?: string;
    brand?: string;
    detectedDestination?: string;
    detectedOperatorLabel?: string;
    dryRun?: boolean;
  }
): Promise<void> {
  const catName = params.categoryName || getCategoryById(params.categoryId)?.name || 'Produk';
  const analysis = analyzeBrandCatalog(params.categoryId, params.brand);

  if (shouldShowSeriesPicker(analysis.seriesSummaries) && params.brand) {
    const shown = analysis.seriesSummaries.slice(0, 16);
    setBotSession(
      'TELEGRAM',
      params.userId,
      {
        mode: 'SERIES_LIST',
        categoryId: params.categoryId,
        categoryName: catName,
        brand: params.brand,
        seriesList: shown.map((s) => s.series),
        detectedDestination: params.detectedDestination,
        detectedOperatorLabel: params.detectedOperatorLabel,
        updatedAt: Date.now(),
      },
      params.dryRun
    );

    const destHint = params.detectedDestination
      ? `📱 Nomor ${params.detectedDestination} (${params.detectedOperatorLabel || params.brand})\n`
      : '';
    const canFilterDuration = shouldShowDurationPicker(
      analysis.durationSummaries,
      analysis.filteredCount
    );
    const lines = shown.map(
      (s) => `• *${s.series}* — ${s.productCount} produk • mulai ${formatRupiah(s.minPrice)}`
    );
    const durationHint = canFilterDuration
      ? `\n\n_Atau pilih *Filter Durasi* untuk melihat paket per masa aktif (Harian / Pekanan / Bulanan)._`
      : '';

    await transport.reply(
      `💠 *${params.brand}* • ${catName}\n` +
        `${destHint}\n` +
        `Pilih seri / jenis paket yang tersedia:\n` +
        `${lines.join('\n')}${durationHint}`,
      buildSeriesPickerButtons(params.categoryId, params.brand, shown, canFilterDuration)
    );
    return;
  }

  await enterTelegramSeriesCatalog(transport, {
    userId: params.userId,
    categoryId: params.categoryId,
    categoryName: catName,
    brand: params.brand,
    hasSeriesStep: false,
    detectedDestination: params.detectedDestination,
    detectedOperatorLabel: params.detectedOperatorLabel,
    dryRun: params.dryRun,
  });
}

export async function sendTelegramCategorySelection(
  transport: TelegramReplyTransport,
  params: { userId: string; categoryId: number; dryRun?: boolean }
): Promise<void> {
  const cat = getCategoryById(params.categoryId);
  const brands = listActiveBrandsInCategory(params.categoryId);

  if (brands.length <= 1) {
    const existingSession = getBotSession('TELEGRAM', params.userId, params.dryRun);
    const preservedDestination =
      existingSession && 'detectedDestination' in existingSession
        ? existingSession.detectedDestination
        : undefined;
    await enterTelegramBrandCatalog(transport, {
      userId: params.userId,
      categoryId: params.categoryId,
      categoryName: cat?.name || 'Produk',
      brand: brands[0]?.brand,
      detectedDestination: preservedDestination,
      dryRun: params.dryRun,
    });
    return;
  }

  const brandNames = brands.map((b) => b.brand);
  const existingSession = getBotSession('TELEGRAM', params.userId, params.dryRun);
  const preservedDestination =
    existingSession && 'detectedDestination' in existingSession
      ? existingSession.detectedDestination
      : undefined;

  setBotSession(
    'TELEGRAM',
    params.userId,
    {
      mode: 'BRAND_LIST',
      categoryId: params.categoryId,
      categoryName: cat?.name || 'Produk',
      brands: brandNames,
      detectedDestination: preservedDestination,
      updatedAt: Date.now(),
    },
    params.dryRun
  );

  const isTelecom = isTelecomCategoryName(cat?.name);
  const catLabel = cat?.name || 'Produk';
  const msg = isTelecom
    ? `📶 *Pilih Operator — ${catLabel}*\n\n` +
      `Kirim langsung *nomor HP tujuan* untuk deteksi operator otomatis (contoh: \`081812345678\`), atau pilih operator di bawah:`
    : `💠 *Pilih Brand — ${catLabel}*\n\nPilih layanan atau brand yang ingin Kakak lihat:`;

  await transport.reply(msg, buildBrandPickerButtons(params.categoryId, brands, isTelecom));
}

export async function promptTelegramSearch(
  transport: TelegramReplyTransport,
  params: {
    userId: string;
    categoryId?: number;
    brand?: string;
    series?: string;
    durationBucket?: DurationBucket | 'ALL';
    detectedDestination?: string;
    detectedOperatorLabel?: string;
    dryRun?: boolean;
  }
): Promise<void> {
  setBotSession(
    'TELEGRAM',
    params.userId,
    {
      mode: 'AWAITING_SEARCH_QUERY',
      categoryId: params.categoryId,
      brand: params.brand,
      series: params.series,
      durationBucket: params.durationBucket,
      detectedDestination: params.detectedDestination,
      detectedOperatorLabel: params.detectedOperatorLabel,
      updatedAt: Date.now(),
    },
    params.dryRun
  );
  const scopeParts = [params.brand, params.series].filter(Boolean);
  const scopeLine = scopeParts.length > 0 ? `💠 Area: *${scopeParts.join(' • ')}*\n\n` : '';
  await transport.reply(
    `🔍 *Pencarian Produk*\n\n` +
      scopeLine +
      `Ketik kata kunci produk atau nominal yang ingin dicari.\n` +
      `🔹 Contoh: \`happy 12\`, \`30 hari\`, \`xl 10\`, \`pln 50\``,
    [
      [
        { text: '💠 Kategori Produk', callbackData: 'CAT_LIST' },
        { text: '✖️ Batal', callbackData: 'MAIN_MENU' },
      ],
    ]
  );
}

export async function sendTelegramProductPage(
  transport: TelegramReplyTransport,
  params: {
    page: number;
    categoryId?: number;
    categoryName?: string;
    brand?: string;
    series?: string;
    durationBucket?: DurationBucket | 'ALL';
    search?: string;
    hasSeriesStep?: boolean;
    hasDurationStep?: boolean;
    detectedDestination?: string;
    detectedOperatorLabel?: string;
    userId?: string;
    dryRun?: boolean;
  }
): Promise<void> {
  const res = listProducts({
    page: params.page,
    limit: 6,
    categoryId: params.categoryId,
    brand: params.brand,
    series: params.series,
    durationBucket: params.durationBucket,
    search: params.search,
    onlyActive: true,
    sortBy: 'PRICE_ASC',
  });

  if (res.items.length === 0) {
    const emptyNav: TelegramInlineButton[][] = [];
    if (params.categoryId && params.brand) {
      const row: TelegramInlineButton[] = [];
      if (params.hasDurationStep || (params.durationBucket && params.durationBucket !== 'ALL')) {
        row.push({ text: '⏱️ Durasi', callbackData: 'BACK_DUR' });
      }
      if (params.hasSeriesStep || params.series) {
        row.push({ text: '◀️ Seri', callbackData: 'BACK_SERIES' });
      }
      if (row.length > 0) emptyNav.push(row);
    }
    emptyNav.push([
      { text: '🔍 Cari Lagi', callbackData: params.brand ? 'CARI_SCOPE' : 'CARI_PRODUK' },
      { text: '💠 Kategori', callbackData: 'CAT_LIST' },
    ]);
    emptyNav.push([
      { text: '🗂️ Semua Produk', callbackData: 'PROD_PAGE_1' },
      { text: '🏛️ Menu Utama', callbackData: 'MAIN_MENU' },
    ]);

    await transport.reply(
      params.search
        ? `🔍 *Produk Tidak Ditemukan*\n\nKata kunci "${params.search}" tidak cocok dengan produk aktif mana pun.`
        : '🗂️ *Daftar Produk*\n\nMaaf Kak, belum ada produk aktif di filter ini saat ini.',
      emptyNav
    );
    return;
  }

  let hasSeriesStep = params.hasSeriesStep;
  let hasDurationStep = params.hasDurationStep;
  if (params.categoryId && params.brand && (hasSeriesStep === undefined || hasDurationStep === undefined)) {
    const analysis = analyzeBrandCatalog(params.categoryId, params.brand, params.series);
    if (hasSeriesStep === undefined) {
      hasSeriesStep = shouldShowSeriesPicker(analysis.seriesSummaries);
    }
    if (hasDurationStep === undefined) {
      hasDurationStep = shouldShowDurationPicker(analysis.durationSummaries, analysis.filteredCount);
    }
  }

  if (params.userId) {
    setBotSession(
      'TELEGRAM',
      params.userId,
      {
        mode: 'PRODUCT_LIST',
        skus: res.items.map((p) => p.sku),
        page: params.page,
        categoryId: params.categoryId,
        categoryName: params.categoryName,
        brand: params.brand,
        series: params.series,
        durationBucket: params.durationBucket,
        search: params.search,
        hasSeriesStep,
        hasDurationStep,
        detectedDestination: params.detectedDestination,
        detectedOperatorLabel: params.detectedOperatorLabel,
        updatedAt: Date.now(),
      },
      params.dryRun
    );
  }

  const startNum = (params.page - 1) * 6;
  const lines = res.items.map(
    (p, idx) => `*${startNum + idx + 1}.* ${p.name}\n    💰 ${formatRupiah(p.selling_price)}`
  );

  const buttons: TelegramInlineButton[][] = res.items.map((p, idx) => {
    const skuCallback = `BUY_SKU_${p.sku}`;
    const callbackData = Buffer.byteLength(skuCallback, 'utf8') <= 64 ? skuCallback : `BUY_ID_${p.id}`;
    return [
      {
        text: formatProductButtonLabel(startNum + idx + 1, p.name, p.selling_price),
        callbackData,
      },
    ];
  });

  const brandIndex =
    params.categoryId && params.brand
      ? listActiveBrandsInCategory(params.categoryId).findIndex(
          (b) => b.brand.toUpperCase() === params.brand!.toUpperCase()
        )
      : -1;

  const hasExtraFilter = Boolean(
    params.series || (params.durationBucket && params.durationBucket !== 'ALL') || params.search
  );

  const makePageCallback = (targetPage: number) => {
    if (hasExtraFilter) {
      return `PGFL_${targetPage}`;
    }
    if (params.categoryId && params.brand) {
      return buildBrandCallbackData(
        params.categoryId,
        params.brand,
        Math.max(0, brandIndex),
        targetPage
      );
    }
    if (params.categoryId) {
      return `CAT_${params.categoryId}_${targetPage}`;
    }
    return `PROD_PAGE_${targetPage}`;
  };

  if (res.pagination.totalPages > 1) {
    const navRow: TelegramInlineButton[] = [];
    if (params.page > 1) {
      navRow.push({
        text: '◀️ Prev',
        callbackData: makePageCallback(params.page - 1),
      });
    }
    navRow.push({
      text: `📄 ${params.page}/${res.pagination.totalPages}`,
      callbackData: makePageCallback(params.page),
    });
    if (params.page < res.pagination.totalPages) {
      navRow.push({
        text: 'Next ▶️',
        callbackData: makePageCallback(params.page + 1),
      });
    }
    buttons.push(navRow);
  }

  if (params.categoryId && params.brand) {
    const filterBackRow: TelegramInlineButton[] = [];
    if (hasDurationStep) {
      filterBackRow.push({ text: '⏱️ Durasi', callbackData: 'BACK_DUR' });
    }
    if (hasSeriesStep) {
      filterBackRow.push({ text: '💠 Seri', callbackData: 'BACK_SERIES' });
    }
    if (filterBackRow.length > 0) buttons.push(filterBackRow);

    buttons.push([
      { text: '🔄 Ganti Operator', callbackData: `CAT_${params.categoryId}_1` },
      { text: '🔍 Cari', callbackData: 'CARI_SCOPE' },
    ]);
    buttons.push([
      { text: '💠 Kategori', callbackData: 'CAT_LIST' },
      { text: '🏛️ Menu Utama', callbackData: 'MAIN_MENU' },
    ]);
  } else {
    buttons.push([
      { text: '🔍 Cari Produk', callbackData: 'CARI_PRODUK' },
      { text: '💠 Kategori', callbackData: 'CAT_LIST' },
    ]);
    buttons.push([{ text: '🏛️ Menu Utama', callbackData: 'MAIN_MENU' }]);
  }

  const filterLabels: string[] = [];
  if (params.series) filterLabels.push(params.series);
  if (params.durationBucket && params.durationBucket !== 'ALL') {
    filterLabels.push(DURATION_BUCKET_META[params.durationBucket].shortLabel);
  }
  if (params.search) filterLabels.push(`"${params.search}"`);
  const filterSuffix = filterLabels.length > 0 ? ` • ${filterLabels.join(' • ')}` : '';
  const pageLine = `🗒️ Halaman *${params.page}/${res.pagination.totalPages}* • ${res.pagination.total} produk`;

  let titleBlock: string;
  if (params.detectedDestination) {
    titleBlock =
      `💠 *Daftar Produk*${filterSuffix}\n` +
      `📱 Nomor *${params.detectedDestination}* terdeteksi operator *${params.brand || params.detectedOperatorLabel}*\n` +
      pageLine;
  } else if (params.brand) {
    titleBlock = `💠 *Daftar ${params.brand}*${filterSuffix}\n${pageLine}`;
  } else if (params.categoryName) {
    titleBlock = `💠 *${params.categoryName}*${filterSuffix}\n${pageLine}`;
  } else {
    titleBlock = `💠 *Daftar Produk*${filterSuffix}\n${pageLine}`;
  }

  await transport.reply(
    `${titleBlock}\n\n${lines.join('\n')}\n\n🔹 Tap tombol produk di bawah untuk memesan.`,
    buttons
  );
}

export async function promptTelegramProductDestination(
  transport: TelegramReplyTransport,
  userId: string,
  skuOrId: string,
  dryRun?: boolean
): Promise<void> {
  const product = getProductBySkuOrId(skuOrId);
  if (!product || product.status !== 'ACTIVE' || product.is_available !== 1) {
    await transport.reply(
      `Maaf Kak, produk ${skuOrId} sedang tidak tersedia atau nonaktif.`,
      TG_NAV_BACK_BUTTONS
    );
    return;
  }

  setBotSession(
    'TELEGRAM',
    userId,
    {
      mode: 'AWAITING_DESTINATION',
      sku: product.sku,
      productName: product.name,
      sellingPrice: product.selling_price,
      updatedAt: Date.now(),
    },
    dryRun
  );

  const rawDesc = product.description?.trim() || null;
  const descBlock = rawDesc ? `${formatTelegramProductHighlightBlock(rawDesc)}\n\n` : '';

  await transport.reply(
    `📱 *Masukkan Nomor Tujuan*\n\n` +
      `• Produk: *${product.name}*\n` +
      `• Harga: *${formatRupiah(product.selling_price)}*\n\n` +
      descBlock +
      `Silakan kirimkan nomor tujuan / ID pelanggan Anda sekarang.\n` +
      `🔹 Contoh: \`081234567890\` (tambahkan kode kupon setelah spasi jika ada)`,
    [
      [
        { text: '💠 Produk Lain', callbackData: 'PROD_PAGE_1' },
        { text: '✖️ Batal', callbackData: 'CANCEL_ORDER' },
      ],
    ]
  );
}

const COUPON_SKIP_WORDS = new Set(['lewati', 'skip', '-', 'tidak', 'no', 'n', 'gak', 'nggak', 'tanpa', '0']);

export async function promptTelegramCouponStep(
  transport: TelegramReplyTransport,
  params: {
    userId: string;
    username?: string | null;
    sku: string;
    destination: string;
    prefilledCoupon?: string | null;
    dryRun?: boolean;
  }
): Promise<void> {
  const cleanDest = params.destination.trim();
  const basePreview = previewOrderDryRun({
    platform: 'TELEGRAM',
    platformUserId: params.userId,
    productSkuOrId: params.sku,
    destination: cleanDest,
    couponCode: null,
  });

  if (!basePreview.ok || !basePreview.transaction) {
    clearBotSession('TELEGRAM', params.userId, params.dryRun);
    await transport.reply(
      `Maaf Kak, ${basePreview.errorMessage || 'pesanan belum dapat diproses.'}`,
      TG_NAV_BACK_BUTTONS
    );
    return;
  }

  const baseTx = basePreview.transaction;
  const sellingPrice = baseTx.supplier_price_snapshot + baseTx.margin_snapshot;

  if (params.prefilledCoupon && params.prefilledCoupon.trim()) {
    const codeAttempt = params.prefilledCoupon.trim().toUpperCase();
    const couponPreview = previewOrderDryRun({
      platform: 'TELEGRAM',
      platformUserId: params.userId,
      productSkuOrId: params.sku,
      destination: cleanDest,
      couponCode: codeAttempt,
    });
    if (couponPreview.ok && couponPreview.transaction) {
      await promptTelegramOrderConfirmation(transport, {
        userId: params.userId,
        username: params.username,
        sku: baseTx.product_sku_snapshot,
        destination: cleanDest,
        couponCode: couponPreview.transaction.coupon_code_snapshot,
        dryRun: params.dryRun,
      });
      return;
    }

    const savedPending = getPendingVoucher('TELEGRAM', params.userId, params.dryRun);
    let pendingEligible = false;
    let pendingDiscount = 0;
    if (savedPending) {
      const pendingCheck = previewOrderDryRun({
        platform: 'TELEGRAM',
        platformUserId: params.userId,
        productSkuOrId: params.sku,
        destination: cleanDest,
        couponCode: savedPending,
      });
      if (pendingCheck.ok && pendingCheck.transaction) {
        pendingEligible = true;
        pendingDiscount = pendingCheck.transaction.discount_snapshot;
      }
    }

    setBotSession(
      'TELEGRAM',
      params.userId,
      {
        mode: 'AWAITING_COUPON_CODE',
        sku: baseTx.product_sku_snapshot,
        productName: baseTx.product_name_snapshot,
        sellingPrice,
        destination: cleanDest,
        pendingCouponCode: savedPending,
        pendingCouponEligible: pendingEligible,
        updatedAt: Date.now(),
      },
      params.dryRun
    );

    const buttons: TelegramInlineButton[][] = [
      ...(pendingEligible && savedPending
        ? [[{ text: `✅ Pakai ${savedPending} (-${formatRupiah(pendingDiscount)})`, callbackData: 'USE_PENDING_COUPON' }]]
        : []),
      [{ text: '⏭️ Lewati (Tanpa Kupon)', callbackData: 'SKIP_COUPON' }],
      [{ text: '❌ Batal Pesanan', callbackData: 'CANCEL_CONFIRM_ORDER' }],
    ];

    await transport.reply(
      `⚠️ *Kode Kupon Tidak Dapat Dipakai*\n\n` +
        `• Kode: *${codeAttempt}*\n` +
        `• Alasan: ${couponPreview.errorMessage || 'Kupon tidak memenuhi syarat untuk produk ini.'}\n\n` +
        `• Produk: *${baseTx.product_name_snapshot}* (${formatRupiah(sellingPrice)})\n` +
        `• Nomor Tujuan: ${cleanDest}\n\n` +
        `Ketik kode kupon lain, atau ketik *lewati* untuk lanjut ke konfirmasi tanpa kupon.` +
        (savedPending && savedPending.toUpperCase() === codeAttempt
          ? `\n\n💡 _Voucher ${savedPending} tetap disimpan untuk pesanan lain yang memenuhi syarat._`
          : ''),
      buttons
    );
    return;
  }

  const savedPending = getPendingVoucher('TELEGRAM', params.userId, params.dryRun);
  let pendingEligible = false;
  let pendingDiscount = 0;
  let pendingIneligibleReason: string | null = null;

  if (savedPending) {
    const pendingCheck = previewOrderDryRun({
      platform: 'TELEGRAM',
      platformUserId: params.userId,
      productSkuOrId: params.sku,
      destination: cleanDest,
      couponCode: savedPending,
    });
    if (pendingCheck.ok && pendingCheck.transaction) {
      pendingEligible = true;
      pendingDiscount = pendingCheck.transaction.discount_snapshot;
    } else {
      pendingIneligibleReason = pendingCheck.errorMessage || 'Belum memenuhi syarat untuk produk ini';
    }
  }

  setBotSession(
    'TELEGRAM',
    params.userId,
    {
      mode: 'AWAITING_COUPON_CODE',
      sku: baseTx.product_sku_snapshot,
      productName: baseTx.product_name_snapshot,
      sellingPrice,
      destination: cleanDest,
      pendingCouponCode: savedPending,
      pendingCouponEligible: pendingEligible,
      updatedAt: Date.now(),
    },
    params.dryRun
  );

  if (savedPending && pendingEligible) {
    await transport.reply(
      `🎟️ *Gunakan Kode Kupon / Promo*\n\n` +
        `• Produk: *${baseTx.product_name_snapshot}*\n` +
        `• Nomor Tujuan: ${cleanDest}\n` +
        `• Harga Produk: *${formatRupiah(sellingPrice)}*\n\n` +
        `Voucher tersimpan *${savedPending}* siap dipakai (hemat *${formatRupiah(pendingDiscount)}*).\n` +
        `Tekan tombol di bawah untuk memakai, ketik kode kupon lain, atau ketik *lewati* untuk lanjut tanpa kupon.`,
      [
        [{ text: `✅ Pakai ${savedPending} (-${formatRupiah(pendingDiscount)})`, callbackData: 'USE_PENDING_COUPON' }],
        [{ text: '⏭️ Lewati (Tanpa Kupon)', callbackData: 'SKIP_COUPON' }],
        [{ text: '❌ Batal Pesanan', callbackData: 'CANCEL_CONFIRM_ORDER' }],
      ]
    );
    return;
  }

  if (savedPending && !pendingEligible) {
    await transport.reply(
      `🎟️ *Kode Kupon / Promo*\n\n` +
        `• Produk: *${baseTx.product_name_snapshot}*\n` +
        `• Nomor Tujuan: ${cleanDest}\n` +
        `• Harga Produk: *${formatRupiah(sellingPrice)}*\n\n` +
        `⚠️ Voucher tersimpan *${savedPending}* belum bisa dipakai untuk pesanan ini:\n` +
        `_${pendingIneligibleReason}_\n\n` +
        `💡 _Tenang, voucher ${savedPending} tetap kami simpan dan bisa dipakai pada pesanan lain yang memenuhi syarat._\n\n` +
        `Ketik kode kupon lain, atau ketik *lewati* untuk lanjut ke konfirmasi tanpa kupon.`,
      [
        [{ text: '⏭️ Lanjut Tanpa Kupon', callbackData: 'SKIP_COUPON' }],
        [{ text: '❌ Batal Pesanan', callbackData: 'CANCEL_CONFIRM_ORDER' }],
      ]
    );
    return;
  }

  await transport.reply(
    `🎟️ *Kode Kupon / Promo*\n\n` +
      `• Produk: *${baseTx.product_name_snapshot}*\n` +
      `• Nomor Tujuan: ${cleanDest}\n` +
      `• Harga Produk: *${formatRupiah(sellingPrice)}*\n\n` +
      `Punya kode kupon? Ketik kodenya di bawah untuk mendapatkan potongan harga.\n` +
      `Jika tidak ada, ketik *lewati* (atau tekan tombol di bawah) untuk lanjut ke halaman konfirmasi.`,
    [
      [{ text: '⏭️ Lewati (Tanpa Kupon)', callbackData: 'SKIP_COUPON' }],
      [{ text: '❌ Batal Pesanan', callbackData: 'CANCEL_CONFIRM_ORDER' }],
    ]
  );
}

export async function promptTelegramOrderConfirmation(
  transport: TelegramReplyTransport,
  params: {
    userId: string;
    username?: string | null;
    sku: string;
    destination: string;
    couponCode?: string | null;
    skipPendingVoucher?: boolean;
    useLoyaltyPoints?: boolean;
    dryRun?: boolean;
  }
): Promise<void> {
  const skipPending = Boolean(params.skipPendingVoucher);
  const resolvedCoupon = skipPending
    ? params.couponCode?.trim() || null
    : params.couponCode?.trim() || getPendingVoucher('TELEGRAM', params.userId, params.dryRun) || null;
  const useLoyaltyPoints = Boolean(params.useLoyaltyPoints);
  const preview = previewOrderDryRun({
    platform: 'TELEGRAM',
    platformUserId: params.userId,
    productSkuOrId: params.sku,
    destination: params.destination,
    couponCode: resolvedCoupon,
    useLoyaltyPoints,
  });

  if (!preview.ok || !preview.transaction) {
    clearBotSession('TELEGRAM', params.userId, params.dryRun);
    await transport.reply(
      `Maaf Kak, ${preview.errorMessage || 'pesanan belum dapat diproses.'}`,
      TG_NAV_BACK_BUTTONS
    );
    return;
  }

  const p = preview.transaction;
  const loyaltyPreview = preview.loyaltyPreview;
  const sellingPrice = p.supplier_price_snapshot + p.margin_snapshot;
  const loyaltyDiscount = p.loyalty_discount_snapshot ?? 0;
  const loyaltyPointsUsed = p.loyalty_points_used ?? 0;
  const exactTotal = Math.max(0, sellingPrice - p.discount_snapshot - loyaltyDiscount);
  const customerBalance = preview.customerBalance ?? 0;
  const canPayWithBalance = customerBalance >= exactTotal;
  const productRow = getProductBySkuOrId(p.product_sku_snapshot);
  const productDesc = productRow?.description?.trim() || null;
  const globalDesc = getConfirmationDescription();
  const canTogglePoints = Boolean(loyaltyPreview?.enabled && (loyaltyPreview?.maxUsablePoints ?? 0) > 0);

  setBotSession(
    'TELEGRAM',
    params.userId,
    {
      mode: 'AWAITING_ORDER_CONFIRMATION',
      sku: p.product_sku_snapshot,
      productName: p.product_name_snapshot,
      sellingPrice,
      discountAmount: p.discount_snapshot,
      estimatedTotal: p.payment_amount,
      exactTotal,
      customerBalance,
      canPayWithBalance,
      useLoyaltyPoints: loyaltyPointsUsed > 0,
      availableLoyaltyPoints: loyaltyPreview?.availablePoints ?? 0,
      maxLoyaltyPointsUsable: loyaltyPreview?.maxUsablePoints ?? 0,
      loyaltyDiscountAmount: loyaltyDiscount,
      destination: params.destination.trim(),
      couponCode: p.coupon_code_snapshot,
      skipPendingVoucher: skipPending,
      updatedAt: Date.now(),
    },
    params.dryRun
  );

  const productDescLine = productDesc
    ? productDesc.includes('\n')
      ? `\nKeterangan:\n${productDesc}`
      : `\n• Keterangan: ${productDesc}`
    : '';

  const globalDescLine = globalDesc ? `\n• Catatan: ${globalDesc}` : '';

  const pointsToggleRow: TelegramInlineButton[] | null = canTogglePoints
    ? [
        loyaltyPointsUsed > 0
          ? {
              text: `🚫 Batal Pakai Poin (-${formatRupiah(loyaltyDiscount)})`,
              callbackData: 'TOGGLE_ORDER_POINTS',
            }
          : {
              text: `🪙 Pakai Poin (-${formatRupiah((loyaltyPreview?.maxUsablePoints ?? 0) * (loyaltyPreview?.pointValueRupiah ?? 1))})`,
              callbackData: 'TOGGLE_ORDER_POINTS',
            },
      ]
    : null;

  const confirmButtons: TelegramInlineButton[][] = [
    ...(pointsToggleRow ? [pointsToggleRow] : []),
    ...(canPayWithBalance
      ? [
          [
            { text: '💳 Bayar Saldo', callbackData: 'CONFIRM_ORDER_BALANCE' },
            { text: '✅ Bayar QRIS', callbackData: 'CONFIRM_ORDER' },
          ],
          [{ text: '❌ Batal Pesanan', callbackData: 'CANCEL_CONFIRM_ORDER' }],
        ]
      : [
          [{ text: '✅ Buat QRIS Sekarang', callbackData: 'CONFIRM_ORDER' }],
          [{ text: '❌ Batal Pesanan', callbackData: 'CANCEL_CONFIRM_ORDER' }],
        ]),
  ];

  const promptLine = canPayWithBalance
    ? `Saldo Anda mencukupi. Pilih metode pembayaran di bawah (atau ketik *saldo* / *ya*):`
    : `Pastikan produk dan nomor tujuan sudah benar, lalu lanjutkan untuk membuat invoice QRIS:`;

  const loyaltyLine =
    loyaltyPointsUsed > 0
      ? `• Koin Loyalitas: ${loyaltyPointsUsed.toLocaleString('id-ID')} poin (-${formatRupiah(loyaltyDiscount)})\n`
      : canTogglePoints
        ? `• Koin Tersedia: ${(loyaltyPreview?.availablePoints ?? 0).toLocaleString('id-ID')} poin (bisa dipakai maks ${(loyaltyPreview?.maxUsablePoints ?? 0).toLocaleString('id-ID')} poin)\n`
        : '';

  await transport.reply(
    `🗒️ *Konfirmasi Pesanan Anda*\n\n` +
      `🗒️ *Rincian Pesanan*\n` +
      `• Produk: *${p.product_name_snapshot}*\n` +
      `• Nomor Tujuan: ${params.destination.trim()}\n` +
      `• Harga Produk: ${formatRupiah(sellingPrice)}\n` +
      (p.coupon_code_snapshot
        ? `• Kupon: ${p.coupon_code_snapshot} (-${formatRupiah(p.discount_snapshot)})\n`
        : '') +
      loyaltyLine +
      `• *Total Bayar: ${formatRupiah(p.payment_amount)}*\n` +
      `• Saldo Anda: ${formatRupiah(customerBalance)}` +
      productDescLine +
      globalDescLine +
      `\n\n🔹 *Konfirmasi Pembayaran*\n` +
      `${promptLine}`,
    confirmButtons
  );
}

export async function executeTelegramOrder(
  transport: TelegramReplyTransport,
  params: {
    userId: string;
    username?: string | null;
    sku: string;
    destination: string;
    couponCode?: string | null;
    skipPendingVoucher?: boolean;
    paymentMethod?: PaymentMethod;
    useLoyaltyPoints?: boolean;
    dryRun?: boolean;
  }
): Promise<void> {
  const paymentMethod: PaymentMethod = params.paymentMethod ?? 'QRIS';
  clearBotSession('TELEGRAM', params.userId, params.dryRun);
  const savedPendingVoucher = getPendingVoucher('TELEGRAM', params.userId, params.dryRun);
  const resolvedCoupon = params.skipPendingVoucher
    ? params.couponCode?.trim() || null
    : params.couponCode?.trim() || savedPendingVoucher || null;
  const dismissStatus = transport.sendStatusMessage
    ? await transport.sendStatusMessage(
        paymentMethod === 'BALANCE'
          ? '⏳ *Memproses pembayaran via saldo...*\nMohon tunggu sebentar ya Kak.'
          : '⏳ *Sedang membuat QRIS pembayaran...*\nMohon tunggu sebentar ya Kak.'
      )
    : undefined;

  try {
    const result = params.dryRun
      ? previewOrderDryRun({
          platform: 'TELEGRAM',
          platformUserId: params.userId,
          productSkuOrId: params.sku,
          destination: params.destination,
          couponCode: resolvedCoupon,
          paymentMethod,
          useLoyaltyPoints: params.useLoyaltyPoints,
        })
      : await createOrder({
          platform: 'TELEGRAM',
          platformUserId: params.userId,
          platformUsername: params.username ?? null,
          productSkuOrId: params.sku,
          destination: params.destination,
          couponCode: resolvedCoupon,
          paymentMethod,
          useLoyaltyPoints: params.useLoyaltyPoints,
        });

    if (
      !params.dryRun &&
      result.ok &&
      result.transaction &&
      savedPendingVoucher &&
      result.transaction.coupon_code_snapshot?.toUpperCase() === savedPendingVoucher.toUpperCase()
    ) {
      clearPendingVoucher('TELEGRAM', params.userId, params.dryRun);
    }

    if (!result.ok || !result.transaction) {
      if (dismissStatus) await dismissStatus();
      if (result.activeInvoice) {
        const a = result.activeInvoice;
        await transport.reply(
          `⏳ *Masih Ada Transaksi Menunggu Pembayaran*\n\n` +
            `${result.errorMessage}\n\n` +
            `• ID Transaksi: ${a.transaction_id}\n` +
            `• Produk: ${a.product_name_snapshot}\n` +
            `• Total Bayar: *${formatRupiah(a.payment_amount)}*`,
          [
            [
              { text: '🔍 Cek Status Invoice', callbackData: `STATUS_${a.transaction_id}` },
              { text: '✖️ Batalkan Pesanan', callbackData: `CANCEL_TX_${a.transaction_id}` },
            ],
            [{ text: '🏛️ Menu Utama', callbackData: 'MAIN_MENU' }],
          ]
        );
        return;
      }
      await transport.reply(
        `Maaf Kak, ${result.errorMessage || 'pesanan belum dapat diproses.'}`,
        TG_NAV_BACK_BUTTONS
      );
      return;
    }

    const tx = result.transaction;

    if (paymentMethod === 'BALANCE') {
      if (!params.dryRun && config.nodeEnv !== 'test' && digiflazzService.isConfigured()) {
        void processSingleSupplierJob(tx.transaction_id, 'tg-balance-instant', digiflazzService).catch(() => undefined);
      }
      const balanceAfter = result.balanceAfter ?? 0;
      await transport.reply(
        `💠 *Pembayaran via Saldo Berhasil!*\n\n` +
          `• Status: ⏳ Sedang Diproses\n` +
          `• ID Transaksi: ${tx.transaction_id}\n` +
          `• Produk: ${tx.product_name_snapshot}\n` +
          `• Nomor Tujuan: ${tx.destination}\n` +
          (tx.discount_snapshot > 0 ? `• Diskon Kupon: -${formatRupiah(tx.discount_snapshot)}\n` : '') +
          ((tx.loyalty_discount_snapshot ?? 0) > 0
            ? `• Koin Loyalitas: ${(tx.loyalty_points_used ?? 0).toLocaleString('id-ID')} poin (-${formatRupiah(tx.loyalty_discount_snapshot ?? 0)})\n`
            : '') +
          `• *Total Dibayar (Saldo): ${formatRupiah(tx.payment_amount)}*\n` +
          `• Sisa Saldo: ${formatRupiah(balanceAfter)}\n\n` +
          `Pesanan sedang diproses secara otomatis ya Kak.` +
          (params.dryRun
            ? `\n\n[Mode Demo: pratinjau pembayaran saldo, saldo & transaksi tidak disimpan ke database]`
            : ''),
        [
          [{ text: '🔍 Cek Status Pesanan', callbackData: `STATUS_${tx.transaction_id}` }],
          [{ text: '🏛️ Menu Utama', callbackData: 'MAIN_MENU' }],
        ]
      );
      return;
    }

    const originalPaymentUrl =
      result.qris?.qrUrl && !result.qris.qrUrl.startsWith('data:') ? result.qris.qrUrl : undefined;
    const expiryTime = tx.expired_at
      ? formatBotTimeOnly(tx.expired_at, config.timezone)
      : `${config.transaction.invoiceExpiryMinutes} menit`;
    const totalRp = formatRupiah(tx.payment_amount);
    const caption =
      `🧾 *INVOICE PEMBAYARAN QRIS*\n\n` +
      `💳 *NOMINAL PEMBAYARAN*\n` +
      `💰 *${totalRp}*\n\n` +
      `• Status: ⏳ Menunggu Pembayaran\n` +
      `• ID Transaksi: ${tx.transaction_id}\n` +
      `• Produk: ${tx.product_name_snapshot}\n` +
      `• Nomor Tujuan: ${tx.destination}\n` +
      (tx.discount_snapshot > 0 ? `• Diskon Kupon: -${formatRupiah(tx.discount_snapshot)}\n` : '') +
      ((tx.loyalty_discount_snapshot ?? 0) > 0
        ? `• Koin Loyalitas: ${(tx.loyalty_points_used ?? 0).toLocaleString('id-ID')} poin (-${formatRupiah(tx.loyalty_discount_snapshot ?? 0)})\n`
        : '') +
      `• Kedaluwarsa: ${expiryTime} (${config.transaction.invoiceExpiryMinutes} menit)\n` +
      (originalPaymentUrl ? `• Tautan Bayar: ${originalPaymentUrl}\n` : '') +
      `\n🗒️ *Instruksi Pembayaran*\n` +
      `1. Scan QRIS di atas atau buka tautan bayar.\n` +
      `2. Bayar nominal tepat *${totalRp}*.\n` +
      `3. Pesanan diproses otomatis setelah lunas.\n` +
      `🔹 Pembatalan tersedia minimal 30 detik setelah invoice dibuat.` +
      (params.dryRun ? `\n\n[Mode Demo: pratinjau invoice & QRIS, transaksi tidak disimpan ke database]` : '');

    const qrisButtons: TelegramInlineButton[][] = [
      [
        { text: '🔍 Cek Status Pembayaran', callbackData: `STATUS_${tx.transaction_id}` },
        { text: '✖️ Batalkan Pesanan', callbackData: `CANCEL_TX_${tx.transaction_id}` },
      ],
      [{ text: '🏛️ Menu Utama', callbackData: 'MAIN_MENU' }],
    ];

    if (transport.sendQris) {
      const msgId = await transport.sendQris(caption, result.qris, qrisButtons);
      if (!params.dryRun && msgId) {
        saveQrMessageReference(tx.transaction_id, {
          platform: 'TELEGRAM',
          chatId: params.userId,
          messageId: msgId,
        });
      }
    } else {
      await transport.reply(caption, qrisButtons);
    }
  } finally {
    if (dismissStatus) await dismissStatus();
  }
}

export async function handleTelegramOrderCancellation(
  transport: TelegramReplyTransport,
  params: { userId: string; transactionId?: string; dryRun?: boolean }
): Promise<void> {
  if (params.dryRun) {
    await transport.reply(
      params.transactionId?.startsWith('TRX-DEMO-')
        ? `Pembatalan pesanan minimal dilakukan 30 detik setelah pesanan dibuat. (Mode Demo: transaksi ${params.transactionId} tidak tersimpan di database)`
        : '[Mode Demo] Simulasi pembatalan pesanan (minimal 30 detik setelah pesanan dibuat).',
      TG_NAV_BACK_BUTTONS
    );
    return;
  }

  const res = await cancelCustomerTransaction({
    platform: 'TELEGRAM',
    platformUserId: params.userId,
    transactionId: params.transactionId,
  });

  if (!res.ok) {
    const buttons: TelegramInlineButton[][] = res.transaction
      ? [
          [
            { text: '🔍 Cek Status Pembayaran', callbackData: `STATUS_${res.transaction.transaction_id}` },
            { text: '🔄 Coba Batalkan Lagi', callbackData: `CANCEL_TX_${res.transaction.transaction_id}` },
          ],
          [{ text: '🏛️ Menu Utama', callbackData: 'MAIN_MENU' }],
        ]
      : TG_NAV_BACK_BUTTONS;
    await transport.reply(res.errorMessage || 'Maaf Kak, pesanan belum dapat dibatalkan.', buttons);
    return;
  }

  await transport.reply(
    `🚫 *Pesanan DIBATALKAN*\n\n` +
      `• ID Transaksi: ${res.transaction!.transaction_id}\n` +
      `• Produk: ${res.transaction!.product_name_snapshot}\n` +
      `• Status: 🚫 Dibatalkan\n\n` +
      `Harap tunggu ${config.transaction.cooldownSeconds} detik sebelum membuat pesanan baru ya Kak.`,
    TG_NAV_BACK_BUTTONS
  );
}

export async function dispatchTelegramCommand(
  transport: TelegramReplyTransport,
  input: TelegramDispatchContext,
  options?: TelegramCommandOptions
): Promise<void> {
  const dryRun = Boolean(options?.dryRun);
  const trimmed = input.text.trim();
  const hasMedia = Boolean(input.mediaFileId && input.mediaFileId.trim());
  if (!trimmed && !hasMedia) return;

  const parts = trimmed ? trimmed.split(/\s+/) : [''];
  const rawHead = parts[0].toLowerCase();
  const isSlash = rawHead.startsWith('/');
  const cmd = rawHead.replace(/^\//, '').split('@')[0];
  const args = parts.slice(1);

  const resolveAdmin = (): ResolvedAdmin | null =>
    dryRun
      ? options?.demoAdmin
        ? {
            id: 0,
            name: 'Demo Admin',
            role: options.demoAdmin.role,
            permissions: getEffectivePermissions(options.demoAdmin.role, []),
            platformUserId: options.demoAdmin.platformUserId,
          }
        : null
      : resolveAdminByPlatform('TELEGRAM', input.userId);

  // Route messages sent inside a Telegram Forum Topic for Support Tickets
  if (input.chatType && input.chatType !== 'private' && input.chatId && input.messageThreadId) {
    const isAuthorizedAdmin = Boolean(resolveAdmin() || input.isChatAdmin);
    const topicHandled = await handleTelegramSupportTopicMessage(transport, {
      chatId: input.chatId,
      chatType: input.chatType,
      messageThreadId: input.messageThreadId,
      userId: input.userId,
      username: input.username,
      displayName: input.displayName,
      text: trimmed || null,
      mediaFileId: input.mediaFileId ?? null,
      messageId: input.messageId ?? null,
      isBot: input.isBot,
      isAuthorizedAdmin,
      dryRun,
    });
    if (topicHandled) return;
  }

  // Handle customer photo messages in private chat
  if (hasMedia && (!input.chatType || input.chatType === 'private')) {
    const handledMedia = await handleTelegramTicketCustomerMessage(transport, {
      userId: input.userId,
      username: input.username,
      displayName: input.displayName,
      text: trimmed || null,
      mediaFileId: input.mediaFileId ?? null,
      messageId: input.messageId ?? null,
      dryRun,
    });
    if (handledMedia) return;
    await transport.reply(
      `🖼️ Foto diterima, namun saat ini Anda belum berada di dalam sesi tiket bantuan.\n` +
        `Tap *💬 Tiket Bantuan* jika ingin melampirkan foto untuk kendala Anda:`,
      getTelegramMainMenuButtons()
    );
    return;
  }

  if (!isSlash) {
    // Ignore non-slash chatter in non-private groups (e.g., log/notification groups)
    if (input.chatType && input.chatType !== 'private') {
      return;
    }

    const adminPendingSession = getTelegramAdminSession(input.userId, dryRun);
    if (adminPendingSession) {
      const handled = await handleTelegramAdminPendingSessionInput({
        session: adminPendingSession,
        transport,
        admin: resolveAdmin(),
        userId: input.userId,
        text: trimmed,
        dryRun,
      });
      if (handled) return;
    }

    const session = getBotSession('TELEGRAM', input.userId, dryRun);
    if (cmd === 'batal' || cmd === 'cancel' || cmd === 'selesai') {
      if (
        (session?.mode === 'AWAITING_TICKET_MESSAGE' || session?.mode === 'ACTIVE_TICKET_CHAT') &&
        !args[0]
      ) {
        await sendTelegramMainMenu(
          transport,
          input.userId,
          input.username,
          dryRun,
          input.displayName,
          options?.demoAdmin
        );
        return;
      }
      if (session?.mode === 'AWAITING_ORDER_CONFIRMATION' && !args[0]) {
        clearBotSession('TELEGRAM', input.userId, dryRun);
        await transport.reply('Pembuatan pesanan dibatalkan sebelum QRIS dibuat.', TG_NAV_BACK_BUTTONS);
        return;
      }
      if (
        (session?.mode === 'AWAITING_DESTINATION' ||
          session?.mode === 'AWAITING_COUPON_CODE' ||
          session?.mode === 'AWAITING_VOUCHER_CODE' ||
          session?.mode === 'BRAND_LIST' ||
          session?.mode === 'SERIES_LIST' ||
          session?.mode === 'DURATION_LIST' ||
          session?.mode === 'AWAITING_SEARCH_QUERY') &&
        !args[0]
      ) {
        await sendTelegramMainMenu(
          transport,
          input.userId,
          input.username,
          dryRun,
          input.displayName,
          options?.demoAdmin
        );
        return;
      }
      if (cmd !== 'selesai') {
        await handleTelegramOrderCancellation(transport, {
          userId: input.userId,
          transactionId: args[0]?.trim(),
          dryRun,
        });
        return;
      }
    }

    if (session?.mode === 'AWAITING_TICKET_MESSAGE' || session?.mode === 'ACTIVE_TICKET_CHAT') {
      const handledTicket = await handleTelegramTicketCustomerMessage(transport, {
        userId: input.userId,
        username: input.username,
        displayName: input.displayName,
        text: trimmed,
        messageId: input.messageId ?? null,
        dryRun,
      });
      if (handledTicket) return;
    }

    if (session?.mode === 'AWAITING_ORDER_CONFIRMATION') {
      const lowerRaw = trimmed.toLowerCase();
      if (['poin', 'point', 'koin'].includes(cmd) || lowerRaw === 'pakai poin') {
        await promptTelegramOrderConfirmation(transport, {
          userId: input.userId,
          username: input.username,
          sku: session.sku,
          destination: session.destination,
          couponCode: session.couponCode || null,
          skipPendingVoucher: Boolean(session.skipPendingVoucher),
          useLoyaltyPoints: !session.useLoyaltyPoints,
          dryRun,
        });
        return;
      }
      if (['saldo', 'balance'].includes(cmd) || lowerRaw === 'bayar saldo' || lowerRaw === 'pakai saldo') {
        if (!acquireOrderExecutionLock('TELEGRAM', input.userId, dryRun)) {
          return;
        }
        try {
          markOrderConfirmedRecently('TELEGRAM', input.userId, dryRun);
          await executeTelegramOrder(transport, {
            userId: input.userId,
            username: input.username,
            sku: session.sku,
            destination: session.destination,
            couponCode: session.couponCode || null,
            skipPendingVoucher: Boolean(session.skipPendingVoucher),
            paymentMethod: 'BALANCE',
            useLoyaltyPoints: Boolean(session.useLoyaltyPoints),
            dryRun,
          });
        } finally {
          releaseOrderExecutionLock('TELEGRAM', input.userId, dryRun);
        }
        return;
      }
      if (['ya', 'iya', 'ok', 'oke', 'lanjut', 'konfirmasi', 'y', 'qris'].includes(cmd) || lowerRaw === 'bayar qris') {
        if (!acquireOrderExecutionLock('TELEGRAM', input.userId, dryRun)) {
          return;
        }
        try {
          markOrderConfirmedRecently('TELEGRAM', input.userId, dryRun);
          await executeTelegramOrder(transport, {
            userId: input.userId,
            username: input.username,
            sku: session.sku,
            destination: session.destination,
            couponCode: session.couponCode || null,
            skipPendingVoucher: Boolean(session.skipPendingVoucher),
            paymentMethod: 'QRIS',
            useLoyaltyPoints: Boolean(session.useLoyaltyPoints),
            dryRun,
          });
        } finally {
          releaseOrderExecutionLock('TELEGRAM', input.userId, dryRun);
        }
        return;
      }
      if (['tidak', 'no', 'n', 'nggak', 'gak'].includes(cmd)) {
        clearBotSession('TELEGRAM', input.userId, dryRun);
        await transport.reply('Pembuatan pesanan dibatalkan sebelum QRIS dibuat.', TG_NAV_BACK_BUTTONS);
        return;
      }
      const fallbackButtons: TelegramInlineButton[][] = session.canPayWithBalance
        ? [
            [
              { text: '💳 Bayar Saldo', callbackData: 'CONFIRM_ORDER_BALANCE' },
              { text: '✅ Bayar QRIS', callbackData: 'CONFIRM_ORDER' },
            ],
            [{ text: '❌ Batal Pesanan', callbackData: 'CANCEL_CONFIRM_ORDER' }],
          ]
        : [
            [{ text: '✅ Buat QRIS Sekarang', callbackData: 'CONFIRM_ORDER' }],
            [{ text: '❌ Batal Pesanan', callbackData: 'CANCEL_CONFIRM_ORDER' }],
          ];
      await transport.reply(
        `📝 *Pesanan Menunggu Konfirmasi*\n\n` +
          `• Produk: *${session.productName}*\n` +
          `• Nomor Tujuan: ${session.destination}\n\n` +
          `Pilih metode pembayaran atau tekan Batal di bawah ini:`,
        fallbackButtons
      );
      return;
    }

    if (session?.mode === 'AWAITING_COUPON_CODE') {
      const lowerRaw = trimmed.toLowerCase();
      if (COUPON_SKIP_WORDS.has(lowerRaw) || COUPON_SKIP_WORDS.has(cmd)) {
        await promptTelegramOrderConfirmation(transport, {
          userId: input.userId,
          username: input.username,
          sku: session.sku,
          destination: session.destination,
          couponCode: null,
          skipPendingVoucher: true,
          dryRun,
        });
        return;
      }
      if (
        ['pakai', 'gunakan', 'ya', 'iya', 'ok', 'oke', 'y'].includes(lowerRaw) &&
        session.pendingCouponEligible &&
        session.pendingCouponCode
      ) {
        await promptTelegramOrderConfirmation(transport, {
          userId: input.userId,
          username: input.username,
          sku: session.sku,
          destination: session.destination,
          couponCode: session.pendingCouponCode,
          dryRun,
        });
        return;
      }
      const enteredCode = (parts[0] || trimmed).trim();
      await promptTelegramCouponStep(transport, {
        userId: input.userId,
        username: input.username,
        sku: session.sku,
        destination: session.destination,
        prefilledCoupon: enteredCode,
        dryRun,
      });
      return;
    }

    if (session?.mode === 'AWAITING_DESTINATION') {
      const [dest, coupon] = parts;
      await promptTelegramCouponStep(transport, {
        userId: input.userId,
        username: input.username,
        sku: session.sku,
        destination: dest,
        prefilledCoupon: coupon || null,
        dryRun,
      });
      return;
    }

    if (session?.mode === 'BRAND_LIST') {
      const detected = detectOperatorFromPhone(trimmed);
      if (detected) {
        const matchedBrand = matchBrandForDetectedOperator(session.brands, detected);
        if (matchedBrand) {
          await enterTelegramBrandCatalog(transport, {
            userId: input.userId,
            categoryId: session.categoryId,
            categoryName: session.categoryName,
            brand: matchedBrand,
            detectedDestination: detected.normalizedPhone,
            detectedOperatorLabel: detected.displayName,
            dryRun,
          });
          return;
        }
        const activeBrands = listActiveBrandsInCategory(session.categoryId);
        setBotSession(
          'TELEGRAM',
          input.userId,
          {
            ...session,
            detectedDestination: detected.normalizedPhone,
            updatedAt: Date.now(),
          },
          dryRun
        );
        await transport.reply(
          `Nomor *${detected.normalizedPhone}* terdeteksi operator *${detected.displayName}*, namun produk ${detected.displayName} aktif belum tersedia di kategori *${session.categoryName}*.\n` +
            `Silakan pilih operator/brand lain di bawah ini (nomor tetap tersimpan):`,
          buildBrandPickerButtons(session.categoryId, activeBrands)
        );
        return;
      }

      await sendTelegramProductPage(transport, {
        page: 1,
        categoryId: session.categoryId,
        search: trimmed,
        detectedDestination: session.detectedDestination,
        userId: input.userId,
        dryRun,
      });
      return;
    }

    if (session?.mode === 'SERIES_LIST' || session?.mode === 'DURATION_LIST') {
      const detected = detectOperatorFromPhone(trimmed);
      if (detected) {
        const brands = listActiveBrandsInCategory(session.categoryId).map((b) => b.brand);
        const matchedBrand = matchBrandForDetectedOperator(brands, detected);
        if (matchedBrand) {
          await enterTelegramBrandCatalog(transport, {
            userId: input.userId,
            categoryId: session.categoryId,
            categoryName: session.categoryName,
            brand: matchedBrand,
            detectedDestination: detected.normalizedPhone,
            detectedOperatorLabel: detected.displayName,
            dryRun,
          });
          return;
        }
      }

      await sendTelegramProductPage(transport, {
        page: 1,
        categoryId: session.categoryId,
        categoryName: session.categoryName,
        brand: session.brand,
        series: session.mode === 'DURATION_LIST' ? session.series : undefined,
        search: trimmed,
        detectedDestination: session.detectedDestination,
        detectedOperatorLabel: session.detectedOperatorLabel,
        userId: input.userId,
        dryRun,
      });
      return;
    }

    if (session?.mode === 'AWAITING_SEARCH_QUERY') {
      await sendTelegramProductPage(transport, {
        page: 1,
        categoryId: session.categoryId,
        brand: session.brand,
        series: session.series,
        durationBucket: session.durationBucket,
        search: trimmed,
        detectedDestination: session.detectedDestination,
        detectedOperatorLabel: session.detectedOperatorLabel,
        userId: input.userId,
        dryRun,
      });
      return;
    }

    if (session?.mode === 'AWAITING_VOUCHER_CODE') {
      await handleTelegramVoucherCommand(transport, {
        userId: input.userId,
        username: input.username,
        code: parts[0],
        dryRun,
      });
      return;
    }

    if (session?.mode === 'AWAITING_REFERRAL_CODE') {
      await handleTelegramReferralClaimCommand(transport, {
        userId: input.userId,
        username: input.username,
        code: parts[0],
        dryRun,
      });
      return;
    }

    if (cmd === 'profil' || cmd === 'profile') {
      await sendTelegramProfile(transport, {
        userId: input.userId,
        displayName: input.displayName,
        username: input.username,
        dryRun,
      });
      return;
    }

    const sampleProduct = getProductBySkuOrId(trimmed);
    if (sampleProduct) {
      await promptTelegramProductDestination(transport, input.userId, sampleProduct.sku, dryRun);
      return;
    }

    await transport.reply(
      `${friendlyName(input.displayName, input.username)}! Maaf, saya belum memahami pesan "${trimmed}".\n` +
        `Kakak bisa langsung tekan tombol menu di bawah agar lebih mudah:`,
      getTelegramMainMenuButtons()
    );
    return;
  }

  if (cmd === 'batal' || cmd === 'cancel') {
    const activeSession = getBotSession('TELEGRAM', input.userId, dryRun);
    if (
      (activeSession?.mode === 'AWAITING_TICKET_MESSAGE' || activeSession?.mode === 'ACTIVE_TICKET_CHAT') &&
      !args[0]
    ) {
      await sendTelegramMainMenu(
        transport,
        input.userId,
        input.username,
        dryRun,
        input.displayName,
        options?.demoAdmin
      );
      return;
    }
    if (activeSession?.mode === 'AWAITING_ORDER_CONFIRMATION' && !args[0]) {
      clearBotSession('TELEGRAM', input.userId, dryRun);
      await transport.reply('Pembuatan pesanan dibatalkan sebelum QRIS dibuat.', TG_NAV_BACK_BUTTONS);
      return;
    }
    await handleTelegramOrderCancellation(transport, {
      userId: input.userId,
      transactionId: args[0]?.trim(),
      dryRun,
    });
    return;
  }

  const INFO_JOIN_GATED_COMMANDS = new Set([
    'start',
    'menu',
    'produk',
    'kategori',
    'cari',
    'pulsa',
    'beli',
    'order',
    'voucher',
    'redeem',
    'profil',
    'profile',
    'referral',
    'reff',
    'ref',
  ]);
  if (
    (!input.chatType || input.chatType === 'private') &&
    INFO_JOIN_GATED_COMMANDS.has(cmd) &&
    !dryRun
  ) {
    const startRefCode = cmd === 'start' ? extractReferralStartPayload(args) : null;
    const gate = await ensureInfoChannelMembership(transport, {
      userId: input.userId,
      dryRun,
      pendingReferralCode: startRefCode,
      isAdminOverride: Boolean(resolveAdmin()),
    });
    if (!gate.allowed) {
      return;
    }
  }

  if (cmd === 'start' || cmd === 'menu' || cmd === 'bantuan' || cmd === 'help') {
    if (cmd === 'bantuan' || cmd === 'help') {
      clearBotSession('TELEGRAM', input.userId, dryRun);
      await sendTelegramGuide(transport);
      return;
    }

    let referralBanner: string | null = null;
    if (cmd === 'start' && !dryRun) {
      const startRefCode = extractReferralStartPayload(args);
      if (startRefCode) {
        referralBanner = applyTelegramReferralStart({
          userId: input.userId,
          username: input.username,
          rawCode: startRefCode,
        });
      }
    }

    await sendTelegramMainMenu(
      transport,
      input.userId,
      input.username,
      dryRun,
      input.displayName,
      options?.demoAdmin,
      referralBanner
    );
    return;
  }

  if (cmd === 'tiket') {
    await sendTelegramTicketHub(transport, { userId: input.userId, dryRun });
    return;
  }

  if (cmd === 'profil' || cmd === 'profile') {
    await sendTelegramProfile(transport, {
      userId: input.userId,
      displayName: input.displayName,
      username: input.username,
      dryRun,
    });
    return;
  }

  if (cmd === 'referral' || cmd === 'reff' || cmd === 'ref') {
    if (args[0]) {
      await handleTelegramReferralClaimCommand(transport, {
        userId: input.userId,
        username: input.username,
        code: args[0],
        dryRun,
      });
    } else {
      await sendTelegramReferralNotice(transport, {
        userId: input.userId,
        username: input.username,
        dryRun,
      });
    }
    return;
  }

  if (cmd === 'voucher' || cmd === 'redeem') {
    await handleTelegramVoucherCommand(transport, {
      userId: input.userId,
      username: input.username,
      code: args[0],
      dryRun,
    });
    return;
  }

  if (cmd === 'kontak' || cmd === 'hubungi_admin' || cmd === 'cs' || cmd === 'support') {
    await sendTelegramContactAdmin(transport);
    return;
  }

  if (cmd === 'kategori') {
    await sendTelegramCategoryList(transport);
    return;
  }

  if (cmd === 'cari_produk') {
    const q = args.join(' ').trim();
    if (q) {
      await sendTelegramProductPage(transport, { page: 1, search: q, userId: input.userId, dryRun });
    } else {
      await promptTelegramSearch(transport, { userId: input.userId, dryRun });
    }
    return;
  }

  if (cmd === 'pulsa') {
    const pulsaCat = listActiveCatalogCategories().find((c) => /pulsa/i.test(c.name));
    if (pulsaCat) {
      const phoneArg = args[0]?.trim();
      if (phoneArg) {
        const detected = detectOperatorFromPhone(phoneArg);
        if (detected) {
          const brands = listActiveBrandsInCategory(pulsaCat.id).map((b) => b.brand);
          const matched = matchBrandForDetectedOperator(brands, detected);
          if (matched) {
            await enterTelegramBrandCatalog(transport, {
              userId: input.userId,
              categoryId: pulsaCat.id,
              categoryName: pulsaCat.name,
              brand: matched,
              detectedDestination: detected.normalizedPhone,
              detectedOperatorLabel: detected.displayName,
              dryRun,
            });
            return;
          }
        }
      }
      await sendTelegramCategorySelection(transport, {
        userId: input.userId,
        categoryId: pulsaCat.id,
        dryRun,
      });
      return;
    }
    await sendTelegramCategoryList(transport);
    return;
  }

  if (cmd === 'produk') {
    const search = args.join(' ').trim() || undefined;
    await sendTelegramProductPage(transport, { page: 1, search, userId: input.userId, dryRun });
    return;
  }

  if (cmd === 'order') {
    if (args.length < 2) {
      await transport.reply(
        '💡 Supaya lebih praktis, tap tombol *Daftar Produk* lalu pilih produk tanpa perlu mengetik format manual.\n\n' +
          'Atau gunakan format cepat:\n`/order <SKU> <TUJUAN> [KUPON]`',
        TG_NAV_BACK_BUTTONS
      );
      return;
    }
    const [sku, destination, couponCode] = args;
    await promptTelegramOrderConfirmation(transport, {
      userId: input.userId,
      username: input.username,
      sku,
      destination,
      couponCode,
      dryRun,
    });
    return;
  }

  if (cmd === 'status') {
    const resolved = dryRun
      ? findCustomerByPlatform({ platform: 'TELEGRAM', platformUserId: input.userId })
      : resolveOrCreateCustomer({
          platform: 'TELEGRAM',
          platformUserId: input.userId,
          platformUsername: input.username ?? null,
        });

    const txId = args[0]?.trim();
    if (txId) {
      await sendTelegramTransactionDetail(transport, {
        userId: input.userId,
        transactionId: txId,
        username: input.username,
        dryRun,
      });
      return;
    }

    const recent = resolved ? getCustomerTransactions(resolved.customer.id, 1) : [];
    if (recent.length === 0) {
      await transport.reply(
        '🗂️ *Status Transaksi*\n\nKakak belum memiliki riwayat transaksi saat ini. Yuk lihat daftar produk kami!',
        TG_NAV_BACK_BUTTONS
      );
      return;
    }
    await sendTelegramTransactionDetail(transport, {
      userId: input.userId,
      transactionId: recent[0].transaction_id,
      username: input.username,
      dryRun,
    });
    return;
  }

  if (cmd === 'riwayat') {
    const pageArg = Number(args[0]) || 1;
    await sendTelegramHistoryPage(transport, {
      userId: input.userId,
      username: input.username,
      page: pageArg,
      dryRun,
    });
    return;
  }

  if (cmd === 'hubungkan') {
    const code = args[0]?.trim();
    if (dryRun) {
      await transport.reply(
        code
          ? `[Mode Demo] Simulasi verifikasi kode hubung "${code}" — tidak menautkan akun nyata.`
          : `Kode Penghubung Akun (Simulasi Demo, berlaku ${config.accountLinking.codeExpiryMinutes} menit):\n\n` +
              `hubungkan DEMO-123456\n\n` +
              `Kirim perintah di atas ke Bot WhatsApp kami.\n[Mode Demo: token tidak dibuat di database]`,
        [[{ text: '🏛️ Menu Utama', callbackData: 'MAIN_MENU' }]]
      );
      return;
    }
    if (!code) {
      const res = requestAccountLinkCode({
        platform: 'TELEGRAM',
        platformUserId: input.userId,
        platformUsername: input.username ?? null,
      });
      if (!res.ok) {
        await transport.reply(
          res.errorMessage || 'Maaf Kak, gagal membuat kode penghubung.',
          [[{ text: '🏛️ Menu Utama', callbackData: 'MAIN_MENU' }]]
        );
        return;
      }
      await transport.reply(
        `Kode Penghubung Akun (berlaku ${config.accountLinking.codeExpiryMinutes} menit):\n\n` +
          `hubungkan ${res.code}\n\n` +
          `Kirim perintah di atas ke Bot WhatsApp kami. Jangan bagikan kode ini kepada siapa pun ya Kak.`,
        [[{ text: '🏛️ Menu Utama', callbackData: 'MAIN_MENU' }]]
      );
      return;
    }

    const verify = verifyAndLinkAccount({
      targetPlatform: 'TELEGRAM',
      targetPlatformUserId: input.userId,
      targetPlatformUsername: input.username ?? null,
      rawCode: code,
    });

    await transport.reply(
      verify.ok
        ? `Yeay! Akun Telegram Kakak berhasil dihubungkan ke akun ${verify.linkedDisplayId || '-'}.`
        : verify.errorMessage || 'Maaf Kak, gagal menghubungkan akun.',
      [[{ text: '🏛️ Menu Utama', callbackData: 'MAIN_MENU' }]]
    );
    return;
  }

  if (cmd === 'unlink') {
    if (dryRun) {
      await transport.reply(
        '[Mode Demo] Simulasi unlink Telegram — identitas nyata tidak diubah.',
        [[{ text: '🏛️ Menu Utama', callbackData: 'MAIN_MENU' }]]
      );
      return;
    }
    const res = unlinkPlatformIdentity({
      platform: 'TELEGRAM',
      platformUserId: input.userId,
    });
    await transport.reply(
      res.ok ? 'Identitas Telegram berhasil di-unlink.' : res.errorMessage || 'Maaf, gagal unlink.',
      [[{ text: '🏛️ Menu Utama', callbackData: 'MAIN_MENU' }]]
    );
    return;
  }

  // Admin Commands — Verified strictly by Telegram numeric ctx.from.id + backend RBAC (or demoAdmin in Demo mode)
  const handledConfigCmd = await handleTelegramAdminConfigSlashCommand({
    cmd,
    args,
    transport,
    resolveAdmin,
    userId: input.userId,
    dryRun,
  });
  if (handledConfigCmd) return;

  if (cmd === 'admin') {
    const admin = resolveAdmin();
    if (!admin) {
      await transport.reply(
        'Maaf, akses ditolak karena akun Anda tidak terdaftar sebagai admin.',
        [[{ text: '🏛️ Buka Menu Pelanggan', callbackData: 'MAIN_MENU' }]]
      );
      return;
    }
    await sendTelegramAdminPanel(transport, admin, input.userId, dryRun);
    return;
  }

  if (cmd === 'transaksi') {
    const admin = resolveAdmin();
    if (!admin || !checkAdminPermission(admin, 'transactions:read')) {
      await transport.reply('Maaf, akses ditolak.', [[{ text: '🏛️ Menu Utama', callbackData: 'MAIN_MENU' }]]);
      return;
    }
    const page = Number(args[0]) || 1;
    await sendMonitoringTransactionsPage(transport, admin, input.userId, page, dryRun);
    return;
  }

  if (cmd === 'riwayat_hari_ini') {
    const admin = resolveAdmin();
    if (!admin || !checkAdminPermission(admin, 'transactions:read')) {
      await transport.reply('Maaf, akses ditolak.');
      return;
    }
    await sendMonitoringTodayReport(transport, admin, input.userId, dryRun);
    return;
  }

  if (cmd === 'cari') {
    const admin = resolveAdmin();
    if (!admin || !checkAdminPermission(admin, 'transactions:read')) {
      await transport.reply('Maaf, akses ditolak.');
      return;
    }
    const txId = args[0]?.trim();
    if (!txId) {
      await transport.reply(
        'Silakan sertakan ID transaksi: /cari <TRANSACTION_ID>',
        buildAdminSubmenuNavButtons('ADMIN_MON_MENU', [[{ text: '🔍 Cari Interaktif', callbackData: 'ADMIN_MON_SEARCH' }]])
      );
      return;
    }
    const detail = getTransactionDetail(txId);
    if (!detail) {
      await transport.reply(
        `Transaksi ${txId} tidak ditemukan.`,
        buildAdminSubmenuNavButtons('ADMIN_MON_MENU', [[{ text: '🔍 Cari ID Lain', callbackData: 'ADMIN_MON_SEARCH' }]])
      );
      return;
    }
    const t = detail.transaction;
    await transport.reply(
      formatAdminTransactionDetailReport(t),
      buildAdminSubmenuNavButtons('ADMIN_MON_MENU', [[{ text: '🔍 Cari ID Lain', callbackData: 'ADMIN_MON_SEARCH' }]])
    );
    return;
  }

  if (cmd === 'status_bot') {
    const admin = resolveAdmin();
    if (!admin || !checkAdminPermission(admin, 'bots:read')) {
      await transport.reply('Maaf, akses ditolak.');
      return;
    }
    await sendMonitoringServiceStatus(transport, admin, input.userId, dryRun);
    return;
  }

  if (cmd === 'id' || cmd === 'cekid') {
    const isGroupChat = Boolean(input.chatId && input.chatType && input.chatType !== 'private');
    const chatIdStr = input.chatId || input.userId;
    const threadId =
      typeof input.messageThreadId === 'number' && input.messageThreadId > 0
        ? input.messageThreadId
        : null;
    const chatTypeLabel =
      input.chatType === 'supergroup'
        ? 'Supergroup'
        : input.chatType === 'group'
          ? 'Group'
          : input.chatType === 'channel'
            ? 'Channel'
            : 'Private Chat';

    const lines = [
      `🆔 *Info ID Telegram*`,
      ``,
      `• Tipe Chat: ${chatTypeLabel}`,
      `• Chat ID: \`${chatIdStr}\``,
      ...(isGroupChat
        ? threadId
          ? [
              `• Topic ID: \`${threadId}\``,
              `• Format Env Log: \`${chatIdStr}:${threadId}\``,
            ]
          : [`• Topic ID: Tidak ada (topik General / non-topik)`]
        : []),
      `• User ID Anda: \`${input.userId}\``,
    ];

    if (isGroupChat && threadId) {
      lines.push(
        ``,
        `Salin nilai *Format Env Log* di atas ke variabel \`TELEGRAM_*_CHAT_ID\` di \`.env\` (mis. \`TELEGRAM_BACKUP_CHAT_ID=${chatIdStr}:${threadId}\`).`
      );
    }

    await transport.reply(lines.join('\n'));
    return;
  }

  if (cmd === 'cekip') {
    const admin = resolveAdmin();
    if (!admin || (!checkAdminPermission(admin, 'bots:read') && !checkAdminPermission(admin, 'settings:read'))) {
      await transport.reply('Maaf, akses ditolak.');
      return;
    }

    const sub = (args[0] || '').trim().toLowerCase();
    if (sub === 'set' || sub === 'pakaisini' || sub === 'disini' || sub === 'reset') {
      if (!checkAdminPermission(admin, 'bots:manage') && !checkAdminPermission(admin, 'settings:write')) {
        await transport.reply('Maaf, hanya Owner atau Admin dengan izin kelola bot/pengaturan yang dapat mengubah grup log IP.');
        return;
      }
      if (dryRun) {
        await transport.reply('[Mode Demo] Pengaturan grup log IP tidak diubah pada simulasi demo.');
        return;
      }

      if (sub === 'reset') {
        setOutboundIpTargetGroup(null);
        const nextTarget = resolveOutboundIpTarget();
        await transport.reply(
          `✅ Override grup khusus log IP dihapus.\n` +
            `Sekarang log IP keluar mengikuti konfigurasi server: ${
              nextTarget.mode === 'GROUP'
                ? `${nextTarget.platform} \`${nextTarget.recipientId}\``
                : `DM Admin (${nextTarget.recipientIds.length} akun)`
            }.`,
          buildAdminSubmenuNavButtons('ADMIN_MON_MENU')
        );
        return;
      }

      let rawChatId = (args[1] || '').trim();
      if (sub === 'pakaisini' || sub === 'disini') {
        const isGroupChat = Boolean(input.chatId && input.chatType && input.chatType !== 'private');
        if (!isGroupChat || !input.chatId) {
          await transport.reply(
            '⚠️ Jalankan perintah `/cekip pakaisini` langsung di dalam grup Telegram tujuan (pastikan bot sudah jadi admin/anggota grup), atau gunakan `/cekip set <CHAT_ID>` dari chat ini.',
            buildAdminSubmenuNavButtons('ADMIN_MON_MENU')
          );
          return;
        }
        rawChatId =
          typeof input.messageThreadId === 'number' && input.messageThreadId > 0
            ? `${input.chatId}:${input.messageThreadId}`
            : input.chatId;
      }

      if (!rawChatId) {
        await transport.reply(
          'Gunakan: `/cekip set <CHAT_ID>` (mis. `/cekip set -1001234567890`) atau ketik `/cekip pakaisini` di dalam grup Telegram tujuan.',
          buildAdminSubmenuNavButtons('ADMIN_MON_MENU')
        );
        return;
      }

      const saved = setOutboundIpTargetGroup({
        rawChatId,
        setBy: `TG:${admin.platformUserId}`,
      });
      if (!saved.ok || !saved.config) {
        await transport.reply(`❌ ${saved.errorMessage || 'Gagal menyimpan grup log IP.'}`);
        return;
      }

      await transport.reply(
        `✅ *1 Grup Log IP Keluar Berhasil Diset!*\n\n` +
          `• Platform : ${saved.config.platform}\n` +
          `• Grup ID  : \`${saved.config.chatId}\`\n\n` +
          `Mulai sekarang, setiap perubahan IP keluar & penolakan RC 45 Digiflazz hanya dikirim ke 1 grup ini.`,
        buildAdminSubmenuNavButtons('ADMIN_MON_MENU')
      );
      return;
    }

    if (dryRun) {
      const state = getOutboundIpMonitorState();
      await transport.reply(
        `[Mode Demo]\n${formatOutboundIpStatusReport(state)}`,
        buildAdminSubmenuNavButtons('ADMIN_MON_MENU')
      );
      return;
    }
    const check = await checkOutboundIpChange({
      source: 'MANUAL_DIAGNOSTIC',
      notifyBaseline: false,
    });
    const report = formatOutboundIpStatusReport(check.state);
    const note = !check.ok
      ? `\n\n⚠️ Gagal cek live ke server echo IP (${check.error || 'timeout'}). Menampilkan data tersimpan terakhir.`
      : check.changed
        ? '\n\n🚨 *IP baru terdeteksi berubah pada pengecekan ini dan log sudah dikirim ke 1 grup tujuan.*'
        : '';
    await transport.reply(`${report}${note}`, buildAdminSubmenuNavButtons('ADMIN_MON_MENU'));
    return;
  }

  if (cmd === 'set_tiket_grup') {
    await handleTelegramSetTicketGroupCommand(transport, {
      args,
      admin: resolveAdmin(),
      chatId: input.chatId,
      chatType: input.chatType,
      dryRun,
    });
    return;
  }

  if (cmd === 'maintenance') {
    const admin = resolveAdmin();
    if (!admin || !checkAdminPermission(admin, 'maintenance:toggle')) {
      await transport.reply('Maaf, akses ditolak.');
      return;
    }
    const val = args[0]?.toLowerCase();
    if (val !== 'on' && val !== 'off') {
      await transport.reply(
        'Gunakan: /maintenance on atau /maintenance off',
        buildAdminSubmenuNavButtons('ADMIN_CONFIG_MENU', [
          [
            { text: '🟡 Aktifkan Maintenance', callbackData: 'ADMIN_CFG_MAINT_ON' },
            { text: '🟢 Nonaktifkan Maintenance', callbackData: 'ADMIN_CFG_MAINT_OFF' },
          ],
        ])
      );
      return;
    }
    const next = val === 'on';
    if (dryRun) {
      await transport.reply(
        `[Mode Demo] Maintenance mode akan diubah menjadi: ${next ? 'AKTIF' : 'NONAKTIF'} (tidak mengubah status server aktif).`,
        buildAdminSubmenuNavButtons('ADMIN_CONFIG_MENU')
      );
      return;
    }
    setMaintenanceMode(next, { id: `TG:${admin.platformUserId}`, role: admin.role }, 'Perintah Telegram Admin');
    await transport.reply(
      `Maintenance mode berhasil diubah: ${next ? 'AKTIF' : 'NONAKTIF'}.`,
      buildAdminSubmenuNavButtons('ADMIN_CONFIG_MENU')
    );
    return;
  }

  if (input.chatType && input.chatType !== 'private') {
    return;
  }

  await transport.reply(
    `${friendlyName(input.displayName, input.username)}! Maaf, perintah "${trimmed}" belum tersedia.\n` +
      `Silakan gunakan tombol menu di bawah ini:`,
    getTelegramMainMenuButtons()
  );
}

export function extractTelegramUserMeta(from?: {
  first_name?: string;
  last_name?: string;
  username?: string;
}): { displayName: string | null; username: string | null } {
  if (!from) return { displayName: null, username: null };
  const fullName = [from.first_name, from.last_name].filter(Boolean).join(' ').trim();
  const displayName = fullName || from.username || null;
  const username = from.username ? `@${from.username}` : fullName || null;
  return { displayName, username };
}

export function registerTelegramCommands(bot: Telegraf): void {
  bot.use(async (ctx, next) => {
    if (ctx.from && !checkTgRateLimit(ctx.from.id)) {
      if (ctx.chat?.type === 'private') {
        await ctx.reply('Mohon tunggu beberapa saat ya Kak, permintaan terlalu cepat.');
      }
      return;
    }
    return next();
  });

  const checkSupportChatAdmin = async (ctx: Context): Promise<boolean> => {
    if (!ctx.from || !ctx.chat || ctx.chat.type === 'private') return false;
    const supportChatId = getSupportForumChatId();
    if (!supportChatId || String(ctx.chat.id) !== supportChatId) return false;
    if (resolveAdminByPlatform('TELEGRAM', String(ctx.from.id))) return true;
    try {
      const member = await ctx.telegram.getChatMember(ctx.chat.id, ctx.from.id);
      return member.status === 'creator' || member.status === 'administrator';
    } catch {
      return false;
    }
  };

  const handleWithCtx = async (ctx: Context) => {
    if (!ctx.from) return;
    const msg = ctx.message;
    const text = (msg && 'text' in msg ? msg.text : '') || '';
    const caption = (msg && 'caption' in msg ? msg.caption : '') || '';
    const photoArr = msg && 'photo' in msg && Array.isArray(msg.photo) ? msg.photo : null;
    const mediaFileId =
      photoArr && photoArr.length > 0 ? photoArr[photoArr.length - 1]?.file_id ?? null : null;
    const finalText = text || caption;
    if (!finalText.trim() && !mediaFileId) return;

    const messageThreadId =
      msg && 'message_thread_id' in msg && typeof msg.message_thread_id === 'number'
        ? msg.message_thread_id
        : null;
    const messageId = msg && 'message_id' in msg ? msg.message_id : null;
    const isChatAdmin = await checkSupportChatAdmin(ctx);

    const { displayName, username } = extractTelegramUserMeta(ctx.from);
    await dispatchTelegramCommand(createTelegrafTransport(bot, ctx), {
      userId: String(ctx.from.id),
      username,
      displayName,
      text: finalText,
      chatId: ctx.chat?.id !== undefined ? String(ctx.chat.id) : null,
      chatType: ctx.chat?.type ?? null,
      messageThreadId,
      messageId,
      mediaFileId,
      isBot: Boolean(ctx.from.is_bot),
      isChatAdmin,
    });
  };

  bot.command(
    [
      'start',
      'menu',
      'bantuan',
      'help',
      'tiket',
      'profil',
      'profile',
      'voucher',
      'redeem',
      'kontak',
      'hubungi_admin',
      'kategori',
      'produk',
      'pulsa',
      'cari_produk',
      'order',
      'batal',
      'cancel',
      'status',
      'riwayat',
      'hubungkan',
      'unlink',
      'admin',
      'topup',
      'topup_digiflazz',
      'saldo_digiflazz',
      'cek_saldo_digiflazz',
      'konfigurasi',
      'set_deskripsi',
      'refresh_harga',
      'set_margin',
      'set_saldo',
      'buat_voucher',
      'set_bot_wa',
      'set_tiket_grup',
      'tutup',
      'close',
      'transaksi',
      'riwayat_hari_ini',
      'cari',
      'status_bot',
      'cekip',
      'id',
      'cekid',
      'maintenance',
    ],
    handleWithCtx
  );

  bot.on('photo', handleWithCtx);

  // Fallback for unrecognized commands/text
  bot.on('text', handleWithCtx);
}
