import crypto from 'node:crypto';
import { getDb, withTransaction } from '../database/connection';
import { config } from '../config/env';
import { logger } from '../logging/logger';
import {
  buildCategoryMarginRule,
  resolveEffectiveMargin,
  computeFinalPaymentAmount,
  computeBalancePaymentAmount,
  type MarginRule,
  type MarginType,
} from '../domain/pricing';
import {
  ACTIVE_CUSTOMER_TRANSACTION_STATUSES,
  canTransitionTransaction,
  shouldTriggerCooldown,
  type PaymentStatus,
  type SupplierStatus,
  type TransactionStatus,
} from '../domain/state-machine';
import { maskDestination } from '../domain/masking';
import {
  resolveOrCreateCustomer,
  findCustomerByPlatform,
  getCustomerDisplayMap,
  getCustomerRefundCreditTotal,
  resolveCustomerDisplayId,
  type CustomerPlatform,
} from './customer.service';
import { getGlobalMarginRule, getProductBySkuOrId } from './product.service';
import {
  validateAndClaimCouponInTx,
  previewCouponReadOnly,
  releaseCouponUsageForTransactionInTx,
} from './coupon.service';
import { isMaintenanceMode } from './settings.service';
import {
  emitFailedDigiflazzLogToGroups,
  emitTransactionLogToGroups,
  emitSuccessAdminLogToGroups,
  emitTestimonyToGroups,
  formatCustomerTransactionSuccessMessage,
  notifyCustomerForTransaction,
} from './notification.service';
import { processAutomaticRefund } from './refund.service';
import { processReferralCommissionForTransaction } from './referral.service';
import {
  calculateLoyaltyRedemptionPreviewInDb,
  debitLoyaltyPointsForOrderInTx,
  previewLoyaltyRedemption,
  processLoyaltyForSuccessfulTransaction,
  refundLoyaltyPointsForTransactionInTx,
  type LoyaltyRedemptionPreview,
} from './loyalty.service';
import { defaultPaymentGateway, type PaymentGatewayPort } from '../integrations/myzzstore.gateway';
import { digiflazzService, type DigiflazzService } from '../integrations/digiflazz.service';
import type { ParsedDigiflazzWebhook } from '../integrations/digiflazz.client';

export interface TransactionRow {
  id: number;
  transaction_id: string;
  idempotency_key: string | null;
  customer_id: number;
  platform: CustomerPlatform;
  product_id: number;
  product_sku_snapshot: string;
  product_name_snapshot: string;
  supplier_price_snapshot: number;
  margin_snapshot: number;
  coupon_code_snapshot: string | null;
  discount_snapshot: number;
  loyalty_points_used?: number;
  loyalty_discount_snapshot?: number;
  loyalty_points_earned?: number;
  payment_amount: number;
  payment_method: string;
  payment_status: PaymentStatus;
  supplier_status: SupplierStatus;
  transaction_status: TransactionStatus;
  gateway_reference: string | null;
  qris_payload_json: string | null;
  qr_message_ref_json: string | null;
  supplier_reference: string | null;
  supplier_sn: string | null;
  supplier_message: string | null;
  destination: string;
  created_at: string;
  updated_at: string;
  expired_at: string | null;
  paid_at: string | null;
  completed_at: string | null;
}

export type PaymentMethod = 'QRIS' | 'BALANCE';

export interface CreateOrderInput {
  platform: CustomerPlatform;
  platformUserId: string;
  platformUsername?: string | null;
  productSkuOrId: string | number;
  destination: string;
  couponCode?: string | null;
  idempotencyKey?: string | null;
  paymentMethod?: PaymentMethod;
  useLoyaltyPoints?: boolean;
}

export interface CreateOrderResult {
  ok: boolean;
  code?:
    | 'MAINTENANCE_ACTIVE'
    | 'COOLDOWN_ACTIVE'
    | 'ACTIVE_INVOICE_EXISTS'
    | 'PRODUCT_UNAVAILABLE'
    | 'COUPON_INVALID'
    | 'INSUFFICIENT_BALANCE'
    | 'GATEWAY_UNCONFIGURED'
    | 'GATEWAY_ERROR'
    | 'VALIDATION_ERROR';
  errorMessage?: string;
  cooldownRemainingSeconds?: number;
  customerBalance?: number;
  balanceAfter?: number;
  loyaltyPreview?: LoyaltyRedemptionPreview;
  transaction?: TransactionRow;
  activeInvoice?: TransactionRow;
  qris?: {
    qrString?: string;
    qrUrl?: string;
  };
}

function generateTransactionId(): string {
  const datePart = new Date().toISOString().slice(0, 10).replace(/-/g, '');
  const randPart = crypto.randomBytes(4).toString('hex').toUpperCase();
  return `TRX-${datePart}-${randPart}`;
}

export function resolveGatewayReference(tx: Pick<TransactionRow, 'gateway_reference' | 'qris_payload_json'>): string | null {
  const direct = tx.gateway_reference?.trim();
  if (direct) return direct;
  if (!tx.qris_payload_json) return null;
  try {
    const parsed = JSON.parse(tx.qris_payload_json) as Record<string, unknown>;
    const candidate = parsed.trxId ?? parsed.trx_id ?? parsed.gatewayReference ?? parsed.orderId ?? parsed.order_id;
    if (typeof candidate === 'string' && candidate.trim()) return candidate.trim();
    if (typeof candidate === 'number' && Number.isFinite(candidate)) return String(candidate);
  } catch {
    // ignore malformed json
  }
  return null;
}

export function persistGatewayReferenceIfMissing(transactionId: string, gatewayReference?: string | null): void {
  const ref = gatewayReference?.trim();
  if (!ref) return;
  const db = getDb();
  db.prepare(
    `UPDATE transactions
     SET gateway_reference = ?, updated_at = ?
     WHERE transaction_id = ?
       AND (gateway_reference IS NULL OR TRIM(gateway_reference) = '')`
  ).run(ref, new Date().toISOString(), transactionId);
}

export function setCustomerCooldown(customerId: number, reason: string, transactionId?: string): void {
  if (config.transaction.cooldownSeconds <= 0) return;
  const db = getDb();
  const now = new Date();
  const untilAt = new Date(now.getTime() + config.transaction.cooldownSeconds * 1000).toISOString();
  db.prepare(
    `INSERT INTO cooldowns (customer_id, until_at, reason, transaction_id, updated_at)
     VALUES (?, ?, ?, ?, ?)
     ON CONFLICT(customer_id) DO UPDATE SET until_at = excluded.until_at, reason = excluded.reason, transaction_id = excluded.transaction_id, updated_at = excluded.updated_at`
  ).run(customerId, untilAt, reason, transactionId ?? null, now.toISOString());
}

export function transitionTransactionStatus(
  transactionId: string,
  newStatus: TransactionStatus,
  source: string,
  description: string,
  updates?: {
    paymentStatus?: PaymentStatus;
    supplierStatus?: SupplierStatus;
    gatewayReference?: string | null;
    qrisPayloadJson?: string | null;
    supplierReference?: string | null;
    supplierSn?: string | null;
    supplierMessage?: string | null;
    paidAt?: string | null;
    completedAt?: string | null;
  }
): TransactionRow {
  return withTransaction((txDb) => {
    const tx = txDb
      .prepare('SELECT * FROM transactions WHERE transaction_id = ?')
      .get(transactionId) as TransactionRow | undefined;

    if (!tx) throw new Error(`Transaksi ${transactionId} tidak ditemukan`);
    if (!canTransitionTransaction(tx.transaction_status, newStatus)) {
      throw new Error(`Transisi status tidak valid: ${tx.transaction_status} -> ${newStatus}`);
    }

    const now = new Date().toISOString();
    txDb
      .prepare(
        `UPDATE transactions
         SET transaction_status = ?,
             payment_status = COALESCE(?, payment_status),
             supplier_status = COALESCE(?, supplier_status),
             gateway_reference = COALESCE(?, gateway_reference),
             qris_payload_json = COALESCE(?, qris_payload_json),
             supplier_reference = COALESCE(?, supplier_reference),
             supplier_sn = COALESCE(?, supplier_sn),
             supplier_message = COALESCE(?, supplier_message),
             paid_at = COALESCE(?, paid_at),
             completed_at = COALESCE(?, completed_at),
             updated_at = ?
         WHERE transaction_id = ?`
      )
      .run(
        newStatus,
        updates?.paymentStatus ?? null,
        updates?.supplierStatus ?? null,
        updates?.gatewayReference ?? null,
        updates?.qrisPayloadJson ?? null,
        updates?.supplierReference ?? null,
        updates?.supplierSn ?? null,
        updates?.supplierMessage ?? null,
        updates?.paidAt ?? null,
        updates?.completedAt ?? null,
        now,
        transactionId
      );

    txDb
      .prepare(
        `INSERT INTO transaction_status_history (transaction_id, old_status, new_status, source, description, created_at)
         VALUES (?, ?, ?, ?, ?, ?)`
      )
      .run(transactionId, tx.transaction_status, newStatus, source, description, now);

    if (newStatus === 'CANCELLED' || newStatus === 'EXPIRED' || newStatus === 'FAILED' || newStatus === 'REFUNDED') {
      refundLoyaltyPointsForTransactionInTx(txDb, {
        transactionId,
        reason: `Transaksi berstatus ${newStatus}`,
        actorId: source,
        actorSource: 'SYSTEM_LOYALTY_REFUND',
      });
      releaseCouponUsageForTransactionInTx(txDb, transactionId);
    }

    return txDb.prepare('SELECT * FROM transactions WHERE transaction_id = ?').get(transactionId) as TransactionRow;
  });
}

export async function createOrder(
  input: CreateOrderInput,
  gateway: PaymentGatewayPort = defaultPaymentGateway
): Promise<CreateOrderResult> {
  if (isMaintenanceMode()) {
    return {
      ok: false,
      code: 'MAINTENANCE_ACTIVE',
      errorMessage:
        'Sistem sedang dalam mode pemeliharaan (maintenance). Pembuatan pesanan baru sementara dihentikan; transaksi yang sedang berjalan tetap diproses.',
    };
  }

  const destination = input.destination.trim();
  if (!destination || destination.length < 4 || destination.length > 40) {
    return {
      ok: false,
      code: 'VALIDATION_ERROR',
      errorMessage: 'Nomor tujuan / ID pelanggan produk tidak valid',
    };
  }

  const paymentMethod: PaymentMethod = input.paymentMethod ?? 'QRIS';
  if (paymentMethod === 'QRIS' && !gateway.isConfigured()) {
    return {
      ok: false,
      code: 'GATEWAY_UNCONFIGURED',
      errorMessage: `Payment Gateway MyZZStore belum siap (${gateway.getMissingConfiguration().join(', ')})`,
    };
  }

  const { customer } = resolveOrCreateCustomer({
    platform: input.platform,
    platformUserId: input.platformUserId,
    platformUsername: input.platformUsername,
  });

  const db = getDb();

  // Check idempotency key first
  if (input.idempotencyKey) {
    const existingByIdem = db
      .prepare('SELECT * FROM transactions WHERE idempotency_key = ?')
      .get(input.idempotencyKey) as TransactionRow | undefined;
    if (existingByIdem) {
      const parsedQris = existingByIdem.qris_payload_json
        ? (JSON.parse(existingByIdem.qris_payload_json) as { qrString?: string; qrUrl?: string })
        : undefined;
      const currentBal = getCustomerRefundCreditTotal(customer.id);
      return {
        ok: true,
        transaction: existingByIdem,
        qris: parsedQris,
        customerBalance: currentBal,
        balanceAfter: currentBal,
      };
    }
  }

  // Validate product availability
  const product = getProductBySkuOrId(input.productSkuOrId);
  if (!product || product.status !== 'ACTIVE' || product.is_available !== 1) {
    return {
      ok: false,
      code: 'PRODUCT_UNAVAILABLE',
      errorMessage: 'Produk tidak ditemukan atau sedang nonaktif',
    };
  }

  let createdOutcome: { tx: TransactionRow; balanceBefore?: number; balanceAfter?: number };
  let earlyReject: CreateOrderResult | null = null;

  try {
    createdOutcome = withTransaction((txDb) => {
      // 1. Check active invoice (Anti-Double-Order)
      const activeList = Array.from(ACTIVE_CUSTOMER_TRANSACTION_STATUSES);
      const placeholders = activeList.map(() => '?').join(',');
      const activeTx = txDb
        .prepare(
          `SELECT * FROM transactions
           WHERE customer_id = ? AND transaction_status IN (${placeholders})
           ORDER BY id DESC LIMIT 1`
        )
        .get(customer.id, ...activeList) as TransactionRow | undefined;

      if (activeTx) {
        earlyReject = {
          ok: false,
          code: 'ACTIVE_INVOICE_EXISTS',
          errorMessage: `Anda masih memiliki transaksi aktif (${activeTx.transaction_id} - ${activeTx.transaction_status}). Selesaikan atau cek status terlebih dahulu.`,
          activeInvoice: activeTx,
        };
        throw new Error('__EARLY_REJECT__');
      }

      // 2. Check 30s cooldown
      const cooldown = txDb
        .prepare('SELECT until_at, reason FROM cooldowns WHERE customer_id = ?')
        .get(customer.id) as { until_at: string; reason: string } | undefined;

      if (cooldown) {
        const remainingMs = new Date(cooldown.until_at).getTime() - Date.now();
        if (remainingMs > 0) {
          const remainingSec = Math.ceil(remainingMs / 1000);
          earlyReject = {
            ok: false,
            code: 'COOLDOWN_ACTIVE',
            cooldownRemainingSeconds: remainingSec,
            errorMessage: `Harap tunggu ${remainingSec} detik sebelum membuat invoice baru.`,
          };
          throw new Error('__EARLY_REJECT__');
        }
      }

      // 3. Recompute official price + margin in backend
      const globalMargin = getGlobalMarginRule();
      let categoryMargin: MarginRule | null = null;
      if (product.category_id) {
        const cat = txDb
          .prepare('SELECT margin_type, margin_value, max_margin, margin_tiers_json FROM categories WHERE id = ?')
          .get(product.category_id) as
          | {
              margin_type: MarginType | null;
              margin_value: number | null;
              max_margin: number | null;
              margin_tiers_json: string | null;
            }
          | undefined;
        categoryMargin = buildCategoryMarginRule(cat);
      }
      const productMargin: MarginRule | null =
        product.margin_type && product.margin_value !== null
          ? { type: product.margin_type, value: product.margin_value, maxMargin: product.max_margin }
          : null;

      const marginCalc = resolveEffectiveMargin({
        supplierPrice: product.supplier_price,
        productMargin,
        categoryMargin,
        globalMargin,
      });

      const transactionId = generateTransactionId();

      // 4. Validate and claim coupon atomically if provided
      let couponCodeSnapshot: string | null = null;
      let discountAmount = 0;
      if (input.couponCode && input.couponCode.trim()) {
        try {
          const claimed = validateAndClaimCouponInTx(txDb, {
            code: input.couponCode.trim(),
            customerId: customer.id,
            transactionId,
            sellingPrice: marginCalc.sellingPrice,
            productId: product.id,
            categoryId: product.category_id,
          });
          couponCodeSnapshot = claimed.couponCode;
          discountAmount = claimed.discountAmount;
        } catch (couponErr) {
          earlyReject = {
            ok: false,
            code: 'COUPON_INVALID',
            errorMessage: couponErr instanceof Error ? couponErr.message : 'Kupon tidak valid',
          };
          throw new Error('__EARLY_REJECT__');
        }
      }

      const now = new Date();
      const nowIso = now.toISOString();

      const loyaltyPreview = calculateLoyaltyRedemptionPreviewInDb(txDb, {
        customerId: customer.id,
        sellingPrice: marginCalc.sellingPrice,
        supplierPrice: product.supplier_price,
        couponDiscount: discountAmount,
        paymentMethod,
        usePoints: input.useLoyaltyPoints,
        now,
      });
      const totalDiscountAmount = discountAmount + loyaltyPreview.discountAmount;

      if (paymentMethod === 'BALANCE') {
        const paymentAmount = computeBalancePaymentAmount(marginCalc.sellingPrice, totalDiscountAmount);

        const balRow = txDb
          .prepare(
            `SELECT COALESCE(SUM(
               CASE
                 WHEN entry_type IN ('REFUND_CREDIT', 'MANUAL_ADJUSTMENT_CREDIT', 'REFERRAL_COMMISSION_CREDIT') THEN amount
                 WHEN entry_type IN ('MANUAL_ADJUSTMENT_DEBIT', 'ORDER_PAYMENT_DEBIT') THEN -amount
                 ELSE 0
               END
             ), 0) as balance
             FROM refund_ledger
             WHERE customer_id = ?`
          )
          .get(customer.id) as { balance: number };
        const balanceBefore = Number(balRow?.balance ?? 0);

        if (balanceBefore < paymentAmount) {
          earlyReject = {
            ok: false,
            code: 'INSUFFICIENT_BALANCE',
            customerBalance: balanceBefore,
            errorMessage: `Saldo Anda tidak mencukupi (Saldo: Rp${balanceBefore.toLocaleString('id-ID')}, Total: Rp${paymentAmount.toLocaleString('id-ID')}).`,
          };
          throw new Error('__EARLY_REJECT__');
        }

        txDb
          .prepare(
            `INSERT INTO transactions (
              transaction_id, idempotency_key, customer_id, platform, product_id,
              product_sku_snapshot, product_name_snapshot, supplier_price_snapshot, margin_snapshot,
              coupon_code_snapshot, discount_snapshot, loyalty_points_used, loyalty_discount_snapshot,
              unique_code, payment_amount,
              payment_method, payment_status, supplier_status, transaction_status,
              destination, created_at, updated_at, expired_at, paid_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, 'BALANCE', 'PAID', 'NONE', 'PAID_PROCESSING', ?, ?, ?, NULL, ?)`
          )
          .run(
            transactionId,
            input.idempotencyKey ?? null,
            customer.id,
            input.platform,
            product.id,
            product.sku,
            product.name,
            product.supplier_price,
            marginCalc.marginAmount,
            couponCodeSnapshot,
            discountAmount,
            loyaltyPreview.pointsUsed,
            loyaltyPreview.discountAmount,
            paymentAmount,
            destination,
            nowIso,
            nowIso,
            nowIso
          );

        if (loyaltyPreview.pointsUsed > 0) {
          debitLoyaltyPointsForOrderInTx(txDb, {
            customerId: customer.id,
            transactionId,
            productName: product.name,
            sellingPrice: marginCalc.sellingPrice,
            supplierPrice: product.supplier_price,
            couponDiscount: discountAmount,
            paymentMethod,
            usePoints: input.useLoyaltyPoints,
            actorId: customer.customer_code,
            actorSource: `${input.platform}_LOYALTY_REDEEM`,
            now,
          });
        }

        if (paymentAmount > 0) {
          const ledgerId = `LDG-${crypto.randomBytes(6).toString('hex').toUpperCase()}`;
          txDb
            .prepare(
              `INSERT INTO refund_ledger (ledger_id, customer_id, transaction_id, entry_type, amount, description, actor_id, actor_source, created_at)
               VALUES (?, ?, ?, 'ORDER_PAYMENT_DEBIT', ?, ?, ?, ?, ?)`
            )
            .run(
              ledgerId,
              customer.id,
              transactionId,
              paymentAmount,
              `Pembayaran pesanan ${transactionId} (${product.name}) menggunakan saldo`,
              customer.customer_code,
              `${input.platform}_BALANCE_PAYMENT`,
              nowIso
            );
        }

        txDb
          .prepare(
            `INSERT INTO transaction_status_history (transaction_id, old_status, new_status, source, description, created_at)
             VALUES (?, NULL, 'PAID_PROCESSING', ?, 'Order dibuat dan langsung dibayar lunas menggunakan saldo internal', ?)`
          )
          .run(transactionId, input.platform, nowIso);

        txDb
          .prepare(
            `INSERT OR IGNORE INTO supplier_jobs (transaction_id, status, attempts, next_attempt_at, created_at, updated_at)
             VALUES (?, 'PENDING', 0, ?, ?, ?)`
          )
          .run(transactionId, nowIso, nowIso, nowIso);

        const txRow = txDb
          .prepare('SELECT * FROM transactions WHERE transaction_id = ?')
          .get(transactionId) as TransactionRow;

        return {
          tx: txRow,
          balanceBefore,
          balanceAfter: balanceBefore - paymentAmount,
        };
      }

      // 5. Compute exact final payment amount (selling price minus coupon & loyalty discount)
      const paymentAmount = computeFinalPaymentAmount(marginCalc.sellingPrice, totalDiscountAmount);

      const expiredAt = new Date(now.getTime() + config.transaction.invoiceExpiryMinutes * 60 * 1000).toISOString();

      txDb
        .prepare(
          `INSERT INTO transactions (
            transaction_id, idempotency_key, customer_id, platform, product_id,
            product_sku_snapshot, product_name_snapshot, supplier_price_snapshot, margin_snapshot,
            coupon_code_snapshot, discount_snapshot, loyalty_points_used, loyalty_discount_snapshot,
            unique_code, payment_amount,
            payment_method, payment_status, supplier_status, transaction_status,
            destination, created_at, updated_at, expired_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, 'QRIS', 'CREATED', 'NONE', 'CREATED', ?, ?, ?, ?)`
        )
        .run(
          transactionId,
          input.idempotencyKey ?? null,
          customer.id,
          input.platform,
          product.id,
          product.sku,
          product.name,
          product.supplier_price,
          marginCalc.marginAmount,
          couponCodeSnapshot,
          discountAmount,
          loyaltyPreview.pointsUsed,
          loyaltyPreview.discountAmount,
          paymentAmount,
          destination,
          nowIso,
          nowIso,
          expiredAt
        );

      if (loyaltyPreview.pointsUsed > 0) {
        debitLoyaltyPointsForOrderInTx(txDb, {
          customerId: customer.id,
          transactionId,
          productName: product.name,
          sellingPrice: marginCalc.sellingPrice,
          supplierPrice: product.supplier_price,
          couponDiscount: discountAmount,
          paymentMethod,
          usePoints: input.useLoyaltyPoints,
          actorId: customer.customer_code,
          actorSource: `${input.platform}_LOYALTY_REDEEM`,
          now,
        });
      }

      txDb
        .prepare(
          `INSERT INTO transaction_status_history (transaction_id, old_status, new_status, source, description, created_at)
           VALUES (?, NULL, 'CREATED', ?, 'Order dibuat dan menunggu pembuatan invoice QRIS', ?)`
        )
        .run(transactionId, input.platform, nowIso);

      const txRow = txDb
        .prepare('SELECT * FROM transactions WHERE transaction_id = ?')
        .get(transactionId) as TransactionRow;
      return { tx: txRow };
    }, db);
  } catch (err) {
    if (earlyReject) return earlyReject;
    const msg = err instanceof Error ? err.message : 'Gagal membuat transaksi';
    if (msg.includes('idx_one_active_tx_per_customer')) {
      return {
        ok: false,
        code: 'ACTIVE_INVOICE_EXISTS',
        errorMessage: 'Anda sudah memiliki invoice aktif yang sedang diproses.',
      };
    }
    throw err;
  }

  const createdTx = createdOutcome.tx;

  if (paymentMethod === 'BALANCE') {
    emitTransactionLogToGroups({
      eventKey: 'paid',
      transactionId: createdTx.transaction_id,
      customerDisplayId: resolveCustomerDisplayId(customer.id, createdTx.platform),
      productName: createdTx.product_name_snapshot,
      destination: createdTx.destination,
      platform: createdTx.platform,
      amount: createdTx.payment_amount,
      status: 'PAID_PROCESSING',
      note: 'Pembayaran lunas menggunakan saldo internal',
    });

    return {
      ok: true,
      transaction: createdTx,
      customerBalance: createdOutcome.balanceBefore,
      balanceAfter: createdOutcome.balanceAfter,
    };
  }

  // 6. Request official QRIS invoice from MyZZStore outside DB transaction lock
  const callbackUrl = `${config.appUrl}/api/webhooks/myzzstore`;
  const gwRes = await gateway.createPayment({
    transactionId: createdTx.transaction_id,
    amount: createdTx.payment_amount,
    productName: createdTx.product_name_snapshot,
    customerCode: customer.customer_code,
    expiredAt: createdTx.expired_at!,
    callbackUrl,
  });

  if (!gwRes.ok) {
    if (gwRes.mappedStatus === 'UNKNOWN' || gwRes.errorCode === 'GATEWAY_TIMEOUT') {
      const unknownTx = transitionTransactionStatus(
        createdTx.transaction_id,
        'UNKNOWN',
        'PAYMENT_GATEWAY',
        `Hasil pembuatan invoice belum pasti: ${gwRes.errorMessage}`,
        { paymentStatus: 'UNKNOWN' }
      );
      return {
        ok: false,
        code: 'GATEWAY_ERROR',
        errorMessage: 'Status pembuatan invoice belum pasti karena timeout gateway. Sistem akan melakukan rekonsiliasi otomatis.',
        transaction: unknownTx,
      };
    }

    const failedTx = transitionTransactionStatus(
      createdTx.transaction_id,
      'FAILED',
      'PAYMENT_GATEWAY',
      `Gagal membuat invoice gateway: ${gwRes.errorMessage}`,
      { paymentStatus: 'FAILED', completedAt: new Date().toISOString() }
    );
    if (shouldTriggerCooldown('FAILED')) {
      setCustomerCooldown(customer.id, 'INVOICE_CREATION_FAILED', createdTx.transaction_id);
    }
    return {
      ok: false,
      code: gwRes.errorCode === 'INTEGRATION_NOT_CONFIGURED' ? 'GATEWAY_UNCONFIGURED' : 'GATEWAY_ERROR',
      errorMessage: gwRes.errorMessage || 'Gagal membuat invoice QRIS pada gateway',
      transaction: failedTx,
    };
  }

  const gatewayRef = gwRes.gatewayReference?.trim() || null;
  const qrisPayload = {
    trxId: gatewayRef,
    qrString: gwRes.qrString,
    qrUrl: gwRes.qrUrl,
  };

  const pendingTx = transitionTransactionStatus(
    createdTx.transaction_id,
    'PENDING_PAYMENT',
    'PAYMENT_GATEWAY',
    'Invoice QRIS MyZZStore berhasil dibuat',
    {
      paymentStatus: 'PENDING',
      gatewayReference: gatewayRef,
      qrisPayloadJson: JSON.stringify(qrisPayload),
    }
  );

  emitTransactionLogToGroups({
    eventKey: 'created',
    transactionId: pendingTx.transaction_id,
    customerDisplayId: resolveCustomerDisplayId(customer.id, pendingTx.platform),
    productName: pendingTx.product_name_snapshot,
    destination: pendingTx.destination,
    platform: pendingTx.platform,
    amount: pendingTx.payment_amount,
    status: pendingTx.transaction_status,
    note: `Invoice QRIS dibuat (Ref: ${pendingTx.gateway_reference || '-'})`,
  });

  return {
    ok: true,
    transaction: pendingTx,
    qris: {
      qrString: gwRes.qrString,
      qrUrl: gwRes.qrUrl,
    },
  };
}

export function saveQrMessageReference(transactionId: string, ref: { platform: 'WHATSAPP' | 'TELEGRAM'; chatId: string; messageId: string | number | Record<string, unknown> }): void {
  const db = getDb();
  const tx = db.prepare('SELECT qr_message_ref_json FROM transactions WHERE transaction_id = ?').get(transactionId) as
    | { qr_message_ref_json: string | null }
    | undefined;
  const list = tx?.qr_message_ref_json ? (JSON.parse(tx.qr_message_ref_json) as unknown[]) : [];
  list.push(ref);
  db.prepare('UPDATE transactions SET qr_message_ref_json = ?, updated_at = ? WHERE transaction_id = ?').run(
    JSON.stringify(list),
    new Date().toISOString(),
    transactionId
  );
}

export function handleVerifiedPaymentPaid(
  transactionId: string,
  source: string,
  paidAt?: string,
  gatewayReference?: string
): { alreadyProcessed: boolean; transaction: TransactionRow } {
  const result = withTransaction((txDb) => {
    const tx = txDb
      .prepare('SELECT * FROM transactions WHERE transaction_id = ?')
      .get(transactionId) as TransactionRow | undefined;

    if (!tx) {
      throw new Error(`Transaksi ${transactionId} tidak ditemukan`);
    }

    if (
      tx.payment_status === 'PAID' ||
      ['PAID', 'PAID_PROCESSING', 'SUPPLIER_PENDING', 'SUPPLIER_PROCESSING', 'SUCCESS', 'REFUNDED'].includes(
        tx.transaction_status
      )
    ) {
      // Ensure supplier job exists idempotently if somehow missing
      const now = new Date().toISOString();
      txDb
        .prepare(
          `INSERT OR IGNORE INTO supplier_jobs (transaction_id, status, attempts, next_attempt_at, created_at, updated_at)
           VALUES (?, 'PENDING', 0, ?, ?, ?)`
        )
        .run(transactionId, now, now, now);
      return { alreadyProcessed: true, transaction: tx };
    }

    const now = new Date().toISOString();
    const effectivePaidAt = paidAt || now;

    txDb
      .prepare(
        `UPDATE transactions
         SET payment_status = 'PAID',
             transaction_status = 'PAID_PROCESSING',
             gateway_reference = COALESCE(NULLIF(TRIM(?), ''), gateway_reference),
             paid_at = ?,
             updated_at = ?
         WHERE transaction_id = ?`
      )
      .run(gatewayReference ?? null, effectivePaidAt, now, transactionId);

    txDb
      .prepare(
        `INSERT INTO transaction_status_history (transaction_id, old_status, new_status, source, description, created_at)
         VALUES (?, ?, 'PAID_PROCESSING', ?, 'Pembayaran terverifikasi lunas; pekerjaan supplier dijadwalkan', ?)`
      )
      .run(transactionId, tx.transaction_status, source, now);

    // Single idempotent supplier job per transaction_id
    txDb
      .prepare(
        `INSERT OR IGNORE INTO supplier_jobs (transaction_id, status, attempts, next_attempt_at, created_at, updated_at)
         VALUES (?, 'PENDING', 0, ?, ?, ?)`
      )
      .run(transactionId, now, now, now);

    const updated = txDb
      .prepare('SELECT * FROM transactions WHERE transaction_id = ?')
      .get(transactionId) as TransactionRow;

    return { alreadyProcessed: false, transaction: updated };
  });

  if (!result.alreadyProcessed) {
    const db = getDb();
    const cus = db
      .prepare('SELECT customer_code FROM customers WHERE id = ?')
      .get(result.transaction.customer_id) as { customer_code: string };

    notifyCustomerForTransaction({
      transactionId,
      customerId: result.transaction.customer_id,
      eventKey: 'paid',
      messageType: 'PAYMENT_VERIFIED',
      text:
        `💳 PEMBAYARAN TERVERIFIKASI\n` +
        `ID Order : ${transactionId}\n` +
        `Produk   : ${result.transaction.product_name_snapshot}\n` +
        `Tujuan   : ${result.transaction.destination}\n` +
        `Total    : Rp ${result.transaction.payment_amount.toLocaleString('id-ID')}\n\n` +
        `Pesanan sedang diproses secara otomatis.`,
    });

    emitTransactionLogToGroups({
      eventKey: 'paid',
      transactionId,
      customerDisplayId: resolveCustomerDisplayId(result.transaction.customer_id, result.transaction.platform),
      productName: result.transaction.product_name_snapshot,
      destination: result.transaction.destination,
      platform: result.transaction.platform,
      amount: result.transaction.payment_amount,
      status: 'PAID_PROCESSING',
      note: `Pembayaran terverifikasi via ${source}`,
    });

    if (config.nodeEnv !== 'test' && digiflazzService.isConfigured()) {
      setImmediate(() => {
        void processSingleSupplierJob(transactionId, 'payment-instant', digiflazzService).catch((err) => {
          logger.warn('Instant supplier dispatch after payment verification failed; scheduler will retry', {
            service: 'transaction',
            transactionId,
            details: { error: err instanceof Error ? err.message : 'unknown' },
          });
        });
      });
    }
  }

  return result;
}

export function computeNextRetryRefId(transactionId: string, currentSupplierRef?: string | null): string {
  const current = (currentSupplierRef || '').trim();
  const match = /-R(\d+)$/.exec(current);
  const nextSeq = match ? Number(match[1]) + 1 : 1;
  return `${transactionId}-R${nextSeq}`;
}

export const SUPPLIER_RETRY_WINDOW_MS = 60 * 60 * 1000;

export interface SupplierRetryEligibility {
  found: boolean;
  eligible: boolean;
  reason: string;
  nextRefId?: string;
  digiflazzConfigured: boolean;
  hadAutoRefund?: boolean;
  refundAmount?: number;
  retryDeadlineAt?: string;
}

function getActiveAutoRefundState(
  txDb: ReturnType<typeof getDb>,
  transactionId: string,
  customerId: number
): { hasRefund: boolean; amount: number } {
  const existingRefund = txDb
    .prepare('SELECT amount FROM refunds WHERE transaction_id = ? LIMIT 1')
    .get(transactionId) as { amount: number } | undefined;

  const ledgerRow = txDb
    .prepare(
      `SELECT COALESCE(SUM(
         CASE
           WHEN entry_type = 'REFUND_CREDIT' THEN amount
           WHEN entry_type = 'MANUAL_ADJUSTMENT_DEBIT' THEN -amount
           ELSE 0
         END
       ), 0) as net_refund
       FROM refund_ledger
       WHERE transaction_id = ? AND customer_id = ?`
    )
    .get(transactionId, customerId) as { net_refund: number } | undefined;

  const netRefund = Math.max(0, Number(ledgerRow?.net_refund ?? 0));
  if (existingRefund) {
    return { hasRefund: true, amount: Number(existingRefund.amount ?? netRefund) };
  }
  return { hasRefund: netRefund > 0, amount: netRefund };
}

function resolveFirstSupplierFailureAt(
  txDb: ReturnType<typeof getDb>,
  tx: Pick<TransactionRow, 'transaction_id' | 'completed_at' | 'updated_at' | 'created_at'>
): string {
  const firstFailHistory = txDb
    .prepare(
      `SELECT created_at
       FROM transaction_status_history
       WHERE transaction_id = ? AND new_status = 'FAILED'
       ORDER BY id ASC
       LIMIT 1`
    )
    .get(tx.transaction_id) as { created_at: string } | undefined;

  return firstFailHistory?.created_at || tx.completed_at || tx.updated_at || tx.created_at;
}

export class SupplierRetryError extends Error {
  statusCode: number;
  constructor(message: string, statusCode = 400) {
    super(message);
    this.name = 'SupplierRetryError';
    this.statusCode = statusCode;
  }
}

function reversePriorRefundLedgerIfPresent(
  txDb: ReturnType<typeof getDb>,
  tx: Pick<TransactionRow, 'transaction_id' | 'customer_id'>,
  actorId: string,
  actorSource: string,
  retryRefId: string
): { reversed: boolean; amount: number } {
  const row = txDb
    .prepare(
      `SELECT COALESCE(SUM(
         CASE
           WHEN entry_type = 'REFUND_CREDIT' THEN amount
           WHEN entry_type = 'MANUAL_ADJUSTMENT_DEBIT' THEN -amount
           ELSE 0
         END
       ), 0) as net_refund
       FROM refund_ledger
       WHERE transaction_id = ? AND customer_id = ?`
    )
    .get(tx.transaction_id, tx.customer_id) as { net_refund: number } | undefined;

  const netRefund = Math.max(0, Number(row?.net_refund ?? 0));
  if (netRefund <= 0) {
    return { reversed: false, amount: 0 };
  }

  const now = new Date().toISOString();
  const ledgerId = `LDG-${crypto.randomBytes(6).toString('hex').toUpperCase()}`;
  txDb
    .prepare(
      `INSERT INTO refund_ledger (ledger_id, customer_id, transaction_id, entry_type, amount, description, actor_id, actor_source, created_at)
       VALUES (?, ?, ?, 'MANUAL_ADJUSTMENT_DEBIT', ?, ?, ?, ?, ?)`
    )
    .run(
      ledgerId,
      tx.customer_id,
      tx.transaction_id,
      netRefund,
      `Reversal otomatis kredit refund karena tembak ulang Digiflazz SUKSES (ref: ${retryRefId})`,
      actorId,
      actorSource,
      now
    );

  return { reversed: true, amount: netRefund };
}

export function emitSupplierSuccessEffects(
  tx: TransactionRow,
  cusCustomerCode: string,
  resp: { sn?: string | null; refId?: string | null },
  finishNow: string
): void {
  const db = getDb();

  try {
    processReferralCommissionForTransaction(tx.transaction_id);
  } catch (err) {
    logger.warn('Referral commission processing skipped due to error', {
      service: 'referral',
      transactionId: tx.transaction_id,
      details: { error: err instanceof Error ? err.message : 'unknown' },
    });
  }

  try {
    processLoyaltyForSuccessfulTransaction(tx.transaction_id, new Date(finishNow));
  } catch (err) {
    logger.warn('Loyalty processing skipped due to error', {
      service: 'loyalty',
      transactionId: tx.transaction_id,
      details: { error: err instanceof Error ? err.message : 'unknown' },
    });
  }

  notifyCustomerForTransaction({
    transactionId: tx.transaction_id,
    customerId: tx.customer_id,
    eventKey: 'success',
    messageType: 'TRANSACTION_SUCCESS',
    text: formatCustomerTransactionSuccessMessage({
      transactionId: tx.transaction_id,
      productName: tx.product_name_snapshot,
      destination: tx.destination,
      paymentAmount: tx.payment_amount,
      sn: resp.sn ?? null,
      completedAt: finishNow,
    }),
  });

  const productMeta = db
    .prepare(
      `SELECT p.brand, c.name as category_name
       FROM products p
       LEFT JOIN categories c ON c.id = p.category_id
       WHERE p.id = ?`
    )
    .get(tx.product_id) as { brand: string | null; category_name: string | null } | undefined;

  const identity =
    (db
      .prepare(
        `SELECT platform_user_id, platform_username
         FROM customer_identities
         WHERE customer_id = ? AND platform = ?
         LIMIT 1`
      )
      .get(tx.customer_id, tx.platform) as
      | { platform_user_id: string; platform_username: string | null }
      | undefined) ||
    (db
      .prepare(
        `SELECT platform_user_id, platform_username
         FROM customer_identities
         WHERE customer_id = ?
         ORDER BY id ASC
         LIMIT 1`
      )
      .get(tx.customer_id) as
      | { platform_user_id: string; platform_username: string | null }
      | undefined);

  const customerDisplayId = resolveCustomerDisplayId(tx.customer_id, tx.platform);

  emitTransactionLogToGroups({
    eventKey: 'success',
    transactionId: tx.transaction_id,
    customerDisplayId,
    productName: tx.product_name_snapshot,
    destination: tx.destination,
    platform: tx.platform,
    amount: tx.payment_amount,
    status: 'SUCCESS',
    sn: resp.sn ?? null,
    note: 'Sukses diproses Digiflazz',
  });

  const successPayload = {
    transactionId: tx.transaction_id,
    platform: tx.platform,
    customerCode: cusCustomerCode,
    customerDisplayId,
    platformUserId: identity?.platform_user_id ?? null,
    platformUsername: identity?.platform_username ?? null,
    categoryName: productMeta?.category_name ?? null,
    brand: productMeta?.brand ?? null,
    productSku: tx.product_sku_snapshot,
    productName: tx.product_name_snapshot,
    destination: tx.destination,
    sn: resp.sn ?? null,
    supplierPrice: tx.supplier_price_snapshot,
    margin: tx.margin_snapshot,
    discount: tx.discount_snapshot,
    paymentAmount: tx.payment_amount,
    supplierReference: resp.refId ?? tx.supplier_reference ?? null,
    gatewayReference: tx.gateway_reference ?? null,
    completedAt: finishNow,
  };

  emitSuccessAdminLogToGroups(successPayload);
  emitTestimonyToGroups(successPayload);
}

export function checkSupplierRetryEligibility(
  transactionId: string,
  supplier: DigiflazzService = digiflazzService
): SupplierRetryEligibility {
  const db = getDb();
  const digiflazzConfigured = supplier.isConfigured();

  const tx = db
    .prepare('SELECT * FROM transactions WHERE transaction_id = ?')
    .get(transactionId) as TransactionRow | undefined;

  if (!tx) {
    return {
      found: false,
      eligible: false,
      reason: 'Transaksi tidak ditemukan',
      digiflazzConfigured,
    };
  }

  if (tx.payment_status !== 'PAID') {
    return {
      found: true,
      eligible: false,
      reason: 'Pembayaran belum LUNAS (tidak boleh menembak supplier)',
      digiflazzConfigured,
    };
  }

  if (tx.supplier_status === 'SUCCESS' || tx.transaction_status === 'SUCCESS') {
    return {
      found: true,
      eligible: false,
      reason: 'Transaksi supplier sudah SUKSES',
      digiflazzConfigured,
    };
  }

  if (
    tx.supplier_status === 'PENDING' ||
    tx.supplier_status === 'PROCESSING' ||
    tx.supplier_status === 'UNKNOWN' ||
    tx.transaction_status === 'SUPPLIER_PENDING' ||
    tx.transaction_status === 'SUPPLIER_PROCESSING' ||
    tx.transaction_status === 'UNKNOWN'
  ) {
    return {
      found: true,
      eligible: false,
      reason: 'Status Digiflazz belum gagal definitif (masih PENDING/UNKNOWN — gunakan Inquiry & Rekonsiliasi)',
      digiflazzConfigured,
    };
  }

  const refundState = getActiveAutoRefundState(db, transactionId, tx.customer_id);
  if (tx.transaction_status === 'REFUNDED' || refundState.hasRefund) {
    return {
      found: true,
      eligible: false,
      reason: 'Saldo sudah di-refund otomatis, sehingga transaksi tidak dapat ditembak ulang',
      digiflazzConfigured,
      hadAutoRefund: true,
      refundAmount: refundState.amount || tx.payment_amount,
    };
  }

  if (tx.supplier_status !== 'FAILED' || tx.transaction_status !== 'FAILED') {
    return {
      found: true,
      eligible: false,
      reason: `Tembak ulang hanya diizinkan jika Digiflazz benar-benar FAILED (saat ini: supplier=${tx.supplier_status}, status=${tx.transaction_status})`,
      digiflazzConfigured,
    };
  }

  const failedAtIso = resolveFirstSupplierFailureAt(db, tx);
  const failedAtMs = Date.parse(failedAtIso);
  const deadlineMs = failedAtMs + SUPPLIER_RETRY_WINDOW_MS;
  const retryDeadlineAt = Number.isFinite(deadlineMs) ? new Date(deadlineMs).toISOString() : undefined;

  if (!Number.isFinite(failedAtMs) || Date.now() > deadlineMs) {
    return {
      found: true,
      eligible: false,
      reason: 'Batas waktu tembak ulang (maksimal 1 jam setelah transaksi gagal) telah lewat',
      digiflazzConfigured,
      retryDeadlineAt,
    };
  }

  const job = db
    .prepare('SELECT status, locked_by, locked_at FROM supplier_jobs WHERE transaction_id = ?')
    .get(transactionId) as { status: string; locked_by: string | null; locked_at: string | null } | undefined;

  if (job) {
    if (['PENDING', 'PROCESSING', 'UNKNOWN', 'COMPLETED'].includes(job.status)) {
      return {
        found: true,
        eligible: false,
        reason: `Job supplier masih berstatus ${job.status}`,
        digiflazzConfigured,
        retryDeadlineAt,
      };
    }
    const staleCutoff = new Date(Date.now() - 120_000).toISOString();
    if (job.locked_by && job.locked_at && job.locked_at >= staleCutoff) {
      return {
        found: true,
        eligible: false,
        reason: 'Transaksi sedang diproses oleh worker/admin lain',
        digiflazzConfigured,
        retryDeadlineAt,
      };
    }
  }

  const nextRefId = computeNextRetryRefId(tx.transaction_id, tx.supplier_reference);

  return {
    found: true,
    eligible: true,
    reason: `Digiflazz gagal definitif dan saldo belum di-refund. Siap ditembak ulang dengan ref_id baru ${nextRefId} (batas waktu hingga ${new Date(deadlineMs).toLocaleTimeString('id-ID')}).`,
    nextRefId,
    digiflazzConfigured,
    hadAutoRefund: false,
    retryDeadlineAt,
  };
}

export async function processSingleSupplierJob(
  transactionId: string,
  workerId: string,
  supplier: DigiflazzService = digiflazzService
): Promise<{ handled: boolean; status?: string }> {
  const db = getDb();
  const now = new Date();
  const nowIso = now.toISOString();
  const staleCutoff = new Date(now.getTime() - 120_000).toISOString();

  // Atomically claim job so two workers cannot send duplicate Digiflazz orders
  const claimed = withTransaction((txDb) => {
    const claimRes = txDb
      .prepare(
        `UPDATE supplier_jobs
         SET locked_by = ?, locked_at = ?, updated_at = ?
         WHERE transaction_id = ?
           AND status IN ('PENDING', 'UNKNOWN')
           AND next_attempt_at <= ?
           AND (locked_at IS NULL OR locked_at < ?)`
      )
      .run(workerId, nowIso, nowIso, transactionId, nowIso, staleCutoff);

    if (claimRes.changes === 0) return null;

    const job = txDb
      .prepare('SELECT * FROM supplier_jobs WHERE transaction_id = ?')
      .get(transactionId) as {
      id: number;
      transaction_id: string;
      status: string;
      attempts: number;
    };

    const tx = txDb
      .prepare('SELECT * FROM transactions WHERE transaction_id = ?')
      .get(transactionId) as TransactionRow;

    return { job, tx };
  }, db);

  if (!claimed) {
    return { handled: false };
  }

  const { job, tx } = claimed;

  // Guard: never purchase if payment is not verified PAID
  if (tx.payment_status !== 'PAID') {
    db.prepare('UPDATE supplier_jobs SET locked_by = NULL, locked_at = NULL WHERE id = ?').run(job.id);
    return { handled: false };
  }

  // Guard: always poll/inquire using active supplier_reference (e.g. ...-R1 after manual retry)
  const activeRefId = tx.supplier_reference?.trim() || tx.transaction_id;
  const isFirstAttempt = job.attempts === 0 && !tx.supplier_reference;
  const resp = isFirstAttempt
    ? await supplier.purchase({
        sku: tx.product_sku_snapshot,
        destination: tx.destination,
        refId: activeRefId,
      })
    : await supplier.inquire({
        sku: tx.product_sku_snapshot,
        destination: tx.destination,
        refId: activeRefId,
      });

  const nextAttempts = job.attempts + 1;
  const finishNow = new Date().toISOString();

  // Guard against race if a Digiflazz webhook or manual retry already finalized or advanced this transaction
  const currentTxState = db
    .prepare('SELECT transaction_status, supplier_reference FROM transactions WHERE transaction_id = ?')
    .get(tx.transaction_id) as { transaction_status: TransactionStatus; supplier_reference: string | null } | undefined;

  if (
    !currentTxState ||
    ['SUCCESS', 'FAILED', 'REFUNDED', 'CANCELLED', 'EXPIRED'].includes(currentTxState.transaction_status) ||
    (currentTxState.supplier_reference &&
      currentTxState.supplier_reference.trim() !== '' &&
      currentTxState.supplier_reference.trim() !== activeRefId)
  ) {
    db.prepare('UPDATE supplier_jobs SET locked_by = NULL, locked_at = NULL, updated_at = ? WHERE id = ?').run(
      finishNow,
      job.id
    );
    return { handled: false };
  }

  const cus = db.prepare('SELECT customer_code FROM customers WHERE id = ?').get(tx.customer_id) as {
    customer_code: string;
  };

  if (resp.mappedStatus === 'SUCCESS') {
    withTransaction((txDb) => {
      txDb
        .prepare(
          `UPDATE supplier_jobs
           SET status = 'COMPLETED', attempts = ?, last_attempt_at = ?, locked_by = NULL, locked_at = NULL, updated_at = ?
           WHERE id = ?`
        )
        .run(nextAttempts, finishNow, finishNow, job.id);

      reversePriorRefundLedgerIfPresent(
        txDb,
        tx,
        'DIGIFLAZZ',
        'SUPPLIER_POLL_AFTER_RETRY',
        resp.refId || activeRefId
      );
    }, db);

    transitionTransactionStatus(
      tx.transaction_id,
      'SUCCESS',
      'DIGIFLAZZ',
      `Transaksi supplier sukses${resp.sn ? ` (SN: ${resp.sn})` : ''}`,
      {
        supplierStatus: 'SUCCESS',
        supplierReference: resp.refId || activeRefId,
        supplierSn: resp.sn ?? null,
        supplierMessage: resp.message ?? 'Sukses',
        completedAt: finishNow,
      }
    );

    emitSupplierSuccessEffects(
      tx,
      cus.customer_code,
      { sn: resp.sn ?? null, refId: resp.refId || activeRefId },
      finishNow
    );

    return { handled: true, status: 'SUCCESS' };
  }

  if (resp.mappedStatus === 'FAILED') {
    // Definitive supplier failure ONLY -> update to FAILED & trigger idempotent internal refund
    withTransaction((txDb) => {
      txDb
        .prepare(
          `UPDATE supplier_jobs
           SET status = 'FAILED_DEFINITIVE', attempts = ?, last_attempt_at = ?, last_error = ?, locked_by = NULL, locked_at = NULL, updated_at = ?
           WHERE id = ?`
        )
        .run(nextAttempts, finishNow, resp.message || 'Gagal definitif', finishNow, job.id);
    }, db);

    transitionTransactionStatus(
      tx.transaction_id,
      'FAILED',
      'DIGIFLAZZ',
      `Supplier gagal definitif: ${resp.message || resp.rc || 'Gagal'}`,
      {
        supplierStatus: 'FAILED',
        supplierReference: resp.refId || activeRefId,
        supplierMessage: resp.message ?? 'Gagal definitif',
        completedAt: finishNow,
      }
    );

    const existingRefund = db
      .prepare('SELECT id FROM refunds WHERE transaction_id = ?')
      .get(tx.transaction_id) as { id: number } | undefined;

    let refundStatusText = 'Belum direfund';
    if (existingRefund) {
      // Transaction had already been auto-refunded previously (e.g. before a manual retry that became PENDING then FAILED)
      transitionTransactionStatus(
        tx.transaction_id,
        'REFUNDED',
        'DIGIFLAZZ',
        'Transaksi kembali gagal setelah tembak ulang; kredit refund internal sebelumnya tetap berlaku',
        { completedAt: finishNow }
      );
      refundStatusText = 'Sudah direfund sebelumnya (kredit saldo tetap berlaku)';
    } else {
      const refRes = processAutomaticRefund(
        tx.transaction_id,
        'DIGIFLAZZ_DEFINITIVE_FAILURE',
        resp.message || 'Transaksi gagal definitif di supplier'
      );
      refundStatusText = refRes.ok
        ? `Auto-refund Rp${(refRes.amount ?? tx.payment_amount).toLocaleString('id-ID')} dicatat ke saldo user`
        : 'Belum direfund (perlu cek manual)';
    }

    emitFailedDigiflazzLogToGroups({
      eventKey: `poll-${resp.refId || activeRefId}`,
      transactionId: tx.transaction_id,
      customerDisplayId: resolveCustomerDisplayId(tx.customer_id, tx.platform),
      platform: tx.platform,
      productSku: tx.product_sku_snapshot,
      productName: tx.product_name_snapshot,
      destination: tx.destination,
      paymentAmount: tx.payment_amount,
      supplierReference: resp.refId || activeRefId,
      supplierMessage: resp.message || 'Transaksi gagal definitif di Digiflazz',
      refundStatusText,
      failedAt: finishNow,
    });

    return { handled: true, status: 'FAILED' };
  }

  if (resp.mappedStatus === 'PENDING') {
    // PENDING is NOT FAILED! Keep monitoring via inquiry backoff; NEVER refund!
    const backoffSeconds = Math.min(300, config.scheduler.supplierPollIntervalSeconds * Math.min(6, nextAttempts));
    const nextAttemptAt = new Date(Date.now() + backoffSeconds * 1000).toISOString();

    withTransaction((txDb) => {
      txDb
        .prepare(
          `UPDATE supplier_jobs
           SET status = 'PENDING', attempts = ?, last_attempt_at = ?, next_attempt_at = ?, locked_by = NULL, locked_at = NULL, updated_at = ?
           WHERE id = ?`
        )
        .run(nextAttempts, finishNow, nextAttemptAt, finishNow, job.id);
    }, db);

    if (tx.transaction_status !== 'SUPPLIER_PENDING') {
      transitionTransactionStatus(
        tx.transaction_id,
        'SUPPLIER_PENDING',
        'DIGIFLAZZ',
        `Pesanan masih PENDING di supplier (${resp.message || 'Menunggu hasil'})`,
        {
          supplierStatus: 'PENDING',
          supplierReference: resp.refId || activeRefId,
          supplierMessage: resp.message ?? 'Pending',
        }
      );

      emitTransactionLogToGroups({
        eventKey: 'supplier-pending',
        transactionId: tx.transaction_id,
        customerDisplayId: resolveCustomerDisplayId(tx.customer_id, tx.platform),
        productName: tx.product_name_snapshot,
        destination: tx.destination,
        platform: tx.platform,
        amount: tx.payment_amount,
        status: 'SUPPLIER_PENDING',
        note: 'Menunggu hasil supplier (inquiry terjadwal)',
      });
    } else {
      db.prepare(
        `UPDATE transactions
         SET supplier_message = ?, supplier_reference = COALESCE(NULLIF(TRIM(?), ''), supplier_reference), updated_at = ?
         WHERE transaction_id = ?`
      ).run(
        (resp.message || 'Pending').slice(0, 250),
        resp.refId || activeRefId || '',
        finishNow,
        tx.transaction_id
      );
    }

    return { handled: true, status: 'PENDING' };
  }

  // UNKNOWN (timeout, ambiguous response, unconfigured) -> mark UNKNOWN, schedule inquiry; NEVER refund or re-buy!
  const backoffSeconds = Math.min(300, 30 * Math.min(8, nextAttempts));
  const nextAttemptAt = new Date(Date.now() + backoffSeconds * 1000).toISOString();

  withTransaction((txDb) => {
    txDb
      .prepare(
        `UPDATE supplier_jobs
         SET status = 'UNKNOWN', attempts = ?, last_attempt_at = ?, next_attempt_at = ?, last_error = ?, locked_by = NULL, locked_at = NULL, updated_at = ?
         WHERE id = ?`
      )
      .run(
        nextAttempts,
        finishNow,
        nextAttemptAt,
        resp.errorMessage || 'Status supplier belum diketahui',
        finishNow,
        job.id
      );
  }, db);

  if (tx.transaction_status !== 'UNKNOWN') {
    transitionTransactionStatus(
      tx.transaction_id,
      'UNKNOWN',
      'DIGIFLAZZ',
      `Status supplier UNKNOWN (${resp.errorMessage || 'Perlu inquiry lanjutan'})`,
      {
        supplierStatus: 'UNKNOWN',
        supplierReference: resp.refId || activeRefId,
        supplierMessage: resp.errorMessage ?? 'Status belum pasti',
      }
    );
  } else if (resp.errorMessage || resp.message) {
    db.prepare(
      `UPDATE transactions
       SET supplier_message = ?, supplier_reference = COALESCE(?, supplier_reference), updated_at = ?
       WHERE transaction_id = ?`
    ).run(
      (resp.errorMessage || resp.message || 'Status belum pasti').slice(0, 250),
      resp.refId || activeRefId || null,
      finishNow,
      tx.transaction_id
    );
  }

  logger.warn('Supplier job marked UNKNOWN for safe inquiry reconciliation', {
    service: 'transaction',
    transactionId: tx.transaction_id,
    details: { attempts: nextAttempts },
  });

  return { handled: true, status: 'UNKNOWN' };
}

export async function retryFailedSupplierTransaction(
  transactionId: string,
  actor: { id: string; role: string },
  supplier: DigiflazzService = digiflazzService
): Promise<{
  transaction: TransactionRow;
  retryRefId: string;
  mappedStatus: 'SUCCESS' | 'FAILED' | 'PENDING' | 'UNKNOWN';
  supplierMessage: string;
  refundReversedAmount: number;
}> {
  if (!supplier.isConfigured()) {
    throw new SupplierRetryError(
      'Integrasi Digiflazz belum dikonfigurasi (DIGIFLAZZ_USERNAME / DIGIFLAZZ_API_KEY belum diisi)',
      503
    );
  }

  const db = getDb();
  const lockOwner = `manual-retry:${actor.id}:${crypto.randomBytes(3).toString('hex')}`;
  const nowIso = new Date().toISOString();
  const staleCutoff = new Date(Date.now() - 120_000).toISOString();

  // Atomically verify eligibility AND acquire supplier job lock so concurrent double-clicks cannot double-shoot
  const locked = withTransaction((txDb) => {
    const tx = txDb
      .prepare('SELECT * FROM transactions WHERE transaction_id = ?')
      .get(transactionId) as TransactionRow | undefined;

    if (!tx) {
      throw new SupplierRetryError('Transaksi tidak ditemukan', 404);
    }

    if (tx.payment_status !== 'PAID') {
      throw new SupplierRetryError('Tembak ulang dilarang: pembayaran transaksi belum LUNAS', 400);
    }

    const refundState = getActiveAutoRefundState(txDb, transactionId, tx.customer_id);
    if (tx.transaction_status === 'REFUNDED' || refundState.hasRefund) {
      throw new SupplierRetryError(
        'Tembak ulang dilarang: saldo transaksi sudah di-refund otomatis',
        400
      );
    }

    if (tx.supplier_status !== 'FAILED' || tx.transaction_status !== 'FAILED') {
      throw new SupplierRetryError(
        `Tembak ulang hanya diizinkan jika Digiflazz benar-benar FAILED (saat ini: supplier=${tx.supplier_status}, status=${tx.transaction_status})`,
        400
      );
    }

    const failedAtIso = resolveFirstSupplierFailureAt(txDb, tx);
    const failedAtMs = Date.parse(failedAtIso);
    if (!Number.isFinite(failedAtMs) || Date.now() - failedAtMs > SUPPLIER_RETRY_WINDOW_MS) {
      throw new SupplierRetryError(
        'Tembak ulang dilarang: batas waktu maksimal 1 jam setelah transaksi gagal telah terlewati',
        400
      );
    }

    txDb
      .prepare(
        `INSERT OR IGNORE INTO supplier_jobs (transaction_id, status, attempts, next_attempt_at, created_at, updated_at)
         VALUES (?, 'FAILED_DEFINITIVE', 1, ?, ?, ?)`
      )
      .run(transactionId, nowIso, nowIso, nowIso);

    const job = txDb
      .prepare('SELECT * FROM supplier_jobs WHERE transaction_id = ?')
      .get(transactionId) as { id: number; status: string; attempts: number; locked_by: string | null; locked_at: string | null };

    if (['PENDING', 'PROCESSING', 'UNKNOWN', 'COMPLETED'].includes(job.status)) {
      throw new SupplierRetryError(`Tembak ulang dilarang: status job supplier masih ${job.status}`, 409);
    }

    const claim = txDb
      .prepare(
        `UPDATE supplier_jobs
         SET locked_by = ?, locked_at = ?, updated_at = ?
         WHERE id = ?
           AND status = 'FAILED_DEFINITIVE'
           AND (locked_at IS NULL OR locked_at < ?)`
      )
      .run(lockOwner, nowIso, nowIso, job.id, staleCutoff);

    if (claim.changes === 0) {
      throw new SupplierRetryError('Transaksi sedang ditembak ulang atau dikunci worker lain', 409);
    }

    const retryRefId = computeNextRetryRefId(tx.transaction_id, tx.supplier_reference);
    return { tx, job, retryRefId };
  }, db);

  const { tx, job, retryRefId } = locked;
  let resp: Awaited<ReturnType<DigiflazzService['purchase']>>;

  try {
    resp = await supplier.purchase({
      sku: tx.product_sku_snapshot,
      destination: tx.destination,
      refId: retryRefId,
    });
  } catch (err) {
    db.prepare('UPDATE supplier_jobs SET locked_by = NULL, locked_at = NULL, updated_at = ? WHERE id = ?').run(
      new Date().toISOString(),
      job.id
    );
    throw err;
  }

  const finishNow = new Date().toISOString();
  const nextAttempts = job.attempts + 1;
  const effectiveRefId = resp.refId?.trim() || retryRefId;
  const cus = db.prepare('SELECT customer_code FROM customers WHERE id = ?').get(tx.customer_id) as {
    customer_code: string;
  };

  if (resp.mappedStatus === 'SUCCESS') {
    let refundReversedAmount = 0;
    const updatedTx = withTransaction((txDb) => {
      txDb
        .prepare(
          `UPDATE supplier_jobs
           SET status = 'COMPLETED', attempts = ?, last_attempt_at = ?, last_error = NULL, locked_by = NULL, locked_at = NULL, updated_at = ?
           WHERE id = ?`
        )
        .run(nextAttempts, finishNow, finishNow, job.id);

      const rev = reversePriorRefundLedgerIfPresent(
        txDb,
        tx,
        actor.id,
        'ADMIN_RETRY_SUPPLIER',
        effectiveRefId
      );
      refundReversedAmount = rev.amount;

      txDb
        .prepare(
          `UPDATE transactions
           SET transaction_status = 'SUCCESS',
               supplier_status = 'SUCCESS',
               supplier_reference = ?,
               supplier_sn = ?,
               supplier_message = ?,
               completed_at = ?,
               updated_at = ?
           WHERE transaction_id = ?`
        )
        .run(
          effectiveRefId,
          resp.sn ?? null,
          resp.message ?? 'Sukses',
          finishNow,
          finishNow,
          tx.transaction_id
        );

      txDb
        .prepare(
          `INSERT INTO transaction_status_history (transaction_id, old_status, new_status, source, description, created_at)
           VALUES (?, ?, 'SUCCESS', 'ADMIN_RETRY_SUPPLIER', ?, ?)`
        )
        .run(
          tx.transaction_id,
          tx.transaction_status,
          `Tembak ulang manual Digiflazz oleh ${actor.id} SUKSES (ref: ${effectiveRefId}${resp.sn ? `, SN: ${resp.sn}` : ''})${refundReversedAmount > 0 ? ` — reversal refund Rp${refundReversedAmount.toLocaleString('id-ID')}` : ''}`,
          finishNow
        );

      return txDb.prepare('SELECT * FROM transactions WHERE transaction_id = ?').get(tx.transaction_id) as TransactionRow;
    }, db);

    emitSupplierSuccessEffects(
      updatedTx,
      cus.customer_code,
      { sn: resp.sn ?? null, refId: effectiveRefId },
      finishNow
    );

    return {
      transaction: updatedTx,
      retryRefId: effectiveRefId,
      mappedStatus: 'SUCCESS',
      supplierMessage: resp.message ?? 'Sukses',
      refundReversedAmount,
    };
  }

  if (resp.mappedStatus === 'PENDING') {
    const nextAttemptAt = new Date(
      Date.now() + config.scheduler.supplierPollIntervalSeconds * 1000
    ).toISOString();

    const updatedTx = withTransaction((txDb) => {
      txDb
        .prepare(
          `UPDATE supplier_jobs
           SET status = 'PENDING', attempts = ?, last_attempt_at = ?, next_attempt_at = ?, last_error = NULL, locked_by = NULL, locked_at = NULL, updated_at = ?
           WHERE id = ?`
        )
        .run(nextAttempts, finishNow, nextAttemptAt, finishNow, job.id);

      txDb
        .prepare(
          `UPDATE transactions
           SET transaction_status = 'SUPPLIER_PENDING',
               supplier_status = 'PENDING',
               supplier_reference = ?,
               supplier_message = ?,
               completed_at = NULL,
               updated_at = ?
           WHERE transaction_id = ?`
        )
        .run(effectiveRefId, resp.message ?? 'Pending', finishNow, tx.transaction_id);

      txDb
        .prepare(
          `INSERT INTO transaction_status_history (transaction_id, old_status, new_status, source, description, created_at)
           VALUES (?, ?, 'SUPPLIER_PENDING', 'ADMIN_RETRY_SUPPLIER', ?, ?)`
        )
        .run(
          tx.transaction_id,
          tx.transaction_status,
          `Tembak ulang manual Digiflazz oleh ${actor.id} menghasilkan PENDING (ref: ${effectiveRefId}) — menunggu inquiry otomatis`,
          finishNow
        );

      return txDb.prepare('SELECT * FROM transactions WHERE transaction_id = ?').get(tx.transaction_id) as TransactionRow;
    }, db);

    emitTransactionLogToGroups({
      eventKey: 'supplier-pending',
      transactionId: tx.transaction_id,
      customerDisplayId: resolveCustomerDisplayId(tx.customer_id, tx.platform),
      productName: tx.product_name_snapshot,
      destination: tx.destination,
      platform: tx.platform,
      amount: tx.payment_amount,
      status: 'SUPPLIER_PENDING',
      note: `Tembak ulang manual (${effectiveRefId}) masih PENDING di Digiflazz`,
    });

    return {
      transaction: updatedTx,
      retryRefId: effectiveRefId,
      mappedStatus: 'PENDING',
      supplierMessage: resp.message ?? 'Pending',
      refundReversedAmount: 0,
    };
  }

  if (resp.mappedStatus === 'UNKNOWN') {
    const nextAttemptAt = new Date(Date.now() + 30_000).toISOString();
    const msg = resp.errorMessage ?? resp.message ?? 'Status belum pasti';

    const updatedTx = withTransaction((txDb) => {
      txDb
        .prepare(
          `UPDATE supplier_jobs
           SET status = 'UNKNOWN', attempts = ?, last_attempt_at = ?, next_attempt_at = ?, last_error = ?, locked_by = NULL, locked_at = NULL, updated_at = ?
           WHERE id = ?`
        )
        .run(nextAttempts, finishNow, nextAttemptAt, msg, finishNow, job.id);

      txDb
        .prepare(
          `UPDATE transactions
           SET transaction_status = 'UNKNOWN',
               supplier_status = 'UNKNOWN',
               supplier_reference = ?,
               supplier_message = ?,
               completed_at = NULL,
               updated_at = ?
           WHERE transaction_id = ?`
        )
        .run(effectiveRefId, msg, finishNow, tx.transaction_id);

      txDb
        .prepare(
          `INSERT INTO transaction_status_history (transaction_id, old_status, new_status, source, description, created_at)
           VALUES (?, ?, 'UNKNOWN', 'ADMIN_RETRY_SUPPLIER', ?, ?)`
        )
        .run(
          tx.transaction_id,
          tx.transaction_status,
          `Tembak ulang manual Digiflazz oleh ${actor.id} menghasilkan status UNKNOWN (ref: ${effectiveRefId}): ${msg}`,
          finishNow
        );

      return txDb.prepare('SELECT * FROM transactions WHERE transaction_id = ?').get(tx.transaction_id) as TransactionRow;
    }, db);

    return {
      transaction: updatedTx,
      retryRefId: effectiveRefId,
      mappedStatus: 'UNKNOWN',
      supplierMessage: msg,
      refundReversedAmount: 0,
    };
  }

  // FAILED again definitively
  const failMessage = resp.message || 'Gagal definitif';
  const existingRefund = withTransaction((txDb) => {
    txDb
      .prepare(
        `UPDATE supplier_jobs
         SET status = 'FAILED_DEFINITIVE', attempts = ?, last_attempt_at = ?, last_error = ?, locked_by = NULL, locked_at = NULL, updated_at = ?
         WHERE id = ?`
      )
      .run(nextAttempts, finishNow, failMessage, finishNow, job.id);

    const existingRef = txDb
      .prepare('SELECT id FROM refunds WHERE transaction_id = ?')
      .get(tx.transaction_id) as { id: number } | undefined;

    const keptStatus: TransactionStatus = existingRef ? 'REFUNDED' : 'FAILED';

    txDb
      .prepare(
        `UPDATE transactions
         SET transaction_status = ?,
             supplier_status = 'FAILED',
             supplier_reference = ?,
             supplier_message = ?,
             updated_at = ?
         WHERE transaction_id = ?`
      )
      .run(keptStatus, effectiveRefId, failMessage, finishNow, tx.transaction_id);

    txDb
      .prepare(
        `INSERT INTO transaction_status_history (transaction_id, old_status, new_status, source, description, created_at)
         VALUES (?, ?, ?, 'ADMIN_RETRY_SUPPLIER', ?, ?)`
      )
      .run(
        tx.transaction_id,
        tx.transaction_status,
        keptStatus,
        `Tembak ulang manual Digiflazz oleh ${actor.id} kembali GAGAL (ref: ${effectiveRefId}): ${failMessage}`,
        finishNow
      );

    return existingRef;
  }, db);

  let refundStatusText = existingRefund ? 'Sudah direfund sebelumnya' : 'Belum direfund';
  if (!existingRefund) {
    const refRes = processAutomaticRefund(
      tx.transaction_id,
      'DIGIFLAZZ_DEFINITIVE_FAILURE',
      failMessage || 'Transaksi gagal definitif saat tembak ulang'
    );
    refundStatusText = refRes.ok
      ? `Auto-refund Rp${(refRes.amount ?? tx.payment_amount).toLocaleString('id-ID')} dicatat ke saldo user`
      : 'Belum direfund';
  }

  emitFailedDigiflazzLogToGroups({
    eventKey: `retry-${effectiveRefId}`,
    transactionId: tx.transaction_id,
    customerDisplayId: resolveCustomerDisplayId(tx.customer_id, tx.platform),
    platform: tx.platform,
    productSku: tx.product_sku_snapshot,
    productName: tx.product_name_snapshot,
    destination: tx.destination,
    paymentAmount: tx.payment_amount,
    supplierReference: effectiveRefId,
    supplierMessage: failMessage,
    refundStatusText,
    failedAt: finishNow,
  });

  const finalTx = db
    .prepare('SELECT * FROM transactions WHERE transaction_id = ?')
    .get(tx.transaction_id) as TransactionRow;

  return {
    transaction: finalTx,
    retryRefId: effectiveRefId,
    mappedStatus: 'FAILED',
    supplierMessage: failMessage,
    refundReversedAmount: 0,
  };
}

export function listTransactions(params: {
  page?: number;
  limit?: number;
  search?: string;
  status?: string;
  platform?: string;
  dateFrom?: string;
  dateTo?: string;
  customerId?: number;
}) {
  const db = getDb();
  const page = Math.max(1, params.page ?? 1);
  const limit = Math.min(100, Math.max(1, params.limit ?? 20));
  const offset = (page - 1) * limit;

  const where: string[] = [];
  const args: unknown[] = [];

  if (params.status && params.status !== 'ALL') {
    where.push('t.transaction_status = ?');
    args.push(params.status);
  }
  if (params.platform && params.platform !== 'ALL') {
    where.push('t.platform = ?');
    args.push(params.platform);
  }
  if (params.customerId) {
    where.push('t.customer_id = ?');
    args.push(params.customerId);
  }
  if (params.dateFrom) {
    where.push('t.created_at >= ?');
    args.push(params.dateFrom);
  }
  if (params.dateTo) {
    where.push('t.created_at <= ?');
    args.push(params.dateTo);
  }
  if (params.search) {
    where.push(
      `(t.transaction_id LIKE ? OR c.customer_code LIKE ? OR t.gateway_reference LIKE ? OR t.supplier_reference LIKE ? OR t.destination LIKE ? OR EXISTS (
        SELECT 1 FROM customer_identities ci WHERE ci.customer_id = c.id AND (ci.platform_user_id LIKE ? OR COALESCE(ci.platform_username, '') LIKE ?)
      ))`
    );
    const q = `%${params.search.trim()}%`;
    args.push(q, q, q, q, q, q, q);
  }

  const whereSql = where.length > 0 ? `WHERE ${where.join(' AND ')}` : '';
  const total = (
    db
      .prepare(
        `SELECT COUNT(*) as cnt
         FROM transactions t
         JOIN customers c ON c.id = t.customer_id
         ${whereSql}`
      )
      .get(...args) as { cnt: number }
  ).cnt;

  const rawItems = db
    .prepare(
      `SELECT t.*, c.customer_code
       FROM transactions t
       JOIN customers c ON c.id = t.customer_id
       ${whereSql}
       ORDER BY t.id DESC LIMIT ? OFFSET ?`
    )
    .all(...args, limit, offset) as Array<TransactionRow & { customer_code: string }>;

  const displayMap = getCustomerDisplayMap(rawItems.map((r) => r.customer_id));
  const items = rawItems.map((row) => ({
    ...row,
    customer_display_id: displayMap.get(row.customer_id) || `User#${row.customer_id}`,
    destination_masked: maskDestination(row.destination),
  }));

  return {
    items,
    pagination: {
      page,
      limit,
      total,
      totalPages: Math.max(1, Math.ceil(total / limit)),
    },
  };
}

export function getTransactionDetail(transactionId: string) {
  const db = getDb();
  const tx = db
    .prepare(
      `SELECT t.*, c.customer_code
       FROM transactions t
       JOIN customers c ON c.id = t.customer_id
       WHERE t.transaction_id = ?`
    )
    .get(transactionId) as (TransactionRow & { customer_code: string }) | undefined;

  if (!tx) return null;

  const history = db
    .prepare('SELECT * FROM transaction_status_history WHERE transaction_id = ? ORDER BY id ASC')
    .all(transactionId);
  const paymentEvents = db
    .prepare('SELECT id, gateway_event_id, gateway_reference, verification_status, processed_at, created_at FROM payment_events WHERE transaction_id = ? ORDER BY id DESC')
    .all(transactionId);
  const supplierJob = db
    .prepare('SELECT * FROM supplier_jobs WHERE transaction_id = ?')
    .get(transactionId);
  const refund = db.prepare('SELECT * FROM refunds WHERE transaction_id = ?').get(transactionId);
  const customerDisplayId = resolveCustomerDisplayId(tx.customer_id, tx.platform);

  return {
    transaction: {
      ...tx,
      customer_display_id: customerDisplayId,
      destination_masked: maskDestination(tx.destination),
    },
    history,
    paymentEvents,
    supplierJob,
    refund,
  };
}

export function getCustomerTransactions(customerId: number, limit = 10) {
  const db = getDb();
  return db
    .prepare(
      `SELECT transaction_id, product_name_snapshot, payment_amount, transaction_status, payment_status, supplier_status, destination, created_at
       FROM transactions
       WHERE customer_id = ?
       ORDER BY id DESC LIMIT ?`
    )
    .all(customerId, limit) as Array<{
    transaction_id: string;
    product_name_snapshot: string;
    payment_amount: number;
    transaction_status: TransactionStatus;
    payment_status: PaymentStatus;
    supplier_status: SupplierStatus;
    destination: string;
    created_at: string;
  }>;
}

export type CustomerHistoryStatusFilter = 'ALL' | 'SUCCESS' | 'PENDING' | 'FAILED';

export function getCustomerTransactionsPaginated(
  customerId: number,
  page = 1,
  limit = 5,
  statusFilter: CustomerHistoryStatusFilter = 'ALL'
): {
  items: Array<{
    transaction_id: string;
    product_name_snapshot: string;
    payment_amount: number;
    transaction_status: TransactionStatus;
    payment_status: PaymentStatus;
    supplier_status: SupplierStatus;
    destination: string;
    created_at: string;
    completed_at: string | null;
  }>;
  pagination: {
    page: number;
    limit: number;
    total: number;
    totalPages: number;
  };
  statusFilter: CustomerHistoryStatusFilter;
} {
  const db = getDb();
  const safeLimit = Math.max(1, Math.min(20, Math.floor(limit)));

  let statusClause = '';
  if (statusFilter === 'SUCCESS') {
    statusClause = ` AND transaction_status = 'SUCCESS'`;
  } else if (statusFilter === 'PENDING') {
    statusClause = ` AND transaction_status IN ('CREATED','PENDING_PAYMENT','PAYMENT_PROCESSING','PAID','PAID_PROCESSING','SUPPLIER_PENDING','SUPPLIER_PROCESSING')`;
  } else if (statusFilter === 'FAILED') {
    statusClause = ` AND transaction_status IN ('FAILED','CANCELLED','EXPIRED','REFUNDED','REFUND_PENDING','UNKNOWN')`;
  }

  const totalRow = db
    .prepare(`SELECT COUNT(*) as cnt FROM transactions WHERE customer_id = ?${statusClause}`)
    .get(customerId) as { cnt: number };
  const total = Number(totalRow?.cnt || 0);
  const totalPages = Math.max(1, Math.ceil(total / safeLimit));
  const safePage = Math.max(1, Math.min(totalPages, Math.floor(page)));
  const offset = (safePage - 1) * safeLimit;

  const items = db
    .prepare(
      `SELECT transaction_id, product_name_snapshot, payment_amount, transaction_status, payment_status, supplier_status, destination, created_at, completed_at
       FROM transactions
       WHERE customer_id = ?${statusClause}
       ORDER BY id DESC LIMIT ? OFFSET ?`
    )
    .all(customerId, safeLimit, offset) as Array<{
    transaction_id: string;
    product_name_snapshot: string;
    payment_amount: number;
    transaction_status: TransactionStatus;
    payment_status: PaymentStatus;
    supplier_status: SupplierStatus;
    destination: string;
    created_at: string;
    completed_at: string | null;
  }>;

  return {
    items,
    pagination: {
      page: safePage,
      limit: safeLimit,
      total,
      totalPages,
    },
    statusFilter,
  };
}

export function getOverviewMetrics() {
  const db = getDb();
  const wibNow = new Date(Date.now() + 7 * 60 * 60 * 1000);
  const todayWib = wibNow.toISOString().slice(0, 10);
  const monthWib = wibNow.toISOString().slice(0, 7);
  const [yr, mo] = monthWib.split('-').map(Number);
  const lastDayOfMonth = new Date(Date.UTC(yr, mo, 0)).getUTCDate();
  const todayStartUtc = new Date(`${todayWib}T00:00:00.000+07:00`).toISOString();
  const todayEndUtc = new Date(`${todayWib}T23:59:59.999+07:00`).toISOString();
  const monthStartUtc = new Date(`${monthWib}-01T00:00:00.000+07:00`).toISOString();
  const monthEndUtc = new Date(`${monthWib}-${String(lastDayOfMonth).padStart(2, '0')}T23:59:59.999+07:00`).toISOString();

  const summary = db
    .prepare(
      `SELECT
        SUM(CASE WHEN created_at >= ? AND created_at <= ? THEN 1 ELSE 0 END) as today_count,
        SUM(CASE WHEN created_at >= ? AND created_at <= ? THEN 1 ELSE 0 END) as month_count,
        SUM(CASE WHEN transaction_status = 'SUCCESS' THEN 1 ELSE 0 END) as success_count,
        SUM(CASE WHEN transaction_status IN ('FAILED', 'REFUNDED') THEN 1 ELSE 0 END) as failed_count,
        SUM(CASE WHEN transaction_status IN ('CREATED', 'PENDING_PAYMENT', 'PAYMENT_PROCESSING', 'PAID', 'PAID_PROCESSING', 'SUPPLIER_PENDING', 'SUPPLIER_PROCESSING', 'UNKNOWN') THEN 1 ELSE 0 END) as pending_count,
        SUM(CASE WHEN transaction_status = 'EXPIRED' THEN 1 ELSE 0 END) as expired_count,
        COALESCE(SUM(CASE WHEN transaction_status = 'SUCCESS' THEN payment_amount ELSE 0 END), 0) as total_revenue
       FROM transactions`
    )
    .get(todayStartUtc, todayEndUtc, monthStartUtc, monthEndUtc) as {
    today_count: number | null;
    month_count: number | null;
    success_count: number | null;
    failed_count: number | null;
    pending_count: number | null;
    expired_count: number | null;
    total_revenue: number;
  };

  const refundStats = db
    .prepare(
      `SELECT COALESCE(SUM(r.amount), 0) as total_refunds, COUNT(*) as refund_count
       FROM refunds r
       WHERE NOT EXISTS (
         SELECT 1 FROM transactions t
         WHERE t.transaction_id = r.transaction_id
           AND t.transaction_status = 'SUCCESS'
       )`
    )
    .get() as { total_refunds: number; refund_count: number };

  const pendingSupplierJobs = (
    db
      .prepare("SELECT COUNT(*) as cnt FROM supplier_jobs WHERE status IN ('PENDING', 'PROCESSING', 'UNKNOWN')")
      .get() as { cnt: number }
  ).cnt;

  const lastPriceSync = db
    .prepare('SELECT id, started_at, completed_at, status, success_count, failure_count FROM price_sync_logs ORDER BY id DESC LIMIT 1')
    .get();

  const lastBackup = db
    .prepare('SELECT id, file_name, file_size_bytes, status, created_at, completed_at FROM backup_logs ORDER BY id DESC LIMIT 1')
    .get();

  return {
    todayCount: summary.today_count ?? 0,
    monthCount: summary.month_count ?? 0,
    successCount: summary.success_count ?? 0,
    failedCount: summary.failed_count ?? 0,
    pendingCount: summary.pending_count ?? 0,
    expiredCount: summary.expired_count ?? 0,
    totalRevenue: summary.total_revenue ?? 0,
    totalRefunds: refundStats.total_refunds ?? 0,
    refundCount: refundStats.refund_count ?? 0,
    pendingSupplierJobs,
    lastPriceSync: lastPriceSync ?? null,
    lastBackup: lastBackup ?? null,
  };
}

export function previewOrderDryRun(input: {
  platform: CustomerPlatform;
  platformUserId: string;
  productSkuOrId: string | number;
  destination: string;
  couponCode?: string | null;
  paymentMethod?: PaymentMethod;
  useLoyaltyPoints?: boolean;
}): CreateOrderResult {
  if (isMaintenanceMode()) {
    return {
      ok: false,
      code: 'MAINTENANCE_ACTIVE',
      errorMessage: 'Sistem sedang dalam mode pemeliharaan. Pemesanan baru sementara dinonaktifkan.',
    };
  }

  const destination = input.destination.trim();
  if (!destination || destination.length < 4 || destination.length > 40) {
    return {
      ok: false,
      code: 'VALIDATION_ERROR',
      errorMessage: 'Nomor tujuan / ID pelanggan produk tidak valid',
    };
  }

  const product = getProductBySkuOrId(input.productSkuOrId);
  if (!product || product.status !== 'ACTIVE' || product.is_available !== 1) {
    return {
      ok: false,
      code: 'PRODUCT_UNAVAILABLE',
      errorMessage: 'Produk tidak ditemukan atau sedang nonaktif',
    };
  }

  const db = getDb();
  const existingCustomer = findCustomerByPlatform({
    platform: input.platform,
    platformUserId: input.platformUserId,
  });

  const globalMargin = getGlobalMarginRule();
  let categoryMargin: MarginRule | null = null;
  if (product.category_id) {
    const cat = db
      .prepare('SELECT margin_type, margin_value, max_margin, margin_tiers_json FROM categories WHERE id = ?')
      .get(product.category_id) as
      | {
          margin_type: MarginType | null;
          margin_value: number | null;
          max_margin: number | null;
          margin_tiers_json: string | null;
        }
      | undefined;
    categoryMargin = buildCategoryMarginRule(cat);
  }
  const productMargin: MarginRule | null =
    product.margin_type && product.margin_value !== null
      ? { type: product.margin_type, value: product.margin_value, maxMargin: product.max_margin }
      : null;

  const marginCalc = resolveEffectiveMargin({
    supplierPrice: product.supplier_price,
    productMargin,
    categoryMargin,
    globalMargin,
  });

  let couponCodeSnapshot: string | null = null;
  let discountAmount = 0;
  if (input.couponCode && input.couponCode.trim()) {
    try {
      const preview = previewCouponReadOnly({
        code: input.couponCode.trim(),
        customerId: existingCustomer?.customer.id ?? null,
        sellingPrice: marginCalc.sellingPrice,
        productId: product.id,
        categoryId: product.category_id,
      });
      couponCodeSnapshot = preview.couponCode;
      discountAmount = preview.discountAmount;
    } catch (couponErr) {
      return {
        ok: false,
        code: 'COUPON_INVALID',
        errorMessage: couponErr instanceof Error ? couponErr.message : 'Kupon tidak valid',
      };
    }
  }

  const customerBalance = existingCustomer ? getCustomerRefundCreditTotal(existingCustomer.customer.id) : 0;
  const paymentMethod: PaymentMethod = input.paymentMethod ?? 'QRIS';
  const loyaltyPreview = previewLoyaltyRedemption({
    customerId: existingCustomer?.customer.id ?? null,
    sellingPrice: marginCalc.sellingPrice,
    supplierPrice: product.supplier_price,
    couponDiscount: discountAmount,
    paymentMethod,
    usePoints: input.useLoyaltyPoints,
  });
  const totalDiscount = discountAmount + loyaltyPreview.discountAmount;
  const now = new Date();
  const previewTxId = `TRX-DEMO-${now.toISOString().slice(0, 10).replace(/-/g, '')}`;

  if (paymentMethod === 'BALANCE') {
    const paymentAmount = computeBalancePaymentAmount(marginCalc.sellingPrice, totalDiscount);
    if (customerBalance < paymentAmount) {
      return {
        ok: false,
        code: 'INSUFFICIENT_BALANCE',
        customerBalance,
        loyaltyPreview,
        errorMessage: `Saldo Anda tidak mencukupi (Saldo: Rp${customerBalance.toLocaleString('id-ID')}, Total: Rp${paymentAmount.toLocaleString('id-ID')}).`,
      };
    }

    const previewBalanceTx: TransactionRow = {
      id: 0,
      transaction_id: previewTxId,
      idempotency_key: null,
      customer_id: existingCustomer?.customer.id ?? 0,
      platform: input.platform,
      product_id: product.id,
      product_sku_snapshot: product.sku,
      product_name_snapshot: product.name,
      supplier_price_snapshot: product.supplier_price,
      margin_snapshot: marginCalc.marginAmount,
      coupon_code_snapshot: couponCodeSnapshot,
      discount_snapshot: discountAmount,
      loyalty_points_used: loyaltyPreview.pointsUsed,
      loyalty_discount_snapshot: loyaltyPreview.discountAmount,
      payment_amount: paymentAmount,
      payment_method: 'BALANCE',
      payment_status: 'PAID',
      supplier_status: 'NONE',
      transaction_status: 'PAID_PROCESSING',
      gateway_reference: null,
      qris_payload_json: null,
      qr_message_ref_json: null,
      supplier_reference: null,
      supplier_sn: null,
      supplier_message: null,
      destination,
      created_at: now.toISOString(),
      updated_at: now.toISOString(),
      expired_at: null,
      paid_at: now.toISOString(),
      completed_at: null,
    };

    return {
      ok: true,
      transaction: previewBalanceTx,
      customerBalance,
      balanceAfter: customerBalance - paymentAmount,
      loyaltyPreview,
    };
  }

  const paymentAmount = computeFinalPaymentAmount(marginCalc.sellingPrice, totalDiscount);

  const expiredAt = new Date(now.getTime() + config.transaction.invoiceExpiryMinutes * 60 * 1000).toISOString();
  const qrString = `00020101021226590014ID.CO.DEMO.PPOB0215${previewTxId}540${paymentAmount}5802ID5912PPOB BOT DEMO6007JAKARTA6304DEMO`;

  const previewTransaction: TransactionRow = {
    id: 0,
    transaction_id: previewTxId,
    idempotency_key: null,
    customer_id: existingCustomer?.customer.id ?? 0,
    platform: input.platform,
    product_id: product.id,
    product_sku_snapshot: product.sku,
    product_name_snapshot: product.name,
    supplier_price_snapshot: product.supplier_price,
    margin_snapshot: marginCalc.marginAmount,
    coupon_code_snapshot: couponCodeSnapshot,
    discount_snapshot: discountAmount,
    loyalty_points_used: loyaltyPreview.pointsUsed,
    loyalty_discount_snapshot: loyaltyPreview.discountAmount,
    payment_amount: paymentAmount,
    payment_method: 'QRIS',
    payment_status: 'PENDING',
    supplier_status: 'NONE',
    transaction_status: 'PENDING_PAYMENT',
    gateway_reference: 'DEMO-PREVIEW',
    qris_payload_json: JSON.stringify({ qrString }),
    qr_message_ref_json: null,
    supplier_reference: null,
    supplier_sn: null,
    supplier_message: null,
    destination,
    created_at: now.toISOString(),
    updated_at: now.toISOString(),
    expired_at: expiredAt,
    paid_at: null,
    completed_at: null,
  };

  return {
    ok: true,
    transaction: previewTransaction,
    customerBalance,
    loyaltyPreview,
    qris: { qrString },
  };
}

export const MIN_CUSTOMER_CANCEL_DELAY_MS = 30_000;

export async function cancelCustomerTransaction(
  input: {
    platform: CustomerPlatform;
    platformUserId: string;
    transactionId?: string;
  },
  gateway: PaymentGatewayPort = defaultPaymentGateway
): Promise<{
  ok: boolean;
  code?: 'NOT_FOUND' | 'TOO_EARLY' | 'NOT_CANCELLABLE' | 'ALREADY_PAID';
  remainingWaitSeconds?: number;
  errorMessage?: string;
  transaction?: TransactionRow;
}> {
  const resolved = findCustomerByPlatform({
    platform: input.platform,
    platformUserId: input.platformUserId,
  });

  if (!resolved) {
    return {
      ok: false,
      code: 'NOT_FOUND',
      errorMessage: 'Belum ada pesanan aktif yang dapat dibatalkan saat ini.',
    };
  }

  const db = getDb();
  const tx = input.transactionId
    ? (db
        .prepare('SELECT * FROM transactions WHERE transaction_id = ? AND customer_id = ?')
        .get(input.transactionId.trim(), resolved.customer.id) as TransactionRow | undefined)
    : (db
        .prepare(
          `SELECT * FROM transactions
           WHERE customer_id = ? AND transaction_status IN ('CREATED', 'PENDING_PAYMENT', 'PAYMENT_PROCESSING')
           ORDER BY id DESC LIMIT 1`
        )
        .get(resolved.customer.id) as TransactionRow | undefined);

  if (!tx) {
    return {
      ok: false,
      code: 'NOT_FOUND',
      errorMessage: input.transactionId
        ? `Pesanan ${input.transactionId} tidak ditemukan pada akun Anda.`
        : 'Tidak ada pesanan yang menunggu pembayaran untuk dibatalkan.',
    };
  }

  if (
    tx.payment_status === 'PAID' ||
    !['CREATED', 'PENDING_PAYMENT', 'PAYMENT_PROCESSING'].includes(tx.transaction_status)
  ) {
    return {
      ok: false,
      code: 'NOT_CANCELLABLE',
      errorMessage: `Pesanan ${tx.transaction_id} tidak dapat dibatalkan karena status saat ini sudah ${tx.transaction_status}.`,
    };
  }

  const elapsedMs = Date.now() - new Date(tx.created_at).getTime();
  if (elapsedMs < MIN_CUSTOMER_CANCEL_DELAY_MS) {
    const remainingWaitSeconds = Math.max(1, Math.ceil((MIN_CUSTOMER_CANCEL_DELAY_MS - elapsedMs) / 1000));
    return {
      ok: false,
      code: 'TOO_EARLY',
      remainingWaitSeconds,
      errorMessage: `Pembatalan pesanan minimal dilakukan 30 detik setelah pesanan dibuat. Mohon tunggu ${remainingWaitSeconds} detik lagi ya Kak.`,
      transaction: tx,
    };
  }

  const gatewayRef = resolveGatewayReference(tx);
  if (gatewayRef) {
    persistGatewayReferenceIfMissing(tx.transaction_id, gatewayRef);
    const check = await gateway.checkPaymentStatus(gatewayRef, tx.transaction_id, tx.payment_amount);
    const effectiveGatewayRef = check.gatewayReference?.trim() || gatewayRef;
    if (check.mappedStatus === 'PAID') {
      handleVerifiedPaymentPaid(
        tx.transaction_id,
        'CUSTOMER_CANCEL_VERIFY',
        check.paidAt,
        effectiveGatewayRef
      );
      return {
        ok: false,
        code: 'ALREADY_PAID',
        errorMessage: `Pembayaran untuk ${tx.transaction_id} sudah diterima LUNAS sehingga pesanan sedang diproses.`,
      };
    }
    await gateway.cancelPayment(effectiveGatewayRef, tx.transaction_id).catch(() => undefined);
  }

  const now = new Date().toISOString();
  const cancelled = transitionTransactionStatus(
    tx.transaction_id,
    'CANCELLED',
    `${input.platform}_CUSTOMER_CANCEL`,
    'Pesanan dibatalkan oleh pelanggan',
    { paymentStatus: 'CANCELLED', completedAt: now }
  );

  setCustomerCooldown(tx.customer_id, 'CUSTOMER_CANCELLED', tx.transaction_id);

  const { deleteQrMessagesForTransaction } = await import('./payment.service');
  await deleteQrMessagesForTransaction(cancelled).catch(() => undefined);

  emitTransactionLogToGroups({
    eventKey: 'cancelled',
    transactionId: cancelled.transaction_id,
    customerDisplayId: resolveCustomerDisplayId(resolved.customer.id, cancelled.platform),
    productName: cancelled.product_name_snapshot,
    destination: cancelled.destination,
    platform: cancelled.platform,
    amount: cancelled.payment_amount,
    status: 'CANCELLED',
    note: `Dibatalkan oleh pelanggan via ${input.platform}`,
  });

  return {
    ok: true,
    transaction: cancelled,
  };
}

export async function applyDigiflazzWebhookUpdate(
  payload: ParsedDigiflazzWebhook
): Promise<{
  ok: boolean;
  statusCode: number;
  alreadyProcessed?: boolean;
  ignored?: boolean;
  reason?: string;
  transactionId?: string;
  transactionStatus?: string;
  error?: string;
}> {
  const refId = payload.refId?.trim();
  if (!refId) {
    return { ok: false, statusCode: 400, error: 'ref_id wajib ada pada payload webhook Digiflazz' };
  }

  const db = getDb();
  const matchedTx = db
    .prepare(
      `SELECT * FROM transactions
       WHERE supplier_reference = ? OR transaction_id = ?
       ORDER BY id DESC LIMIT 1`
    )
    .get(refId, refId) as TransactionRow | undefined;

  if (!matchedTx) {
    return { ok: false, statusCode: 404, error: 'Transaksi tidak ditemukan' };
  }

  if (
    matchedTx.supplier_reference &&
    matchedTx.supplier_reference.trim() !== '' &&
    matchedTx.supplier_reference.trim() !== refId
  ) {
    return {
      ok: true,
      statusCode: 200,
      ignored: true,
      transactionId: matchedTx.transaction_id,
      transactionStatus: matchedTx.transaction_status,
      reason: 'Stale ref_id: transaksi sudah memakai supplier_reference terbaru',
    };
  }

  if (
    payload.sku &&
    matchedTx.product_sku_snapshot &&
    payload.sku.trim().toUpperCase() !== matchedTx.product_sku_snapshot.trim().toUpperCase()
  ) {
    return { ok: false, statusCode: 400, error: 'SKU webhook tidak cocok dengan transaksi' };
  }

  if (
    payload.customerNo &&
    matchedTx.destination &&
    payload.customerNo.trim() !== matchedTx.destination.trim()
  ) {
    return { ok: false, statusCode: 400, error: 'Nomor tujuan webhook tidak cocok dengan transaksi' };
  }

  if (matchedTx.payment_status !== 'PAID') {
    return { ok: false, statusCode: 409, error: 'Pembayaran transaksi belum LUNAS' };
  }

  const nowIso = new Date().toISOString();

  type WebhookOutcome =
    | { kind: 'ALREADY_FINALIZED'; tx: TransactionRow }
    | { kind: 'STALE'; tx: TransactionRow }
    | { kind: 'SUCCESS'; tx: TransactionRow; cusCode: string }
    | { kind: 'FAILED'; tx: TransactionRow; existingRefund: boolean }
    | { kind: 'PENDING'; tx: TransactionRow; transitioned: boolean; cusCode: string }
    | { kind: 'UNKNOWN'; tx: TransactionRow };

  const outcome = withTransaction((txDb): WebhookOutcome => {
    const freshTx = txDb
      .prepare('SELECT * FROM transactions WHERE transaction_id = ?')
      .get(matchedTx.transaction_id) as TransactionRow | undefined;

    if (!freshTx) {
      throw new Error('Transaksi tidak ditemukan');
    }

    if (
      freshTx.supplier_reference &&
      freshTx.supplier_reference.trim() !== '' &&
      freshTx.supplier_reference.trim() !== refId
    ) {
      return { kind: 'STALE', tx: freshTx };
    }

    if (
      freshTx.transaction_status === 'SUCCESS' ||
      freshTx.supplier_status === 'SUCCESS' ||
      ['FAILED', 'REFUNDED', 'CANCELLED', 'EXPIRED'].includes(freshTx.transaction_status)
    ) {
      return { kind: 'ALREADY_FINALIZED', tx: freshTx };
    }

    const cus = txDb
      .prepare('SELECT customer_code FROM customers WHERE id = ?')
      .get(freshTx.customer_id) as { customer_code: string };

    const msg = (payload.message || payload.rawStatus || 'Update webhook Digiflazz').slice(0, 250);

    if (payload.mappedStatus === 'SUCCESS') {
      if (!canTransitionTransaction(freshTx.transaction_status, 'SUCCESS')) {
        return { kind: 'ALREADY_FINALIZED', tx: freshTx };
      }

      txDb
        .prepare(
          `UPDATE supplier_jobs
           SET status = 'COMPLETED', last_attempt_at = ?, last_error = NULL, locked_by = NULL, locked_at = NULL, updated_at = ?
           WHERE transaction_id = ?`
        )
        .run(nowIso, nowIso, freshTx.transaction_id);

      reversePriorRefundLedgerIfPresent(
        txDb,
        freshTx,
        'DIGIFLAZZ_WEBHOOK',
        'SUPPLIER_WEBHOOK',
        refId
      );

      txDb
        .prepare(
          `UPDATE transactions
           SET transaction_status = 'SUCCESS',
               supplier_status = 'SUCCESS',
               supplier_reference = ?,
               supplier_sn = COALESCE(?, supplier_sn),
               supplier_message = ?,
               completed_at = ?,
               updated_at = ?
           WHERE transaction_id = ?`
        )
        .run(refId, payload.sn ?? null, msg, nowIso, nowIso, freshTx.transaction_id);

      txDb
        .prepare(
          `INSERT INTO transaction_status_history (transaction_id, old_status, new_status, source, description, created_at)
           VALUES (?, ?, 'SUCCESS', 'DIGIFLAZZ_WEBHOOK', ?, ?)`
        )
        .run(
          freshTx.transaction_id,
          freshTx.transaction_status,
          `Webhook Digiflazz (${payload.event}): transaksi SUKSES${payload.sn ? ` (SN: ${payload.sn})` : ''}`,
          nowIso
        );

      const updatedTx = txDb
        .prepare('SELECT * FROM transactions WHERE transaction_id = ?')
        .get(freshTx.transaction_id) as TransactionRow;
      return { kind: 'SUCCESS', tx: updatedTx, cusCode: cus.customer_code };
    }

    if (payload.mappedStatus === 'FAILED') {
      if (!canTransitionTransaction(freshTx.transaction_status, 'FAILED')) {
        return { kind: 'ALREADY_FINALIZED', tx: freshTx };
      }

      txDb
        .prepare(
          `UPDATE supplier_jobs
           SET status = 'FAILED_DEFINITIVE', last_attempt_at = ?, last_error = ?, locked_by = NULL, locked_at = NULL, updated_at = ?
           WHERE transaction_id = ?`
        )
        .run(nowIso, msg, nowIso, freshTx.transaction_id);

      txDb
        .prepare(
          `UPDATE transactions
           SET transaction_status = 'FAILED',
               supplier_status = 'FAILED',
               supplier_reference = ?,
               supplier_message = ?,
               completed_at = ?,
               updated_at = ?
           WHERE transaction_id = ?`
        )
        .run(refId, msg, nowIso, nowIso, freshTx.transaction_id);

      txDb
        .prepare(
          `INSERT INTO transaction_status_history (transaction_id, old_status, new_status, source, description, created_at)
           VALUES (?, ?, 'FAILED', 'DIGIFLAZZ_WEBHOOK', ?, ?)`
        )
        .run(
          freshTx.transaction_id,
          freshTx.transaction_status,
          `Webhook Digiflazz (${payload.event}): supplier gagal definitif (${msg})`,
          nowIso
        );

      const existingRef = txDb
        .prepare('SELECT id FROM refunds WHERE transaction_id = ? LIMIT 1')
        .get(freshTx.transaction_id) as { id: number } | undefined;

      const updatedTx = txDb
        .prepare('SELECT * FROM transactions WHERE transaction_id = ?')
        .get(freshTx.transaction_id) as TransactionRow;
      return { kind: 'FAILED', tx: updatedTx, existingRefund: Boolean(existingRef) };
    }

    if (payload.mappedStatus === 'PENDING') {
      const nextAttemptAt = new Date(
        Date.now() + config.scheduler.supplierPollIntervalSeconds * 1000
      ).toISOString();

      txDb
        .prepare(
          `UPDATE supplier_jobs
           SET status = 'PENDING', last_attempt_at = ?, next_attempt_at = ?, locked_by = NULL, locked_at = NULL, updated_at = ?
           WHERE transaction_id = ? AND status IN ('PENDING', 'UNKNOWN')`
        )
        .run(nowIso, nextAttemptAt, nowIso, freshTx.transaction_id);

      let transitioned = false;
      if (
        freshTx.transaction_status !== 'SUPPLIER_PENDING' &&
        canTransitionTransaction(freshTx.transaction_status, 'SUPPLIER_PENDING')
      ) {
        txDb
          .prepare(
            `UPDATE transactions
             SET transaction_status = 'SUPPLIER_PENDING',
                 supplier_status = 'PENDING',
                 supplier_reference = ?,
                 supplier_message = ?,
                 updated_at = ?
             WHERE transaction_id = ?`
          )
          .run(refId, msg, nowIso, freshTx.transaction_id);

        txDb
          .prepare(
            `INSERT INTO transaction_status_history (transaction_id, old_status, new_status, source, description, created_at)
             VALUES (?, ?, 'SUPPLIER_PENDING', 'DIGIFLAZZ_WEBHOOK', ?, ?)`
          )
          .run(
            freshTx.transaction_id,
            freshTx.transaction_status,
            `Webhook Digiflazz (${payload.event}): status PENDING (${msg})`,
            nowIso
          );
        transitioned = true;
      } else {
        txDb
          .prepare(
            `UPDATE transactions
             SET supplier_reference = COALESCE(supplier_reference, ?),
                 supplier_message = ?,
                 updated_at = ?
             WHERE transaction_id = ?`
          )
          .run(refId, msg, nowIso, freshTx.transaction_id);
      }

      const updatedTx = txDb
        .prepare('SELECT * FROM transactions WHERE transaction_id = ?')
        .get(freshTx.transaction_id) as TransactionRow;
      return { kind: 'PENDING', tx: updatedTx, transitioned, cusCode: cus.customer_code };
    }

    // UNKNOWN
    const nextAttemptAt = new Date(Date.now() + 30_000).toISOString();
    txDb
      .prepare(
        `UPDATE supplier_jobs
         SET status = 'UNKNOWN', last_attempt_at = ?, next_attempt_at = ?, last_error = ?, locked_by = NULL, locked_at = NULL, updated_at = ?
         WHERE transaction_id = ? AND status IN ('PENDING', 'UNKNOWN')`
      )
      .run(nowIso, nextAttemptAt, msg, nowIso, freshTx.transaction_id);

    if (
      freshTx.transaction_status !== 'UNKNOWN' &&
      canTransitionTransaction(freshTx.transaction_status, 'UNKNOWN')
    ) {
      txDb
        .prepare(
          `UPDATE transactions
           SET transaction_status = 'UNKNOWN',
               supplier_status = 'UNKNOWN',
               supplier_reference = ?,
               supplier_message = ?,
               updated_at = ?
           WHERE transaction_id = ?`
        )
        .run(refId, msg, nowIso, freshTx.transaction_id);

      txDb
        .prepare(
          `INSERT INTO transaction_status_history (transaction_id, old_status, new_status, source, description, created_at)
           VALUES (?, ?, 'UNKNOWN', 'DIGIFLAZZ_WEBHOOK', ?, ?)`
        )
        .run(
          freshTx.transaction_id,
          freshTx.transaction_status,
          `Webhook Digiflazz (${payload.event}): status UNKNOWN (${msg})`,
          nowIso
        );
    }

    const updatedTx = txDb
      .prepare('SELECT * FROM transactions WHERE transaction_id = ?')
      .get(freshTx.transaction_id) as TransactionRow;
    return { kind: 'UNKNOWN', tx: updatedTx };
  }, db);

  if (outcome.kind === 'STALE') {
    return {
      ok: true,
      statusCode: 200,
      ignored: true,
      transactionId: outcome.tx.transaction_id,
      transactionStatus: outcome.tx.transaction_status,
      reason: 'Stale ref_id',
    };
  }

  if (outcome.kind === 'ALREADY_FINALIZED') {
    return {
      ok: true,
      statusCode: 200,
      alreadyProcessed: true,
      transactionId: outcome.tx.transaction_id,
      transactionStatus: outcome.tx.transaction_status,
    };
  }

  if (outcome.kind === 'SUCCESS') {
    emitSupplierSuccessEffects(
      outcome.tx,
      outcome.cusCode,
      { sn: outcome.tx.supplier_sn ?? null, refId: outcome.tx.supplier_reference ?? refId },
      nowIso
    );
    return {
      ok: true,
      statusCode: 200,
      transactionId: outcome.tx.transaction_id,
      transactionStatus: 'SUCCESS',
    };
  }

  if (outcome.kind === 'FAILED') {
    let refundStatusText = outcome.existingRefund ? 'Sudah direfund sebelumnya' : 'Belum direfund';
    if (outcome.existingRefund) {
      transitionTransactionStatus(
        outcome.tx.transaction_id,
        'REFUNDED',
        'DIGIFLAZZ_WEBHOOK',
        'Webhook gagal setelah tembak ulang; kredit refund internal sebelumnya tetap berlaku',
        { completedAt: nowIso }
      );
    } else {
      const refRes = processAutomaticRefund(
        outcome.tx.transaction_id,
        'DIGIFLAZZ_WEBHOOK_FAILURE',
        payload.message || 'Transaksi gagal definitif di supplier (webhook)'
      );
      refundStatusText = refRes.ok
        ? `Auto-refund Rp${(refRes.amount ?? outcome.tx.payment_amount).toLocaleString('id-ID')} dicatat ke saldo user`
        : 'Belum direfund (perlu cek manual)';
    }

    emitFailedDigiflazzLogToGroups({
      eventKey: `webhook-${refId}`,
      transactionId: outcome.tx.transaction_id,
      customerDisplayId: resolveCustomerDisplayId(outcome.tx.customer_id, outcome.tx.platform),
      platform: outcome.tx.platform,
      productSku: outcome.tx.product_sku_snapshot,
      productName: outcome.tx.product_name_snapshot,
      destination: outcome.tx.destination,
      paymentAmount: outcome.tx.payment_amount,
      supplierReference: refId,
      supplierMessage: payload.message || 'Transaksi gagal definitif (webhook)',
      refundStatusText,
      failedAt: nowIso,
    });

    const finalTx = db
      .prepare('SELECT transaction_status FROM transactions WHERE transaction_id = ?')
      .get(outcome.tx.transaction_id) as { transaction_status: string } | undefined;
    return {
      ok: true,
      statusCode: 200,
      transactionId: outcome.tx.transaction_id,
      transactionStatus: finalTx?.transaction_status || 'FAILED',
    };
  }

  if (outcome.kind === 'PENDING') {
    if (outcome.transitioned) {
      emitTransactionLogToGroups({
        eventKey: 'supplier-pending',
        transactionId: outcome.tx.transaction_id,
        customerDisplayId: resolveCustomerDisplayId(outcome.tx.customer_id, outcome.tx.platform),
        productName: outcome.tx.product_name_snapshot,
        destination: outcome.tx.destination,
        platform: outcome.tx.platform,
        amount: outcome.tx.payment_amount,
        status: 'SUPPLIER_PENDING',
        note: `Webhook Digiflazz (${payload.event}): menunggu hasil supplier`,
      });
    }
    return {
      ok: true,
      statusCode: 200,
      transactionId: outcome.tx.transaction_id,
      transactionStatus: outcome.tx.transaction_status,
    };
  }

  return {
    ok: true,
    statusCode: 200,
    transactionId: outcome.tx.transaction_id,
    transactionStatus: outcome.tx.transaction_status,
  };
}


