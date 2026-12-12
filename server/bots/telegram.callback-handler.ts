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
} from '../services/transaction.service';
import {
  submitBalanceAdjustment,
  decideBalanceAdjustmentRequest,
} from '../services/refund.service';
import { decideCouponRequest } from '../services/coupon.service';
import {
  resolveAdminByPlatform,
  checkAdminPermission,
  getAdminBotTransactionReport,
  type ResolvedAdmin,
} from '../services/admin.service';
import { isMaintenanceMode } from '../services/settings.service';
import { centralScheduler } from '../workers/scheduler';
import { reconcileSingleTransactionManual } from '../services/reconciliation.service';
import { defaultPaymentGateway } from '../integrations/myzzstore.gateway';
import { digiflazzService } from '../integrations/digiflazz.service';
import {
  flushPendingNotificationsForTransaction,
  formatAdminDailyTransactionReport,
  formatAdminServiceStatusReport,
  formatAdminTransactionSummaryReport,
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
  sendTelegramMainMenu,
  sendTelegramProfile,
  sendTelegramContactAdmin,
  handleTelegramVoucherCommand,
  sendTelegramCategoryList,
  sendTelegramCategorySelection,
  enterTelegramBrandCatalog,
  enterTelegramSeriesCatalog,
  promptTelegramSearch,
  sendTelegramProductPage,
  promptTelegramProductDestination,
  promptTelegramOrderConfirmation,
  executeTelegramOrder,
  handleTelegramOrderCancellation,
  getTelegramMainMenuButtons,
  toMarkupKeyboard,
  toTelegramHtml,
  extractTelegramUserMeta,
  TG_ADMIN_MENU_BUTTONS,
  TG_NAV_BACK_BUTTONS,
  type TelegramInlineButton,
  type TelegramReplyTransport,
} from './telegram.command-handler';
import { handleTelegramAdminConfigCallback } from './telegram.admin-config';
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
  },
  options?: { dryRun?: boolean; demoAdmin?: { role: AdminRole; platformUserId: string } | null }
): Promise<void> {
  const dryRun = Boolean(options?.dryRun);
  const data = input.data;
  if (!data) {
    if (transport.answerCbQuery) await transport.answerCbQuery();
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
        paymentMethod,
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
    data.startsWith('GRP_ADJ_');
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

  if (data === 'SELALLSER') {
    const userId = input.userId || 'guest';
    const session = getBotSession('TELEGRAM', userId, dryRun);
    if (transport.answerCbQuery) await transport.answerCbQuery();
    if (session && (session.mode === 'SERIES_LIST' || session.mode === 'DURATION_LIST')) {
      await enterTelegramSeriesCatalog(transport, {
        userId,
        categoryId: session.categoryId,
        categoryName: session.categoryName,
        brand: session.brand,
        series: undefined,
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
        await promptTelegramOrderConfirmation(transport, {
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
        'Kakak belum memiliki riwayat transaksi saat ini. Yuk lihat daftar produk kami!',
        TG_NAV_BACK_BUTTONS
      );
      return;
    }
    const latest = recent[0];
    const canCancel = ['CREATED', 'PENDING_PAYMENT', 'PAYMENT_PROCESSING'].includes(latest.transaction_status);
    const buttons: TelegramInlineButton[][] = [];
    if (canCancel) {
      buttons.push([{ text: '🚫 Batalkan Pesanan', callbackData: `CANCEL_TX_${latest.transaction_id}` }]);
    }
    buttons.push([
      { text: '📜 Riwayat Lengkap', callbackData: 'MY_HISTORY' },
      { text: '🏠 Menu Utama', callbackData: 'MAIN_MENU' },
    ]);
    await transport.reply(
      `Transaksi Terakhir (${latest.transaction_id})\n` +
        `Produk: ${latest.product_name_snapshot}\n` +
        `Nominal: Rp${latest.payment_amount.toLocaleString('id-ID')}\n` +
        `Status: ${latest.transaction_status}`,
      buttons
    );
    return;
  }

  if (data === 'MY_HISTORY' && input.userId) {
    const resolved = dryRun
      ? findCustomerByPlatform({ platform: 'TELEGRAM', platformUserId: input.userId })
      : resolveOrCreateCustomer({ platform: 'TELEGRAM', platformUserId: input.userId });
    const txs = resolved ? getCustomerTransactions(resolved.customer.id, 5) : [];
    if (transport.answerCbQuery) await transport.answerCbQuery();
    if (!resolved || txs.length === 0) {
      await transport.reply('Belum ada riwayat transaksi ya Kak.', TG_NAV_BACK_BUTTONS);
      return;
    }
    const refundTotal = getCustomerRefundCreditTotal(resolved.customer.id);
    const lines = txs.map(
      (t) => `• ${t.transaction_id} — ${t.product_name_snapshot} (Rp${t.payment_amount.toLocaleString('id-ID')}) [${t.transaction_status}]`
    );
    await transport.reply(
      `Riwayat Transaksi (${input.userId})\n` +
        `Saldo: Rp${refundTotal.toLocaleString('id-ID')}\n\n` +
        lines.join('\n'),
      TG_NAV_BACK_BUTTONS
    );
    return;
  }

  if (data === 'LINK_ACCOUNT' && input.userId) {
    if (transport.answerCbQuery) await transport.answerCbQuery();
    if (dryRun) {
      await transport.reply(
        `Kode Penghubung Akun (Simulasi Demo, berlaku ${config.accountLinking.codeExpiryMinutes} menit):\n\n` +
          `hubungkan DEMO-123456\n\n` +
          `Kirim perintah di atas ke Bot WhatsApp kami.\n[Mode Demo: token tidak dibuat di database]`,
        [[{ text: '🏠 Menu Utama', callbackData: 'MAIN_MENU' }]]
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
        [[{ text: '🏠 Menu Utama', callbackData: 'MAIN_MENU' }]]
      );
      return;
    }
    await transport.reply(
      `Kode Penghubung Akun (berlaku ${config.accountLinking.codeExpiryMinutes} menit):\n\n` +
        `hubungkan ${res.code}\n\n` +
        `Kirim perintah di atas ke Bot WhatsApp kami. Jangan bagikan kode ini kepada siapa pun ya Kak.`,
      [[{ text: '🏠 Menu Utama', callbackData: 'MAIN_MENU' }]]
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
      t.product_name_snapshot.length > 42
        ? `${t.product_name_snapshot.slice(0, 39).trimEnd()}...`
        : t.product_name_snapshot;
    const alertText = formatTelegramStatusAlertText(
      `ID: ${t.transaction_id}\n` +
        `Produk: ${shortProduct}\n` +
        `Tujuan: ${t.destination}\n` +
        `Status: ${t.transaction_status}\n` +
        `Bayar: ${t.payment_status} | Supplier: ${t.supplier_status}` +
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
                ? `\nSN / Info: ${snLines.join(' | ')}`
                : '';
            await transport
              .reply(
                `Status Transaksi ${t.transaction_id}\n` +
                  `Produk: ${t.product_name_snapshot}\n` +
                  `Tujuan: ${t.destination}\n` +
                  `Nominal: Rp${t.payment_amount.toLocaleString('id-ID')}\n` +
                  `Status: ${t.transaction_status}\n` +
                  `Bayar: ${t.payment_status} | Supplier: ${t.supplier_status}` +
                  (t.supplier_message ? `\nKeterangan: ${t.supplier_message}` : '') +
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
    await transport.reply(
      `Panduan Belanja Praktis:\n` +
        `1. Tap tombol Daftar Produk atau Kategori Produk (lalu pilih operator / kirim nomor HP).\n` +
        `2. Pilih produk yang Anda mau, kirim nomor tujuan, lalu konfirmasi (Ya/Batal).\n` +
        `3. Bayar QRIS atau klik Link Pembayaran sebelum 5 menit sesuai nominal tepat.\n` +
        `4. Ketik /batal untuk membatalkan pesanan PENDING (minimal 30 detik setelah dibuat).\n` +
        `5. Hubungkan akun WhatsApp melalui tombol Hubungkan WhatsApp.`,
      getTelegramMainMenuButtons()
    );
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
      await transport.reply('Maaf, akses admin ditolak.', [[{ text: '🏠 Menu Pelanggan', callbackData: 'MAIN_MENU' }]]);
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

    if (data.startsWith('ADMIN_TX_') && checkAdminPermission(admin, 'transactions:read')) {
      const page = Number(data.replace('ADMIN_TX_', '')) || 1;
      const report = getAdminBotTransactionReport({
        actorId: admin.platformUserId,
        actorRole: admin.role,
        page,
        limit: 5,
      });
      await transport.reply(formatAdminTransactionSummaryReport(report), TG_ADMIN_MENU_BUTTONS);
      return;
    }

    if (data === 'ADMIN_TODAY' && checkAdminPermission(admin, 'transactions:read')) {
      const today = new Date().toISOString().slice(0, 10);
      const report = getAdminBotTransactionReport({
        actorId: admin.platformUserId,
        actorRole: admin.role,
        date: today,
        page: 1,
        limit: 8,
      });
      await transport.reply(formatAdminDailyTransactionReport(today, report), TG_ADMIN_MENU_BUTTONS);
      return;
    }

    if (data === 'ADMIN_STATUS' && checkAdminPermission(admin, 'bots:read')) {
      const sched = centralScheduler.getStatus();
      await transport.reply(
        formatAdminServiceStatusReport({
          maintenanceMode: isMaintenanceMode(),
          running: sched.running,
          lastPaymentPollAt: sched.lastPaymentPollAt,
          lastSupplierPollAt: sched.lastSupplierPollAt,
        }),
        TG_ADMIN_MENU_BUTTONS
      );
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
      data.startsWith('GRP_ADJ_');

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
      data !== 'CANCEL_CONFIRM_ORDER'
    ) {
      void answerOnce();
    }

    let cleanupPromise: Promise<void> | null = null;
    const transport: TelegramReplyTransport = {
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
    });
    if (cleanupPromise) {
      await cleanupPromise;
    }
  });
}
