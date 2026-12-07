import crypto from 'node:crypto';
import { getDb, withTransaction } from '../database/connection';
import { config } from '../config/env';
import { logger } from '../logging/logger';
import { recordAuditLog } from './audit.service';
import { getSetting } from './settings.service';
import {
  formatIdentitiesDisplayId,
  resolveCustomerDisplayId,
  resolveOrCreateCustomer,
  findCustomerByPlatform,
} from './customer.service';
import {
  emitServiceLogToGroups,
  enqueueNotification,
  getEffectiveTelegramBotUsername,
  getEffectiveWhatsappBotPhone,
} from './notification.service';

export interface ReferralConfig {
  enabled: boolean;
  referrerBonus: number;
  refereeBonus: number;
  minTransactionAmount: number;
  updatedAt: string | null;
}

export interface CustomerReferralSummary {
  code: string;
  telegramLink: string | null;
  whatsappLink: string | null;
  telegramShareUrl: string | null;
  totalInvited: number;
  qualifiedCount: number;
  pendingCount: number;
  totalBonusEarned: number;
  config: ReferralConfig;
}

export interface ReferralClaimResult {
  claimed: boolean;
  reason?:
    | 'DISABLED'
    | 'INVALID_FORMAT'
    | 'CODE_NOT_FOUND'
    | 'SELF_REFERRAL'
    | 'ALREADY_REFERRED'
    | 'NOT_NEW_CUSTOMER'
    | 'CIRCULAR_REFERRAL'
    | 'DRY_RUN';
  code?: string;
  referrerCustomerId?: number;
  referrerDisplayId?: string;
  refereeBonus?: number;
  minTransactionAmount?: number;
}

export interface ReferralSettlementResult {
  referralId: number;
  referrerCustomerId: number;
  refereeCustomerId: number;
  referrerBonus: number;
  refereeBonus: number;
  transactionId: string;
}

const SETTING_KEYS = {
  enabled: 'referral_enabled',
  referrerBonus: 'referral_referrer_bonus',
  refereeBonus: 'referral_referee_bonus',
  minTxAmount: 'referral_min_tx_amount',
} as const;

const CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';

function generateReferralCodeCandidate(): string {
  const bytes = crypto.randomBytes(6);
  let suffix = '';
  for (let i = 0; i < 6; i++) {
    suffix += CODE_ALPHABET[bytes[i] % CODE_ALPHABET.length];
  }
  return `REF${suffix}`;
}

export function extractReferralCodeFromStartArgs(rawArgs: string | string[]): string | null {
  const tokens = Array.isArray(rawArgs) ? rawArgs : rawArgs.trim().split(/\s+/);
  for (const token of tokens) {
    const clean = token.trim();
    if (!clean) continue;
    const withPrefix = clean.match(/^ref_([A-Za-z0-9]{6,20})$/i);
    if (withPrefix) {
      return withPrefix[1].toUpperCase();
    }
    const bareRef = clean.match(/^(REF[A-Za-z0-9]{5,17})$/i);
    if (bareRef) {
      return bareRef[1].toUpperCase();
    }
  }
  return null;
}

function parseNonNegativeIntSetting(raw: string | null, fallback: number): number {
  if (raw === null || raw === '') return fallback;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || parsed < 0) return fallback;
  return Math.round(parsed);
}

export function getReferralConfig(): ReferralConfig {
  const db = getDb();
  const rows = db
    .prepare(
      `SELECT setting_key, setting_value, updated_at
       FROM settings
       WHERE setting_key IN (?, ?, ?, ?)`
    )
    .all(
      SETTING_KEYS.enabled,
      SETTING_KEYS.referrerBonus,
      SETTING_KEYS.refereeBonus,
      SETTING_KEYS.minTxAmount
    ) as Array<{ setting_key: string; setting_value: string; updated_at: string }>;

  const map = new Map(rows.map((r) => [r.setting_key, r]));
  const enabledRaw = (map.get(SETTING_KEYS.enabled)?.setting_value ?? getSetting(SETTING_KEYS.enabled) ?? 'true')
    .trim()
    .toLowerCase();

  let latestUpdatedAt: string | null = null;
  for (const r of rows) {
    if (!latestUpdatedAt || r.updated_at > latestUpdatedAt) {
      latestUpdatedAt = r.updated_at;
    }
  }

  return {
    enabled: enabledRaw !== 'false' && enabledRaw !== '0' && enabledRaw !== 'off',
    referrerBonus: parseNonNegativeIntSetting(map.get(SETTING_KEYS.referrerBonus)?.setting_value ?? null, 1500),
    refereeBonus: parseNonNegativeIntSetting(map.get(SETTING_KEYS.refereeBonus)?.setting_value ?? null, 500),
    minTransactionAmount: parseNonNegativeIntSetting(map.get(SETTING_KEYS.minTxAmount)?.setting_value ?? null, 10000),
    updatedAt: latestUpdatedAt,
  };
}

export function updateReferralSettings(
  input: {
    enabled?: boolean;
    referrerBonus?: number;
    refereeBonus?: number;
    minTransactionAmount?: number;
  },
  actor: { id: string; role: string }
): ReferralConfig {
  const current = getReferralConfig();

  const nextEnabled = typeof input.enabled === 'boolean' ? input.enabled : current.enabled;
  const nextReferrerBonus =
    input.referrerBonus !== undefined ? Math.round(Number(input.referrerBonus)) : current.referrerBonus;
  const nextRefereeBonus =
    input.refereeBonus !== undefined ? Math.round(Number(input.refereeBonus)) : current.refereeBonus;
  const nextMinTx =
    input.minTransactionAmount !== undefined
      ? Math.round(Number(input.minTransactionAmount))
      : current.minTransactionAmount;

  if (!Number.isFinite(nextReferrerBonus) || nextReferrerBonus < 0 || nextReferrerBonus > 1_000_000) {
    throw new Error('Bonus pengundang harus antara Rp0 hingga Rp1.000.000.');
  }
  if (!Number.isFinite(nextRefereeBonus) || nextRefereeBonus < 0 || nextRefereeBonus > 1_000_000) {
    throw new Error('Bonus teman baru harus antara Rp0 hingga Rp1.000.000.');
  }
  if (!Number.isFinite(nextMinTx) || nextMinTx < 0 || nextMinTx > 10_000_000) {
    throw new Error('Minimal transaksi referral harus antara Rp0 hingga Rp10.000.000.');
  }

  const now = new Date().toISOString();
  withTransaction((txDb) => {
    const upsert = txDb.prepare(
      `INSERT INTO settings (setting_key, setting_value, updated_at)
       VALUES (?, ?, ?)
       ON CONFLICT(setting_key) DO UPDATE SET setting_value = excluded.setting_value, updated_at = excluded.updated_at`
    );
    upsert.run(SETTING_KEYS.enabled, nextEnabled ? 'true' : 'false', now);
    upsert.run(SETTING_KEYS.referrerBonus, String(nextReferrerBonus), now);
    upsert.run(SETTING_KEYS.refereeBonus, String(nextRefereeBonus), now);
    upsert.run(SETTING_KEYS.minTxAmount, String(nextMinTx), now);
  });

  recordAuditLog({
    actorId: actor.id,
    actorRole: actor.role,
    action: 'REFERRAL_SETTINGS_UPDATED',
    targetType: 'SETTINGS',
    targetId: 'referral',
    details: {
      enabled: nextEnabled,
      referrerBonus: nextReferrerBonus,
      refereeBonus: nextRefereeBonus,
      minTransactionAmount: nextMinTx,
    },
  });

  emitServiceLogToGroups(
    `ref-cfg-${Date.now()}`,
    'Pengaturan Program Referral Diperbarui',
    `Status: ${nextEnabled ? 'AKTIF' : 'NONAKTIF'} | Bonus Pengundang: Rp${nextReferrerBonus.toLocaleString('id-ID')} | Bonus Teman: Rp${nextRefereeBonus.toLocaleString('id-ID')} | Min. Belanja: Rp${nextMinTx.toLocaleString('id-ID')} | Oleh: ${actor.id}`
  );

  return getReferralConfig();
}

export function getOrCreateCustomerReferralCode(customerId: number): string {
  return withTransaction((txDb) => {
    const existing = txDb
      .prepare('SELECT code FROM referral_codes WHERE customer_id = ?')
      .get(customerId) as { code: string } | undefined;
    if (existing) return existing.code;

    const now = new Date().toISOString();
    for (let attempt = 0; attempt < 8; attempt++) {
      const candidate = generateReferralCodeCandidate();
      const conflict = txDb
        .prepare('SELECT id FROM referral_codes WHERE code = ?')
        .get(candidate);
      if (conflict) continue;

      txDb
        .prepare('INSERT INTO referral_codes (customer_id, code, created_at) VALUES (?, ?, ?)')
        .run(customerId, candidate, now);
      return candidate;
    }
    throw new Error('Gagal membuat kode referral unik.');
  });
}

export function buildReferralLinks(code: string, cfg?: ReferralConfig): {
  telegramLink: string | null;
  whatsappLink: string | null;
  telegramShareUrl: string | null;
} {
  const tgUser = getEffectiveTelegramBotUsername();
  const waPhone = getEffectiveWhatsappBotPhone();
  const telegramLink = tgUser ? `https://t.me/${tgUser}?start=ref_${code}` : null;
  const whatsappLink = waPhone
    ? `https://wa.me/${waPhone}?text=${encodeURIComponent(`/start ref_${code}`)}`
    : null;

  let telegramShareUrl: string | null = null;
  if (telegramLink) {
    const activeCfg = cfg || getReferralConfig();
    const rewardNote =
      activeCfg.refereeBonus > 0
        ? `Yuk belanja pulsa/data/token murah di ${config.shopName}! Klik link ini dan selesaikan transaksi pertama min. Rp${activeCfg.minTransactionAmount.toLocaleString('id-ID')} untuk dapat bonus saldo Rp${activeCfg.refereeBonus.toLocaleString('id-ID')}:`
        : `Yuk belanja pulsa/data/token praktis di ${config.shopName} lewat bot Telegram ini:`;
    telegramShareUrl = `https://t.me/share/url?url=${encodeURIComponent(telegramLink)}&text=${encodeURIComponent(rewardNote)}`;
  }

  return { telegramLink, whatsappLink, telegramShareUrl };
}

export function getCustomerReferralSummary(params: {
  platform: 'TELEGRAM' | 'WHATSAPP';
  platformUserId: string;
  platformUsername?: string | null;
  dryRun?: boolean;
}): CustomerReferralSummary {
  const cfg = getReferralConfig();

  const resolved = params.dryRun
    ? findCustomerByPlatform({
        platform: params.platform,
        platformUserId: params.platformUserId,
      })
    : resolveOrCreateCustomer({
        platform: params.platform,
        platformUserId: params.platformUserId,
        platformUsername: params.platformUsername ?? null,
      });

  if (!resolved) {
    const demoCode = 'REFDEMO1';
    const links = buildReferralLinks(demoCode, cfg);
    return {
      code: demoCode,
      ...links,
      totalInvited: 0,
      qualifiedCount: 0,
      pendingCount: 0,
      totalBonusEarned: 0,
      config: cfg,
    };
  }

  const db = getDb();
  const existingCodeRow = params.dryRun
    ? (db
        .prepare('SELECT code FROM referral_codes WHERE customer_id = ?')
        .get(resolved.customer.id) as { code: string } | undefined)
    : undefined;

  const code = params.dryRun
    ? existingCodeRow?.code || 'REFDEMO1'
    : getOrCreateCustomerReferralCode(resolved.customer.id);

  const stats = db
    .prepare(
      `SELECT
         COUNT(*) as total_invited,
         SUM(CASE WHEN status = 'QUALIFIED' THEN 1 ELSE 0 END) as qualified_count,
         SUM(CASE WHEN status = 'PENDING' THEN 1 ELSE 0 END) as pending_count
       FROM referrals
       WHERE referrer_customer_id = ?`
    )
    .get(resolved.customer.id) as {
    total_invited: number;
    qualified_count: number | null;
    pending_count: number | null;
  };

  const bonusRow = db
    .prepare(
      `SELECT COALESCE(SUM(amount), 0) as total_bonus
       FROM refund_ledger
       WHERE customer_id = ? AND entry_type = 'REFERRAL_BONUS_CREDIT'`
    )
    .get(resolved.customer.id) as { total_bonus: number };

  const links = buildReferralLinks(code, cfg);

  return {
    code,
    ...links,
    totalInvited: Number(stats?.total_invited || 0),
    qualifiedCount: Number(stats?.qualified_count || 0),
    pendingCount: Number(stats?.pending_count || 0),
    totalBonusEarned: Number(bonusRow?.total_bonus || 0),
    config: cfg,
  };
}

export function tryClaimReferralOnStart(params: {
  refereePlatform: 'TELEGRAM' | 'WHATSAPP';
  refereePlatformUserId: string;
  refereeUsername?: string | null;
  rawStartArg: string | string[];
  dryRun?: boolean;
}): ReferralClaimResult {
  const cfg = getReferralConfig();
  if (!cfg.enabled) {
    return { claimed: false, reason: 'DISABLED' };
  }

  const code = extractReferralCodeFromStartArgs(params.rawStartArg);
  if (!code) {
    return { claimed: false, reason: 'INVALID_FORMAT' };
  }

  if (params.dryRun) {
    return {
      claimed: false,
      reason: 'DRY_RUN',
      code,
      refereeBonus: cfg.refereeBonus,
      minTransactionAmount: cfg.minTransactionAmount,
    };
  }

  const { customer: refereeCustomer } = resolveOrCreateCustomer({
    platform: params.refereePlatform,
    platformUserId: params.refereePlatformUserId,
    platformUsername: params.refereeUsername ?? null,
  });

  const outcome = withTransaction((txDb): ReferralClaimResult => {
    const codeRow = txDb
      .prepare('SELECT customer_id, code FROM referral_codes WHERE UPPER(code) = UPPER(?)')
      .get(code) as { customer_id: number; code: string } | undefined;

    if (!codeRow) {
      return { claimed: false, reason: 'CODE_NOT_FOUND' };
    }

    if (codeRow.customer_id === refereeCustomer.id) {
      return { claimed: false, reason: 'SELF_REFERRAL' };
    }

    const existingRef = txDb
      .prepare('SELECT id FROM referrals WHERE referee_customer_id = ?')
      .get(refereeCustomer.id);
    if (existingRef) {
      return { claimed: false, reason: 'ALREADY_REFERRED' };
    }

    // Prevent circular/mutual referrals
    const circular = txDb
      .prepare('SELECT id FROM referrals WHERE referrer_customer_id = ? AND referee_customer_id = ?')
      .get(refereeCustomer.id, codeRow.customer_id);
    if (circular) {
      return { claimed: false, reason: 'CIRCULAR_REFERRAL' };
    }

    // Only genuine new / zero-transaction customers may attach a referral
    const txCount = (
      txDb
        .prepare('SELECT COUNT(*) as cnt FROM transactions WHERE customer_id = ?')
        .get(refereeCustomer.id) as { cnt: number }
    ).cnt;
    const ledgerCount = (
      txDb
        .prepare('SELECT COUNT(*) as cnt FROM refund_ledger WHERE customer_id = ?')
        .get(refereeCustomer.id) as { cnt: number }
    ).cnt;

    if (txCount > 0 || ledgerCount > 0) {
      return { claimed: false, reason: 'NOT_NEW_CUSTOMER' };
    }

    const now = new Date().toISOString();
    txDb
      .prepare(
        `INSERT INTO referrals
         (referrer_customer_id, referee_customer_id, referral_code, source_platform, status, created_at)
         VALUES (?, ?, ?, ?, 'PENDING', ?)`
      )
      .run(codeRow.customer_id, refereeCustomer.id, codeRow.code, params.refereePlatform, now);

    return {
      claimed: true,
      code: codeRow.code,
      referrerCustomerId: codeRow.customer_id,
      refereeBonus: cfg.refereeBonus,
      minTransactionAmount: cfg.minTransactionAmount,
    };
  });

  if (outcome.claimed && outcome.referrerCustomerId) {
    outcome.referrerDisplayId = resolveCustomerDisplayId(outcome.referrerCustomerId);
    recordAuditLog({
      actorId: resolveCustomerDisplayId(refereeCustomer.id, params.refereePlatform),
      actorRole: 'CUSTOMER',
      action: 'REFERRAL_CLAIMED',
      targetType: 'REFERRAL',
      targetId: outcome.code,
      details: {
        referrerCustomerId: outcome.referrerCustomerId,
        refereeCustomerId: refereeCustomer.id,
        platform: params.refereePlatform,
      },
    });
  }

  return outcome;
}

function enqueueCustomerBonusNotification(params: {
  dedupeKey: string;
  transactionId: string;
  customerId: number;
  preferredPlatform: string;
  text: string;
}): void {
  const db = getDb();
  const identities = db
    .prepare(
      `SELECT platform, platform_user_id
       FROM customer_identities
       WHERE customer_id = ? AND platform IN ('WHATSAPP', 'TELEGRAM')
       ORDER BY id ASC`
    )
    .all(params.customerId) as Array<{ platform: 'WHATSAPP' | 'TELEGRAM'; platform_user_id: string }>;

  const chosen =
    identities.find((i) => i.platform === params.preferredPlatform) || identities[0];
  if (!chosen) return;

  enqueueNotification({
    dedupeKey: params.dedupeKey,
    transactionId: params.transactionId,
    platform: chosen.platform,
    recipientId: chosen.platform_user_id,
    messageType: 'REFERRAL_REWARD',
    payload: { text: params.text },
    urgent: true,
  });
}

export function settleReferralRewardOnTxSuccess(tx: {
  transaction_id: string;
  customer_id: number;
  payment_amount: number;
  platform: string;
}): ReferralSettlementResult | null {
  const cfg = getReferralConfig();
  if (!cfg.enabled) return null;
  if (tx.payment_amount < cfg.minTransactionAmount) return null;

  const settled = withTransaction((txDb): ReferralSettlementResult | null => {
    const pendingRef = txDb
      .prepare(
        `SELECT id, referrer_customer_id, referee_customer_id, referral_code, source_platform, status
         FROM referrals
         WHERE referee_customer_id = ? AND status = 'PENDING'
         LIMIT 1`
      )
      .get(tx.customer_id) as
      | {
          id: number;
          referrer_customer_id: number;
          referee_customer_id: number;
          referral_code: string;
          source_platform: string;
          status: string;
        }
      | undefined;

    if (!pendingRef) return null;
    if (pendingRef.referrer_customer_id === tx.customer_id) return null;

    const now = new Date().toISOString();
    const upd = txDb
      .prepare(
        `UPDATE referrals
         SET status = 'QUALIFIED',
             qualified_transaction_id = ?,
             referrer_reward_amount = ?,
             referee_reward_amount = ?,
             qualified_at = ?
         WHERE id = ? AND status = 'PENDING'`
      )
      .run(tx.transaction_id, cfg.referrerBonus, cfg.refereeBonus, now, pendingRef.id);

    if (upd.changes !== 1) return null;

    if (cfg.referrerBonus > 0) {
      const refLedgerId = `LDG-${crypto.randomBytes(6).toString('hex').toUpperCase()}`;
      txDb
        .prepare(
          `INSERT INTO refund_ledger
           (ledger_id, customer_id, transaction_id, entry_type, amount, description, actor_id, actor_source, created_at)
           VALUES (?, ?, ?, 'REFERRAL_BONUS_CREDIT', ?, ?, 'REFERRAL_SYSTEM', 'SYSTEM_REFERRAL', ?)`
        )
        .run(
          refLedgerId,
          pendingRef.referrer_customer_id,
          tx.transaction_id,
          cfg.referrerBonus,
          `Bonus referral teman sukses transaksi (${tx.transaction_id})`,
          now
        );
    }

    if (cfg.refereeBonus > 0) {
      const friendLedgerId = `LDG-${crypto.randomBytes(6).toString('hex').toUpperCase()}`;
      txDb
        .prepare(
          `INSERT INTO refund_ledger
           (ledger_id, customer_id, transaction_id, entry_type, amount, description, actor_id, actor_source, created_at)
           VALUES (?, ?, ?, 'REFERRAL_BONUS_CREDIT', ?, ?, 'REFERRAL_SYSTEM', 'SYSTEM_REFERRAL', ?)`
        )
        .run(
          friendLedgerId,
          pendingRef.referee_customer_id,
          tx.transaction_id,
          cfg.refereeBonus,
          `Bonus sambutan referral transaksi pertama (${tx.transaction_id})`,
          now
        );
    }

    txDb
      .prepare(
        `INSERT INTO audit_logs (actor_id, actor_role, action, target_type, target_id, details_safe, created_at)
         VALUES ('REFERRAL_SYSTEM', 'SYSTEM', 'REFERRAL_REWARD_GRANTED', 'REFERRAL', ?, ?, ?)`
      )
      .run(
        String(pendingRef.id),
        JSON.stringify({
          transactionId: tx.transaction_id,
          referrerCustomerId: pendingRef.referrer_customer_id,
          refereeCustomerId: pendingRef.referee_customer_id,
          referrerBonus: cfg.referrerBonus,
          refereeBonus: cfg.refereeBonus,
        }),
        now
      );

    return {
      referralId: pendingRef.id,
      referrerCustomerId: pendingRef.referrer_customer_id,
      refereeCustomerId: pendingRef.referee_customer_id,
      referrerBonus: cfg.referrerBonus,
      refereeBonus: cfg.refereeBonus,
      transactionId: tx.transaction_id,
    };
  });

  if (!settled) return null;

  try {
    if (settled.referrerBonus > 0) {
      enqueueCustomerBonusNotification({
        dedupeKey: `ref-bonus-referrer-${settled.referralId}`,
        transactionId: settled.transactionId,
        customerId: settled.referrerCustomerId,
        preferredPlatform: tx.platform,
        text:
          `🎉 *Bonus Referral Masuk!*\n\n` +
          `Teman yang Anda undang baru saja menyelesaikan transaksi pertamanya.\n` +
          `• Bonus Saldo Akun: *+Rp${settled.referrerBonus.toLocaleString('id-ID')}*\n\n` +
          `Saldo otomatis bertambah dan bisa langsung dipakai belanja lewat metode *Bayar Pakai Saldo*. Cek menu *Referral & Bonus* untuk link undangan Anda!`,
      });
    }

    if (settled.refereeBonus > 0) {
      enqueueCustomerBonusNotification({
        dedupeKey: `ref-bonus-referee-${settled.referralId}`,
        transactionId: settled.transactionId,
        customerId: settled.refereeCustomerId,
        preferredPlatform: tx.platform,
        text:
          `🎁 *Bonus Sambutan Referral Cair!*\n\n` +
          `Selamat! Transaksi pertama Anda berhasil dan bonus referral *+Rp${settled.refereeBonus.toLocaleString('id-ID')}* telah ditambahkan ke *Saldo Akun* Anda.\n` +
          `Anda juga bisa ikut membagikan link referral Anda sendiri dari menu *Referral & Bonus*.`,
      });
    }

    emitServiceLogToGroups(
      `ref-reward-${settled.referralId}`,
      'Bonus Referral Otomatis Dicairkan',
      `ID Referral #${settled.referralId} | Transaksi: ${settled.transactionId} | Pengundang: +Rp${settled.referrerBonus.toLocaleString('id-ID')} | Teman: +Rp${settled.refereeBonus.toLocaleString('id-ID')}`
    );
  } catch (err) {
    logger.warn('Failed sending referral reward notifications', {
      service: 'referral',
      transactionId: settled.transactionId,
      details: { error: err instanceof Error ? err.message : 'unknown' },
    });
  }

  return settled;
}

export function getAdminReferralOverview(params?: {
  page?: number;
  limit?: number;
  status?: string;
}) {
  const db = getDb();
  const cfg = getReferralConfig();
  const page = Math.max(1, params?.page ?? 1);
  const limit = Math.min(100, Math.max(1, params?.limit ?? 25));
  const offset = (page - 1) * limit;
  const statusFilter = (params?.status || '').trim().toUpperCase();

  const statsRow = db
    .prepare(
      `SELECT
         COUNT(*) as total_referrals,
         SUM(CASE WHEN status = 'QUALIFIED' THEN 1 ELSE 0 END) as qualified_count,
         SUM(CASE WHEN status = 'PENDING' THEN 1 ELSE 0 END) as pending_count,
         COALESCE(SUM(CASE WHEN status = 'QUALIFIED' THEN referrer_reward_amount ELSE 0 END), 0) as total_referrer_bonus,
         COALESCE(SUM(CASE WHEN status = 'QUALIFIED' THEN referee_reward_amount ELSE 0 END), 0) as total_referee_bonus
       FROM referrals`
    )
    .get() as {
    total_referrals: number;
    qualified_count: number | null;
    pending_count: number | null;
    total_referrer_bonus: number;
    total_referee_bonus: number;
  };

  const leaderboardRaw = db
    .prepare(
      `SELECT
         r.referrer_customer_id as customer_id,
         MAX(r.referral_code) as code,
         COUNT(*) as total_invited,
         SUM(CASE WHEN r.status = 'QUALIFIED' THEN 1 ELSE 0 END) as qualified_count,
         COALESCE(SUM(CASE WHEN r.status = 'QUALIFIED' THEN r.referrer_reward_amount ELSE 0 END), 0) as total_earned
       FROM referrals r
       GROUP BY r.referrer_customer_id
       ORDER BY qualified_count DESC, total_invited DESC
       LIMIT 10`
    )
    .all() as Array<{
    customer_id: number;
    code: string;
    total_invited: number;
    qualified_count: number | null;
    total_earned: number;
  }>;

  const where: string[] = [];
  const args: unknown[] = [];
  if (statusFilter && ['PENDING', 'QUALIFIED', 'REJECTED'].includes(statusFilter)) {
    where.push('status = ?');
    args.push(statusFilter);
  }
  const whereSql = where.length > 0 ? `WHERE ${where.join(' AND ')}` : '';

  const totalItems = (
    db.prepare(`SELECT COUNT(*) as cnt FROM referrals ${whereSql}`).get(...args) as { cnt: number }
  ).cnt;

  const itemsRaw = db
    .prepare(
      `SELECT *
       FROM referrals
       ${whereSql}
       ORDER BY id DESC
       LIMIT ? OFFSET ?`
    )
    .all(...args, limit, offset) as Array<{
    id: number;
    referrer_customer_id: number;
    referee_customer_id: number;
    referral_code: string;
    source_platform: 'TELEGRAM' | 'WHATSAPP';
    status: 'PENDING' | 'QUALIFIED' | 'REJECTED';
    qualified_transaction_id: string | null;
    referrer_reward_amount: number;
    referee_reward_amount: number;
    created_at: string;
    qualified_at: string | null;
  }>;

  const customerIds = new Set<number>();
  for (const row of leaderboardRaw) customerIds.add(row.customer_id);
  for (const row of itemsRaw) {
    customerIds.add(row.referrer_customer_id);
    customerIds.add(row.referee_customer_id);
  }

  const displayMap = new Map<number, string>();
  if (customerIds.size > 0) {
    const idsArr = Array.from(customerIds);
    const placeholders = idsArr.map(() => '?').join(',');
    const identityRows = db
      .prepare(
        `SELECT customer_id, platform, platform_user_id
         FROM customer_identities
         WHERE customer_id IN (${placeholders})
         ORDER BY id ASC`
      )
      .all(...idsArr) as Array<{ customer_id: number; platform: string; platform_user_id: string }>;

    const grouped = new Map<number, Array<{ platform: string; platform_user_id: string }>>();
    for (const row of identityRows) {
      const list = grouped.get(row.customer_id) ?? [];
      list.push(row);
      grouped.set(row.customer_id, list);
    }
    for (const id of idsArr) {
      displayMap.set(id, formatIdentitiesDisplayId(grouped.get(id) ?? [], null, id));
    }
  }

  const totalReferrerBonusPaid = Number(statsRow?.total_referrer_bonus || 0);
  const totalRefereeBonusPaid = Number(statsRow?.total_referee_bonus || 0);

  return {
    config: cfg,
    stats: {
      totalReferrals: Number(statsRow?.total_referrals || 0),
      qualifiedCount: Number(statsRow?.qualified_count || 0),
      pendingCount: Number(statsRow?.pending_count || 0),
      totalReferrerBonusPaid,
      totalRefereeBonusPaid,
      totalBonusPaid: totalReferrerBonusPaid + totalRefereeBonusPaid,
    },
    leaderboard: leaderboardRaw.map((row) => ({
      customerId: row.customer_id,
      displayUserId: displayMap.get(row.customer_id) || `User#${row.customer_id}`,
      code: row.code,
      totalInvited: Number(row.total_invited || 0),
      qualifiedCount: Number(row.qualified_count || 0),
      totalEarned: Number(row.total_earned || 0),
    })),
    items: itemsRaw.map((row) => ({
      id: row.id,
      referrerCustomerId: row.referrer_customer_id,
      referrerDisplayId: displayMap.get(row.referrer_customer_id) || `User#${row.referrer_customer_id}`,
      refereeCustomerId: row.referee_customer_id,
      refereeDisplayId: displayMap.get(row.referee_customer_id) || `User#${row.referee_customer_id}`,
      referralCode: row.referral_code,
      sourcePlatform: row.source_platform,
      status: row.status,
      qualifiedTransactionId: row.qualified_transaction_id,
      referrerRewardAmount: row.referrer_reward_amount,
      refereeRewardAmount: row.referee_reward_amount,
      createdAt: row.created_at,
      qualifiedAt: row.qualified_at,
    })),
    pagination: {
      page,
      limit,
      total: totalItems,
      totalPages: Math.max(1, Math.ceil(totalItems / limit)),
    },
  };
}
