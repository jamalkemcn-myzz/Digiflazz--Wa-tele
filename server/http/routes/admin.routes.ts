import { Router, type Request, type Response } from 'express';
import { getDb } from '../../database/connection';
import { config, getSafeConfigSummary, getDigiflazzEnvDiagnostic } from '../../config/env';
import { requireAnyPermission, requireDashboardAuth, requirePermission } from '../middleware/auth';
import { hasPermission } from '../../domain/rbac';
import { MARGIN_TIER_PRESETS } from '../../domain/pricing';
import { adminRateLimiter } from '../middleware/rate-limit';
import {
  getOverviewMetrics,
  listTransactions,
  getTransactionDetail,
  checkSupplierRetryEligibility,
  retryFailedSupplierTransaction,
  SupplierRetryError,
} from '../../services/transaction.service';
import {
  listCategories,
  createCategory,
  updateCategory,
  deleteCategorySafely,
  listProducts,
  upsertProduct,
  updateProductStatus,
  deleteProductSafely,
  getGlobalMarginRule,
} from '../../services/product.service';
import {
  listCustomersDetailed,
  getCustomerDisplayMap,
} from '../../services/customer.service';
import {
  DIGIFLAZZ_DEPOSIT_BANKS,
  DIGIFLAZZ_DEPOSIT_CHANNELS,
  getSavedDepositOwnerName,
  listDigiflazzDepositTickets,
  requestDigiflazzDepositTicket,
  resolveEffectiveDepositOwnerName,
} from '../../integrations/digiflazz.deposit.service';
import {
  setGlobalMargin,
  setCategoryMargin,
  setProductMargin,
  listMarginHistory,
} from '../../services/margin.service';
import {
  listCoupons,
  listCouponRequests,
  listCouponUsages,
  submitCouponCreationRequest,
  updateCoupon,
  deleteCouponSafely,
} from '../../services/coupon.service';
import {
  checkOutboundIpChange,
  fetchPublicOutboundIp,
  getOutboundIpMonitorState,
  getOutboundIpMonitorSummary,
  getOutboundIpTargetGroupOverride,
  recordObservedOutboundIp,
  resetOutboundIpMonitorState,
  setOutboundIpMonitorEnabled,
} from '../../services/outbound-ip-monitor.service';
import {
  listRefunds,
  listRefundLedger,
  listBalanceAdjustmentRequests,
  submitBalanceAdjustment,
  checkTransactionRefundEligibility,
} from '../../services/refund.service';
import {
  isMaintenanceMode,
  setMaintenanceMode,
  getProductAutoRefreshConfig,
  saveProductAutoRefreshConfig,
  formatProductAutoRefreshSummary,
  getConfirmationDescription,
  setConfirmationDescription,
} from '../../services/settings.service';
import { listAuditLogs } from '../../services/audit.service';
import { getNotificationQueueStats } from '../../services/notification.service';
import { runDatabaseBackup, listBackupFiles, listBackupLogs } from '../../services/backup.service';
import {
  getCustomerChannelsOverview,
  getEffectiveInfoChatId,
  getEffectivePricelistChatId,
  renderCustomerChannelPreview,
  sendDailyPricelistBroadcast,
  sendInfoChannelTestMessage,
  updateCustomerChannelsConfig,
} from '../../services/customer-channel.service';
import {
  listAdmins,
  createAdmin,
  updateAdminRole,
  addAdminIdentity,
  removeAdminIdentity,
  resetAdminsAndSyncOwner,
} from '../../services/admin.service';
import {
  ManualResolveError,
  manualResolvePendingTransaction,
  reconcileSingleTransactionManual,
} from '../../services/reconciliation.service';
import { digiflazzService } from '../../integrations/digiflazz.service';
import { whatsappService } from '../../bots/whatsapp.service';
import { telegramService } from '../../bots/telegram.service';
import { centralScheduler } from '../../workers/scheduler';
import { recordAuditLog } from '../../services/audit.service';
import { runAutomaticMemoryCleanup } from '../../services/memory-cleanup.service';
import { getReferralAdminOverview, saveReferralConfig } from '../../services/referral.service';
import { getLoyaltyAdminOverview, updateLoyaltyConfig } from '../../services/loyalty.service';

export const adminRouter = Router();

adminRouter.use(adminRateLimiter);
adminRouter.use(requireDashboardAuth);

// A. OVERVIEW
adminRouter.get('/overview', requirePermission('overview:read'), (_req: Request, res: Response) => {
  const metrics = getOverviewMetrics();
  res.json({
    ok: true,
    data: {
      metrics,
      maintenanceMode: isMaintenanceMode(),
      services: {
        backend: { status: 'UP' },
        database: { status: 'CONNECTED' },
        whatsapp: whatsappService.getStatus(),
        telegram: telegramService.getStatus(),
        scheduler: centralScheduler.getStatus(),
        digiflazz: { configured: digiflazzService.isConfigured(), syncRunning: digiflazzService.isPriceSyncRunning() },
        notifications: getNotificationQueueStats(),
      },
      config: getSafeConfigSummary(),
    },
  });
});

adminRouter.get('/digiflazz/balance', requirePermission('overview:read'), async (req: Request, res: Response) => {
  const configured = digiflazzService.isConfigured();
  if (!configured) {
    res.json({
      ok: true,
      data: {
        configured: false,
        ok: false,
        checkedAt: new Date().toISOString(),
        errorMessage: 'Kredensial Digiflazz belum dikonfigurasi pada server (.env).',
      },
    });
    return;
  }

  const bal = await digiflazzService.checkBalance();
  recordAuditLog({
    actorId: req.admin!.username,
    actorRole: req.admin!.role,
    action: 'DIGIFLAZZ_BALANCE_CHECKED',
    targetType: 'DIGIFLAZZ',
    details: { ok: bal.ok, source: 'DASHBOARD' },
  });

  res.json({
    ok: true,
    data: {
      configured: true,
      ok: bal.ok,
      balance: bal.balance ?? null,
      errorMessage: bal.errorMessage ?? null,
      checkedAt: new Date().toISOString(),
    },
  });
});

adminRouter.get('/digiflazz/deposit', requirePermission('overview:read'), (_req: Request, res: Response) => {
  res.json({
    ok: true,
    data: {
      configured: digiflazzService.isConfigured(),
      supportedBanks: [...DIGIFLAZZ_DEPOSIT_BANKS],
      channels: [...DIGIFLAZZ_DEPOSIT_CHANNELS],
      savedOwnerName: getSavedDepositOwnerName(),
      defaultOwnerName: resolveEffectiveDepositOwnerName(),
      tickets: listDigiflazzDepositTickets(20),
    },
  });
});

adminRouter.post('/digiflazz/deposit', requirePermission('digiflazz:deposit'), async (req: Request, res: Response) => {
  const amount = Number(req.body?.amount);
  const bank = typeof req.body?.bank === 'string' ? req.body.bank : '';
  const ownerName = typeof req.body?.ownerName === 'string' ? req.body.ownerName : undefined;

  const outcome = await requestDigiflazzDepositTicket(
    { amount, bank, ownerName },
    {
      id: req.admin!.username,
      role: req.admin!.role,
      platform: 'DASHBOARD',
    }
  );

  if (!outcome.ok) {
    res.status(400).json({ ok: false, error: outcome.errorMessage });
    return;
  }

  res.status(201).json({ ok: true, data: outcome.ticket });
});

// B. TRANSACTIONS
adminRouter.get('/transactions', requirePermission('transactions:read'), (req: Request, res: Response) => {
  const data = listTransactions({
    page: Number(req.query.page) || 1,
    limit: Number(req.query.limit) || 20,
    search: typeof req.query.search === 'string' ? req.query.search : undefined,
    status: typeof req.query.status === 'string' ? req.query.status : undefined,
    platform: typeof req.query.platform === 'string' ? req.query.platform : undefined,
    dateFrom: typeof req.query.dateFrom === 'string' ? req.query.dateFrom : undefined,
    dateTo: typeof req.query.dateTo === 'string' ? req.query.dateTo : undefined,
  });
  res.json({ ok: true, data });
});

adminRouter.get('/transactions/:transactionId', requirePermission('transactions:read'), (req: Request, res: Response) => {
  const txId = String(req.params.transactionId);
  const detail = getTransactionDetail(txId);
  if (!detail) {
    res.status(404).json({ ok: false, error: 'Transaksi tidak ditemukan' });
    return;
  }
  const refundEligibility = checkTransactionRefundEligibility(txId);
  const supplierRetryEligibility = checkSupplierRetryEligibility(txId);
  res.json({ ok: true, data: { ...detail, refundEligibility, supplierRetryEligibility } });
});

adminRouter.post(
  '/transactions/:transactionId/reconcile',
  requirePermission('transactions:reconcile'),
  async (req: Request, res: Response, next) => {
    try {
      const txId = String(req.params.transactionId);
      const updated = await reconcileSingleTransactionManual(txId);
      recordAuditLog({
        actorId: req.admin!.username,
        actorRole: req.admin!.role,
        action: 'TRANSACTION_MANUAL_RECONCILE',
        targetType: 'TRANSACTION',
        targetId: txId,
      });
      res.json({ ok: true, data: updated });
    } catch (err) {
      next(err);
    }
  }
);

adminRouter.post(
  '/transactions/:transactionId/retry-supplier',
  requirePermission('transactions:reconcile'),
  async (req: Request, res: Response, next) => {
    try {
      const txId = String(req.params.transactionId);
      const result = await retryFailedSupplierTransaction(txId, {
        id: req.admin!.username,
        role: req.admin!.role,
      });
      recordAuditLog({
        actorId: req.admin!.username,
        actorRole: req.admin!.role,
        action: 'TRANSACTION_MANUAL_SUPPLIER_RETRY',
        targetType: 'TRANSACTION',
        targetId: txId,
        details: {
          retryRefId: result.retryRefId,
          mappedStatus: result.mappedStatus,
          supplierMessage: result.supplierMessage,
          refundReversedAmount: result.refundReversedAmount,
        },
      });
      res.json({ ok: true, data: result });
    } catch (err) {
      if (err instanceof SupplierRetryError) {
        res.status(err.statusCode).json({ ok: false, error: err.message });
        return;
      }
      next(err);
    }
  }
);

adminRouter.post(
  '/transactions/:transactionId/manual-resolve',
  requirePermission('transactions:reconcile'),
  async (req: Request, res: Response, next) => {
    try {
      const txId = String(req.params.transactionId);
      const resolution = String(req.body?.resolution || '').toUpperCase();
      if (!['EXPIRED', 'SUCCESS', 'FAILED_REFUND'].includes(resolution)) {
        res.status(400).json({ ok: false, error: 'Tipe penyelesaian harus EXPIRED, SUCCESS, atau FAILED_REFUND' });
        return;
      }

      if (resolution === 'SUCCESS' || resolution === 'FAILED_REFUND') {
        const canAdjust = hasPermission(req.admin!.role, req.admin!.permissions, 'refunds:adjust');
        if (!canAdjust) {
          res.status(403).json({
            ok: false,
            error: 'Hanya OWNER atau admin dengan izin refunds:adjust yang dapat menyelesaikan transaksi PAID secara manual',
          });
          return;
        }
      }

      const result = await manualResolvePendingTransaction({
        transactionId: txId,
        resolution: resolution as 'EXPIRED' | 'SUCCESS' | 'FAILED_REFUND',
        reason: typeof req.body?.reason === 'string' ? req.body.reason : '',
        sn: typeof req.body?.sn === 'string' ? req.body.sn : undefined,
        actor: {
          id: req.admin!.username,
          role: req.admin!.role,
        },
      });

      recordAuditLog({
        actorId: req.admin!.username,
        actorRole: req.admin!.role,
        action: 'TRANSACTION_MANUAL_RESOLVE',
        targetType: 'TRANSACTION',
        targetId: txId,
        details: {
          resolution,
          reason: typeof req.body?.reason === 'string' ? req.body.reason.slice(0, 220) : '',
          finalStatus: result.transaction.transaction_status,
          refundAmount: result.refundAmount ?? null,
        },
      });

      res.json({ ok: true, data: result });
    } catch (err) {
      if (err instanceof ManualResolveError) {
        res.status(err.statusCode).json({ ok: false, error: err.message });
        return;
      }
      next(err);
    }
  }
);

// C. PRODUCTS & D. CATEGORIES
adminRouter.get('/products', requirePermission('products:read'), (req: Request, res: Response) => {
  const data = listProducts({
    page: Number(req.query.page) || 1,
    limit: Number(req.query.limit) || 30,
    categoryId: req.query.categoryId ? Number(req.query.categoryId) : undefined,
    search: typeof req.query.search === 'string' ? req.query.search : undefined,
  });
  res.json({ ok: true, data });
});

adminRouter.post('/products', requirePermission('products:write'), (req: Request, res: Response, next) => {
  try {
    const product = upsertProduct(req.body, { id: req.admin!.username, role: req.admin!.role });
    res.status(201).json({ ok: true, data: product });
  } catch (err) {
    next(err);
  }
});

adminRouter.patch('/products/:id/status', requirePermission('products:write'), (req: Request, res: Response, next) => {
  try {
    const status = req.body.status === 'INACTIVE' ? 'INACTIVE' : 'ACTIVE';
    const updated = updateProductStatus(Number(req.params.id), status, {
      id: req.admin!.username,
      role: req.admin!.role,
    });
    res.json({ ok: true, data: updated });
  } catch (err) {
    next(err);
  }
});

adminRouter.delete('/products/:id', requirePermission('products:write'), (req: Request, res: Response, next) => {
  try {
    const result = deleteProductSafely(Number(req.params.id), {
      id: req.admin!.username,
      role: req.admin!.role,
    });
    res.json({ ok: true, data: result });
  } catch (err) {
    next(err);
  }
});

adminRouter.post('/products/sync-digiflazz', requirePermission('products:write'), async (req: Request, res: Response) => {
  const result = await digiflazzService.syncPrices('MANUAL');
  recordAuditLog({
    actorId: req.admin!.username,
    actorRole: req.admin!.role,
    action: 'DIGIFLAZZ_MANUAL_SYNC',
    targetType: 'PRODUCTS',
    details: { ok: result.ok, successCount: result.successCount, failureCount: result.failureCount },
  });
  res.status(result.ok ? 200 : 400).json({ ok: result.ok, data: result, error: result.errorMessage });
});

adminRouter.get('/products/sync-logs', requirePermission('products:read'), (_req: Request, res: Response) => {
  const db = getDb();
  const logs = db.prepare('SELECT * FROM price_sync_logs ORDER BY id DESC LIMIT 20').all();
  res.json({ ok: true, data: logs });
});

adminRouter.get('/products/auto-refresh', requirePermission('products:read'), (_req: Request, res: Response) => {
  const autoCfg = getProductAutoRefreshConfig();
  const sched = centralScheduler.getStatus();
  res.json({
    ok: true,
    data: {
      config: autoCfg,
      summary: formatProductAutoRefreshSummary(autoCfg, config.timezone),
      timezone: config.timezone,
      digiflazzConfigured: digiflazzService.isConfigured(),
      syncRunning: digiflazzService.isPriceSyncRunning(),
      lastProductSyncAt: sched.lastProductSyncAt,
    },
  });
});

adminRouter.put('/products/auto-refresh', requirePermission('products:write'), (req: Request, res: Response, next) => {
  try {
    const saved = saveProductAutoRefreshConfig(
      {
        mode: String(req.body?.mode || ''),
        intervalMinutes:
          req.body?.intervalMinutes !== undefined && req.body?.intervalMinutes !== null && req.body?.intervalMinutes !== ''
            ? Number(req.body.intervalMinutes)
            : undefined,
        dailyTime: typeof req.body?.dailyTime === 'string' ? req.body.dailyTime : undefined,
        cronExpression: typeof req.body?.cronExpression === 'string' ? req.body.cronExpression : undefined,
      },
      { id: req.admin!.username, role: req.admin!.role }
    );
    centralScheduler.rescheduleProductRefresh(saved);
    res.json({
      ok: true,
      data: {
        config: saved,
        summary: formatProductAutoRefreshSummary(saved, config.timezone),
        timezone: config.timezone,
        digiflazzConfigured: digiflazzService.isConfigured(),
        syncRunning: digiflazzService.isPriceSyncRunning(),
        lastProductSyncAt: centralScheduler.getStatus().lastProductSyncAt,
      },
    });
  } catch (err) {
    next(err);
  }
});

adminRouter.get('/categories', requirePermission('products:read'), (_req: Request, res: Response) => {
  res.json({ ok: true, data: listCategories(false) });
});

adminRouter.post('/categories', requirePermission('categories:write'), (req: Request, res: Response, next) => {
  try {
    const created = createCategory(req.body, { id: req.admin!.username, role: req.admin!.role });
    res.status(201).json({ ok: true, data: created });
  } catch (err) {
    next(err);
  }
});

adminRouter.patch('/categories/:id', requirePermission('categories:write'), (req: Request, res: Response, next) => {
  try {
    const updated = updateCategory(Number(req.params.id), req.body, {
      id: req.admin!.username,
      role: req.admin!.role,
    });
    res.json({ ok: true, data: updated });
  } catch (err) {
    next(err);
  }
});

adminRouter.delete('/categories/:id', requirePermission('categories:write'), (req: Request, res: Response, next) => {
  try {
    const result = deleteCategorySafely(Number(req.params.id), {
      id: req.admin!.username,
      role: req.admin!.role,
    });
    res.json({ ok: true, data: result });
  } catch (err) {
    next(err);
  }
});

// E. COUPONS (Pembuatan dari Dashboard wajib ACC Owner via Telegram)
adminRouter.get('/coupons', requirePermission('coupons:read'), (req: Request, res: Response) => {
  const page = Number(req.query.page) || 1;
  res.json({
    ok: true,
    data: {
      coupons: listCoupons(),
      usages: listCouponUsages(undefined, 50),
      requests: listCouponRequests(page, 25),
    },
  });
});

adminRouter.post('/coupons', requirePermission('coupons:write'), (req: Request, res: Response, next) => {
  try {
    const result = submitCouponCreationRequest(req.body, {
      id: req.admin!.username,
      role: req.admin!.role,
      platform: 'DASHBOARD',
    });
    res.status(result.status === 'APPROVED' ? 201 : 202).json({ ok: true, data: result });
  } catch (err) {
    next(err);
  }
});

adminRouter.patch('/coupons/:id', requirePermission('coupons:write'), (req: Request, res: Response, next) => {
  try {
    const updated = updateCoupon(Number(req.params.id), req.body, {
      id: req.admin!.username,
      role: req.admin!.role,
    });
    res.json({ ok: true, data: updated });
  } catch (err) {
    next(err);
  }
});

adminRouter.delete('/coupons/:id', requirePermission('coupons:write'), (req: Request, res: Response, next) => {
  try {
    deleteCouponSafely(Number(req.params.id), { id: req.admin!.username, role: req.admin!.role });
    res.json({ ok: true });
  } catch (err) {
    next(err);
  }
});

// F. MARGIN SETTINGS
adminRouter.get('/margins', requirePermission('products:read'), (_req: Request, res: Response) => {
  res.json({
    ok: true,
    data: {
      globalMargin: getGlobalMarginRule(),
      history: listMarginHistory(50),
      presets: MARGIN_TIER_PRESETS,
    },
  });
});

adminRouter.put('/margins/global', requirePermission('margins:write'), (req: Request, res: Response, next) => {
  try {
    const rawType = req.body.marginType;
    const marginType = rawType === 'TIERED' ? 'TIERED' : rawType === 'PERCENT' ? 'PERCENT' : 'FIXED';
    const marginValue =
      marginType === 'TIERED'
        ? null
        : req.body.marginValue !== null && req.body.marginValue !== undefined && req.body.marginValue !== ''
          ? Number(req.body.marginValue)
          : NaN;
    const maxMargin =
      marginType === 'PERCENT' && req.body.maxMargin !== null && req.body.maxMargin !== undefined && req.body.maxMargin !== ''
        ? Number(req.body.maxMargin)
        : null;
    const tiers = Array.isArray(req.body.tiers) ? req.body.tiers : null;
    const result = setGlobalMargin(
      marginType,
      marginValue,
      {
        id: req.admin!.username,
        role: req.admin!.role,
      },
      maxMargin,
      tiers
    );
    res.json({ ok: true, data: result });
  } catch (err) {
    next(err);
  }
});

adminRouter.put('/margins/category/:id', requirePermission('margins:write'), (req: Request, res: Response, next) => {
  try {
    const rawType = req.body.marginType;
    const marginType =
      rawType === 'TIERED' || rawType === 'FIXED' || rawType === 'PERCENT' ? rawType : null;
    const marginValue =
      marginType === 'TIERED' || marginType === null
        ? null
        : req.body.marginValue !== null && req.body.marginValue !== undefined && req.body.marginValue !== ''
          ? Number(req.body.marginValue)
          : null;
    const maxMargin =
      marginType === 'PERCENT' && req.body.maxMargin !== null && req.body.maxMargin !== undefined && req.body.maxMargin !== ''
        ? Number(req.body.maxMargin)
        : null;
    const tiers = Array.isArray(req.body.tiers) ? req.body.tiers : null;
    const result = setCategoryMargin(
      Number(req.params.id),
      marginType,
      marginValue,
      {
        id: req.admin!.username,
        role: req.admin!.role,
      },
      maxMargin,
      tiers
    );
    res.json({ ok: true, data: result });
  } catch (err) {
    next(err);
  }
});

adminRouter.put('/margins/product/:id', requirePermission('margins:write'), (req: Request, res: Response, next) => {
  try {
    const marginType = req.body.marginType ?? null;
    const marginValue = req.body.marginValue !== null && req.body.marginValue !== undefined ? Number(req.body.marginValue) : null;
    const maxMargin =
      req.body.maxMargin !== null && req.body.maxMargin !== undefined && req.body.maxMargin !== ''
        ? Number(req.body.maxMargin)
        : null;
    const result = setProductMargin(
      Number(req.params.id),
      marginType,
      marginValue,
      {
        id: req.admin!.username,
        role: req.admin!.role,
      },
      maxMargin
    );
    res.json({ ok: true, data: result });
  } catch (err) {
    next(err);
  }
});

// G. REFUNDS (Internal only - zero customer self-deposit endpoints)
adminRouter.get('/refunds', requirePermission('refunds:read'), (req: Request, res: Response) => {
  const page = Number(req.query.page) || 1;
  res.json({
    ok: true,
    data: {
      refunds: listRefunds(page, 25),
      ledger: listRefundLedger(page, 30),
      requests: listBalanceAdjustmentRequests(page, 25),
    },
  });
});

adminRouter.get('/customers', requirePermission('refunds:read'), (_req: Request, res: Response) => {
  const db = getDb();
  const customers = db
    .prepare('SELECT id, customer_code, status, created_at FROM customers ORDER BY id DESC LIMIT 100')
    .all() as Array<{ id: number; customer_code: string; status: string; created_at: string }>;
  const displayMap = getCustomerDisplayMap(customers.map((c) => c.id));
  res.json({
    ok: true,
    data: customers.map((c) => ({
      ...c,
      display_user_id: displayMap.get(c.id) || `User#${c.id}`,
    })),
  });
});

adminRouter.get('/users', requirePermission('overview:read'), (req: Request, res: Response) => {
  const data = listCustomersDetailed({
    page: Number(req.query.page) || 1,
    limit: Number(req.query.limit) || 25,
    search: typeof req.query.search === 'string' ? req.query.search : undefined,
  });
  res.json({ ok: true, data });
});

adminRouter.post('/refunds/adjust', (req: Request, res: Response, next) => {
  try {
    const canAdjust =
      hasPermission(req.admin!.role, req.admin!.permissions, 'refunds:adjust') ||
      hasPermission(req.admin!.role, req.admin!.permissions, 'refunds:request');
    if (!canAdjust) {
      recordAuditLog({
        actorId: req.admin!.username,
        actorRole: req.admin!.role,
        action: 'PERMISSION_DENIED',
        targetType: 'API',
        targetId: req.originalUrl,
        details: { requiredPermission: 'refunds:request' },
      });
      res.status(403).json({ ok: false, error: 'Akses ditolak: membutuhkan izin penyesuaian saldo' });
      return;
    }

    const result = submitBalanceAdjustment(
      {
        customerId: Number(req.body.customerId),
        transactionId: req.body.transactionId || null,
        entryType: req.body.entryType === 'MANUAL_ADJUSTMENT_DEBIT' ? 'MANUAL_ADJUSTMENT_DEBIT' : 'MANUAL_ADJUSTMENT_CREDIT',
        amount: Number(req.body.amount),
        reason: String(req.body.reason || ''),
      },
      { id: req.admin!.username, role: req.admin!.role, platform: 'DASHBOARD' }
    );
    res.status(201).json({ ok: true, data: result });
  } catch (err) {
    next(err);
  }
});

// H. BOT MANAGEMENT
adminRouter.get('/bots/status', requirePermission('bots:read'), (_req: Request, res: Response) => {
  const summaryChannels = getSafeConfigSummary().logChannels;
  const ipOverride = getOutboundIpTargetGroupOverride();
  const mergedLogChannels = {
    whatsapp: {
      ...summaryChannels.whatsapp,
      outboundIpLog: summaryChannels.whatsapp.outboundIpLog || ipOverride?.platform === 'WHATSAPP',
    },
    telegram: {
      ...summaryChannels.telegram,
      outboundIpLog: summaryChannels.telegram.outboundIpLog || ipOverride?.platform === 'TELEGRAM',
      infoChannel: Boolean(getEffectiveInfoChatId().chatId),
      pricelistChannel: Boolean(getEffectivePricelistChatId().chatId),
    },
  };
  res.json({
    ok: true,
    data: {
      whatsapp: whatsappService.getStatus(),
      telegram: telegramService.getStatus(),
      notifications: getNotificationQueueStats(),
      logChannels: mergedLogChannels,
    },
  });
});

adminRouter.post('/bots/whatsapp/pairing-code', requirePermission('bots:pairing'), async (req: Request, res: Response, next) => {
  try {
    const phoneNumber = String(req.body.phoneNumber || '');
    const code = await whatsappService.requestPairingCode(phoneNumber);
    recordAuditLog({
      actorId: req.admin!.username,
      actorRole: req.admin!.role,
      action: 'WHATSAPP_PAIRING_CODE_GENERATED',
      targetType: 'BOT_WHATSAPP',
      details: { targetLength: phoneNumber.length },
    });
    res.json({ ok: true, data: { pairingCode: code } });
  } catch (err) {
    next(err);
  }
});

adminRouter.post('/bots/whatsapp/reconnect', requirePermission('bots:manage'), async (req: Request, res: Response, next) => {
  try {
    const resetSession = Boolean(req.body?.resetSession);
    await whatsappService.reconnect(resetSession);
    recordAuditLog({
      actorId: req.admin!.username,
      actorRole: req.admin!.role,
      action: 'WHATSAPP_RECONNECT_TRIGGERED',
      targetType: 'BOT_WHATSAPP',
      details: { resetSession },
    });
    res.json({ ok: true, data: whatsappService.getStatus() });
  } catch (err) {
    next(err);
  }
});

adminRouter.post('/bots/telegram/reconnect', requirePermission('bots:manage'), async (req: Request, res: Response, next) => {
  try {
    await telegramService.reconnect();
    recordAuditLog({
      actorId: req.admin!.username,
      actorRole: req.admin!.role,
      action: 'TELEGRAM_RECONNECT_TRIGGERED',
      targetType: 'BOT_TELEGRAM',
    });
    res.json({ ok: true, data: telegramService.getStatus() });
  } catch (err) {
    next(err);
  }
});

// I. LOGS
adminRouter.get('/logs', requirePermission('logs:read'), (req: Request, res: Response) => {
  const type = typeof req.query.type === 'string' ? req.query.type : 'service';
  const page = Math.max(1, Number(req.query.page) || 1);
  const limit = Math.min(100, Math.max(1, Number(req.query.limit) || 25));
  const offset = (page - 1) * limit;
  const search = typeof req.query.search === 'string' ? req.query.search.trim() : '';
  const level = typeof req.query.level === 'string' ? req.query.level.trim() : '';

  if (type === 'audit') {
    res.json({ ok: true, data: listAuditLogs({ page, limit, search: search || undefined }) });
    return;
  }

  const db = getDb();
  if (type === 'transactions') {
    const where: string[] = [];
    const args: unknown[] = [];
    if (search) {
      where.push('(transaction_id LIKE ? OR new_status LIKE ? OR description LIKE ?)');
      const q = `%${search}%`;
      args.push(q, q, q);
    }
    const whereSql = where.length > 0 ? `WHERE ${where.join(' AND ')}` : '';
    const total = (
      db.prepare(`SELECT COUNT(*) as cnt FROM transaction_status_history ${whereSql}`).get(...args) as { cnt: number }
    ).cnt;
    const items = db
      .prepare(`SELECT * FROM transaction_status_history ${whereSql} ORDER BY id DESC LIMIT ? OFFSET ?`)
      .all(...args, limit, offset);
    res.json({
      ok: true,
      data: { items, pagination: { page, limit, total, totalPages: Math.max(1, Math.ceil(total / limit)) } },
    });
    return;
  }

  // Default: service_logs
  const where: string[] = [];
  const args: unknown[] = [];
  if (level && level !== 'ALL') {
    where.push('level = ?');
    args.push(level.toLowerCase());
  }
  if (search) {
    where.push('(service LIKE ? OR message LIKE ? OR transaction_id LIKE ?)');
    const q = `%${search}%`;
    args.push(q, q, q);
  }
  const whereSql = where.length > 0 ? `WHERE ${where.join(' AND ')}` : '';
  const total = (
    db.prepare(`SELECT COUNT(*) as cnt FROM service_logs ${whereSql}`).get(...args) as { cnt: number }
  ).cnt;
  const items = db
    .prepare(`SELECT * FROM service_logs ${whereSql} ORDER BY id DESC LIMIT ? OFFSET ?`)
    .all(...args, limit, offset);

  res.json({
    ok: true,
    data: { items, pagination: { page, limit, total, totalPages: Math.max(1, Math.ceil(total / limit)) } },
  });
});

// J. SETTINGS, MAINTENANCE, BACKUPS, ADMINS
adminRouter.get('/settings', requirePermission('settings:read'), (_req: Request, res: Response) => {
  const productAutoRefresh = getProductAutoRefreshConfig();
  res.json({
    ok: true,
    data: {
      maintenanceMode: isMaintenanceMode(),
      confirmationDescription: getConfirmationDescription(),
      config: getSafeConfigSummary(),
      digiflazzDiagnostic: getDigiflazzEnvDiagnostic(),
      outboundIpMonitor: getOutboundIpMonitorSummary(),
      productAutoRefresh: {
        config: productAutoRefresh,
        summary: formatProductAutoRefreshSummary(productAutoRefresh, config.timezone),
      },
      backupFiles: listBackupFiles(),
      backupLogs: listBackupLogs(20),
      admins: listAdmins(),
      referral: getReferralAdminOverview(15),
      loyalty: getLoyaltyAdminOverview(),
      customerChannels: getCustomerChannelsOverview(),
    },
  });
});

adminRouter.put('/settings/customer-channels', requirePermission('settings:write'), (req: Request, res: Response, next) => {
  try {
    const overview = updateCustomerChannelsConfig(
      {
        requireInfoJoin:
          typeof req.body?.requireInfoJoin === 'boolean' ? req.body.requireInfoJoin : undefined,
        notifyMaintenance:
          typeof req.body?.notifyMaintenance === 'boolean' ? req.body.notifyMaintenance : undefined,
        notifyNewProducts:
          typeof req.body?.notifyNewProducts === 'boolean' ? req.body.notifyNewProducts : undefined,
        notifyUnavailableProducts:
          typeof req.body?.notifyUnavailableProducts === 'boolean' ? req.body.notifyUnavailableProducts : undefined,
        notifyRestoredProducts:
          typeof req.body?.notifyRestoredProducts === 'boolean' ? req.body.notifyRestoredProducts : undefined,
        notifyPriceChanges:
          typeof req.body?.notifyPriceChanges === 'boolean' ? req.body.notifyPriceChanges : undefined,
        dailyPricelistEnabled:
          typeof req.body?.dailyPricelistEnabled === 'boolean' ? req.body.dailyPricelistEnabled : undefined,
        dailyPricelistTime: req.body?.dailyPricelistTime,
        useImageCards:
          typeof req.body?.useImageCards === 'boolean' ? req.body.useImageCards : undefined,
        excludedPricelistCategoryIds: Array.isArray(req.body?.excludedPricelistCategoryIds)
          ? req.body.excludedPricelistCategoryIds
          : undefined,
      },
      { id: req.admin!.username, role: req.admin!.role }
    );
    centralScheduler.rescheduleDailyPricelist();
    res.json({ ok: true, data: overview });
  } catch (err) {
    next(err);
  }
});

adminRouter.get('/settings/customer-channels/force-join-status', requirePermission('settings:read'), async (_req: Request, res: Response) => {
  const overview = getCustomerChannelsOverview();
  const botCheck = overview.effective.infoChatId
    ? await telegramService.checkBotAdminInChannel(overview.effective.infoChatId)
    : {
        botConnected: telegramService.getStatus().state === 'CONNECTED',
        botUsername: telegramService.getStatus().botUsername,
        checked: false,
        isAdmin: false,
        status: null,
        errorMessage: 'TELEGRAM_INFO_CHAT_ID belum diisi di .env.',
      };

  const active =
    overview.config.requireInfoJoin &&
    Boolean(overview.effective.infoChatId) &&
    botCheck.botConnected &&
    botCheck.isAdmin;

  res.json({
    ok: true,
    data: {
      active,
      requireInfoJoin: overview.config.requireInfoJoin,
      infoChatId: overview.effective.infoChatId,
      infoJoinUrl: overview.effective.infoJoinUrl,
      infoInviteUrlSource: overview.effective.infoInviteUrlSource,
      ...botCheck,
      checkedAt: new Date().toISOString(),
    },
  });
});

adminRouter.get('/settings/customer-channels/preview/:kind', requirePermission('settings:read'), async (req: Request, res: Response, next) => {
  try {
    const rawKind = String(req.params.kind || '').trim();
    const allowed = ['info-maintenance', 'info-product', 'pricelist', 'price-changes'] as const;
    if (!allowed.includes(rawKind as (typeof allowed)[number])) {
      res.status(400).json({ ok: false, error: 'Jenis pratinjau tidak valid' });
      return;
    }
    const png = await renderCustomerChannelPreview(rawKind as (typeof allowed)[number]);
    res.setHeader('Content-Type', 'image/png');
    res.setHeader('Cache-Control', 'no-store');
    res.send(png);
  } catch (err) {
    next(err);
  }
});

adminRouter.post('/settings/customer-channels/send-pricelist', requirePermission('settings:write'), async (_req: Request, res: Response) => {
  const result = await sendDailyPricelistBroadcast('MANUAL');
  res.status(result.ok ? 200 : 400).json({ ok: result.ok, data: result, error: result.errorMessage });
});

adminRouter.post('/settings/customer-channels/test-info', requirePermission('settings:write'), async (_req: Request, res: Response) => {
  const result = await sendInfoChannelTestMessage();
  res.status(result.ok ? 200 : 400).json({ ok: result.ok, data: result, error: result.errorMessage });
});

adminRouter.get('/loyalty', requirePermission('settings:read'), (_req: Request, res: Response) => {
  res.json({ ok: true, data: getLoyaltyAdminOverview() });
});

adminRouter.put('/loyalty/config', requirePermission('settings:write'), (req: Request, res: Response, next) => {
  try {
    updateLoyaltyConfig(
      {
        enabled: typeof req.body?.enabled === 'boolean' ? req.body.enabled : undefined,
        pointValueRupiah:
          req.body?.pointValueRupiah !== undefined ? Number(req.body.pointValueRupiah) : undefined,
        minRedeemPoints:
          req.body?.minRedeemPoints !== undefined ? Number(req.body.minRedeemPoints) : undefined,
        maxRedeemMarginPercent:
          req.body?.maxRedeemMarginPercent !== undefined ? Number(req.body.maxRedeemMarginPercent) : undefined,
        tiers: req.body?.tiers && typeof req.body.tiers === 'object' ? req.body.tiers : undefined,
      },
      { id: req.admin!.username, source: req.admin!.role }
    );
    res.json({ ok: true, data: getLoyaltyAdminOverview() });
  } catch (err) {
    next(err);
  }
});

adminRouter.get('/referral', requirePermission('settings:read'), (req: Request, res: Response) => {
  const limit = Number(req.query.limit) || 25;
  res.json({ ok: true, data: getReferralAdminOverview(limit) });
});

adminRouter.put('/referral/config', requirePermission('settings:write'), (req: Request, res: Response, next) => {
  try {
    saveReferralConfig(
      {
        enabled: typeof req.body?.enabled === 'boolean' ? req.body.enabled : undefined,
        commissionMode: typeof req.body?.commissionMode === 'string' ? req.body.commissionMode : undefined,
        commissionPercent:
          req.body?.commissionPercent !== undefined ? Number(req.body.commissionPercent) : undefined,
        commissionFixed: req.body?.commissionFixed !== undefined ? Number(req.body.commissionFixed) : undefined,
        minMargin: req.body?.minMargin !== undefined ? Number(req.body.minMargin) : undefined,
        maxCommissionPerTx:
          req.body?.maxCommissionPerTx !== undefined ? Number(req.body.maxCommissionPerTx) : undefined,
        maxRewardedTxPerInvitee:
          req.body?.maxRewardedTxPerInvitee !== undefined
            ? Number(req.body.maxRewardedTxPerInvitee)
            : undefined,
        claimWindowHours:
          req.body?.claimWindowHours !== undefined ? Number(req.body.claimWindowHours) : undefined,
      },
      { id: req.admin!.username, role: req.admin!.role }
    );
    res.json({ ok: true, data: getReferralAdminOverview(15) });
  } catch (err) {
    next(err);
  }
});

adminRouter.post('/settings/digiflazz-diagnostic', requirePermission('settings:read'), async (req: Request, res: Response) => {
  const env = getDigiflazzEnvDiagnostic();

  const outboundIp = await fetchPublicOutboundIp();
  const ipRecord = outboundIp
    ? recordObservedOutboundIp(outboundIp, { source: 'MANUAL_DIAGNOSTIC' })
    : { state: getOutboundIpMonitorState() };

  const balanceCheck = await digiflazzService.checkBalance();

  recordAuditLog({
    actorId: req.admin!.username,
    actorRole: req.admin!.role,
    action: 'DIGIFLAZZ_DIAGNOSTIC_CHECK',
    targetType: 'DIGIFLAZZ',
    details: {
      apiKeyMode: env.apiKeyMode,
      balanceOk: balanceCheck.ok,
      outboundIp,
    },
  });

  res.json({
    ok: true,
    data: {
      checkedAt: new Date().toISOString(),
      env,
      outboundIp,
      outboundIpHistory: ipRecord.state.knownIps,
      outboundIpMonitor: getOutboundIpMonitorSummary(),
      balanceCheck: {
        ok: balanceCheck.ok,
        balance: balanceCheck.balance,
        errorMessage: balanceCheck.errorMessage,
      },
    },
  });
});

adminRouter.put(
  '/settings/outbound-ip-monitor',
  requireAnyPermission(['settings:write', 'bots:manage']),
  (req: Request, res: Response) => {
    if (typeof req.body?.enabled !== 'boolean') {
      res.status(400).json({ ok: false, error: 'Parameter enabled (boolean) wajib diisi.' });
      return;
    }
    const summary = setOutboundIpMonitorEnabled(req.body.enabled, {
      id: req.admin!.username,
      role: req.admin!.role,
    });
    res.json({ ok: true, data: summary });
  }
);

adminRouter.post(
  '/settings/outbound-ip-monitor/check',
  requireAnyPermission(['settings:read', 'bots:read']),
  async (req: Request, res: Response) => {
    const check = await checkOutboundIpChange({
      source: 'MANUAL_DIAGNOSTIC',
      notifyBaseline: false,
    });
    recordAuditLog({
      actorId: req.admin!.username,
      actorRole: req.admin!.role,
      action: 'OUTBOUND_IP_MANUAL_CHECK',
      targetType: 'SETTINGS',
      details: { ok: check.ok, ip: check.ip, changed: check.changed },
    });
    res.json({
      ok: true,
      data: {
        checkOk: check.ok,
        ip: check.ip,
        changed: check.changed,
        error: check.error ?? null,
        monitor: getOutboundIpMonitorSummary(),
      },
    });
  }
);

adminRouter.post(
  '/settings/outbound-ip-monitor/reset',
  requireAnyPermission(['settings:write', 'bots:manage']),
  (req: Request, res: Response) => {
    const resetTargetGroup = Boolean(req.body?.resetTargetGroup);
    const summary = resetOutboundIpMonitorState({
      resetTargetGroup,
      actor: { id: req.admin!.username, role: req.admin!.role },
    });
    res.json({ ok: true, data: summary });
  }
);

adminRouter.put('/settings/maintenance', requirePermission('maintenance:toggle'), (req: Request, res: Response) => {
  const enabled = Boolean(req.body.enabled);
  const reason = typeof req.body.reason === 'string' ? req.body.reason : undefined;
  const result = setMaintenanceMode(enabled, { id: req.admin!.username, role: req.admin!.role }, reason);
  res.json({ ok: true, data: { maintenanceMode: result } });
});

adminRouter.put('/settings/confirmation-description', requirePermission('settings:write'), (req: Request, res: Response, next) => {
  try {
    const raw = typeof req.body?.description === 'string' ? req.body.description : null;
    const saved = setConfirmationDescription(raw, { id: req.admin!.username, role: req.admin!.role });
    res.json({ ok: true, data: { confirmationDescription: saved } });
  } catch (err) {
    next(err);
  }
});

adminRouter.post('/backups/run', requirePermission('backups:manage'), async (req: Request, res: Response) => {
  const result = await runDatabaseBackup('MANUAL', { id: req.admin!.username, role: req.admin!.role });
  res.status(result.ok ? 200 : 500).json({ ok: result.ok, data: result, error: result.errorMessage });
});

adminRouter.post('/system/memory-cleanup', requirePermission('backups:manage'), (req: Request, res: Response) => {
  const result = runAutomaticMemoryCleanup('MANUAL');
  recordAuditLog({
    actorId: req.admin!.username,
    actorRole: req.admin!.role,
    action: 'MANUAL_MEMORY_CLEANUP',
    targetType: 'SYSTEM',
    details: {
      evictedEntries: result.evicted.total,
      rssBeforeMb: result.before.rssMb,
      rssAfterMb: result.after.rssMb,
    },
  });
  res.json({ ok: true, data: result });
});

adminRouter.post('/admins', requirePermission('admins:manage'), (req: Request, res: Response, next) => {
  try {
    const created = createAdmin(
      {
        name: String(req.body.name || ''),
        role: req.body.role,
        platform: req.body.platform || undefined,
        platformUserId: typeof req.body.platformUserId === 'string' ? req.body.platformUserId : undefined,
      },
      { id: req.admin!.username, role: req.admin!.role }
    );
    res.status(201).json({ ok: true, data: created });
  } catch (err) {
    next(err);
  }
});

adminRouter.post('/admins/reset', requirePermission('admins:manage'), (req: Request, res: Response, next) => {
  try {
    const mode =
      req.body?.mode === 'RESET_TO_PRIMARY_OWNER'
        ? 'RESET_TO_PRIMARY_OWNER'
        : 'SYNC_OWNER_FROM_ENV';
    const admins = resetAdminsAndSyncOwner(mode, {
      id: req.admin!.username,
      role: req.admin!.role,
    });
    res.json({ ok: true, data: admins });
  } catch (err) {
    next(err);
  }
});

adminRouter.post('/admins/:id/identities', requirePermission('admins:manage'), (req: Request, res: Response, next) => {
  try {
    addAdminIdentity(
      Number(req.params.id),
      req.body.platform,
      String(req.body.platformUserId || ''),
      { id: req.admin!.username, role: req.admin!.role }
    );
    res.status(201).json({ ok: true });
  } catch (err) {
    next(err);
  }
});

adminRouter.delete(
  '/admins/:id/identities/:identityId',
  requirePermission('admins:manage'),
  (req: Request, res: Response, next) => {
    try {
      removeAdminIdentity(Number(req.params.id), Number(req.params.identityId), {
        id: req.admin!.username,
        role: req.admin!.role,
      });
      res.json({ ok: true });
    } catch (err) {
      next(err);
    }
  }
);

adminRouter.patch('/admins/:id/role', requirePermission('admins:manage'), (req: Request, res: Response, next) => {
  try {
    updateAdminRole(
      Number(req.params.id),
      req.body.role,
      req.body.status || 'ACTIVE',
      { id: req.admin!.username, role: req.admin!.role },
      typeof req.body.name === 'string' ? req.body.name : undefined
    );
    res.json({ ok: true });
  } catch (err) {
    next(err);
  }
});
