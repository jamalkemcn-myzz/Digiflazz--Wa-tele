import crypto from 'node:crypto';
import { getDb, withTransaction } from '../database/connection';
import {
  canTransitionTransaction,
  isEligibleForInternalRefund,
  type PaymentStatus,
  type SupplierStatus,
  type TransactionStatus,
} from '../domain/state-machine';
import { recordAuditLog } from './audit.service';
import { refundLoyaltyPointsForTransactionInTx } from './loyalty.service';
import {
  emitServiceLogToGroups,
  emitTransactionLogToGroups,
  enqueueNotification,
  notifyCustomerForTransaction,
} from './notification.service';
import {
  getCustomerDisplayMap,
  getCustomerRefundCreditTotal,
  resolveCustomerDisplayId,
} from './customer.service';
import { config } from '../config/env';

export interface RefundProcessResult {
  ok: boolean;
  alreadyRefunded?: boolean;
  refundId?: number;
  amount?: number;
  reason?: string;
}

export function checkTransactionRefundEligibility(transactionId: string) {
  const db = getDb();
  const tx = db
    .prepare('SELECT * FROM transactions WHERE transaction_id = ?')
    .get(transactionId) as
    | {
        transaction_id: string;
        customer_id: number;
        payment_status: PaymentStatus;
        supplier_status: SupplierStatus;
        transaction_status: TransactionStatus;
        payment_amount: number;
      }
    | undefined;

  if (!tx) {
    return { found: false, eligible: false, reason: 'Transaksi tidak ditemukan' };
  }

  const existingRefund = db
    .prepare('SELECT id FROM refunds WHERE transaction_id = ?')
    .get(transactionId);

  const check = isEligibleForInternalRefund({
    paymentStatus: tx.payment_status,
    supplierStatus: tx.supplier_status,
    transactionStatus: tx.transaction_status,
    alreadyRefunded: Boolean(existingRefund),
  });

  return {
    found: true,
    eligible: check.eligible,
    reason: check.reason,
    amount: tx.payment_amount,
    alreadyRefunded: Boolean(existingRefund),
  };
}

export function processAutomaticRefund(
  transactionId: string,
  source: string,
  reason = 'Kegagalan definitif dari supplier setelah pembayaran terverifikasi'
): RefundProcessResult {
  const result = withTransaction((txDb) => {
    const tx = txDb
      .prepare(
        `SELECT t.*, c.customer_code
         FROM transactions t
         JOIN customers c ON c.id = t.customer_id
         WHERE t.transaction_id = ?`
      )
      .get(transactionId) as
      | {
          transaction_id: string;
          customer_id: number;
          customer_code: string;
          product_name_snapshot: string;
          destination: string;
          platform: string;
          payment_amount: number;
          payment_status: PaymentStatus;
          supplier_status: SupplierStatus;
          transaction_status: TransactionStatus;
        }
      | undefined;

    if (!tx) {
      return { ok: false, reason: 'Transaksi tidak ditemukan' };
    }

    const existingRefund = txDb
      .prepare('SELECT id, amount FROM refunds WHERE transaction_id = ?')
      .get(transactionId) as { id: number; amount: number } | undefined;

    const eligibility = isEligibleForInternalRefund({
      paymentStatus: tx.payment_status,
      supplierStatus: tx.supplier_status,
      transactionStatus: tx.transaction_status,
      alreadyRefunded: Boolean(existingRefund),
    });

    if (!eligibility.eligible) {
      return {
        ok: false,
        alreadyRefunded: Boolean(existingRefund),
        refundId: existingRefund?.id,
        amount: existingRefund?.amount,
        reason: eligibility.reason,
      };
    }

    if (!canTransitionTransaction(tx.transaction_status, 'REFUNDED')) {
      return { ok: false, reason: `Transisi ke REFUNDED tidak diizinkan dari ${tx.transaction_status}` };
    }

    const now = new Date().toISOString();
    const refundAmount = tx.payment_amount;
    const ledgerId = `LDG-${crypto.randomBytes(6).toString('hex').toUpperCase()}`;

    const refundInsert = txDb
      .prepare(
        `INSERT INTO refunds (transaction_id, customer_id, amount, reason, status, approved_by, created_at, processed_at)
         VALUES (?, ?, ?, ?, 'PROCESSED', ?, ?, ?)`
      )
      .run(transactionId, tx.customer_id, refundAmount, reason, source, now, now);

    txDb
      .prepare(
        `INSERT INTO refund_ledger (ledger_id, customer_id, transaction_id, entry_type, amount, description, actor_id, actor_source, created_at)
         VALUES (?, ?, ?, 'REFUND_CREDIT', ?, ?, ?, ?, ?)`
      )
      .run(
        ledgerId,
        tx.customer_id,
        transactionId,
        refundAmount,
        reason,
        source,
        'SYSTEM_AUTO_REFUND',
        now
      );

    txDb
      .prepare(
        `UPDATE transactions SET transaction_status = 'REFUNDED', completed_at = ?, updated_at = ? WHERE transaction_id = ?`
      )
      .run(now, now, transactionId);

    txDb
      .prepare(
        `INSERT INTO transaction_status_history (transaction_id, old_status, new_status, source, description, created_at)
         VALUES (?, ?, 'REFUNDED', ?, ?, ?)`
      )
      .run(transactionId, tx.transaction_status, source, `Refund internal Rp${refundAmount.toLocaleString('id-ID')}: ${reason}`, now);

    refundLoyaltyPointsForTransactionInTx(txDb, {
      transactionId,
      reason: `Auto-refund transaksi: ${reason}`,
      actorId: source,
      actorSource: 'SYSTEM_AUTO_REFUND',
    });

    return {
      ok: true,
      refundId: Number(refundInsert.lastInsertRowid),
      amount: refundAmount,
      tx,
    };
  });

  if (result.ok && 'tx' in result && result.tx) {
    const tx = result.tx;
    const customerDisplayId = resolveCustomerDisplayId(tx.customer_id, tx.platform);
    recordAuditLog({
      actorId: source,
      actorRole: 'SYSTEM',
      action: 'INTERNAL_REFUND_PROCESSED',
      targetType: 'TRANSACTION',
      targetId: transactionId,
      details: { amount: result.amount, reason },
    });

    notifyCustomerForTransaction({
      transactionId,
      customerId: tx.customer_id,
      eventKey: 'refunded',
      messageType: 'REFUND_PROCESSED',
      text:
        `↩️ REFUND INTERNAL DIPROSES\n` +
        `ID Order : ${transactionId}\n` +
        `Produk   : ${tx.product_name_snapshot}\n` +
        `Tujuan   : ${tx.destination}\n` +
        `Nominal  : Rp ${(result.amount ?? 0).toLocaleString('id-ID')}\n` +
        `Alasan   : ${reason}\n\n` +
        `Saldo kredit refund telah dicatat pada akun Anda (${customerDisplayId}).`,
    });

    emitTransactionLogToGroups({
      eventKey: 'refunded',
      transactionId,
      customerDisplayId,
      productName: tx.product_name_snapshot,
      destination: tx.destination,
      platform: tx.platform,
      amount: result.amount ?? 0,
      status: 'REFUNDED',
      note: `Refund internal dicatat (${reason})`,
    });
  }

  return {
    ok: result.ok,
    alreadyRefunded: result.alreadyRefunded,
    refundId: result.refundId,
    amount: result.amount,
    reason: result.reason,
  };
}

const MAX_MANUAL_BALANCE_AMOUNT = 100_000_000;

function notifyCustomerBalanceCredited(params: {
  customerId: number;
  requestId: string;
  amount: number;
  balanceAfter: number;
  reason: string;
  isTopUp?: boolean;
}): void {
  const db = getDb();
  const identities = db
    .prepare('SELECT platform, platform_user_id FROM customer_identities WHERE customer_id = ?')
    .all(params.customerId) as Array<{ platform: 'WHATSAPP' | 'TELEGRAM' | 'DASHBOARD'; platform_user_id: string }>;

  const title = params.isTopUp ? '💳 *Top Up Saldo Berhasil!*' : '💳 *Saldo Akun Bertambah!*';
  const text =
    `${title}\n\n` +
    `• Nominal Masuk: +Rp${params.amount.toLocaleString('id-ID')}\n` +
    `• Saldo Terbaru: *Rp${params.balanceAfter.toLocaleString('id-ID')}*\n` +
    `• Keterangan: ${params.reason}\n` +
    `• Ref: ${params.requestId}\n\n` +
    `Saldo dapat langsung digunakan untuk transaksi lewat menu *Bayar via Saldo*.`;

  for (const id of identities) {
    if (id.platform === 'WHATSAPP' || id.platform === 'TELEGRAM') {
      enqueueNotification({
        dedupeKey: `baltopup-${id.platform}-${params.requestId}`,
        platform: id.platform,
        recipientId: id.platform_user_id,
        messageType: 'BALANCE_TOPUP_CREDITED',
        payload: { text },
        urgent: true,
      });
    }
  }
}

export function applyManualRefundOrAdjustment(
  input: {
    customerId: number;
    transactionId?: string | null;
    entryType: 'MANUAL_ADJUSTMENT_CREDIT' | 'MANUAL_ADJUSTMENT_DEBIT';
    amount: number;
    reason: string;
  },
  actor: { id: string; role: string }
): { ledgerId: string; balanceBefore: number; balanceAfter: number } {
  const reason = input.reason.trim();
  if (reason.length < 5) {
    throw new Error('Alasan penyesuaian wajib diisi minimal 5 karakter');
  }
  if (!Number.isFinite(input.amount) || input.amount <= 0 || input.amount > MAX_MANUAL_BALANCE_AMOUNT) {
    throw new Error(`Nominal penyesuaian harus antara Rp1 hingga Rp${MAX_MANUAL_BALANCE_AMOUNT.toLocaleString('id-ID')}`);
  }
  const amount = Math.round(input.amount);

  if (input.transactionId) {
    const db = getDb();
    const tx = db
      .prepare('SELECT payment_status, supplier_status, transaction_status FROM transactions WHERE transaction_id = ?')
      .get(input.transactionId) as
      | { payment_status: PaymentStatus; supplier_status: SupplierStatus; transaction_status: TransactionStatus }
      | undefined;
    if (!tx) throw new Error('Transaction ID referensi tidak ditemukan');
    if (
      input.entryType === 'MANUAL_ADJUSTMENT_CREDIT' &&
      (tx.supplier_status === 'PENDING' ||
        tx.supplier_status === 'PROCESSING' ||
        tx.supplier_status === 'UNKNOWN' ||
        tx.transaction_status === 'UNKNOWN')
    ) {
      throw new Error(
        'Penyesuaian kredit refund dilarang ketika transaksi supplier masih PENDING, PROCESSING, atau UNKNOWN'
      );
    }
  }

  const balanceBefore = getCustomerRefundCreditTotal(input.customerId);
  if (input.entryType === 'MANUAL_ADJUSTMENT_DEBIT' && balanceBefore - amount < 0) {
    throw new Error('Saldo kredit refund pelanggan tidak boleh menjadi negatif');
  }

  const ledgerId = `LDG-${crypto.randomBytes(6).toString('hex').toUpperCase()}`;
  const now = new Date().toISOString();

  withTransaction((txDb) => {
    const cus = txDb.prepare('SELECT id FROM customers WHERE id = ?').get(input.customerId);
    if (!cus) throw new Error('Pelanggan tidak ditemukan');

    txDb
      .prepare(
        `INSERT INTO refund_ledger (ledger_id, customer_id, transaction_id, entry_type, amount, description, actor_id, actor_source, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        ledgerId,
        input.customerId,
        input.transactionId ?? null,
        input.entryType,
        amount,
        reason,
        actor.id,
        `ADMIN_${actor.role}`,
        now
      );
  });

  const balanceAfter = getCustomerRefundCreditTotal(input.customerId);

  recordAuditLog({
    actorId: actor.id,
    actorRole: actor.role,
    action: 'REFUND_LEDGER_ADJUSTED',
    targetType: 'REFUND_LEDGER',
    targetId: ledgerId,
    details: {
      customerId: input.customerId,
      transactionId: input.transactionId ?? null,
      entryType: input.entryType,
      amount,
      balanceBefore,
      balanceAfter,
      reason,
    },
  });

  return { ledgerId, balanceBefore, balanceAfter };
}

export function resolveOwnerTelegramTargets(): string[] {
  const db = getDb();
  const rows = db
    .prepare(
      `SELECT DISTINCT ai.platform_user_id
       FROM admin_identities ai
       JOIN admins a ON a.id = ai.admin_id
       WHERE a.role = 'OWNER' AND a.status = 'ACTIVE' AND ai.platform = 'TELEGRAM'`
    )
    .all() as Array<{ platform_user_id: string }>;

  const targets = new Set<string>();
  for (const r of rows) {
    const clean = (r.platform_user_id || '').trim();
    if (clean) targets.add(clean);
  }
  const envOwnerTg = (config.auth.ownerTelegramId || '').trim();
  if (envOwnerTg) targets.add(envOwnerTg);
  return Array.from(targets);
}

export interface BalanceAdjustmentRequestRow {
  id: number;
  request_id: string;
  customer_id: number;
  transaction_id: string | null;
  entry_type: 'MANUAL_ADJUSTMENT_CREDIT' | 'MANUAL_ADJUSTMENT_DEBIT';
  amount: number;
  reason: string;
  requested_by_actor: string;
  requested_by_role: string;
  requested_platform: 'DASHBOARD' | 'TELEGRAM' | 'WHATSAPP' | 'SYSTEM';
  status: 'PENDING' | 'APPROVED' | 'REJECTED';
  approved_by: string | null;
  decision_note: string | null;
  ledger_id: string | null;
  created_at: string;
  decided_at: string | null;
}

export interface BalanceAdjustmentSubmitResult {
  status: 'APPROVED' | 'PENDING';
  autoApproved: boolean;
  requestId: string;
  customerDisplayId: string;
  ledgerId?: string;
  balanceBefore?: number;
  balanceAfter?: number;
  ownerTargetsCount?: number;
}

export function submitBalanceAdjustment(
  input: {
    customerId: number;
    transactionId?: string | null;
    entryType: 'MANUAL_ADJUSTMENT_CREDIT' | 'MANUAL_ADJUSTMENT_DEBIT';
    amount: number;
    reason: string;
    kind?: 'TOPUP' | 'ADJUSTMENT';
  },
  actor: {
    id: string;
    role: string;
    platform: 'TELEGRAM' | 'DASHBOARD' | 'WHATSAPP';
    telegramUserId?: string;
  }
): BalanceAdjustmentSubmitResult {
  const reason = input.reason.trim();
  if (reason.length < 5) {
    throw new Error('Alasan penyesuaian wajib diisi minimal 5 karakter');
  }
  if (!Number.isFinite(input.amount) || input.amount <= 0 || input.amount > MAX_MANUAL_BALANCE_AMOUNT) {
    throw new Error(`Nominal harus antara Rp1 hingga Rp${MAX_MANUAL_BALANCE_AMOUNT.toLocaleString('id-ID')}`);
  }
  const amount = Math.round(input.amount);
  const isTopUp = input.kind === 'TOPUP' && input.entryType === 'MANUAL_ADJUSTMENT_CREDIT';
  const db = getDb();

  const cus = db.prepare('SELECT id FROM customers WHERE id = ?').get(input.customerId) as { id: number } | undefined;
  if (!cus) throw new Error('Pelanggan tidak ditemukan');

  if (input.transactionId) {
    const tx = db
      .prepare('SELECT payment_status, supplier_status, transaction_status FROM transactions WHERE transaction_id = ?')
      .get(input.transactionId) as
      | { payment_status: PaymentStatus; supplier_status: SupplierStatus; transaction_status: TransactionStatus }
      | undefined;
    if (!tx) throw new Error('Transaction ID referensi tidak ditemukan');
    if (
      input.entryType === 'MANUAL_ADJUSTMENT_CREDIT' &&
      (tx.supplier_status === 'PENDING' ||
        tx.supplier_status === 'PROCESSING' ||
        tx.supplier_status === 'UNKNOWN' ||
        tx.transaction_status === 'UNKNOWN')
    ) {
      throw new Error(
        'Penyesuaian kredit refund dilarang ketika transaksi supplier masih PENDING, PROCESSING, atau UNKNOWN'
      );
    }
  }

  const currentBal = getCustomerRefundCreditTotal(input.customerId);
  if (input.entryType === 'MANUAL_ADJUSTMENT_DEBIT' && currentBal - amount < 0) {
    throw new Error('Saldo kredit refund pelanggan tidak boleh menjadi negatif');
  }

  const customerDisplayId = resolveCustomerDisplayId(input.customerId);
  const requestId = `REQ-${crypto.randomBytes(5).toString('hex').toUpperCase()}`;
  const now = new Date().toISOString();

  // Direct auto-approval ONLY when requested directly by OWNER via Telegram
  if (actor.role === 'OWNER' && actor.platform === 'TELEGRAM') {
    const execRes = applyManualRefundOrAdjustment(input, { id: actor.id, role: actor.role });

    db.prepare(
      `INSERT INTO balance_adjustment_requests
       (request_id, customer_id, transaction_id, entry_type, amount, reason, requested_by_actor, requested_by_role, requested_platform, status, approved_by, decision_note, ledger_id, created_at, decided_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'TELEGRAM', 'APPROVED', ?, ?, ?, ?, ?)`
    ).run(
      requestId,
      input.customerId,
      input.transactionId ?? null,
      input.entryType,
      amount,
      reason,
      actor.id,
      actor.role,
      actor.id,
      'Auto-disetujui langsung (Owner via Telegram)',
      execRes.ledgerId,
      now,
      now
    );

    if (input.entryType === 'MANUAL_ADJUSTMENT_CREDIT') {
      notifyCustomerBalanceCredited({
        customerId: input.customerId,
        requestId,
        amount,
        balanceAfter: execRes.balanceAfter,
        reason,
        isTopUp,
      });
    }

    return {
      status: 'APPROVED',
      autoApproved: true,
      requestId,
      customerDisplayId,
      ledgerId: execRes.ledgerId,
      balanceBefore: execRes.balanceBefore,
      balanceAfter: execRes.balanceAfter,
    };
  }

  // All non-Owner or non-Telegram requests require explicit Owner ACC via Telegram
  const ownerTgIds = resolveOwnerTelegramTargets();
  if (ownerTgIds.length === 0) {
    throw new Error(
      'ID Telegram Owner belum terdaftar (OWNER_TELEGRAM_ID / admin_identities), sehingga persetujuan Owner via Telegram tidak dapat dikirim.'
    );
  }

  db.prepare(
    `INSERT INTO balance_adjustment_requests
     (request_id, customer_id, transaction_id, entry_type, amount, reason, requested_by_actor, requested_by_role, requested_platform, status, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'PENDING', ?)`
  ).run(
    requestId,
    input.customerId,
    input.transactionId ?? null,
    input.entryType,
    amount,
    reason,
    actor.id,
    actor.role,
    actor.platform,
    now
  );

  const actionLabel =
    input.entryType === 'MANUAL_ADJUSTMENT_CREDIT'
      ? `Tambah Kredit (+Rp${amount.toLocaleString('id-ID')})`
      : `Kurangi Debit (-Rp${amount.toLocaleString('id-ID')})`;

  const approvalText =
    `🔐 PERMINTAAN PERSETUJUAN PENYESUAIAN SALDO\n\n` +
    `ID Request: ${requestId}\n` +
    `Pelanggan: ${customerDisplayId}\n` +
    `Saldo Saat Ini: Rp${currentBal.toLocaleString('id-ID')}\n` +
    `Aksi: ${actionLabel}\n` +
    (input.transactionId ? `Ref Transaksi: ${input.transactionId}\n` : '') +
    `Alasan: ${reason}\n` +
    `Diajukan Oleh: ${actor.id} (${actor.role} · ${actor.platform})\n\n` +
    `Silakan klik tombol di bawah untuk ACC atau Tolak permintaan ini:`;

  for (const ownerTgId of ownerTgIds) {
    enqueueNotification({
      dedupeKey: `balreq-tg-${requestId}-${ownerTgId}`,
      transactionId: input.transactionId ?? null,
      platform: 'TELEGRAM',
      recipientId: ownerTgId,
      messageType: 'OWNER_BALANCE_APPROVAL_REQUEST',
      payload: {
        text: approvalText,
        buttons: [
          [
            { text: '✅ Setujui (ACC)', callbackData: `BAL_ADJ_ACC_${requestId}` },
            { text: '❌ Tolak', callbackData: `BAL_ADJ_REJ_${requestId}` },
          ],
        ],
      },
      urgent: true,
    });
  }

  recordAuditLog({
    actorId: actor.id,
    actorRole: actor.role,
    action: 'BALANCE_ADJUSTMENT_REQUESTED',
    targetType: 'BALANCE_ADJUSTMENT_REQUEST',
    targetId: requestId,
    details: {
      customerId: input.customerId,
      customerDisplayId,
      transactionId: input.transactionId ?? null,
      entryType: input.entryType,
      amount,
      reason,
      platform: actor.platform,
    },
  });

  return {
    status: 'PENDING',
    autoApproved: false,
    requestId,
    customerDisplayId,
    ownerTargetsCount: ownerTgIds.length,
  };
}

export function decideBalanceAdjustmentRequest(params: {
  requestId: string;
  decision: 'APPROVED' | 'REJECTED';
  ownerActor: { id: string; role: string; telegramUserId: string };
  note?: string;
}): {
  alreadyDecided: boolean;
  status: 'APPROVED' | 'REJECTED' | 'PENDING';
  request: BalanceAdjustmentRequestRow;
  customerDisplayId: string;
  ledgerId?: string;
  balanceBefore?: number;
  balanceAfter?: number;
} {
  if (params.ownerActor.role !== 'OWNER') {
    throw new Error('Hanya Owner melalui akun Telegram yang dapat menyetujui atau menolak penyesuaian saldo');
  }

  const now = new Date().toISOString();
  const cleanNote = (params.note || '').trim();

  const txOutcome = withTransaction((txDb) => {
    const reqRow = txDb
      .prepare('SELECT * FROM balance_adjustment_requests WHERE request_id = ?')
      .get(params.requestId) as BalanceAdjustmentRequestRow | undefined;

    if (!reqRow) {
      throw new Error(`Request penyesuaian saldo ${params.requestId} tidak ditemukan`);
    }

    if (reqRow.status !== 'PENDING') {
      return {
        alreadyDecided: true as const,
        status: reqRow.status,
        request: reqRow,
      };
    }

    if (params.decision === 'REJECTED') {
      const upd = txDb
        .prepare(
          `UPDATE balance_adjustment_requests
           SET status = 'REJECTED', approved_by = ?, decision_note = ?, decided_at = ?
           WHERE request_id = ? AND status = 'PENDING'`
        )
        .run(
          params.ownerActor.id,
          cleanNote || 'Ditolak oleh Owner via Telegram',
          now,
          params.requestId
        );
      if (upd.changes !== 1) {
        const latest = txDb
          .prepare('SELECT * FROM balance_adjustment_requests WHERE request_id = ?')
          .get(params.requestId) as BalanceAdjustmentRequestRow;
        return { alreadyDecided: true as const, status: latest.status, request: latest };
      }
      const updated = txDb
        .prepare('SELECT * FROM balance_adjustment_requests WHERE request_id = ?')
        .get(params.requestId) as BalanceAdjustmentRequestRow;
      return {
        alreadyDecided: false as const,
        status: 'REJECTED' as const,
        request: updated,
      };
    }

    // APPROVED: verify rules + debit non-negativity + insert immutable ledger entry atomically
    if (reqRow.transaction_id) {
      const tx = txDb
        .prepare('SELECT payment_status, supplier_status, transaction_status FROM transactions WHERE transaction_id = ?')
        .get(reqRow.transaction_id) as
        | { payment_status: PaymentStatus; supplier_status: SupplierStatus; transaction_status: TransactionStatus }
        | undefined;
      if (!tx) throw new Error('Transaction ID referensi tidak ditemukan');
      if (
        reqRow.entry_type === 'MANUAL_ADJUSTMENT_CREDIT' &&
        (tx.supplier_status === 'PENDING' ||
          tx.supplier_status === 'PROCESSING' ||
          tx.supplier_status === 'UNKNOWN' ||
          tx.transaction_status === 'UNKNOWN')
      ) {
        throw new Error(
          'Penyesuaian kredit refund dilarang ketika transaksi supplier masih PENDING, PROCESSING, atau UNKNOWN'
        );
      }
    }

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
      .get(reqRow.customer_id) as { balance: number };
    const balanceBefore = Number(balRow?.balance ?? 0);

    if (reqRow.entry_type === 'MANUAL_ADJUSTMENT_DEBIT' && balanceBefore - reqRow.amount < 0) {
      throw new Error('Saldo kredit refund pelanggan tidak mencukupi untuk debit (tidak boleh negatif)');
    }

    const ledgerId = `LDG-${crypto.randomBytes(6).toString('hex').toUpperCase()}`;
    const upd = txDb
      .prepare(
        `UPDATE balance_adjustment_requests
         SET status = 'APPROVED', approved_by = ?, decision_note = ?, ledger_id = ?, decided_at = ?
         WHERE request_id = ? AND status = 'PENDING'`
      )
      .run(
        params.ownerActor.id,
        cleanNote || 'Disetujui (ACC) oleh Owner via Telegram',
        ledgerId,
        now,
        params.requestId
      );
    if (upd.changes !== 1) {
      const latest = txDb
        .prepare('SELECT * FROM balance_adjustment_requests WHERE request_id = ?')
        .get(params.requestId) as BalanceAdjustmentRequestRow;
      return { alreadyDecided: true as const, status: latest.status, request: latest };
    }

    txDb
      .prepare(
        `INSERT INTO refund_ledger (ledger_id, customer_id, transaction_id, entry_type, amount, description, actor_id, actor_source, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        ledgerId,
        reqRow.customer_id,
        reqRow.transaction_id ?? null,
        reqRow.entry_type,
        reqRow.amount,
        `${reqRow.reason} [ACC Owner · Req ${reqRow.requested_by_actor}]`,
        params.ownerActor.id,
        'OWNER_TELEGRAM_ACC',
        now
      );

    const balanceAfter =
      reqRow.entry_type === 'MANUAL_ADJUSTMENT_CREDIT'
        ? balanceBefore + reqRow.amount
        : balanceBefore - reqRow.amount;

    const updated = txDb
      .prepare('SELECT * FROM balance_adjustment_requests WHERE request_id = ?')
      .get(params.requestId) as BalanceAdjustmentRequestRow;

    return {
      alreadyDecided: false as const,
      status: 'APPROVED' as const,
      request: updated,
      ledgerId,
      balanceBefore,
      balanceAfter,
    };
  });

  const customerDisplayId = resolveCustomerDisplayId(txOutcome.request.customer_id);

  if (!txOutcome.alreadyDecided) {
    recordAuditLog({
      actorId: params.ownerActor.id,
      actorRole: params.ownerActor.role,
      action:
        txOutcome.status === 'APPROVED'
          ? 'BALANCE_ADJUSTMENT_APPROVED'
          : 'BALANCE_ADJUSTMENT_REJECTED',
      targetType: 'BALANCE_ADJUSTMENT_REQUEST',
      targetId: params.requestId,
      details: {
        customerId: txOutcome.request.customer_id,
        customerDisplayId,
        entryType: txOutcome.request.entry_type,
        amount: txOutcome.request.amount,
        ledgerId: txOutcome.ledgerId ?? null,
        requestedBy: txOutcome.request.requested_by_actor,
      },
    });

    emitServiceLogToGroups(
      `balreq-${txOutcome.status.toLowerCase()}-${params.requestId}`,
      txOutcome.status === 'APPROVED'
        ? 'Penyesuaian Saldo Disetujui (ACC Owner)'
        : 'Penyesuaian Saldo Ditolak Owner',
      `Req ${params.requestId} | User: ${customerDisplayId} | Nominal: Rp${txOutcome.request.amount.toLocaleString('id-ID')} | Oleh: ${txOutcome.request.requested_by_actor}`
    );

    if (
      txOutcome.status === 'APPROVED' &&
      txOutcome.request.entry_type === 'MANUAL_ADJUSTMENT_CREDIT'
    ) {
      notifyCustomerBalanceCredited({
        customerId: txOutcome.request.customer_id,
        requestId: params.requestId,
        amount: txOutcome.request.amount,
        balanceAfter: txOutcome.balanceAfter ?? 0,
        reason: txOutcome.request.reason,
        isTopUp: /top\s*up/i.test(txOutcome.request.reason),
      });
    }

    // Notify requester via Telegram if initiated from Telegram by a different admin
    if (
      txOutcome.request.requested_platform === 'TELEGRAM' &&
      txOutcome.request.requested_by_actor.startsWith('TG:')
    ) {
      const requesterTgId = txOutcome.request.requested_by_actor.slice(3).trim();
      if (requesterTgId && requesterTgId !== params.ownerActor.telegramUserId) {
        enqueueNotification({
          dedupeKey: `balreq-res-tg-${params.requestId}`,
          transactionId: txOutcome.request.transaction_id,
          platform: 'TELEGRAM',
          recipientId: requesterTgId,
          messageType: 'BALANCE_ADJUSTMENT_DECISION',
          payload: {
            text:
              txOutcome.status === 'APPROVED'
                ? `✅ Permintaan Penyesuaian Saldo ${params.requestId} DISETUJUI (ACC) oleh Owner.\nUser: ${customerDisplayId}\nNominal: Rp${txOutcome.request.amount.toLocaleString('id-ID')}\nID Ledger: ${txOutcome.ledgerId}`
                : `❌ Permintaan Penyesuaian Saldo ${params.requestId} DITOLAK oleh Owner.\nUser: ${customerDisplayId}\nNominal: Rp${txOutcome.request.amount.toLocaleString('id-ID')}`,
          },
          urgent: true,
        });
      }
    }
  }

  return {
    ...txOutcome,
    customerDisplayId,
  };
}

export function listBalanceAdjustmentRequests(page = 1, limit = 25) {
  const db = getDb();
  const safePage = Math.max(1, page);
  const safeLimit = Math.min(100, Math.max(1, limit));
  const offset = (safePage - 1) * safeLimit;

  const total = (db.prepare('SELECT COUNT(*) as cnt FROM balance_adjustment_requests').get() as { cnt: number }).cnt;
  const rows = db
    .prepare(
      `SELECT r.*, c.customer_code
       FROM balance_adjustment_requests r
       JOIN customers c ON c.id = r.customer_id
       ORDER BY r.id DESC LIMIT ? OFFSET ?`
    )
    .all(safeLimit, offset) as Array<BalanceAdjustmentRequestRow & { customer_code: string }>;

  const displayMap = getCustomerDisplayMap(rows.map((r) => r.customer_id));
  const items = rows.map((r) => ({
    ...r,
    customer_display_id: displayMap.get(r.customer_id) || `User#${r.customer_id}`,
  }));

  return {
    items,
    pagination: {
      page: safePage,
      limit: safeLimit,
      total,
      totalPages: Math.max(1, Math.ceil(total / safeLimit)),
    },
  };
}

export function listRefunds(page = 1, limit = 25) {
  const db = getDb();
  const safePage = Math.max(1, page);
  const safeLimit = Math.min(100, Math.max(1, limit));
  const offset = (safePage - 1) * safeLimit;

  const total = (db.prepare('SELECT COUNT(*) as cnt FROM refunds').get() as { cnt: number }).cnt;
  const rows = db
    .prepare(
      `SELECT r.*, c.customer_code, t.product_name_snapshot, t.supplier_status, t.payment_status
       FROM refunds r
       JOIN customers c ON c.id = r.customer_id
       JOIN transactions t ON t.transaction_id = r.transaction_id
       ORDER BY r.id DESC LIMIT ? OFFSET ?`
    )
    .all(safeLimit, offset) as Array<{ customer_id: number; [key: string]: unknown }>;

  const displayMap = getCustomerDisplayMap(rows.map((r) => r.customer_id));
  const items = rows.map((r) => ({
    ...r,
    customer_display_id: displayMap.get(r.customer_id) || `User#${r.customer_id}`,
  }));

  return {
    items,
    pagination: {
      page: safePage,
      limit: safeLimit,
      total,
      totalPages: Math.max(1, Math.ceil(total / safeLimit)),
    },
  };
}

export function listRefundLedger(page = 1, limit = 30) {
  const db = getDb();
  const safePage = Math.max(1, page);
  const safeLimit = Math.min(100, Math.max(1, limit));
  const offset = (safePage - 1) * safeLimit;

  const total = (db.prepare('SELECT COUNT(*) as cnt FROM refund_ledger').get() as { cnt: number }).cnt;
  const rows = db
    .prepare(
      `SELECT rl.*, c.customer_code
       FROM refund_ledger rl
       JOIN customers c ON c.id = rl.customer_id
       ORDER BY rl.id DESC LIMIT ? OFFSET ?`
    )
    .all(safeLimit, offset) as Array<{ customer_id: number; [key: string]: unknown }>;

  const displayMap = getCustomerDisplayMap(rows.map((r) => r.customer_id));
  const items = rows.map((r) => ({
    ...r,
    customer_display_id: displayMap.get(r.customer_id) || `User#${r.customer_id}`,
  }));

  return {
    items,
    pagination: {
      page: safePage,
      limit: safeLimit,
      total,
      totalPages: Math.max(1, Math.ceil(total / safeLimit)),
    },
  };
}

export interface CustomerBalanceLedgerEntry {
  ledger_id: string;
  transaction_id: string | null;
  entry_type:
    | 'REFUND_CREDIT'
    | 'MANUAL_ADJUSTMENT_CREDIT'
    | 'MANUAL_ADJUSTMENT_DEBIT'
    | 'ORDER_PAYMENT_DEBIT'
    | 'REFERRAL_COMMISSION_CREDIT';
  amount: number;
  description: string;
  created_at: string;
}

export function getCustomerBalanceLedgerPaginated(
  customerId: number,
  page = 1,
  limit = 5
): {
  balance: number;
  items: CustomerBalanceLedgerEntry[];
  pagination: {
    page: number;
    limit: number;
    total: number;
    totalPages: number;
  };
} {
  const db = getDb();
  const safeLimit = Math.max(1, Math.min(20, Math.floor(limit)));
  const totalRow = db
    .prepare('SELECT COUNT(*) as cnt FROM refund_ledger WHERE customer_id = ?')
    .get(customerId) as { cnt: number };
  const total = Number(totalRow?.cnt || 0);
  const totalPages = Math.max(1, Math.ceil(total / safeLimit));
  const safePage = Math.max(1, Math.min(totalPages, Math.floor(page)));
  const offset = (safePage - 1) * safeLimit;

  const items = db
    .prepare(
      `SELECT ledger_id, transaction_id, entry_type, amount, description, created_at
       FROM refund_ledger
       WHERE customer_id = ?
       ORDER BY id DESC
       LIMIT ? OFFSET ?`
    )
    .all(customerId, safeLimit, offset) as CustomerBalanceLedgerEntry[];

  const balance = getCustomerRefundCreditTotal(customerId);

  return {
    balance,
    items,
    pagination: {
      page: safePage,
      limit: safeLimit,
      total,
      totalPages,
    },
  };
}
