import type { Telegraf } from 'telegraf';
import { getEffectivePermissions, type AdminRole } from '../domain/rbac';
import { config } from '../config/env';
import {
  resolveOrCreateCustomer,
  findCustomerByPlatform,
  requestAccountLinkCode,
  getCustomerRefundCreditTotal,
  resolveCustomerDisplayId,
} from '../services/customer.service';
import {
  getCustomerTransactions,
  getTransactionDetail,
  checkSupplierRetryEligibility,
  retryFailedSupplierTransaction,
  SupplierRetryError,
  type CustomerHistoryStatusFilter,
} from '../services/transaction.service';
import { getSupportForumChatId } from '../services/support-ticket.service';
import {
  submitBalanceAdjustment,
  decideBalanceAdjustmentRequest,
} from '../services/refund.service';
import { decideCouponRequest } from '../services/coupon.service';
import {
  resolveAdminByPlatform,
  checkAdminPermission,
  type ResolvedAdmin,
} from '../services/admin.service';
import { reconcileSingleTransactionManual } from '../services/reconciliation.service';
import { defaultPaymentGateway } from '../integrations/myzzstore.gateway';
import { digiflazzService } from '../integrations/digiflazz.service';
import {
  flushPendingNotificationsForTransaction,
  formatCustomerTransactionSuccessMessage,
  formatSerialNumberLines,
  hasSentCustomerNotification,
} from '../services/notification.service';
import {
  getProductBySkuOrId,
  listActiveBrandsInCategory,
} from '../services/product.service';
import { durationBucketFromCode } from '../domain/catalog-filter';
import {
  formatCustomerTxStatusBadge,
  formatRupiah,
} from './bot-messages';
import {
  sendTelegramMainMenu,
  sendTelegramProfile,
  sendTelegramBalanceHistoryPage,
  sendTelegramLoyaltyPage,
  sendTelegramReferralNotice,
  sendTelegramReferralLinkPage,
  sendTelegramReferralFriendsPage,
  promptTelegramReferralClaim,
  sendTelegramReferralHistoryPage,
  sendTelegramAccountSettings,
  sendTelegramAccountUnlinkPrompt,
  confirmTelegramAccountUnlink,
  sendTelegramGuide,
  sendTelegramGuideDetail,
  sendTelegramHistoryPage,
  sendTelegramTransactionDetail,
  sendTelegramContactAdmin,
  handleTelegramVoucherCommand,
  sendTelegramCategoryList,
  sendTelegramCategorySelection,
  enterTelegramBrandCatalog,
  enterTelegramSeriesCatalog,
  promptTelegramSearch,
  sendTelegramProductPage,
  promptTelegramProductDestination,
  promptTelegramCouponStep,
  promptTelegramOrderConfirmation,
  executeTelegramOrder,
  handleTelegramOrderCancellation,
  createTelegrafForumTransportHelpers,
  ensureInfoChannelMembership,
  consumePendingReferralPayload,
  applyTelegramReferralStart,
  toMarkupKeyboard,
  toTelegramHtml,
  extractTelegramUserMeta,
  TG_ADMIN_MENU_BUTTONS,
  TG_NAV_BACK_BUTTONS,
  type TelegramInlineButton,
  type TelegramReplyTransport,
} from './telegram.command-handler';
import { handleTelegramAdminConfigCallback } from './telegram.admin-config';
import {
  handleTelegramAdminCloseTicket,
  promptTelegramTicketMessage,
  sendTelegramCustomerTicketList,
  sendTelegramTicketCategories,
  sendTelegramTicketDetail,
  sendTelegramTicketHub,
  startTelegramTicketReply,
} from './telegram.ticket-handler';
import { deleteTelegramMessageSafely, sendTelegramQrisInvoice } from './telegram.notification.service';
import {
  acquireOrderExecutionLock,
  clearBotSession,
  getBotSession,
  isOrderExecutionInFlight,
  markOrderConfirmedRecently,
  recordTelegramBotMessageId,
  releaseOrderExecutionLock,
  wasOrderConfirmedRecently,
} from './bot-session';

export function formatTelegramStatusAlertText(text: string): string {
  const clean = text.trim();
  if (clean.length <= 200) return clean;
  return `${clean.slice(0, 197).trimEnd()}...`;
}

export async function dispatchTelegramCallback(
  transport: TelegramReplyTransport,
  input: {
    data: string;
    userId?: string | null;
    username?: string | null;
    displayName?: string | null;
    sourceMessageId?: number | null;
    isChatAdmin?: boolean;
  },
  options?: { dryRun?: boolean; demoAdmin?: { role: AdminRole; platformUserId: string } | null }
): Promise<void> {
  const dryRun = Boolean(options?.dryRun);
  const data = input.data;
  if (!data) {
    if (transport.answerCbQuery) await transport.answerCbQuery();
    return;
  }

  if (data === 'CHECK_INFO_JOIN') {
    const userId = input.userId || 'guest';
    const check = await ensureInfoChannelMembership(transport, {
      userId,
      dryRun,
      silentWhenUnjoined: true,
    });
    if (!check.allowed) {
      if (transport.answerCbQuery) {
        await transport.answerCbQuery(
          'Kakak belum bergabung ke Saluran Info. Silakan gabung dulu ya.',
          true
        );
      }
      return;
    }
    if (transport.answerCbQuery) {
      await transport.answerCbQuery('Terima kasih sudah bergabung! Selamat datang 🙌', false);
    }
    let referralBanner: string | null = null;
    if (!dryRun) {
      const pendingRef = consumePendingReferralPayload(userId);
      if (pendingRef) {
        referralBanner = applyTelegramReferralStart({
          userId,
          username: input.username,
          rawCode: pendingRef,
        });
      }
    }
    await sendTelegramMainMenu(
      transport,
      userId,
      input.username,
      dryRun,
      input.displayName,
      options?.demoAdmin,
      referralBanner
    );
    return;
  }

  const shouldGateCallback =
    !dryRun &&
    Boolean(input.userId) &&
    (data === 'MAIN_MENU' ||
      data === 'CAT_LIST' ||
      data.startsWith('CAT_') ||
      data.startsWith('PROD_') ||
      data.startsWith('BRAND_') ||
      data.startsWith('SERIES_') ||
      data.startsWith('DUR_') ||
      data.startsWith('BUY_SKU_') ||
      data === 'CONFIRM_ORDER' ||
      data === 'CONFIRM_ORDER_BALANCE' ||
      data === 'TOGGLE_ORDER_POINTS' ||
      data === 'CARI_PRODUK' ||
      data === 'REDEEM_VOUCHER');
  if (shouldGateCallback && input.userId) {
    const gate = await ensureInfoChannelMembership(transport, {
      userId: input.userId,
      dryRun,
    });
    if (!gate.allowed) {
      if (transport.answerCbQuery) {
        await transport.answerCbQuery('Silakan gabung Saluran Info terlebih dahulu.', true);
      }
      return;
    }
  }

  if (data === 'TOGGLE_ORDER_POINTS') {
    const userId = input.userId || 'guest';
    const session = getBotSession('TELEGRAM', userId, dryRun);
    if (session?.mode !== 'AWAITING_ORDER_CONFIRMATION') {
      if (transport.answerCbQuery) {
        await transport.answerCbQuery('Sesi konfirmasi sudah berakhir.', false);
      }
      return;
    }
    const nextUsePoints = !session.useLoyaltyPoints;
    if (transport.answerCbQuery) {
      await transport.answerCbQuery(
        nextUsePoints ? 'Koin loyalitas diaktifkan.' : 'Penggunaan koin dibatalkan.',
        false
      );
    }
    await promptTelegramOrderConfirmation(transport, {
      userId,
      username: input.username,
      sku: session.sku,
      destination: session.destination,
      couponCode: session.couponCode || null,
      skipPendingVoucher: Boolean(session.skipPendingVoucher),
      useLoyaltyPoints: nextUsePoints,
      dryRun,
    });
    return;
  }

  if (data === 'SKIP_COUPON' || data === 'USE_PENDING_COUPON') {
    const userId = input.userId || 'guest';
    const session = getBotSession('TELEGRAM', userId, dryRun);
    if (session?.mode !== 'AWAITING_COUPON_CODE') {
      if (transport.answerCbQuery) await transport.answerCbQuery();
      await transport.reply(
        'Sesi input kupon sudah berakhir ya Kak. Silakan pilih produk kembali.',
        TG_NAV_BACK_BUTTONS
      );
      return;
    }
    if (data === 'USE_PENDING_COUPON' && (!session.pendingCouponEligible || !session.pendingCouponCode)) {
      if (transport.answerCbQuery) {
        await transport.answerCbQuery('Voucher tidak memenuhi syarat untuk produk ini.', true);
      }
      return;
    }
    if (transport.answerCbQuery) {
      await transport.answerCbQuery(
        data === 'SKIP_COUPON'
          ? 'Lanjut tanpa kupon.'
          : `Voucher ${session.pendingCouponCode} diterapkan.`,
        false
      );
    }
    await promptTelegramOrderConfirmation(transport, {
      userId,
      username: input.username,
      sku: session.sku,
      destination: session.destination,
      couponCode: data === 'USE_PENDING_COUPON' ? session.pendingCouponCode : null,
      skipPendingVoucher: data === 'SKIP_COUPON',
      dryRun,
    });
    return;
  }

  if (data === 'CONFIRM_ORDER' || data === 'CONFIRM_ORDER_BALANCE') {
    const paymentMethod = data === 'CONFIRM_ORDER_BALANCE' ? 'BALANCE' : 'QRIS';
    const userId = input.userId || 'guest';
    if (!acquireOrderExecutionLock('TELEGRAM', userId, dryRun)) {
      if (transport.answerCbQuery) {
        await transport.answerCbQuery(
          paymentMethod === 'BALANCE'
            ? 'Sedang memproses pembayaran saldo, mohon tunggu...'
            : 'Sedang membuat invoice QRIS, mohon tunggu...',
          false
        );
      }
      return;
    }

    try {
      const session = getBotSession('TELEGRAM', userId, dryRun);
      if (session?.mode !== 'AWAITING_ORDER_CONFIRMATION') {
        if (wasOrderConfirmedRecently('TELEGRAM', userId, dryRun, input.sourceMessageId)) {
          if (transport.answerCbQuery) {
            await transport.answerCbQuery(
              paymentMethod === 'BALANCE'
                ? 'Pembayaran saldo baru saja diproses, silakan cek pesan terbaru.'
                : 'Invoice QRIS baru saja diproses, silakan cek pesan terbaru.',
              false
            );
          }
          return;
        }
        if (!transport.supportsInPlaceEdit && transport.deleteSourceMessage) {
          await transport.deleteSourceMessage();
        }
        if (transport.answerCbQuery) await transport.answerCbQuery();
        await transport.reply(
          'Sesi konfirmasi pesanan sudah berakhir ya Kak. Silakan pilih produk kembali.',
          TG_NAV_BACK_BUTTONS
        );
        return;
      }

      markOrderConfirmedRecently('TELEGRAM', userId, dryRun, input.sourceMessageId);
      if (transport.deleteSourceMessage) {
        await transport.deleteSourceMessage();
      }
      if (transport.answerCbQuery) {
        await transport.answerCbQuery(
          paymentMethod === 'BALANCE' ? '⏳ Memproses pembayaran saldo...' : '⏳ Membuat QRIS pembayaran...',
          false
        );
      }
      await executeTelegramOrder(transport, {
        userId,
        username: input.username,
        sku: session.sku,
        destination: session.destination,
        couponCode: session.couponCode || null,
        skipPendingVoucher: Boolean(session.skipPendingVoucher),
        paymentMethod,
        useLoyaltyPoints: Boolean(session.useLoyaltyPoints),
        dryRun,
      });
      return;
    } finally {
      releaseOrderExecutionLock('TELEGRAM', userId, dryRun);
    }
  }

  if (data === 'CANCEL_CONFIRM_ORDER') {
    const userId = input.userId || 'guest';
    if (isOrderExecutionInFlight('TELEGRAM', userId, dryRun)) {
      if (transport.answerCbQuery) {
        await transport.answerCbQuery('Invoice QRIS sedang dibuat, silakan tunggu sebentar.', false);
      }
      return;
    }
    if (!transport.supportsInPlaceEdit && transport.deleteSourceMessage) {
      await transport.deleteSourceMessage();
    }
    clearBotSession('TELEGRAM', userId, dryRun);
    if (transport.answerCbQuery) await transport.answerCbQuery();
    await transport.reply('Pembuatan pesanan dibatalkan sebelum QRIS dibuat.', TG_NAV_BACK_BUTTONS);
    return;
  }

  const isGroupOrApprovalCallback =
    data.startsWith('STATUS_') ||
    data.startsWith('BAL_ADJ_ACC_') ||
    data.startsWith('BAL_ADJ_REJ_') ||
    data.startsWith('CPN_ACC_') ||
    data.startsWith('CPN_REJ_') ||
    data.startsWith('GRP_RETRY_') ||
    data.startsWith('GRP_ADJ_') ||
    data.startsWith('ADMIN_TKT_CLOSE_');
  if (!isGroupOrApprovalCallback && !transport.supportsInPlaceEdit && transport.deleteSourceMessage) {
    await transport.deleteSourceMessage();
  }

  if (data === 'MAIN_MENU' || data === 'CANCEL_ORDER') {
    if (transport.answerCbQuery) await transport.answerCbQuery();
    await sendTelegramMainMenu(
      transport,
      input.userId || 'guest',
      input.username,
      dryRun,
      input.displayName,
      options?.demoAdmin
    );
    return;
  }

  if (data === 'MY_PROFILE') {
    if (transport.answerCbQuery) await transport.answerCbQuery();
    await sendTelegramProfile(transport, {
      userId: input.userId || 'guest',
      displayName: input.displayName,
      username: input.username,
      dryRun,
    });
    return;
  }

  if (data === 'PROF_BALANCE_HIST') {
    if (transport.answerCbQuery) await transport.answerCbQuery();
    await sendTelegramBalanceHistoryPage(transport, {
      userId: input.userId || 'guest',
      username: input.username,
      page: 1,
      dryRun,
    });
    return;
  }

  if (data.startsWith('BAL_HIST_PAGE_')) {
    const page = Number(data.replace('BAL_HIST_PAGE_', '').trim()) || 1;
    if (transport.answerCbQuery) await transport.answerCbQuery();
    await sendTelegramBalanceHistoryPage(transport, {
      userId: input.userId || 'guest',
      username: input.username,
      page,
      dryRun,
    });
    return;
  }

  if (data === 'PROF_LOYALTY') {
    if (transport.answerCbQuery) await transport.answerCbQuery();
    await sendTelegramLoyaltyPage(transport, {
      userId: input.userId || 'guest',
      username: input.username,
      displayName: input.displayName,
      dryRun,
    });
    return;
  }

  if (data === 'PROF_REFERRAL') {
    if (transport.answerCbQuery) await transport.answerCbQuery();
    await sendTelegramReferralNotice(transport, {
      userId: input.userId || 'guest',
      username: input.username,
      dryRun,
    });
    return;
  }

  if (data === 'PROF_REFERRAL_LINK') {
    if (transport.answerCbQuery) await transport.answerCbQuery();
    await sendTelegramReferralLinkPage(transport, {
      userId: input.userId || 'guest',
      username: input.username,
      dryRun,
    });
    return;
  }

  if (data.startsWith('PROF_REFERRAL_FRIENDS_')) {
    const page = Number(data.replace('PROF_REFERRAL_FRIENDS_', '').trim()) || 1;
    if (transport.answerCbQuery) await transport.answerCbQuery();
    await sendTelegramReferralFriendsPage(transport, {
      userId: input.userId || 'guest',
      username: input.username,
      page,
      dryRun,
    });
    return;
  }

  if (data === 'PROF_REFERRAL_RULES') {
    if (transport.answerCbQuery) await transport.answerCbQuery();
    await sendTelegramReferralNotice(transport, {
      userId: input.userId || 'guest',
      username: input.username,
      dryRun,
    });
    return;
  }

  if (data === 'PROF_REFERRAL_CLAIM') {
    if (transport.answerCbQuery) await transport.answerCbQuery();
    await promptTelegramReferralClaim(transport, {
      userId: input.userId || 'guest',
      username: input.username,
      dryRun,
    });
    return;
  }

  if (data.startsWith('PROF_REFERRAL_HIST_')) {
    const page = Number(data.replace('PROF_REFERRAL_HIST_', '').trim()) || 1;
    if (transport.answerCbQuery) await transport.answerCbQuery();
    await sendTelegramReferralHistoryPage(transport, {
      userId: input.userId || 'guest',
      username: input.username,
      page,
      dryRun,
    });
    return;
  }

  if (data === 'PROF_SETTINGS') {
    if (transport.answerCbQuery) await transport.answerCbQuery();
    await sendTelegramAccountSettings(transport, {
      userId: input.userId || 'guest',
      username: input.username,
      displayName: input.displayName,
      dryRun,
    });
    return;
  }

  if (data === 'UNLINK_TG_ASK') {
    if (transport.answerCbQuery) await transport.answerCbQuery();
    await sendTelegramAccountUnlinkPrompt(transport);
    return;
  }

  if (data === 'UNLINK_TG_CONFIRM') {
    if (transport.answerCbQuery) await transport.answerCbQuery();
    await confirmTelegramAccountUnlink(transport, {
      userId: input.userId || 'guest',
      dryRun,
    });
    return;
  }

  if (data === 'TICKET_NEW') {
    if (transport.answerCbQuery) await transport.answerCbQuery();
    await sendTelegramTicketHub(transport, {
      userId: input.userId || 'guest',
      dryRun,
    });
    return;
  }

  if (data === 'TICKET_CREATE') {
    if (transport.answerCbQuery) await transport.answerCbQuery();
    await sendTelegramTicketCategories(transport, {
      userId: input.userId || 'guest',
      dryRun,
    });
    return;
  }

  if (data.startsWith('TICKET_CAT_')) {
    const categoryCode = data.replace('TICKET_CAT_', '').trim();
    if (transport.answerCbQuery) await transport.answerCbQuery();
    await promptTelegramTicketMessage(transport, {
      userId: input.userId || 'guest',
      categoryCode,
      dryRun,
    });
    return;
  }

  if (data.startsWith('TICKET_LIST_')) {
    const page = Number(data.replace('TICKET_LIST_', '').trim()) || 1;
    if (transport.answerCbQuery) await transport.answerCbQuery();
    await sendTelegramCustomerTicketList(transport, {
      userId: input.userId || 'guest',
      page,
      dryRun,
    });
    return;
  }

  if (data.startsWith('TICKET_VIEW_')) {
    const ticketId = data.replace('TICKET_VIEW_', '').trim();
    if (transport.answerCbQuery) await transport.answerCbQuery();
    await sendTelegramTicketDetail(transport, {
      userId: input.userId || 'guest',
      ticketId,
      dryRun,
    });
    return;
  }

  if (data.startsWith('TICKET_REPLY_')) {
    const ticketId = data.replace('TICKET_REPLY_', '').trim();
    if (transport.answerCbQuery) await transport.answerCbQuery();
    await startTelegramTicketReply(transport, {
      userId: input.userId || 'guest',
      ticketId,
      dryRun,
    });
    return;
  }

  if (data === 'REDEEM_VOUCHER') {
    if (transport.answerCbQuery) await transport.answerCbQuery();
    await handleTelegramVoucherCommand(transport, {
      userId: input.userId || 'guest',
      username: input.username,
      dryRun,
    });
    return;
  }

  if (data === 'CONTACT_ADMIN') {
    if (transport.answerCbQuery) await transport.answerCbQuery();
    await sendTelegramContactAdmin(transport);
    return;
  }

  if (data === 'CAT_LIST') {
    if (transport.answerCbQuery) await transport.answerCbQuery();
    await sendTelegramCategoryList(transport);
    return;
  }

  if (data === 'CARI_PRODUK') {
    if (transport.answerCbQuery) await transport.answerCbQuery();
    await promptTelegramSearch(transport, {
      userId: input.userId || 'guest',
      dryRun,
    });
    return;
  }

  if (data === 'CARI_SCOPE') {
    if (transport.answerCbQuery) await transport.answerCbQuery();
    const userId = input.userId || 'guest';
    const session = getBotSession('TELEGRAM', userId, dryRun);
    await promptTelegramSearch(transport, {
      userId,
      categoryId: session && 'categoryId' in session ? session.categoryId : undefined,
      brand: session && 'brand' in session ? session.brand : undefined,
      series: session && 'series' in session ? session.series : undefined,
      durationBucket: session?.mode === 'PRODUCT_LIST' ? session.durationBucket : undefined,
      detectedDestination:
        session && 'detectedDestination' in session ? session.detectedDestination : undefined,
      detectedOperatorLabel:
        session && 'detectedOperatorLabel' in session ? session.detectedOperatorLabel : undefined,
      dryRun,
    });
    return;
  }

  if (data.startsWith('SELSER_')) {
    const idx = Number(data.replace('SELSER_', ''));
    const userId = input.userId || 'guest';
    const session = getBotSession('TELEGRAM', userId, dryRun);
    if (transport.answerCbQuery) await transport.answerCbQuery();
    if (session?.mode === 'SERIES_LIST' && Number.isFinite(idx) && session.seriesList[idx]) {
      await enterTelegramSeriesCatalog(transport, {
        userId,
        categoryId: session.categoryId,
        categoryName: session.categoryName,
        brand: session.brand,
        series: session.seriesList[idx],
        hasSeriesStep: true,
        detectedDestination: session.detectedDestination,
        detectedOperatorLabel: session.detectedOperatorLabel,
        dryRun,
      });
      return;
    }
    await sendTelegramCategoryList(transport);
    return;
  }

  if (data === 'SELALLSER' || data === 'FILTER_DUR') {
    const userId = input.userId || 'guest';
    const session = getBotSession('TELEGRAM', userId, dryRun);
    if (transport.answerCbQuery) await transport.answerCbQuery();
    if (
      session &&
      (session.mode === 'SERIES_LIST' || session.mode === 'DURATION_LIST' || session.mode === 'PRODUCT_LIST') &&
      session.categoryId &&
      session.brand
    ) {
      const hasSeriesStep =
        session.mode === 'SERIES_LIST' ? true : Boolean(session.hasSeriesStep);
      await enterTelegramSeriesCatalog(transport, {
        userId,
        categoryId: session.categoryId,
        categoryName: session.categoryName,
        brand: session.brand,
        series: undefined,
        hasSeriesStep,
        detectedDestination: session.detectedDestination,
        detectedOperatorLabel: session.detectedOperatorLabel,
        dryRun,
      });
      return;
    }
    await sendTelegramCategoryList(transport);
    return;
  }

  if (data.startsWith('SELDUR_')) {
    const code = data.replace('SELDUR_', '').trim();
    const bucket = durationBucketFromCode(code);
    const userId = input.userId || 'guest';
    const session = getBotSession('TELEGRAM', userId, dryRun);
    if (transport.answerCbQuery) await transport.answerCbQuery();
    if (bucket && session?.mode === 'DURATION_LIST') {
      await sendTelegramProductPage(transport, {
        page: 1,
        categoryId: session.categoryId,
        categoryName: session.categoryName,
        brand: session.brand,
        series: session.series,
        durationBucket: bucket,
        hasSeriesStep: session.hasSeriesStep,
        hasDurationStep: true,
        detectedDestination: session.detectedDestination,
        detectedOperatorLabel: session.detectedOperatorLabel,
        userId,
        dryRun,
      });
      return;
    }
    await sendTelegramCategoryList(transport);
    return;
  }

  if (data === 'BACK_SERIES') {
    const userId = input.userId || 'guest';
    const session = getBotSession('TELEGRAM', userId, dryRun);
    if (transport.answerCbQuery) await transport.answerCbQuery();
    if (
      session &&
      (session.mode === 'DURATION_LIST' || session.mode === 'PRODUCT_LIST') &&
      session.categoryId &&
      session.brand
    ) {
      await enterTelegramBrandCatalog(transport, {
        userId,
        categoryId: session.categoryId,
        categoryName: session.categoryName,
        brand: session.brand,
        detectedDestination: session.detectedDestination,
        detectedOperatorLabel: session.detectedOperatorLabel,
        dryRun,
      });
      return;
    }
    await sendTelegramCategoryList(transport);
    return;
  }

  if (data === 'BACK_DUR') {
    const userId = input.userId || 'guest';
    const session = getBotSession('TELEGRAM', userId, dryRun);
    if (transport.answerCbQuery) await transport.answerCbQuery();
    if (session?.mode === 'PRODUCT_LIST' && session.categoryId && session.brand) {
      await enterTelegramSeriesCatalog(transport, {
        userId,
        categoryId: session.categoryId,
        categoryName: session.categoryName,
        brand: session.brand,
        series: session.series,
        hasSeriesStep: session.hasSeriesStep,
        detectedDestination: session.detectedDestination,
        detectedOperatorLabel: session.detectedOperatorLabel,
        dryRun,
      });
      return;
    }
    await sendTelegramCategoryList(transport);
    return;
  }

  if (data.startsWith('PGFL_')) {
    const page = Number(data.replace('PGFL_', '')) || 1;
    const userId = input.userId || 'guest';
    const session = getBotSession('TELEGRAM', userId, dryRun);
    if (transport.answerCbQuery) await transport.answerCbQuery();
    if (session?.mode === 'PRODUCT_LIST') {
      await sendTelegramProductPage(transport, {
        page,
        categoryId: session.categoryId,
        categoryName: session.categoryName,
        brand: session.brand,
        series: session.series,
        durationBucket: session.durationBucket,
        search: session.search,
        hasSeriesStep: session.hasSeriesStep,
        hasDurationStep: session.hasDurationStep,
        detectedDestination: session.detectedDestination,
        detectedOperatorLabel: session.detectedOperatorLabel,
        userId,
        dryRun,
      });
      return;
    }
    await sendTelegramProductPage(transport, { page, userId, dryRun });
    return;
  }

  if (data.startsWith('CATBR_')) {
    const match = data.match(/^CATBR_(\d+)_(\d+)_(.+)$/);
    if (transport.answerCbQuery) await transport.answerCbQuery();
    if (match) {
      const categoryId = Number(match[1]);
      const page = Number(match[2]) || 1;
      const brand = match[3];
      const userId = input.userId || 'guest';
      const existingSession = getBotSession('TELEGRAM', userId, dryRun);
      const detectedDestination =
        existingSession && 'detectedDestination' in existingSession
          ? existingSession.detectedDestination
          : undefined;
      const detectedOperatorLabel =
        existingSession && 'detectedOperatorLabel' in existingSession
          ? existingSession.detectedOperatorLabel
          : undefined;
      if (page === 1) {
        await enterTelegramBrandCatalog(transport, {
          userId,
          categoryId,
          brand,
          detectedDestination,
          detectedOperatorLabel,
          dryRun,
        });
      } else {
        await sendTelegramProductPage(transport, {
          page,
          categoryId,
          brand,
          detectedDestination,
          detectedOperatorLabel,
          userId,
          dryRun,
        });
      }
      return;
    }
  }

  if (data.startsWith('CATBI_')) {
    const match = data.match(/^CATBI_(\d+)_(\d+)_(\d+)$/);
    if (transport.answerCbQuery) await transport.answerCbQuery();
    if (match) {
      const categoryId = Number(match[1]);
      const brandIdx = Number(match[2]);
      const page = Number(match[3]) || 1;
      const userId = input.userId || 'guest';
      const existingSession = getBotSession('TELEGRAM', userId, dryRun);
      const sessionBrand = existingSession?.mode === 'BRAND_LIST' ? existingSession.brands[brandIdx] : undefined;
      const brand = sessionBrand || listActiveBrandsInCategory(categoryId)[brandIdx]?.brand;
      const detectedDestination =
        existingSession && 'detectedDestination' in existingSession
          ? existingSession.detectedDestination
          : undefined;
      const detectedOperatorLabel =
        existingSession && 'detectedOperatorLabel' in existingSession
          ? existingSession.detectedOperatorLabel
          : undefined;
      if (page === 1) {
        await enterTelegramBrandCatalog(transport, {
          userId,
          categoryId,
          brand,
          detectedDestination,
          detectedOperatorLabel,
          dryRun,
        });
      } else {
        await sendTelegramProductPage(transport, {
          page,
          categoryId,
          brand,
          detectedDestination,
          detectedOperatorLabel,
          userId,
          dryRun,
        });
      }
      return;
    }
  }

  if (data.startsWith('CAT_')) {
    const [, catIdStr, pageStr] = data.split('_');
    const categoryId = Number(catIdStr);
    const page = Number(pageStr) || 1;
    const userId = input.userId || 'guest';
    if (transport.answerCbQuery) await transport.answerCbQuery();
    if (!pageStr || page === 1) {
      await sendTelegramCategorySelection(transport, { userId, categoryId, dryRun });
    } else {
      await sendTelegramProductPage(transport, { page, categoryId, userId, dryRun });
    }
    return;
  }

  if (data.startsWith('PROD_PAGE_')) {
    const page = Number(data.replace('PROD_PAGE_', '')) || 1;
    if (transport.answerCbQuery) await transport.answerCbQuery();
    await sendTelegramProductPage(transport, { page, userId: input.userId || 'guest', dryRun });
    return;
  }

  if (data.startsWith('BUY_SKU_') || data.startsWith('BUY_ID_')) {
    const skuOrId = data.startsWith('BUY_SKU_')
      ? data.replace('BUY_SKU_', '').trim()
      : data.replace('BUY_ID_', '').trim();
    const userId = input.userId || 'guest';
    const session = getBotSession('TELEGRAM', userId, dryRun);
    if (transport.answerCbQuery) await transport.answerCbQuery();
    if (session?.mode === 'PRODUCT_LIST' && session.detectedDestination) {
      const product = getProductBySkuOrId(skuOrId);
      if (product && product.status === 'ACTIVE' && product.is_available === 1) {
        await promptTelegramCouponStep(transport, {
          userId,
          username: input.username,
          sku: product.sku,
          destination: session.detectedDestination,
          dryRun,
        });
        return;
      }
    }
    await promptTelegramProductDestination(transport, userId, skuOrId, dryRun);
    return;
  }



  if (data.startsWith('CANCEL_TX_') && input.userId) {
    const txId = data.replace('CANCEL_TX_', '').trim();
    if (transport.answerCbQuery) await transport.answerCbQuery();
    await handleTelegramOrderCancellation(transport, {
      userId: input.userId,
      transactionId: txId,
      dryRun,
    });
    return;
  }

  if (data === 'MY_LATEST_STATUS' && input.userId) {
    const resolved = dryRun
      ? findCustomerByPlatform({ platform: 'TELEGRAM', platformUserId: input.userId })
      : resolveOrCreateCustomer({ platform: 'TELEGRAM', platformUserId: input.userId });
    const recent = resolved ? getCustomerTransactions(resolved.customer.id, 1) : [];
    if (transport.answerCbQuery) await transport.answerCbQuery();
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

  if (data === 'MY_HISTORY' && input.userId) {
    if (transport.answerCbQuery) await transport.answerCbQuery();
    await sendTelegramHistoryPage(transport, {
      userId: input.userId,
      username: input.username,
      page: 1,
      statusFilter: 'ALL',
      dryRun,
    });
    return;
  }

  if (data.startsWith('HIST_F_') && input.userId) {
    const match = data.match(/^HIST_F_(ALL|SUCCESS|PENDING|FAILED)_(\d+)$/);
    const statusFilter = (match?.[1] || 'ALL') as CustomerHistoryStatusFilter;
    const page = Number(match?.[2] || 1) || 1;
    if (transport.answerCbQuery) await transport.answerCbQuery();
    await sendTelegramHistoryPage(transport, {
      userId: input.userId,
      username: input.username,
      page,
      statusFilter,
      dryRun,
    });
    return;
  }

  if (data.startsWith('HIST_PAGE_') && input.userId) {
    const page = Number(data.replace('HIST_PAGE_', '').trim()) || 1;
    if (transport.answerCbQuery) await transport.answerCbQuery();
    await sendTelegramHistoryPage(transport, {
      userId: input.userId,
      username: input.username,
      page,
      statusFilter: 'ALL',
      dryRun,
    });
    return;
  }

  if (data.startsWith('HIST_TX_') && input.userId) {
    const txId = data.replace('HIST_TX_', '').trim();
    if (transport.answerCbQuery) await transport.answerCbQuery();
    await sendTelegramTransactionDetail(transport, {
      userId: input.userId,
      transactionId: txId,
      username: input.username,
      dryRun,
    });
    return;
  }

  if (data === 'LINK_ACCOUNT' && input.userId) {
    if (transport.answerCbQuery) await transport.answerCbQuery();
    if (dryRun) {
      await transport.reply(
        `Kode Penghubung Akun (Simulasi Demo, berlaku ${config.accountLinking.codeExpiryMinutes} menit):\n\n` +
          `hubungkan DEMO-123456\n\n` +
          `Kirim perintah di atas ke Bot WhatsApp kami.\n[Mode Demo: token tidak dibuat di database]`,
        [[{ text: '🏛️ Menu Utama', callbackData: 'MAIN_MENU' }]]
      );
      return;
    }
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

  if (data.startsWith('STATUS_') && input.userId) {
    const txId = data.replace('STATUS_', '').trim();
    const resolved = dryRun
      ? findCustomerByPlatform({ platform: 'TELEGRAM', platformUserId: input.userId })
      : resolveOrCreateCustomer({
          platform: 'TELEGRAM',
          platformUserId: input.userId,
        });
    let detail = resolved ? getTransactionDetail(txId) : null;

    if (!detail || !resolved || detail.transaction.customer_id !== resolved.customer.id) {
      if (dryRun && txId.startsWith('TRX-DEMO-')) {
        const demoAlert = formatTelegramStatusAlertText(
          `Status ${txId}\nStatus: PENDING_PAYMENT (Mode Demo)\nPembayaran: PENDING | Supplier: NONE`
        );
        if (transport.answerCbQuery) {
          await transport.answerCbQuery(demoAlert, true);
        } else {
          await transport.reply(demoAlert, TG_NAV_BACK_BUTTONS);
        }
        return;
      }
      const notFoundAlert = 'Maaf Kak, transaksi tersebut tidak ditemukan pada akun Anda.';
      if (transport.answerCbQuery) {
        await transport.answerCbQuery(notFoundAlert, true);
      } else {
        await transport.reply(notFoundAlert, TG_NAV_BACK_BUTTONS);
      }
      return;
    }

    if (!dryRun) {
      const preTx = detail.transaction;
      const shouldCheckGateway =
        preTx.payment_status !== 'PAID' &&
        ['CREATED', 'PENDING_PAYMENT', 'PAYMENT_PROCESSING', 'UNKNOWN'].includes(preTx.transaction_status) &&
        defaultPaymentGateway.isConfigured();
      const shouldCheckSupplier =
        preTx.payment_status === 'PAID' &&
        ['PAID', 'PAID_PROCESSING', 'SUPPLIER_PENDING', 'SUPPLIER_PROCESSING', 'UNKNOWN'].includes(
          preTx.transaction_status
        ) &&
        digiflazzService.isConfigured();

      if (shouldCheckGateway || shouldCheckSupplier) {
        await Promise.race([
          reconcileSingleTransactionManual(txId).catch(() => undefined),
          new Promise<void>((resolve) => setTimeout(resolve, 3500)),
        ]);
      }

      // Immediately flush any pending customer reply message (PAYMENT_VERIFIED / TRANSACTION_SUCCESS / REFUND / EXPIRED)
      await flushPendingNotificationsForTransaction(txId).catch(() => undefined);
      detail = getTransactionDetail(txId) ?? detail;
    }

    const t = detail.transaction;
    const shortProduct =
      t.product_name_snapshot.length > 40
        ? `${t.product_name_snapshot.slice(0, 37).trimEnd()}...`
        : t.product_name_snapshot;
    const statusLabel = formatCustomerTxStatusBadge(t.transaction_status);
    const alertText = formatTelegramStatusAlertText(
      `ID: ${t.transaction_id}\n` +
        `Produk: ${shortProduct}\n` +
        `Tujuan: ${t.destination}\n` +
        `Total: ${formatRupiah(t.payment_amount)}\n` +
        `Status: ${t.transaction_status} — ${statusLabel}` +
        (t.supplier_sn ? `\nSN: ${t.supplier_sn}` : '')
    );

    if (transport.answerCbQuery) {
      await transport.answerCbQuery(alertText, true);
      if (
        !dryRun &&
        ['SUCCESS', 'FAILED', 'REFUNDED', 'EXPIRED', 'CANCELLED'].includes(t.transaction_status)
      ) {
        const expectedTypes =
          t.transaction_status === 'SUCCESS'
            ? ['TRANSACTION_SUCCESS']
            : t.transaction_status === 'REFUNDED'
              ? ['REFUND_PROCESSED']
              : t.transaction_status === 'EXPIRED'
                ? ['INVOICE_EXPIRED']
                : [];
        const alreadySentInChat = hasSentCustomerNotification({
          transactionId: t.transaction_id,
          platform: 'TELEGRAM',
          recipientId: input.userId,
          messageTypes: expectedTypes,
        });

        if (!alreadySentInChat) {
          if (t.transaction_status === 'SUCCESS') {
            await transport
              .reply(
                formatCustomerTransactionSuccessMessage({
                  transactionId: t.transaction_id,
                  productName: t.product_name_snapshot,
                  destination: t.destination,
                  paymentAmount: t.payment_amount,
                  sn: t.supplier_sn ?? null,
                  completedAt: t.completed_at ?? t.updated_at,
                }),
                TG_NAV_BACK_BUTTONS
              )
              .catch(() => undefined);
          } else {
            const snLines = t.supplier_sn ? formatSerialNumberLines(t.supplier_sn) : [];
            const snBlock =
              snLines.length > 0
                ? `\n• SN / Info: ${snLines.join(' | ')}`
                : '';
            await transport
              .reply(
                `📄 *Status Transaksi*\n\n` +
                  `• Status: ${statusLabel}\n` +
                  `• ID Transaksi: ${t.transaction_id}\n` +
                  `• Produk: ${t.product_name_snapshot}\n` +
                  `• Nomor Tujuan: ${t.destination}\n` +
                  `• Total Bayar: *${formatRupiah(t.payment_amount)}*` +
                  (t.supplier_message ? `\n• Keterangan: ${t.supplier_message}` : '') +
                  snBlock,
                TG_NAV_BACK_BUTTONS
              )
              .catch(() => undefined);
          }
        }
      }
    } else {
      const canCancel = ['CREATED', 'PENDING_PAYMENT', 'PAYMENT_PROCESSING'].includes(t.transaction_status);
      const buttons: TelegramInlineButton[][] = canCancel
        ? [
            [{ text: '🚫 Batalkan Pesanan', callbackData: `CANCEL_TX_${t.transaction_id}` }],
            ...TG_NAV_BACK_BUTTONS,
          ]
        : TG_NAV_BACK_BUTTONS;
      await transport.reply(alertText, buttons);
    }
    return;
  }

  if (data === 'HELP') {
    if (transport.answerCbQuery) await transport.answerCbQuery();
    await sendTelegramGuide(transport);
    return;
  }

  if (data.startsWith('GUIDE_')) {
    const slugOrId = data.replace('GUIDE_', '').trim();
    if (transport.answerCbQuery) await transport.answerCbQuery();
    await sendTelegramGuideDetail(transport, slugOrId);
    return;
  }

  if (data.startsWith('ADMIN_TKT_CLOSE_')) {
    const ticketId = data.replace('ADMIN_TKT_CLOSE_', '').trim();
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
        : input.userId
          ? resolveAdminByPlatform('TELEGRAM', input.userId)
          : null;
    const admin = resolveAdmin();
    const isAuthorized = Boolean(admin || input.isChatAdmin);
    const adminLabel = admin
      ? `${admin.name} (${admin.role})`
      : input.displayName || input.username || `Admin ${input.userId || '-'}`;

    await handleTelegramAdminCloseTicket(transport, {
      ticketId,
      adminUserId: input.userId || 'unknown',
      adminLabel,
      isAuthorized,
      dryRun,
    });
    return;
  }

  // Admin inline callbacks
  if (data.startsWith('ADMIN_')) {
    if (transport.answerCbQuery) await transport.answerCbQuery();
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
        : input.userId
          ? resolveAdminByPlatform('TELEGRAM', input.userId)
          : null;

    const admin = resolveAdmin();
    if (!admin) {
      await transport.reply('Maaf, akses admin ditolak.', [[{ text: '🏛️ Menu Pelanggan', callbackData: 'MAIN_MENU' }]]);
      return;
    }

    const handledConfig = await handleTelegramAdminConfigCallback({
      data,
      transport,
      admin,
      userId: input.userId || 'guest',
      dryRun,
    });
    if (handledConfig) {
      return;
    }

    await transport.reply('Maaf, Anda tidak memiliki izin untuk aksi ini.', TG_ADMIN_MENU_BUTTONS);
    return;
  }

  // Owner-only Telegram approval callbacks for balance adjustment requests
  if (data.startsWith('BAL_ADJ_ACC_') || data.startsWith('BAL_ADJ_REJ_')) {
    const isApprove = data.startsWith('BAL_ADJ_ACC_');
    const requestId = data.slice(isApprove ? 'BAL_ADJ_ACC_'.length : 'BAL_ADJ_REJ_'.length).trim();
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
        : input.userId
          ? resolveAdminByPlatform('TELEGRAM', input.userId)
          : null;

    const admin = resolveAdmin();
    if (!admin || admin.role !== 'OWNER') {
      const deniedMsg = 'Akses ditolak! Hanya akun Telegram OWNER yang dapat menyetujui (ACC) atau menolak penyesuaian saldo.';
      if (transport.answerCbQuery) {
        await transport.answerCbQuery(deniedMsg, true);
      } else {
        await transport.reply(deniedMsg);
      }
      return;
    }

    try {
      const outcome = decideBalanceAdjustmentRequest({
        requestId,
        decision: isApprove ? 'APPROVED' : 'REJECTED',
        ownerActor: {
          id: `TG:${admin.platformUserId}`,
          role: admin.role,
          telegramUserId: admin.platformUserId,
        },
      });

      if (outcome.alreadyDecided) {
        const alreadyMsg = `Permintaan ${requestId} sudah diproses sebelumnya (status: ${outcome.status}).`;
        if (transport.answerCbQuery) {
          await transport.answerCbQuery(alreadyMsg, true);
        } else {
          await transport.reply(alreadyMsg);
        }
        return;
      }

      if (outcome.status === 'APPROVED') {
        if (transport.answerCbQuery) {
          await transport.answerCbQuery(`✅ Disetujui (ACC): ${requestId}`, false);
        }
        await transport.reply(
          `✅ *Penyesuaian Saldo DISETUJUI (ACC)*\n\n` +
            `• ID Request: *${requestId}*\n` +
            `• User: *${outcome.customerDisplayId}*\n` +
            `• ID Ledger: ${outcome.ledgerId}\n` +
            `• Saldo: Rp${(outcome.balanceBefore ?? 0).toLocaleString('id-ID')} → *Rp${(outcome.balanceAfter ?? 0).toLocaleString('id-ID')}*\n` +
            `• Disetujui Oleh: ${admin.name} (OWNER)`,
          TG_ADMIN_MENU_BUTTONS
        );
      } else {
        if (transport.answerCbQuery) {
          await transport.answerCbQuery(`❌ Ditolak: ${requestId}`, false);
        }
        await transport.reply(
          `❌ *Penyesuaian Saldo DITOLAK*\n\n` +
            `• ID Request: *${requestId}*\n` +
            `• User: *${outcome.customerDisplayId}*\n` +
            `• Ditolak Oleh: ${admin.name} (OWNER)`,
          TG_ADMIN_MENU_BUTTONS
        );
      }
    } catch (err) {
      const errMsg = err instanceof Error ? err.message : 'Gagal memproses persetujuan saldo';
      if (transport.answerCbQuery) {
        await transport.answerCbQuery(formatTelegramStatusAlertText(errMsg), true);
      } else {
        await transport.reply(`❌ ${errMsg}`);
      }
    }
    return;
  }

  // Owner-only Telegram approval callbacks for coupon creation requests
  if (data.startsWith('CPN_ACC_') || data.startsWith('CPN_REJ_')) {
    const isApprove = data.startsWith('CPN_ACC_');
    const requestId = data.slice(isApprove ? 'CPN_ACC_'.length : 'CPN_REJ_'.length).trim();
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
        : input.userId
          ? resolveAdminByPlatform('TELEGRAM', input.userId)
          : null;

    const admin = resolveAdmin();
    if (!admin || admin.role !== 'OWNER') {
      const deniedMsg = 'Akses ditolak! Hanya akun Telegram OWNER yang dapat menyetujui (ACC) atau menolak pembuatan kupon.';
      if (transport.answerCbQuery) {
        await transport.answerCbQuery(deniedMsg, true);
      } else {
        await transport.reply(deniedMsg);
      }
      return;
    }

    try {
      const outcome = decideCouponRequest({
        requestId,
        decision: isApprove ? 'APPROVED' : 'REJECTED',
        ownerActor: {
          id: `TG:${admin.platformUserId}`,
          role: admin.role,
          telegramUserId: admin.platformUserId,
        },
      });

      if (outcome.alreadyDecided) {
        const alreadyMsg = `Permintaan kupon ${requestId} sudah diproses sebelumnya (status: ${outcome.status}).`;
        if (transport.answerCbQuery) {
          await transport.answerCbQuery(alreadyMsg, true);
        } else {
          await transport.reply(alreadyMsg);
        }
        return;
      }

      if (outcome.status === 'APPROVED') {
        const c = outcome.coupon;
        const discountText = c
          ? c.discount_type === 'PERCENT'
            ? `${c.discount_value}%${c.max_discount ? ` (maks. Rp${c.max_discount.toLocaleString('id-ID')})` : ''}`
            : `Rp${c.discount_value.toLocaleString('id-ID')}`
          : '-';
        if (transport.answerCbQuery) {
          await transport.answerCbQuery(`✅ Kupon Disetujui (ACC): ${outcome.request.coupon_code}`, false);
        }
        await transport.reply(
          `✅ *Pembuatan Kupon DISETUJUI (ACC)*\n\n` +
            `• ID Request: *${requestId}*\n` +
            `• Kode Kupon: *${outcome.request.coupon_code}*\n` +
            `• Diskon: ${discountText}\n` +
            `• Status: *ACTIVE*\n` +
            `• Disetujui Oleh: ${admin.name} (OWNER)`,
          TG_ADMIN_MENU_BUTTONS
        );
      } else {
        if (transport.answerCbQuery) {
          await transport.answerCbQuery(`❌ Kupon Ditolak: ${outcome.request.coupon_code}`, false);
        }
        await transport.reply(
          `❌ *Pembuatan Kupon DITOLAK*\n\n` +
            `• ID Request: *${requestId}*\n` +
            `• Kode Kupon: *${outcome.request.coupon_code}*\n` +
            `• Ditolak Oleh: ${admin.name} (OWNER)`,
          TG_ADMIN_MENU_BUTTONS
        );
      }
    } catch (err) {
      const errMsg = err instanceof Error ? err.message : 'Gagal memproses persetujuan kupon';
      if (transport.answerCbQuery) {
        await transport.answerCbQuery(formatTelegramStatusAlertText(errMsg), true);
      } else {
        await transport.reply(`❌ ${errMsg}`);
      }
    }
    return;
  }

  // Digiflazz Failed Group Action Buttons (Retry Supplier / Balance Adjustment)
  if (
    data.startsWith('GRP_RETRY_') ||
    data.startsWith('GRP_ADJ_DO_C_') ||
    data.startsWith('GRP_ADJ_DO_D_') ||
    data.startsWith('GRP_ADJ_')
  ) {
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
        : input.userId
          ? resolveAdminByPlatform('TELEGRAM', input.userId)
          : null;

    const admin = resolveAdmin();
    if (!admin) {
      const deniedMsg = 'Akses ditolak: akun Telegram Anda tidak terdaftar sebagai admin.';
      if (transport.answerCbQuery) {
        await transport.answerCbQuery(deniedMsg, true);
      } else {
        await transport.reply(deniedMsg);
      }
      return;
    }

    if (data.startsWith('GRP_RETRY_')) {
      if (!checkAdminPermission(admin, 'transactions:reconcile')) {
        const noPerm = 'Akses ditolak: izin transactions:reconcile diperlukan untuk tembak ulang.';
        if (transport.answerCbQuery) {
          await transport.answerCbQuery(noPerm, true);
        } else {
          await transport.reply(noPerm);
        }
        return;
      }

      const txId = data.replace('GRP_RETRY_', '').trim();
      const eligibility = checkSupplierRetryEligibility(txId);
      if (!eligibility.eligible) {
        if (transport.answerCbQuery) {
          await transport.answerCbQuery(formatTelegramStatusAlertText(eligibility.reason), true);
        } else {
          await transport.reply(`⚠️ Tembak ulang ${txId} ditolak: ${eligibility.reason}`);
        }
        return;
      }

      if (transport.answerCbQuery) {
        await transport.answerCbQuery('🔁 Menjalankan tembak ulang Digiflazz...', false);
      }
      try {
        const res = await retryFailedSupplierTransaction(txId, {
          id: `TG:${admin.platformUserId}`,
          role: admin.role,
        });
        await transport.reply(
          `🔁 *Hasil Tembak Ulang Digiflazz*\n\n` +
            `• Order ID: *${txId}*\n` +
            `• Ref Ulang: ${res.retryRefId}\n` +
            `• Status Digiflazz: *${res.mappedStatus}*\n` +
            `• Pesan: ${res.supplierMessage}\n` +
            `• Eksekutor: ${admin.name} (${admin.role})`
        );
      } catch (err) {
        const msg =
          err instanceof SupplierRetryError
            ? err.message
            : err instanceof Error
              ? err.message
              : 'Tembak ulang Digiflazz gagal dijalankan';
        await transport.reply(`❌ Tembak ulang ${txId} gagal: ${msg}`);
      }
      return;
    }

    const canAdjustOrRequest =
      checkAdminPermission(admin, 'refunds:adjust') ||
      checkAdminPermission(admin, 'refunds:request') ||
      checkAdminPermission(admin, 'transactions:reconcile');
    if (!canAdjustOrRequest) {
      const noPerm = 'Akses ditolak: izin penyesuaian saldo diperlukan.';
      if (transport.answerCbQuery) {
        await transport.answerCbQuery(noPerm, true);
      } else {
        await transport.reply(noPerm);
      }
      return;
    }

    if (data.startsWith('GRP_ADJ_DO_C_') || data.startsWith('GRP_ADJ_DO_D_')) {
      const isCredit = data.startsWith('GRP_ADJ_DO_C_');
      const txId = data.slice(isCredit ? 'GRP_ADJ_DO_C_'.length : 'GRP_ADJ_DO_D_'.length).trim();
      const detail = getTransactionDetail(txId);
      if (!detail) {
        const notFound = `Transaksi ${txId} tidak ditemukan.`;
        if (transport.answerCbQuery) await transport.answerCbQuery(notFound, true);
        else await transport.reply(`❌ ${notFound}`);
        return;
      }

      const tx = detail.transaction;
      try {
        const submitRes = submitBalanceAdjustment(
          {
            customerId: tx.customer_id,
            transactionId: tx.transaction_id,
            entryType: isCredit ? 'MANUAL_ADJUSTMENT_CREDIT' : 'MANUAL_ADJUSTMENT_DEBIT',
            amount: tx.payment_amount,
            reason: isCredit
              ? `Penyesuaian kredit manual gagal Digiflazz ${tx.transaction_id}`
              : `Koreksi debit manual gagal Digiflazz ${tx.transaction_id}`,
          },
          {
            id: `TG:${admin.platformUserId}`,
            role: admin.role,
            platform: 'TELEGRAM',
            telegramUserId: admin.platformUserId,
          }
        );

        if (submitRes.autoApproved) {
          if (transport.answerCbQuery) {
            await transport.answerCbQuery('✅ Saldo disesuaikan (Auto-ACC Owner)', false);
          }
          await transport.reply(
            `✅ *Penyesuaian Saldo Berhasil (Auto-ACC Owner)*\n\n` +
              `• Order ID: ${tx.transaction_id}\n` +
              `• User: *${submitRes.customerDisplayId}*\n` +
              `• Aksi: ${isCredit ? `+Rp${tx.payment_amount.toLocaleString('id-ID')}` : `-Rp${tx.payment_amount.toLocaleString('id-ID')}`}\n` +
              `• ID Ledger: ${submitRes.ledgerId}\n` +
              `• Saldo Terbaru: *Rp${(submitRes.balanceAfter ?? 0).toLocaleString('id-ID')}*`
          );
        } else {
          if (transport.answerCbQuery) {
            await transport.answerCbQuery('⏳ Permintaan dikirim ke Telegram Owner untuk ACC', false);
          }
          await transport.reply(
            `⏳ *Permintaan Penyesuaian Saldo Dikirim ke Owner*\n\n` +
              `• ID Request: *${submitRes.requestId}*\n` +
              `• Order ID: ${tx.transaction_id}\n` +
              `• User: *${submitRes.customerDisplayId}*\n` +
              `• Aksi: ${isCredit ? `+Rp${tx.payment_amount.toLocaleString('id-ID')}` : `-Rp${tx.payment_amount.toLocaleString('id-ID')}`}\n` +
              `• Diajukan Oleh: ${admin.name} (${admin.role})\n\n` +
              `Owner telah menerima pesan ACC/Tolak di akun Telegram Owner.`
          );
        }
      } catch (err) {
        const msg = err instanceof Error ? err.message : 'Gagal memproses penyesuaian saldo';
        if (transport.answerCbQuery) {
          await transport.answerCbQuery(formatTelegramStatusAlertText(msg), true);
        } else {
          await transport.reply(`❌ ${msg}`);
        }
      }
      return;
    }

    // GRP_ADJ_<txId> -> show quick action buttons & manual command hint
    const txId = data.replace('GRP_ADJ_', '').trim();
    const detail = getTransactionDetail(txId);
    if (!detail) {
      const notFound = `Transaksi ${txId} tidak ditemukan.`;
      if (transport.answerCbQuery) await transport.answerCbQuery(notFound, true);
      else await transport.reply(`❌ ${notFound}`);
      return;
    }
    const tx = detail.transaction;
    const customerBal = getCustomerRefundCreditTotal(tx.customer_id);
    const displayId = resolveCustomerDisplayId(tx.customer_id, tx.platform);
    if (transport.answerCbQuery) await transport.answerCbQuery();
    await transport.reply(
      `💳 *Penyesuaian Saldo Transaksi Gagal*\n\n` +
        `• Order ID: *${tx.transaction_id}*\n` +
        `• User: *${displayId}*\n` +
        `• Saldo User Saat Ini: *Rp${customerBal.toLocaleString('id-ID')}*\n` +
        `• Nominal Transaksi: *Rp${tx.payment_amount.toLocaleString('id-ID')}*\n` +
        `• Status: ${tx.transaction_status} (Digiflazz: ${tx.supplier_status})\n\n` +
        `Pilih aksi cepat nominal transaksi di bawah, atau gunakan perintah:\n` +
        `/set_saldo ${displayId.split(' ')[0]} +NOMINAL alasan\n\n` +
        (admin.role === 'OWNER'
          ? `_Karena Anda OWNER di Telegram, aksi akan langsung disetujui otomatis._`
          : `_Permintaan akan dikirim ke akun Telegram OWNER untuk ACC._`),
      [
        [
          {
            text: `➕ Kredit +Rp${tx.payment_amount.toLocaleString('id-ID')}`,
            callbackData: `GRP_ADJ_DO_C_${tx.transaction_id}`,
          },
          {
            text: `➖ Debit -Rp${tx.payment_amount.toLocaleString('id-ID')}`,
            callbackData: `GRP_ADJ_DO_D_${tx.transaction_id}`,
          },
        ],
        [{ text: '🔁 Coba Tembak Ulang', callbackData: `GRP_RETRY_${tx.transaction_id}` }],
      ]
    );
    return;
  }

  if (transport.answerCbQuery) await transport.answerCbQuery();
}

export function registerTelegramCallbacks(bot: Telegraf): void {
  bot.on('callback_query', async (ctx) => {
    const data = ctx.callbackQuery && 'data' in ctx.callbackQuery ? ctx.callbackQuery.data : '';
    const chatId = ctx.chat?.id ?? ctx.callbackQuery?.message?.chat.id ?? ctx.from?.id;
    const cbMessage =
      ctx.callbackQuery && 'message' in ctx.callbackQuery ? ctx.callbackQuery.message : undefined;
    const sourceMessageId = cbMessage ? cbMessage.message_id : null;
    const sourceMessageHasMedia = Boolean(
      cbMessage && ('photo' in cbMessage || 'document' in cbMessage || 'video' in cbMessage)
    );
    const isGroupOrApprovalCallback =
      data.startsWith('STATUS_') ||
      data.startsWith('BAL_ADJ_ACC_') ||
      data.startsWith('BAL_ADJ_REJ_') ||
      data.startsWith('CPN_ACC_') ||
      data.startsWith('CPN_REJ_') ||
      data.startsWith('GRP_RETRY_') ||
      data.startsWith('GRP_ADJ_') ||
      data.startsWith('ADMIN_TKT_CLOSE_') ||
      data === 'CHECK_INFO_JOIN';

    let isChatAdmin = false;
    if (data.startsWith('ADMIN_TKT_CLOSE_') && ctx.from && chatId !== undefined) {
      const supportForumId = getSupportForumChatId();
      if (supportForumId && String(chatId) === supportForumId) {
        if (resolveAdminByPlatform('TELEGRAM', String(ctx.from.id))) {
          isChatAdmin = true;
        } else {
          try {
            const member = await ctx.telegram.getChatMember(chatId, ctx.from.id);
            isChatAdmin = member.status === 'creator' || member.status === 'administrator';
          } catch {
            isChatAdmin = false;
          }
        }
      }
    }

    let answered = false;
    let deleted = false;
    let activeMessageId: number | null =
      !isGroupOrApprovalCallback && !sourceMessageHasMedia ? sourceMessageId : null;

    const answerOnce = async (text?: string, showAlert?: boolean) => {
      if (answered) return;
      answered = true;
      await ctx.answerCbQuery(text, showAlert ? { show_alert: true } : undefined).catch(() => undefined);
    };

    // Immediately acknowledge non-alert, non-confirmation callbacks so Telegram removes the spinner right away;
    // STATUS_* waits for DB lookup alert text, and CONFIRM_ORDER / CANCEL_CONFIRM_ORDER answer right after lock check.
    if (
      !isGroupOrApprovalCallback &&
      data !== 'CONFIRM_ORDER' &&
      data !== 'CONFIRM_ORDER_BALANCE' &&
      data !== 'TOGGLE_ORDER_POINTS' &&
      data !== 'CANCEL_CONFIRM_ORDER'
    ) {
      void answerOnce();
    }

    let cleanupPromise: Promise<void> | null = null;
    const transport: TelegramReplyTransport = {
      ...createTelegrafForumTransportHelpers(bot),
      supportsInPlaceEdit: true,
      async reply(text: string, buttons?: TelegramInlineButton[][]) {
        const keyboard = toMarkupKeyboard(buttons);
        if (!isGroupOrApprovalCallback && !deleted && chatId && activeMessageId) {
          try {
            await ctx.telegram.editMessageText(
              chatId,
              activeMessageId,
              undefined,
              toTelegramHtml(text),
              {
                parse_mode: 'HTML',
                ...(keyboard ?? {}),
              }
            );
            return;
          } catch (editErr) {
            const errMsg = editErr instanceof Error ? editErr.message : String(editErr);
            if (/message is not modified/i.test(errMsg)) {
              return;
            }
            if (/can't parse entities/i.test(errMsg)) {
              try {
                await ctx.telegram.editMessageText(
                  chatId,
                  activeMessageId,
                  undefined,
                  text,
                  keyboard
                );
                return;
              } catch (plainEditErr) {
                const plainErrMsg =
                  plainEditErr instanceof Error ? plainEditErr.message : String(plainEditErr);
                if (/message is not modified/i.test(plainErrMsg)) {
                  return;
                }
              }
            }
            // If message is not editable (e.g. non-text, deleted, >48h), fall back to sending a new message
          }
        }

        let sent;
        try {
          sent = await ctx.reply(toTelegramHtml(text), {
            parse_mode: 'HTML',
            ...(keyboard ?? {}),
          });
        } catch {
          sent = await ctx.reply(text, keyboard);
        }
        if (chatId && sent?.message_id) {
          recordTelegramBotMessageId(chatId, sent.message_id);
          if (!isGroupOrApprovalCallback && !deleted) {
            activeMessageId = sent.message_id;
          }
        }
      },
      async sendQris(caption: string, qris?: { qrString?: string; qrUrl?: string }, buttons?: TelegramInlineButton[][]) {
        if (!chatId) return null;
        void ctx.telegram.sendChatAction(chatId, 'upload_photo').catch(() => undefined);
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
          const sent = await ctx.reply(toTelegramHtml(text), { parse_mode: 'HTML' });
          sentMsgId = sent.message_id;
        } catch {
          const sent = await ctx.reply(text).catch(() => null);
          sentMsgId = sent?.message_id ?? null;
        }
        void ctx.telegram.sendChatAction(chatId, 'upload_photo').catch(() => undefined);
        if (!sentMsgId) return undefined;
        let dismissed = false;
        return async () => {
          if (dismissed) return;
          dismissed = true;
          await deleteTelegramMessageSafely(bot, chatId, sentMsgId);
        };
      },
      async answerCbQuery(text?: string, showAlert?: boolean) {
        await answerOnce(text, showAlert);
      },
      async deleteSourceMessage() {
        if (deleted) return;
        deleted = true;
        activeMessageId = null;
        cleanupPromise = ctx.deleteMessage().catch(() => undefined).then(() => undefined);
      },
    };
    const { displayName, username } = extractTelegramUserMeta(ctx.from);
    await dispatchTelegramCallback(transport, {
      data,
      userId: ctx.from ? String(ctx.from.id) : null,
      username,
      displayName,
      sourceMessageId,
      isChatAdmin,
    });
    if (cleanupPromise) {
      await cleanupPromise;
    }
  });
}
