import crypto from 'node:crypto';
import { getDb, withTransaction } from '../database/connection';
import { recordAuditLog } from './audit.service';
import { resolveCustomerDisplayId } from './customer.service';
import { enqueueNotification, getEffectiveTelegramBotUsername } from './notification.service';
import { logger } from '../logging/logger';

export type ReferralCommissionMode = 'PERCENT_MARGIN' | 'FIXED';

export interface ReferralConfig {
  enabled: boolean;
  commissionMode: ReferralCommissionMode;
  commissionPercent: number;
  commissionFixed: number;
  minMargin: number;
  maxCommissionPerTx: number;
  maxRewardedTxPerInvitee: number;
  claimWindowHours: number;
  updatedAt: string | null;
}

export interface ReferralCommissionRow {
  id: number;
  commission_id: string;
  referrer_customer_id: number;
  referred_customer_id: number;
  transaction_id: string;
  transaction_amount: number;
  margin_snapshot: number;
  commission_amount: number;
  ledger_id: string;
  created_at: string;
}

const REFERRAL_CONFIG_KEY = 'referral_config';
const REFERRAL_CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';

const DEFAULT_REFERRAL_CONFIG: ReferralConfig = {
  enabled: true,
  commissionMode: 'PERCENT_MARGIN',
  commissionPercent: 20,
  commissionFixed: 300,
  minMargin: 500,
  maxCommissionPerTx: 2500,
  maxRewardedTxPerInvitee: 0,
  claimWindowHours: 24,
  updatedAt: null,
};

function sanitizeInt(value: unknown, fallback: number, min: number, max: number): number {
  const num = typeof value === 'number' ? value : Number(value);
  if (!Number.isFinite(num)) return fallback;
  return Math.max(min, Math.min(max, Math.floor(num)));
}

export function getReferralConfig(): ReferralConfig {
  const db = getDb();
  const row = db
    .prepare('SELECT setting_value FROM settings WHERE setting_key = ?')
    .get(REFERRAL_CONFIG_KEY) as { setting_value: string } | undefined;
  if (!row?.setting_value) {
    return { ...DEFAULT_REFERRAL_CONFIG };
  }

  try {
    const parsed = JSON.parse(row.setting_value) as Partial<ReferralConfig>;
    return {
      enabled: typeof parsed.enabled === 'boolean' ? parsed.enabled : DEFAULT_REFERRAL_CONFIG.enabled,
      commissionMode: parsed.commissionMode === 'FIXED' ? 'FIXED' : 'PERCENT_MARGIN',
      commissionPercent: sanitizeInt(parsed.commissionPercent, DEFAULT_REFERRAL_CONFIG.commissionPercent, 1, 90),
      commissionFixed: sanitizeInt(parsed.commissionFixed, DEFAULT_REFERRAL_CONFIG.commissionFixed, 1, 100_000),
      minMargin: sanitizeInt(parsed.minMargin, DEFAULT_REFERRAL_CONFIG.minMargin, 0, 1_000_000),
      maxCommissionPerTx: sanitizeInt(
        parsed.maxCommissionPerTx,
        DEFAULT_REFERRAL_CONFIG.maxCommissionPerTx,
        0,
        1_000_000
      ),
      maxRewardedTxPerInvitee: sanitizeInt(
        parsed.maxRewardedTxPerInvitee,
        DEFAULT_REFERRAL_CONFIG.maxRewardedTxPerInvitee,
        0,
        10_000
      ),
      claimWindowHours: sanitizeInt(parsed.claimWindowHours, DEFAULT_REFERRAL_CONFIG.claimWindowHours, 0, 720),
      updatedAt: typeof parsed.updatedAt === 'string' ? parsed.updatedAt : null,
    };
  } catch {
    return { ...DEFAULT_REFERRAL_CONFIG };
  }
}

export function saveReferralConfig(
  input: Partial<{
    enabled: boolean;
    commissionMode: string;
    commissionPercent: number;
    commissionFixed: number;
    minMargin: number;
    maxCommissionPerTx: number;
    maxRewardedTxPerInvitee: number;
    claimWindowHours: number;
  }>,
  actor: { id: string; role: string }
): ReferralConfig {
  const current = getReferralConfig();

  const commissionMode: ReferralCommissionMode =
    input.commissionMode !== undefined
      ? input.commissionMode === 'FIXED'
        ? 'FIXED'
        : input.commissionMode === 'PERCENT_MARGIN'
          ? 'PERCENT_MARGIN'
          : (() => {
              throw new Error('Mode komisi referral tidak valid (gunakan PERCENT_MARGIN atau FIXED)');
            })()
      : current.commissionMode;

  const parseBounded = (
    raw: unknown,
    fallback: number,
    min: number,
    max: number,
    label: string
  ): number => {
    if (raw === undefined) return fallback;
    const n = Number(raw);
    if (!Number.isFinite(n) || !Number.isInteger(n) || n < min || n > max) {
      throw new Error(`${label} wajib berupa bilangan bulat antara ${min} dan ${max}`);
    }
    return n;
  };

  const now = new Date().toISOString();
  const next: ReferralConfig = {
    enabled: typeof input.enabled === 'boolean' ? input.enabled : current.enabled,
    commissionMode,
    commissionPercent: parseBounded(input.commissionPercent, current.commissionPercent, 1, 90, 'Persentase komisi'),
    commissionFixed: parseBounded(input.commissionFixed, current.commissionFixed, 1, 100_000, 'Nominal komisi tetap'),
    minMargin: parseBounded(input.minMargin, current.minMargin, 0, 1_000_000, 'Margin minimum'),
    maxCommissionPerTx: parseBounded(
      input.maxCommissionPerTx,
      current.maxCommissionPerTx,
      0,
      1_000_000,
      'Maksimal komisi per transaksi'
    ),
    maxRewardedTxPerInvitee: parseBounded(
      input.maxRewardedTxPerInvitee,
      current.maxRewardedTxPerInvitee,
      0,
      10_000,
      'Batas transaksi komisi per teman'
    ),
    claimWindowHours: parseBounded(input.claimWindowHours, current.claimWindowHours, 0, 720, 'Batas waktu klaim (jam)'),
    updatedAt: now,
  };

  withTransaction((txDb) => {
    txDb
      .prepare(
        `INSERT INTO settings (setting_key, setting_value, updated_at)
         VALUES (?, ?, ?)
         ON CONFLICT(setting_key) DO UPDATE SET setting_value = excluded.setting_value, updated_at = excluded.updated_at`
      )
      .run(REFERRAL_CONFIG_KEY, JSON.stringify(next), now);
  });

  recordAuditLog({
    actorId: actor.id,
    actorRole: actor.role,
    action: 'REFERRAL_CONFIG_UPDATED',
    targetType: 'SYSTEM_SETTINGS',
    targetId: REFERRAL_CONFIG_KEY,
    details: {
      enabled: next.enabled,
      commissionMode: next.commissionMode,
      commissionPercent: next.commissionPercent,
      commissionFixed: next.commissionFixed,
      minMargin: next.minMargin,
      maxCommissionPerTx: next.maxCommissionPerTx,
      maxRewardedTxPerInvitee: next.maxRewardedTxPerInvitee,
      claimWindowHours: next.claimWindowHours,
    },
  });

  return next;
}

function getCustomerTelegramIdInTx(txDb: ReturnType<typeof getDb>, customerId: number): string | null {
  const row = txDb
    .prepare(
      `SELECT platform_user_id FROM customer_identities
       WHERE customer_id = ? AND platform = 'TELEGRAM'
       ORDER BY id ASC LIMIT 1`
    )
    .get(customerId) as { platform_user_id: string } | undefined;
  const tgId = row?.platform_user_id?.trim() || '';
  return /^\d{4,24}$/.test(tgId) ? tgId : null;
}

export function generateUniqueReferralCodeInTx(
  txDb: ReturnType<typeof getDb>,
  preferredTelegramId?: string | null
): string {
  const cleanTg = (preferredTelegramId || '').trim();
  if (/^\d{4,24}$/.test(cleanTg)) {
    const clash = txDb
      .prepare('SELECT 1 FROM customers WHERE UPPER(referral_code) = ?')
      .get(cleanTg.toUpperCase());
    if (!clash) return cleanTg;
  }
  for (let attempt = 0; attempt < 15; attempt++) {
    const bytes = crypto.randomBytes(6);
    let suffix = '';
    for (let i = 0; i < 6; i++) {
      suffix += REFERRAL_CODE_ALPHABET[bytes[i] % REFERRAL_CODE_ALPHABET.length];
    }
    const candidate = `REF${suffix}`;
    const clash = txDb
      .prepare('SELECT 1 FROM customers WHERE UPPER(referral_code) = ?')
      .get(candidate);
    if (!clash) return candidate;
  }
  return `REF${crypto.randomBytes(5).toString('hex').toUpperCase()}`;
}

export function ensureCustomerReferralCode(customerId: number): string {
  return withTransaction((txDb) => {
    const row = txDb
      .prepare('SELECT referral_code FROM customers WHERE id = ?')
      .get(customerId) as { referral_code: string | null } | undefined;
    if (!row) {
      throw new Error('Pelanggan tidak ditemukan');
    }
    const tgId = getCustomerTelegramIdInTx(txDb, customerId);
    if (!tgId) {
      return '';
    }
    if (row.referral_code === tgId) {
      return tgId;
    }
    const clash = txDb
      .prepare('SELECT id FROM customers WHERE UPPER(referral_code) = ? AND id != ?')
      .get(tgId.toUpperCase(), customerId) as { id: number } | undefined;
    if (!clash) {
      txDb
        .prepare('UPDATE customers SET referral_code = ?, updated_at = ? WHERE id = ?')
        .run(tgId, new Date().toISOString(), customerId);
      return tgId;
    }
    return row.referral_code || '';
  });
}

export function parseReferralCodeInput(rawInput: string): string | null {
  let cleaned = rawInput.trim();
  if (!cleaned) return null;
  cleaned = cleaned.replace(/^[/!.]?(?:referral|reff|ref)\s+/i, '').trim();
  if (/^ref_/i.test(cleaned)) {
    cleaned = cleaned.slice(4).trim();
  }
  cleaned = cleaned.replace(/[^A-Za-z0-9]/g, '').toUpperCase();
  if (cleaned.length < 4 || cleaned.length > 24) return null;
  return cleaned;
}

export function extractReferralStartPayload(rawArgs: string[]): string | null {
  const first = (rawArgs[0] || '').trim();
  if (!first) return null;
  if (/^REF_[A-Za-z0-9]{4,24}$/i.test(first)) {
    return parseReferralCodeInput(first);
  }
  if (/^REF[A-Z0-9]{4,16}$/i.test(first)) {
    return parseReferralCodeInput(first);
  }
  return null;
}

export function buildTelegramReferralShareLink(referralCode: string): string | null {
  const username = getEffectiveTelegramBotUsername();
  const cleanCode = referralCode.trim();
  if (!username || !cleanCode) return null;
  return `https://t.me/${username}?start=ref_${cleanCode}`;
}

export function claimReferralCode(params: {
  customerId: number;
  rawCode: string;
}): {
  ok: boolean;
  alreadyBound?: boolean;
  referralCode?: string;
  referrerCustomerId?: number;
  referrerDisplayId?: string;
  errorMessage?: string;
} {
  const cfg = getReferralConfig();
  if (!cfg.enabled) {
    return {
      ok: false,
      errorMessage: 'Program Referral saat ini sedang dinonaktifkan sementara oleh admin.',
    };
  }

  const normalizedCode = parseReferralCodeInput(params.rawCode);
  if (!normalizedCode) {
    return {
      ok: false,
      errorMessage: 'Format kode referral tidak valid. Contoh kode yang benar: 8306925526.',
    };
  }

  return withTransaction((txDb) => {
    const buyer = txDb
      .prepare('SELECT id, customer_code, status, referral_code, referred_by_customer_id, created_at FROM customers WHERE id = ?')
      .get(params.customerId) as
      | {
          id: number;
          customer_code: string;
          status: string;
          referral_code: string | null;
          referred_by_customer_id: number | null;
          created_at: string;
        }
      | undefined;

    if (!buyer) {
      return { ok: false, errorMessage: 'Akun pelanggan tidak ditemukan.' };
    }
    if (buyer.status === 'SUSPENDED') {
      return { ok: false, errorMessage: 'Akun Anda sedang dinonaktifkan dan tidak dapat mengklaim referral.' };
    }

    const buyerTgId = getCustomerTelegramIdInTx(txDb, buyer.id);
    if (!buyerTgId) {
      return {
        ok: false,
        errorMessage: 'Program Referral khusus hanya tersedia untuk pengguna Telegram.',
      };
    }

    let referrer = txDb
      .prepare('SELECT id, customer_code, status, referral_code, referred_by_customer_id FROM customers WHERE UPPER(referral_code) = ?')
      .get(normalizedCode) as
      | {
          id: number;
          customer_code: string;
          status: string;
          referral_code: string | null;
          referred_by_customer_id: number | null;
        }
      | undefined;

    if (!referrer && /^\d{4,24}$/.test(normalizedCode)) {
      const tgMatch = txDb
        .prepare(
          `SELECT c.id, c.customer_code, c.status, c.referral_code, c.referred_by_customer_id
           FROM customer_identities ci
           JOIN customers c ON c.id = ci.customer_id
           WHERE ci.platform = 'TELEGRAM' AND ci.platform_user_id = ?
           LIMIT 1`
        )
        .get(normalizedCode) as
        | {
            id: number;
            customer_code: string;
            status: string;
            referral_code: string | null;
            referred_by_customer_id: number | null;
          }
        | undefined;
      if (tgMatch) {
        referrer = tgMatch;
      }
    }

    if (!referrer) {
      return { ok: false, errorMessage: `Kode referral "${normalizedCode}" tidak ditemukan.` };
    }

    const referrerTgId = getCustomerTelegramIdInTx(txDb, referrer.id);
    if (!referrerTgId) {
      return {
        ok: false,
        errorMessage: 'Kode referral hanya berlaku untuk akun pengundang Telegram.',
      };
    }

    const effectiveReferrerCode = referrer.referral_code || referrerTgId;

    if (referrer.id === buyer.id) {
      return {
        ok: false,
        errorMessage: 'Anda tidak dapat menggunakan kode referral milik akun sendiri.',
      };
    }

    if (referrer.status !== 'ACTIVE') {
      return {
        ok: false,
        errorMessage: 'Kode referral pengundang saat ini tidak aktif.',
      };
    }

    if (buyer.referred_by_customer_id) {
      if (buyer.referred_by_customer_id === referrer.id) {
        return {
          ok: true,
          alreadyBound: true,
          referralCode: effectiveReferrerCode,
          referrerCustomerId: referrer.id,
          referrerDisplayId: resolveCustomerDisplayId(referrer.id),
        };
      }
      return {
        ok: false,
        errorMessage: 'Akun Anda sudah terhubung dengan pengundang lain sebelumnya.',
      };
    }

    if (referrer.referred_by_customer_id === buyer.id) {
      return {
        ok: false,
        errorMessage: 'Tautan referral dua arah (saling mengundang) tidak diperbolehkan.',
      };
    }

    const txCount = (
      txDb
        .prepare('SELECT COUNT(*) as cnt FROM transactions WHERE customer_id = ?')
        .get(buyer.id) as { cnt: number }
    ).cnt;
    if (txCount > 0) {
      return {
        ok: false,
        errorMessage: 'Kode referral hanya berlaku untuk pengguna baru sebelum memiliki transaksi pertama.',
      };
    }

    if (cfg.claimWindowHours > 0) {
      const joinedMs = new Date(buyer.created_at).getTime();
      if (Number.isFinite(joinedMs)) {
        const elapsedHours = (Date.now() - joinedMs) / (60 * 60 * 1000);
        if (elapsedHours > cfg.claimWindowHours) {
          return {
            ok: false,
            errorMessage: `Batas waktu klaim kode referral (${cfg.claimWindowHours} jam setelah bergabung) telah berakhir.`,
          };
        }
      }
    }

    const now = new Date().toISOString();
    txDb
      .prepare('UPDATE customers SET referred_by_customer_id = ?, referred_at = ?, updated_at = ? WHERE id = ?')
      .run(referrer.id, now, now, buyer.id);

    txDb
      .prepare(
        `INSERT INTO audit_logs (actor_id, actor_role, action, target_type, target_id, details_safe, created_at)
         VALUES (?, 'CUSTOMER', 'REFERRAL_CLAIMED', 'CUSTOMER', ?, ?, ?)`
      )
      .run(
        buyer.customer_code,
        buyer.customer_code,
        JSON.stringify({ referrerCustomerCode: referrer.customer_code, referralCode: effectiveReferrerCode }),
        now
      );

    return {
      ok: true,
      alreadyBound: false,
      referralCode: effectiveReferrerCode,
      referrerCustomerId: referrer.id,
      referrerDisplayId: resolveCustomerDisplayId(referrer.id),
    };
  });
}

export function processReferralCommissionForTransaction(transactionId: string): {
  awarded: boolean;
  reason?: string;
  commissionAmount?: number;
  referrerCustomerId?: number;
  ledgerId?: string;
} {
  const cfg = getReferralConfig();
  if (!cfg.enabled) {
    return { awarded: false, reason: 'DISABLED' };
  }

  const outcome = withTransaction((txDb) => {
    const tx = txDb
      .prepare(
        `SELECT transaction_id, customer_id, product_name_snapshot, payment_amount, margin_snapshot, discount_snapshot, COALESCE(loyalty_discount_snapshot, 0) as loyalty_discount_snapshot, transaction_status
         FROM transactions
         WHERE transaction_id = ?`
      )
      .get(transactionId) as
      | {
          transaction_id: string;
          customer_id: number;
          product_name_snapshot: string;
          payment_amount: number;
          margin_snapshot: number;
          discount_snapshot: number;
          loyalty_discount_snapshot: number;
          transaction_status: string;
        }
      | undefined;

    if (!tx) return { awarded: false as const, reason: 'TX_NOT_FOUND' };
    if (tx.transaction_status !== 'SUCCESS') {
      return { awarded: false as const, reason: 'TX_NOT_SUCCESS' };
    }

    const existingCommission = txDb
      .prepare('SELECT id FROM referral_commissions WHERE transaction_id = ?')
      .get(tx.transaction_id);
    if (existingCommission) {
      return { awarded: false as const, reason: 'ALREADY_REWARDED' };
    }

    const buyer = txDb
      .prepare('SELECT id, customer_code, referred_by_customer_id FROM customers WHERE id = ?')
      .get(tx.customer_id) as
      | { id: number; customer_code: string; referred_by_customer_id: number | null }
      | undefined;
    if (!buyer?.referred_by_customer_id) {
      return { awarded: false as const, reason: 'NO_REFERRER' };
    }

    if (buyer.referred_by_customer_id === buyer.id) {
      return { awarded: false as const, reason: 'SELF_REFERRAL' };
    }

    const referrer = txDb
      .prepare('SELECT id, customer_code, status FROM customers WHERE id = ?')
      .get(buyer.referred_by_customer_id) as
      | { id: number; customer_code: string; status: string }
      | undefined;
    if (!referrer || referrer.status !== 'ACTIVE') {
      return { awarded: false as const, reason: 'REFERRER_INACTIVE' };
    }
    if (!getCustomerTelegramIdInTx(txDb, referrer.id)) {
      return { awarded: false as const, reason: 'REFERRER_NOT_TELEGRAM' };
    }

    if (cfg.maxRewardedTxPerInvitee > 0) {
      const priorCount = (
        txDb
          .prepare(
            `SELECT COUNT(*) as cnt
             FROM referral_commissions
             WHERE referrer_customer_id = ? AND referred_customer_id = ?`
          )
          .get(referrer.id, buyer.id) as { cnt: number }
      ).cnt;
      if (priorCount >= cfg.maxRewardedTxPerInvitee) {
        return { awarded: false as const, reason: 'INVITEE_CAP_REACHED' };
      }
    }

    const netMargin = Math.max(
      0,
      Number(tx.margin_snapshot || 0) - Number(tx.discount_snapshot || 0) - Number(tx.loyalty_discount_snapshot || 0)
    );
    if (netMargin <= 0 || netMargin < cfg.minMargin) {
      return { awarded: false as const, reason: 'MARGIN_TOO_LOW' };
    }

    let commissionAmount =
      cfg.commissionMode === 'FIXED'
        ? Math.floor(cfg.commissionFixed)
        : Math.floor((netMargin * cfg.commissionPercent) / 100);

    if (cfg.maxCommissionPerTx > 0) {
      commissionAmount = Math.min(commissionAmount, cfg.maxCommissionPerTx);
    }
    // Never award more than actual net transaction margin
    commissionAmount = Math.min(commissionAmount, netMargin);

    if (commissionAmount <= 0) {
      return { awarded: false as const, reason: 'ZERO_COMMISSION' };
    }

    const now = new Date().toISOString();
    const ledgerId = `LDG-${crypto.randomBytes(6).toString('hex').toUpperCase()}`;
    const commissionId = `RFC-${crypto.randomBytes(6).toString('hex').toUpperCase()}`;

    txDb
      .prepare(
        `INSERT INTO refund_ledger (ledger_id, customer_id, transaction_id, entry_type, amount, description, actor_id, actor_source, created_at)
         VALUES (?, ?, ?, 'REFERRAL_COMMISSION_CREDIT', ?, ?, 'SYSTEM_REFERRAL', 'REFERRAL_PROGRAM', ?)`
      )
      .run(
        ledgerId,
        referrer.id,
        tx.transaction_id,
        commissionAmount,
        `Komisi referral transaksi sukses ${tx.transaction_id} (${tx.product_name_snapshot})`,
        now
      );

    txDb
      .prepare(
        `INSERT INTO referral_commissions (
           commission_id, referrer_customer_id, referred_customer_id,
           transaction_id, transaction_amount, margin_snapshot, commission_amount,
           ledger_id, created_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        commissionId,
        referrer.id,
        buyer.id,
        tx.transaction_id,
        tx.payment_amount,
        netMargin,
        commissionAmount,
        ledgerId,
        now
      );

    txDb
      .prepare(
        `INSERT INTO audit_logs (actor_id, actor_role, action, target_type, target_id, details_safe, created_at)
         VALUES ('SYSTEM_REFERRAL', 'SYSTEM', 'REFERRAL_COMMISSION_CREDITED', 'TRANSACTION', ?, ?, ?)`
      )
      .run(
        tx.transaction_id,
        JSON.stringify({
          commissionId,
          ledgerId,
          referrerCustomerCode: referrer.customer_code,
          referredCustomerCode: buyer.customer_code,
          netMargin,
          commissionAmount,
        }),
        now
      );

    return {
      awarded: true as const,
      commissionAmount,
      referrerCustomerId: referrer.id,
      ledgerId,
      productName: tx.product_name_snapshot,
      buyerDisplayId: resolveCustomerDisplayId(buyer.id),
    };
  });

  if (!outcome.awarded) {
    return outcome;
  }

  try {
    const db = getDb();
    const identities = db
      .prepare('SELECT platform, platform_user_id FROM customer_identities WHERE customer_id = ?')
      .all(outcome.referrerCustomerId) as Array<{ platform: 'WHATSAPP' | 'TELEGRAM' | 'DASHBOARD'; platform_user_id: string }>;

    const messageText =
      `🤝 *Komisi Referral Masuk!*\n\n` +
      `• Komisi Diterima: *+Rp${outcome.commissionAmount.toLocaleString('id-ID')}*\n` +
      `• Dari Transaksi Teman: ${outcome.productName}\n` +
      `• ID Transaksi: ${transactionId}\n` +
      `• ID Ledger: ${outcome.ledgerId}\n\n` +
      `Komisi telah otomatis ditambahkan ke *Saldo Akun* Anda dan siap dipakai bertransaksi.`;

    for (const identity of identities) {
      if (identity.platform === 'TELEGRAM') {
        enqueueNotification({
          dedupeKey: `ref-comm-${identity.platform}-${transactionId}`,
          transactionId,
          platform: identity.platform,
          recipientId: identity.platform_user_id,
          messageType: 'BALANCE_TOPUP_CREDITED',
          payload: { text: messageText },
          urgent: true,
        });
      }
    }
  } catch (notifyErr) {
    logger.warn('Failed to enqueue referral commission notification', {
      service: 'referral',
      transactionId,
      details: { error: notifyErr instanceof Error ? notifyErr.message : 'unknown' },
    });
  }

  return {
    awarded: true,
    commissionAmount: outcome.commissionAmount,
    referrerCustomerId: outcome.referrerCustomerId,
    ledgerId: outcome.ledgerId,
  };
}

export interface CustomerReferralSummary {
  customerId: number;
  referralCode: string;
  shareLink: string | null;
  referredBy: {
    customerId: number;
    referralCode: string | null;
    displayId: string;
    referredAt: string | null;
  } | null;
  canClaimCode: boolean;
  claimBlockedReason: string | null;
  claimDeadlineAt: string | null;
  stats: {
    totalInvited: number;
    activeInvited: number;
    totalCommissionCount: number;
    totalCommissionEarned: number;
  };
  config: ReferralConfig;
}

export function getCustomerReferralSummary(customerId: number): CustomerReferralSummary {
  const cfg = getReferralConfig();
  const referralCode = ensureCustomerReferralCode(customerId);
  const db = getDb();

  const customer = db
    .prepare('SELECT id, referred_by_customer_id, referred_at, created_at FROM customers WHERE id = ?')
    .get(customerId) as {
    id: number;
    referred_by_customer_id: number | null;
    referred_at: string | null;
    created_at: string;
  };

  let referredBy: CustomerReferralSummary['referredBy'] = null;
  if (customer.referred_by_customer_id) {
    const refRow = db
      .prepare('SELECT id, referral_code FROM customers WHERE id = ?')
      .get(customer.referred_by_customer_id) as { id: number; referral_code: string | null } | undefined;
    if (refRow) {
      referredBy = {
        customerId: refRow.id,
        referralCode: refRow.referral_code,
        displayId: resolveCustomerDisplayId(refRow.id),
        referredAt: customer.referred_at,
      };
    }
  }

  const txCount = (
    db.prepare('SELECT COUNT(*) as cnt FROM transactions WHERE customer_id = ?').get(customerId) as {
      cnt: number;
    }
  ).cnt;

  let claimDeadlineAt: string | null = null;
  let windowExpired = false;
  if (cfg.claimWindowHours > 0) {
    const joinedMs = new Date(customer.created_at).getTime();
    if (Number.isFinite(joinedMs)) {
      const deadlineMs = joinedMs + cfg.claimWindowHours * 60 * 60 * 1000;
      claimDeadlineAt = new Date(deadlineMs).toISOString();
      windowExpired = Date.now() > deadlineMs;
    }
  }

  let canClaimCode = false;
  let claimBlockedReason: string | null = null;
  if (!cfg.enabled) {
    claimBlockedReason = 'Program sedang nonaktif';
  } else if (referredBy) {
    claimBlockedReason = 'Sudah terhubung dengan pengundang';
  } else if (txCount > 0) {
    claimBlockedReason = 'Hanya untuk akun sebelum transaksi pertama';
  } else if (windowExpired) {
    claimBlockedReason = `Batas klaim ${cfg.claimWindowHours} jam telah lewat`;
  } else {
    canClaimCode = true;
  }

  const invitedStats = db
    .prepare(
      `SELECT
         COUNT(*) as total_invited,
         SUM(CASE WHEN EXISTS (
           SELECT 1 FROM transactions t
           WHERE t.customer_id = c.id AND t.transaction_status = 'SUCCESS'
         ) THEN 1 ELSE 0 END) as active_invited
       FROM customers c
       WHERE c.referred_by_customer_id = ?`
    )
    .get(customerId) as { total_invited: number; active_invited: number | null };

  const commStats = db
    .prepare(
      `SELECT
         COUNT(*) as commission_count,
         COALESCE(SUM(commission_amount), 0) as total_earned
       FROM referral_commissions
       WHERE referrer_customer_id = ?`
    )
    .get(customerId) as { commission_count: number; total_earned: number };

  return {
    customerId,
    referralCode,
    shareLink: buildTelegramReferralShareLink(referralCode),
    referredBy,
    canClaimCode,
    claimBlockedReason,
    claimDeadlineAt,
    stats: {
      totalInvited: Number(invitedStats?.total_invited || 0),
      activeInvited: Number(invitedStats?.active_invited || 0),
      totalCommissionCount: Number(commStats?.commission_count || 0),
      totalCommissionEarned: Number(commStats?.total_earned || 0),
    },
    config: cfg,
  };
}

export function getCustomerReferralCommissionsPaginated(
  customerId: number,
  page = 1,
  limit = 5
) {
  const db = getDb();
  const safeLimit = Math.max(1, Math.min(20, Math.floor(limit)));
  const total = (
    db
      .prepare('SELECT COUNT(*) as cnt FROM referral_commissions WHERE referrer_customer_id = ?')
      .get(customerId) as { cnt: number }
  ).cnt;
  const totalPages = Math.max(1, Math.ceil(total / safeLimit));
  const safePage = Math.max(1, Math.min(totalPages, Math.floor(page)));
  const offset = (safePage - 1) * safeLimit;

  const rows = db
    .prepare(
      `SELECT
         rc.commission_id,
         rc.referred_customer_id,
         rc.transaction_id,
         rc.transaction_amount,
         rc.margin_snapshot,
         rc.commission_amount,
         rc.ledger_id,
         rc.created_at,
         t.product_name_snapshot
       FROM referral_commissions rc
       LEFT JOIN transactions t ON t.transaction_id = rc.transaction_id
       WHERE rc.referrer_customer_id = ?
       ORDER BY rc.id DESC
       LIMIT ? OFFSET ?`
    )
    .all(customerId, safeLimit, offset) as Array<{
    commission_id: string;
    referred_customer_id: number;
    transaction_id: string;
    transaction_amount: number;
    margin_snapshot: number;
    commission_amount: number;
    ledger_id: string;
    created_at: string;
    product_name_snapshot: string | null;
  }>;

  const items = rows.map((row) => ({
    ...row,
    referred_display_id: resolveCustomerDisplayId(row.referred_customer_id),
  }));

  return {
    items,
    pagination: {
      page: safePage,
      limit: safeLimit,
      total,
      totalPages,
    },
  };
}

export function getCustomerReferredFriendsPaginated(
  customerId: number,
  page = 1,
  limit = 5
) {
  const db = getDb();
  const safeLimit = Math.max(1, Math.min(20, Math.floor(limit)));
  const total = (
    db
      .prepare('SELECT COUNT(*) as cnt FROM customers WHERE referred_by_customer_id = ?')
      .get(customerId) as { cnt: number }
  ).cnt;
  const totalPages = Math.max(1, Math.ceil(total / safeLimit));
  const safePage = Math.max(1, Math.min(totalPages, Math.floor(page)));
  const offset = (safePage - 1) * safeLimit;

  const rows = db
    .prepare(
      `SELECT
         c.id as customer_id,
         COALESCE(c.referred_at, c.created_at) as joined_at,
         (
           SELECT COUNT(*)
           FROM transactions t
           WHERE t.customer_id = c.id AND t.transaction_status = 'SUCCESS'
         ) as success_tx_count,
         (
           SELECT COUNT(*)
           FROM referral_commissions rc
           WHERE rc.referrer_customer_id = ? AND rc.referred_customer_id = c.id
         ) as rewarded_tx_count,
         (
           SELECT COALESCE(SUM(rc.commission_amount), 0)
           FROM referral_commissions rc
           WHERE rc.referrer_customer_id = ? AND rc.referred_customer_id = c.id
         ) as total_commission_earned
       FROM customers c
       WHERE c.referred_by_customer_id = ?
       ORDER BY COALESCE(c.referred_at, c.created_at) DESC, c.id DESC
       LIMIT ? OFFSET ?`
    )
    .all(customerId, customerId, customerId, safeLimit, offset) as Array<{
    customer_id: number;
    joined_at: string;
    success_tx_count: number;
    rewarded_tx_count: number;
    total_commission_earned: number;
  }>;

  const items = rows.map((row) => ({
    ...row,
    display_id: resolveCustomerDisplayId(row.customer_id),
    success_tx_count: Number(row.success_tx_count || 0),
    rewarded_tx_count: Number(row.rewarded_tx_count || 0),
    total_commission_earned: Number(row.total_commission_earned || 0),
  }));

  return {
    items,
    pagination: {
      page: safePage,
      limit: safeLimit,
      total,
      totalPages,
    },
  };
}

export function getReferralAdminOverview(recentLimit = 25) {
  const db = getDb();
  const cfg = getReferralConfig();

  const summary = db
    .prepare(
      `SELECT
         (SELECT COUNT(DISTINCT referred_by_customer_id) FROM customers WHERE referred_by_customer_id IS NOT NULL) as total_referrers,
         (SELECT COUNT(*) FROM customers WHERE referred_by_customer_id IS NOT NULL) as total_referred_customers,
         (SELECT COUNT(*) FROM referral_commissions) as total_commission_tx,
         (SELECT COALESCE(SUM(commission_amount), 0) FROM referral_commissions) as total_commission_paid`
    )
    .get() as {
    total_referrers: number;
    total_referred_customers: number;
    total_commission_tx: number;
    total_commission_paid: number;
  };

  const recentRows = db
    .prepare(
      `SELECT
         rc.commission_id,
         rc.referrer_customer_id,
         rc.referred_customer_id,
         rc.transaction_id,
         rc.transaction_amount,
         rc.margin_snapshot,
         rc.commission_amount,
         rc.ledger_id,
         rc.created_at,
         t.product_name_snapshot
       FROM referral_commissions rc
       LEFT JOIN transactions t ON t.transaction_id = rc.transaction_id
       ORDER BY rc.id DESC
       LIMIT ?`
    )
    .all(Math.max(1, Math.min(100, recentLimit))) as Array<{
    commission_id: string;
    referrer_customer_id: number;
    referred_customer_id: number;
    transaction_id: string;
    transaction_amount: number;
    margin_snapshot: number;
    commission_amount: number;
    ledger_id: string;
    created_at: string;
    product_name_snapshot: string | null;
  }>;

  const recentCommissions = recentRows.map((row) => ({
    ...row,
    referrer_display_id: resolveCustomerDisplayId(row.referrer_customer_id),
    referred_display_id: resolveCustomerDisplayId(row.referred_customer_id),
  }));

  return {
    config: cfg,
    stats: {
      totalReferrers: Number(summary?.total_referrers || 0),
      totalReferredCustomers: Number(summary?.total_referred_customers || 0),
      totalCommissionTransactions: Number(summary?.total_commission_tx || 0),
      totalCommissionPaid: Number(summary?.total_commission_paid || 0),
    },
    recentCommissions,
  };
}

export function formatReferralRuleSummary(cfg: ReferralConfig): string {
  if (!cfg.enabled) return 'Program Referral sedang dinonaktifkan sementara';
  const rewardPart =
    cfg.commissionMode === 'FIXED'
      ? `Rp${cfg.commissionFixed.toLocaleString('id-ID')} per transaksi teman yang berhasil`
      : 'Komisi saldo otomatis untuk transaksi teman yang memenuhi syarat';
  const capPart =
    cfg.maxRewardedTxPerInvitee > 0
      ? `hingga ${cfg.maxRewardedTxPerInvitee}x transaksi per teman`
      : 'berlaku berkelanjutan tiap transaksi teman';
  return `${rewardPart}, ${capPart}`;
}
