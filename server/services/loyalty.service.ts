import crypto from 'node:crypto';
import type Database from 'better-sqlite3';
import { getDb, withTransaction } from '../database/connection';
import { config } from '../config/env';
import { logger } from '../logging/logger';
import { recordAuditLog } from './audit.service';

export type LoyaltyTier = 'Member' | 'Silver' | 'Gold' | 'Platinum';

export const LOYALTY_TIERS: readonly LoyaltyTier[] = ['Member', 'Silver', 'Gold', 'Platinum'] as const;

export interface LoyaltyTierRule {
  maintainAmount: number;
  upgradeAmount: number;
  earnPer1000: number;
}

export interface LoyaltyConfig {
  enabled: boolean;
  pointValueRupiah: number;
  minRedeemPoints: number;
  maxRedeemMarginPercent: number;
  resetMonth: number;
  resetDay: number;
  tiers: Record<LoyaltyTier, LoyaltyTierRule>;
  updatedAt: string;
}

export interface LoyaltySummary {
  enabled: boolean;
  tier: LoyaltyTier;
  nextTier: LoyaltyTier | null;
  pointsBalance: number;
  pointValueRupiah: number;
  pointsWorthRupiah: number;
  earnPer1000: number;
  cycleMonth: string;
  currentMonthSpend: number;
  maintainTarget: number;
  maintainRemaining: number;
  maintainGraceActive: boolean;
  upgradeWindowStart: string;
  upgradeWindowSpend: number;
  upgradeTarget: number;
  upgradeRemaining: number;
  nextResetYear: number;
  nextResetDateLabel: string;
  tierUpdatedAt: string | null;
}

export interface LoyaltyRedemptionPreview {
  enabled: boolean;
  availablePoints: number;
  pointValueRupiah: number;
  maxUsablePoints: number;
  pointsUsed: number;
  discountAmount: number;
  minRedeemPoints: number;
  maxRedeemMarginPercent: number;
  cappedByMargin: boolean;
  cappedByPaymentFloor: boolean;
}

export interface LoyaltyAdminOverview {
  config: LoyaltyConfig;
  stats: {
    totalActivePoints: number;
    totalEarnedPoints: number;
    totalRedeemedPoints: number;
    tierCounts: Record<LoyaltyTier, number>;
  };
}

const LOYALTY_CONFIG_KEY = 'loyalty_config';

export const DEFAULT_LOYALTY_CONFIG: LoyaltyConfig = {
  enabled: true,
  pointValueRupiah: 1,
  minRedeemPoints: 0,
  maxRedeemMarginPercent: 50,
  resetMonth: 1,
  resetDay: 1,
  tiers: {
    Member: { maintainAmount: 0, upgradeAmount: 0, earnPer1000: 1 },
    Silver: { maintainAmount: 75_000, upgradeAmount: 300_000, earnPer1000: 2 },
    Gold: { maintainAmount: 100_000, upgradeAmount: 400_000, earnPer1000: 3 },
    Platinum: { maintainAmount: 125_000, upgradeAmount: 500_000, earnPer1000: 5 },
  },
  updatedAt: new Date(0).toISOString(),
};

function sanitizeTier(raw: string | null | undefined): LoyaltyTier {
  if (raw === 'Silver' || raw === 'Gold' || raw === 'Platinum' || raw === 'Member') {
    return raw;
  }
  return 'Member';
}

function getTierIndex(tier: LoyaltyTier): number {
  return LOYALTY_TIERS.indexOf(tier);
}

function getNextTier(tier: LoyaltyTier): LoyaltyTier | null {
  const idx = getTierIndex(tier);
  if (idx < 0 || idx >= LOYALTY_TIERS.length - 1) return null;
  return LOYALTY_TIERS[idx + 1];
}

function getPreviousTier(tier: LoyaltyTier): LoyaltyTier {
  const idx = getTierIndex(tier);
  if (idx <= 0) return 'Member';
  return LOYALTY_TIERS[idx - 1];
}

export function getLocalDateParts(date: Date, timeZone = config.timezone): { year: number; month: number; day: number; yearMonth: string } {
  const formatter = new Intl.DateTimeFormat('en-CA', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  });
  const parts = formatter.formatToParts(date);
  const year = Number(parts.find((p) => p.type === 'year')?.value || date.getUTCFullYear());
  const month = Number(parts.find((p) => p.type === 'month')?.value || date.getUTCMonth() + 1);
  const day = Number(parts.find((p) => p.type === 'day')?.value || date.getUTCDate());
  const yearMonth = `${year}-${String(month).padStart(2, '0')}`;
  return { year, month, day, yearMonth };
}

function parseYearMonth(ym: string): { year: number; month: number } | null {
  const m = /^(\d{4})-(\d{2})$/.exec(ym.trim());
  if (!m) return null;
  const year = Number(m[1]);
  const month = Number(m[2]);
  if (!Number.isFinite(year) || !Number.isFinite(month) || month < 1 || month > 12) return null;
  return { year, month };
}

function addMonthsToYearMonth(ym: string, delta: number): string {
  const parsed = parseYearMonth(ym);
  if (!parsed) return ym;
  const total = parsed.year * 12 + (parsed.month - 1) + delta;
  const y = Math.floor(total / 12);
  const m = (total % 12) + 1;
  return `${y}-${String(m).padStart(2, '0')}`;
}

function enumerateMonthsBetween(startInclusive: string, endExclusive: string): string[] {
  const result: string[] = [];
  if (startInclusive >= endExclusive) return result;
  let cursor = startInclusive;
  let guard = 0;
  while (cursor < endExclusive && guard < 120) {
    result.push(cursor);
    cursor = addMonthsToYearMonth(cursor, 1);
    guard++;
  }
  return result;
}

function getMonthNameIndonesian(month: number): string {
  const names = [
    'Januari', 'Februari', 'Maret', 'April', 'Mei', 'Juni',
    'Juli', 'Agustus', 'September', 'Oktober', 'November', 'Desember',
  ];
  return names[Math.max(0, Math.min(11, month - 1))] || 'Januari';
}

function normalizeTierRule(raw: unknown, fallback: LoyaltyTierRule): LoyaltyTierRule {
  const obj = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {};
  const maintainAmount = Math.max(0, Math.round(Number(obj.maintainAmount ?? fallback.maintainAmount)));
  const upgradeAmount = Math.max(0, Math.round(Number(obj.upgradeAmount ?? fallback.upgradeAmount)));
  const earnPer1000 = Math.max(0, Math.round(Number(obj.earnPer1000 ?? fallback.earnPer1000)));
  return {
    maintainAmount: Number.isFinite(maintainAmount) ? maintainAmount : fallback.maintainAmount,
    upgradeAmount: Number.isFinite(upgradeAmount) ? upgradeAmount : fallback.upgradeAmount,
    earnPer1000: Number.isFinite(earnPer1000) ? earnPer1000 : fallback.earnPer1000,
  };
}

export function getLoyaltyConfig(customDb?: Database.Database): LoyaltyConfig {
  const db = customDb || getDb();
  const row = db
    .prepare('SELECT setting_value, updated_at FROM settings WHERE setting_key = ?')
    .get(LOYALTY_CONFIG_KEY) as { setting_value: string; updated_at: string } | undefined;

  if (!row) {
    return {
      ...DEFAULT_LOYALTY_CONFIG,
      tiers: {
        Member: { ...DEFAULT_LOYALTY_CONFIG.tiers.Member },
        Silver: { ...DEFAULT_LOYALTY_CONFIG.tiers.Silver },
        Gold: { ...DEFAULT_LOYALTY_CONFIG.tiers.Gold },
        Platinum: { ...DEFAULT_LOYALTY_CONFIG.tiers.Platinum },
      },
    };
  }

  try {
    const parsed = JSON.parse(row.setting_value) as Record<string, unknown>;
    const rawTiers = parsed.tiers && typeof parsed.tiers === 'object' ? (parsed.tiers as Record<string, unknown>) : {};
    const pointValueRupiah = Math.max(1, Math.round(Number(parsed.pointValueRupiah ?? 1)));
    const minRedeemPoints = Math.max(0, Math.round(Number(parsed.minRedeemPoints ?? 0)));
    const maxRedeemMarginPercent = Math.max(
      0,
      Math.min(100, Math.round(Number(parsed.maxRedeemMarginPercent ?? 50)))
    );
    const resetMonth = Math.max(1, Math.min(12, Math.round(Number(parsed.resetMonth ?? 1))));
    const resetDay = Math.max(1, Math.min(28, Math.round(Number(parsed.resetDay ?? 1))));

    return {
      enabled: parsed.enabled !== false,
      pointValueRupiah: Number.isFinite(pointValueRupiah) ? pointValueRupiah : 1,
      minRedeemPoints: Number.isFinite(minRedeemPoints) ? minRedeemPoints : 0,
      maxRedeemMarginPercent: Number.isFinite(maxRedeemMarginPercent) ? maxRedeemMarginPercent : 50,
      resetMonth: Number.isFinite(resetMonth) ? resetMonth : 1,
      resetDay: Number.isFinite(resetDay) ? resetDay : 1,
      tiers: {
        Member: normalizeTierRule(rawTiers.Member, DEFAULT_LOYALTY_CONFIG.tiers.Member),
        Silver: normalizeTierRule(rawTiers.Silver, DEFAULT_LOYALTY_CONFIG.tiers.Silver),
        Gold: normalizeTierRule(rawTiers.Gold, DEFAULT_LOYALTY_CONFIG.tiers.Gold),
        Platinum: normalizeTierRule(rawTiers.Platinum, DEFAULT_LOYALTY_CONFIG.tiers.Platinum),
      },
      updatedAt: typeof parsed.updatedAt === 'string' ? parsed.updatedAt : row.updated_at,
    };
  } catch {
    return {
      ...DEFAULT_LOYALTY_CONFIG,
      updatedAt: row.updated_at,
    };
  }
}

export function updateLoyaltyConfig(
  patch: {
    enabled?: boolean;
    pointValueRupiah?: number;
    minRedeemPoints?: number;
    maxRedeemMarginPercent?: number;
    tiers?: Partial<Record<LoyaltyTier, Partial<LoyaltyTierRule>>>;
  },
  actor: { id: string; source?: string }
): LoyaltyConfig {
  const current = getLoyaltyConfig();
  const now = new Date().toISOString();

  const pointValueRupiah =
    patch.pointValueRupiah !== undefined
      ? Math.max(1, Math.min(10_000, Math.round(Number(patch.pointValueRupiah))))
      : current.pointValueRupiah;
  const minRedeemPoints =
    patch.minRedeemPoints !== undefined
      ? Math.max(0, Math.min(1_000_000, Math.round(Number(patch.minRedeemPoints))))
      : current.minRedeemPoints;
  const maxRedeemMarginPercent =
    patch.maxRedeemMarginPercent !== undefined
      ? Math.max(0, Math.min(100, Math.round(Number(patch.maxRedeemMarginPercent))))
      : current.maxRedeemMarginPercent;

  const mergedTiers: Record<LoyaltyTier, LoyaltyTierRule> = {
    Member: normalizeTierRule(
      { ...current.tiers.Member, ...(patch.tiers?.Member || {}) },
      DEFAULT_LOYALTY_CONFIG.tiers.Member
    ),
    Silver: normalizeTierRule(
      { ...current.tiers.Silver, ...(patch.tiers?.Silver || {}) },
      DEFAULT_LOYALTY_CONFIG.tiers.Silver
    ),
    Gold: normalizeTierRule(
      { ...current.tiers.Gold, ...(patch.tiers?.Gold || {}) },
      DEFAULT_LOYALTY_CONFIG.tiers.Gold
    ),
    Platinum: normalizeTierRule(
      { ...current.tiers.Platinum, ...(patch.tiers?.Platinum || {}) },
      DEFAULT_LOYALTY_CONFIG.tiers.Platinum
    ),
  };

  mergedTiers.Member.maintainAmount = 0;
  mergedTiers.Member.upgradeAmount = 0;

  const updated: LoyaltyConfig = {
    enabled: patch.enabled !== undefined ? Boolean(patch.enabled) : current.enabled,
    pointValueRupiah,
    minRedeemPoints,
    maxRedeemMarginPercent,
    resetMonth: current.resetMonth,
    resetDay: current.resetDay,
    tiers: mergedTiers,
    updatedAt: now,
  };

  const db = getDb();
  db.prepare(
    `INSERT INTO settings (setting_key, setting_value, updated_at)
     VALUES (?, ?, ?)
     ON CONFLICT(setting_key) DO UPDATE SET setting_value = excluded.setting_value, updated_at = excluded.updated_at`
  ).run(LOYALTY_CONFIG_KEY, JSON.stringify(updated), now);

  recordAuditLog({
    actorId: actor.id,
    actorRole: actor.source || 'ADMIN',
    action: 'UPDATE_LOYALTY_CONFIG',
    targetType: 'settings',
    targetId: LOYALTY_CONFIG_KEY,
    details: { before: current, after: updated },
  });

  return updated;
}

function getRawPointsBalance(db: Database.Database, customerId: number): number {
  const row = db
    .prepare('SELECT COALESCE(SUM(points_delta), 0) as total FROM loyalty_point_ledger WHERE customer_id = ?')
    .get(customerId) as { total: number } | undefined;
  return Math.max(0, Math.round(Number(row?.total ?? 0)));
}

function getCustomerSuccessTransactionsForLoyalty(
  db: Database.Database,
  customerId: number,
  excludeTransactionId?: string
): Array<{ payment_amount: number; ts: string; yearMonth: string }> {
  const rows = (
    excludeTransactionId
      ? db
          .prepare(
            `SELECT payment_amount, COALESCE(completed_at, paid_at, updated_at, created_at) as ts
             FROM transactions
             WHERE customer_id = ? AND transaction_status = 'SUCCESS' AND transaction_id != ?
             ORDER BY ts ASC, id ASC`
          )
          .all(customerId, excludeTransactionId)
      : db
          .prepare(
            `SELECT payment_amount, COALESCE(completed_at, paid_at, updated_at, created_at) as ts
             FROM transactions
             WHERE customer_id = ? AND transaction_status = 'SUCCESS'
             ORDER BY ts ASC, id ASC`
          )
          .all(customerId)
  ) as Array<{ payment_amount: number; ts: string }>;

  return rows.map((r) => {
    const dt = new Date(r.ts);
    const ym = Number.isNaN(dt.getTime()) ? r.ts.slice(0, 7) : getLocalDateParts(dt).yearMonth;
    return {
      payment_amount: Math.max(0, Number(r.payment_amount || 0)),
      ts: r.ts,
      yearMonth: ym,
    };
  });
}

function getThreeMonthWindowStartYearMonth(currentYearMonth: string): string {
  return addMonthsToYearMonth(currentYearMonth, -2);
}

interface CustomerLoyaltyRow {
  id: number;
  loyalty_tier: string | null;
  loyalty_tier_updated_at: string | null;
  loyalty_cycle_month: string | null;
  loyalty_upgrade_window_start: string | null;
  loyalty_points_reset_year: number | null;
  created_at: string;
}

function evaluateCustomerLoyaltyInTx(
  txDb: Database.Database,
  customerId: number,
  now: Date = new Date(),
  options?: { excludeTransactionId?: string }
): {
  customer: CustomerLoyaltyRow;
  cfg: LoyaltyConfig;
  tier: LoyaltyTier;
  pointsBalance: number;
  currentMonthSpend: number;
  upgradeWindowSpend: number;
  upgradeWindowStart: string;
  maintainGraceActive: boolean;
  cycleMonth: string;
  pointsResetExecuted: boolean;
  tierChanged: boolean;
} {
  const cfg = getLoyaltyConfig(txDb);
  const nowIso = now.toISOString();
  const nowParts = getLocalDateParts(now);
  const currentYear = nowParts.year;
  const currentMonth = nowParts.yearMonth;

  const row = txDb
    .prepare(
      `SELECT id, loyalty_tier, loyalty_tier_updated_at, loyalty_cycle_month,
              loyalty_upgrade_window_start, loyalty_points_reset_year, created_at
       FROM customers
       WHERE id = ?`
    )
    .get(customerId) as CustomerLoyaltyRow | undefined;

  if (!row) {
    throw new Error(`Customer ${customerId} tidak ditemukan`);
  }

  let tier = sanitizeTier(row.loyalty_tier);
  let tierUpdatedAt = row.loyalty_tier_updated_at;
  let cycleMonth = row.loyalty_cycle_month || currentMonth;
  let upgradeWindowStart = row.loyalty_upgrade_window_start || row.created_at || nowIso;
  let resetYear = row.loyalty_points_reset_year;
  let pointsResetExecuted = false;
  let tierChanged = false;
  let customerDirty = false;

  if (!row.loyalty_cycle_month) customerDirty = true;
  if (!row.loyalty_upgrade_window_start) customerDirty = true;

  // 1. Yearly reset on January 1 (or configured resetMonth/resetDay in APP_TIMEZONE)
  const pastResetDate =
    nowParts.month > cfg.resetMonth ||
    (nowParts.month === cfg.resetMonth && nowParts.day >= cfg.resetDay);

  if (resetYear === null || resetYear === undefined) {
    resetYear = currentYear;
    customerDirty = true;
  } else if (currentYear > resetYear && pastResetDate) {
    const balance = getRawPointsBalance(txDb, customerId);
    if (balance > 0) {
      const idemKey = `RESET:${customerId}:${currentYear}`;
      const ledgerId = `LPT-${crypto.randomBytes(6).toString('hex').toUpperCase()}`;
      const inserted = txDb
        .prepare(
          `INSERT OR IGNORE INTO loyalty_point_ledger (
             ledger_id, customer_id, transaction_id, entry_type, points_delta,
             description, actor_id, actor_source, idempotency_key, created_at
           ) VALUES (?, ?, NULL, 'YEARLY_RESET_DEBIT', ?, ?, 'SYSTEM', 'YEARLY_RESET', ?, ?)`
        )
        .run(
          ledgerId,
          customerId,
          -balance,
          `Reset tahunan poin loyalitas ${cfg.resetDay} ${getMonthNameIndonesian(cfg.resetMonth)} ${currentYear}`,
          idemKey,
          nowIso
        );
      if (inserted.changes > 0) {
        pointsResetExecuted = true;
      }
    }
    resetYear = currentYear;
    customerDirty = true;
  }

  // 2. Fetch SUCCESS transactions once for monthly maintain & 3-month upgrade evaluation
  const successTxs = getCustomerSuccessTransactionsForLoyalty(
    txDb,
    customerId,
    options?.excludeTransactionId
  );
  const spendByMonth = new Map<string, number>();
  for (const tx of successTxs) {
    spendByMonth.set(tx.yearMonth, (spendByMonth.get(tx.yearMonth) ?? 0) + tx.payment_amount);
  }

  const tierUpdatedMonth = tierUpdatedAt
    ? (() => {
        const dt = new Date(tierUpdatedAt);
        return Number.isNaN(dt.getTime()) ? tierUpdatedAt.slice(0, 7) : getLocalDateParts(dt).yearMonth;
      })()
    : null;

  // 3. Monthly rollover evaluation (every 1st of calendar month)
  if (cycleMonth < currentMonth) {
    const elapsedMonths = enumerateMonthsBetween(cycleMonth, currentMonth);
    for (const m of elapsedMonths) {
      if (tier === 'Member') continue;
      // Grace period: if the customer ranked up during month `m`, keep the new tier through next month
      if (tierUpdatedMonth && tierUpdatedMonth === m) {
        continue;
      }
      const spentInMonth = spendByMonth.get(m) ?? 0;
      const maintainTarget = cfg.tiers[tier].maintainAmount;
      if (spentInMonth < maintainTarget) {
        tier = getPreviousTier(tier);
        tierUpdatedAt = nowIso;
        tierChanged = true;
        // Reset upgrade accumulation window on tier change
        upgradeWindowStart = nowIso;
      }
    }
    cycleMonth = currentMonth;
    customerDirty = true;
  } else if (cycleMonth > currentMonth) {
    // Clock sanity guard
    cycleMonth = currentMonth;
    customerDirty = true;
  }

  // 4. Rolling 3-calendar-month upgrade evaluation
  const rollingMinYm = getThreeMonthWindowStartYearMonth(currentMonth);
  const upgradeStartTime = new Date(upgradeWindowStart).getTime();

  const computeUpgradeSpend = (windowStartIso: string): number => {
    const wsTime = new Date(windowStartIso).getTime();
    let total = 0;
    for (const tx of successTxs) {
      if (tx.yearMonth < rollingMinYm) continue;
      if (tx.yearMonth > currentMonth) continue;
      const txTime = new Date(tx.ts).getTime();
      if (!Number.isNaN(wsTime) && !Number.isNaN(txTime) && txTime < wsTime) continue;
      total += tx.payment_amount;
    }
    return total;
  };

  let upgradeSpend = computeUpgradeSpend(upgradeWindowStart);
  const nextTier = getNextTier(tier);
  if (nextTier) {
    const upgradeTarget = cfg.tiers[nextTier].upgradeAmount;
    if (upgradeTarget > 0 && upgradeSpend >= upgradeTarget) {
      tier = nextTier;
      tierUpdatedAt = nowIso;
      cycleMonth = currentMonth;
      // Reset upgrade progress & maintain cycle when ranking up!
      // Use nowIso + 1ms or exact boundary: strictly after rank-up
      upgradeWindowStart = new Date(Math.max(now.getTime(), Number.isNaN(upgradeStartTime) ? 0 : upgradeStartTime) + 1).toISOString();
      upgradeSpend = 0;
      tierChanged = true;
      customerDirty = true;
    }
  }

  if (customerDirty || tierChanged) {
    txDb
      .prepare(
        `UPDATE customers
         SET loyalty_tier = ?,
             loyalty_tier_updated_at = ?,
             loyalty_cycle_month = ?,
             loyalty_upgrade_window_start = ?,
             loyalty_points_reset_year = ?
         WHERE id = ?`
      )
      .run(tier, tierUpdatedAt, cycleMonth, upgradeWindowStart, resetYear, customerId);
  }

  const currentMonthSpend = spendByMonth.get(currentMonth) ?? 0;
  const updatedTierMonth = tierUpdatedAt
    ? (() => {
        const dt = new Date(tierUpdatedAt);
        return Number.isNaN(dt.getTime()) ? tierUpdatedAt.slice(0, 7) : getLocalDateParts(dt).yearMonth;
      })()
    : null;
  const maintainGraceActive = tier !== 'Member' && updatedTierMonth === currentMonth;
  const pointsBalance = getRawPointsBalance(txDb, customerId);

  return {
    customer: {
      ...row,
      loyalty_tier: tier,
      loyalty_tier_updated_at: tierUpdatedAt,
      loyalty_cycle_month: cycleMonth,
      loyalty_upgrade_window_start: upgradeWindowStart,
      loyalty_points_reset_year: resetYear,
    },
    cfg,
    tier,
    pointsBalance,
    currentMonthSpend,
    upgradeWindowSpend: upgradeSpend,
    upgradeWindowStart,
    maintainGraceActive,
    cycleMonth,
    pointsResetExecuted,
    tierChanged,
  };
}

export function evaluateCustomerLoyaltyState(customerId: number, now: Date = new Date()) {
  return withTransaction((txDb) => evaluateCustomerLoyaltyInTx(txDb, customerId, now));
}

export function getCustomerLoyaltyPointsBalance(customerId: number, now: Date = new Date()): number {
  return withTransaction((txDb) => evaluateCustomerLoyaltyInTx(txDb, customerId, now).pointsBalance);
}

export function getCustomerLoyaltySummary(
  customerId: number,
  options?: { now?: Date; dryRun?: boolean }
): LoyaltySummary {
  const now = options?.now ?? new Date();
  const state = options?.dryRun
    ? (() => {
        const db = getDb();
        const cfg = getLoyaltyConfig(db);
        const nowParts = getLocalDateParts(now);
        const row = db
          .prepare(
            `SELECT id, loyalty_tier, loyalty_tier_updated_at, loyalty_cycle_month,
                    loyalty_upgrade_window_start, loyalty_points_reset_year, created_at
             FROM customers WHERE id = ?`
          )
          .get(customerId) as CustomerLoyaltyRow | undefined;
        const tier = sanitizeTier(row?.loyalty_tier);
        const cycleMonth = nowParts.yearMonth;
        const upgradeWindowStart = row?.loyalty_upgrade_window_start || row?.created_at || now.toISOString();
        const rollingMinYm = getThreeMonthWindowStartYearMonth(cycleMonth);
        const wsTime = new Date(upgradeWindowStart).getTime();
        const successTxs = getCustomerSuccessTransactionsForLoyalty(db, customerId);
        let currentMonthSpend = 0;
        let upgradeWindowSpend = 0;
        for (const tx of successTxs) {
          if (tx.yearMonth === cycleMonth) currentMonthSpend += tx.payment_amount;
          if (tx.yearMonth >= rollingMinYm && tx.yearMonth <= cycleMonth) {
            const txTime = new Date(tx.ts).getTime();
            if (Number.isNaN(wsTime) || Number.isNaN(txTime) || txTime >= wsTime) {
              upgradeWindowSpend += tx.payment_amount;
            }
          }
        }
        const updatedMonth = row?.loyalty_tier_updated_at
          ? getLocalDateParts(new Date(row.loyalty_tier_updated_at)).yearMonth
          : null;
        return {
          cfg,
          tier,
          pointsBalance: getRawPointsBalance(db, customerId),
          currentMonthSpend,
          upgradeWindowSpend,
          upgradeWindowStart,
          maintainGraceActive: tier !== 'Member' && updatedMonth === cycleMonth,
          cycleMonth,
          customer: row ?? { loyalty_tier_updated_at: null },
        };
      })()
    : evaluateCustomerLoyaltyState(customerId, now);

  const { cfg, tier, pointsBalance, currentMonthSpend, upgradeWindowSpend, upgradeWindowStart, maintainGraceActive, cycleMonth } =
    state;
  const nowParts = getLocalDateParts(now);
  const nextTier = getNextTier(tier);
  const maintainTarget = cfg.tiers[tier].maintainAmount;
  const upgradeTarget = nextTier ? cfg.tiers[nextTier].upgradeAmount : 0;
  const nextResetYear = nowParts.year + 1;

  return {
    enabled: cfg.enabled,
    tier,
    nextTier,
    pointsBalance,
    pointValueRupiah: cfg.pointValueRupiah,
    pointsWorthRupiah: pointsBalance * cfg.pointValueRupiah,
    earnPer1000: cfg.tiers[tier].earnPer1000,
    cycleMonth,
    currentMonthSpend,
    maintainTarget,
    maintainRemaining: Math.max(0, maintainTarget - currentMonthSpend),
    maintainGraceActive,
    upgradeWindowStart,
    upgradeWindowSpend,
    upgradeTarget,
    upgradeRemaining: nextTier ? Math.max(0, upgradeTarget - upgradeWindowSpend) : 0,
    nextResetYear,
    nextResetDateLabel: `${cfg.resetDay} ${getMonthNameIndonesian(cfg.resetMonth)} ${nextResetYear}`,
    tierUpdatedAt: state.customer.loyalty_tier_updated_at,
  };
}

export function calculateLoyaltyRedemptionPreviewInDb(
  db: Database.Database,
  params: {
    customerId: number | null;
    sellingPrice: number;
    supplierPrice: number;
    couponDiscount: number;
    paymentMethod: 'QRIS' | 'BALANCE';
    usePoints?: boolean;
    now?: Date;
  }
): LoyaltyRedemptionPreview {
  const cfg = getLoyaltyConfig(db);
  if (!cfg.enabled || !params.customerId) {
    return {
      enabled: cfg.enabled,
      availablePoints: 0,
      pointValueRupiah: cfg.pointValueRupiah,
      maxUsablePoints: 0,
      pointsUsed: 0,
      discountAmount: 0,
      minRedeemPoints: cfg.minRedeemPoints,
      maxRedeemMarginPercent: cfg.maxRedeemMarginPercent,
      cappedByMargin: false,
      cappedByPaymentFloor: false,
    };
  }

  const availablePoints = getRawPointsBalance(db, params.customerId);
  const priceAfterCoupon = Math.max(0, Math.round(params.sellingPrice) - Math.round(params.couponDiscount));
  const remainingMargin = Math.max(0, priceAfterCoupon - Math.round(params.supplierPrice));

  // Protect business margin: max point discount <= maxRedeemMarginPercent% of remaining margin
  const maxDiscountByMargin = Math.floor((remainingMargin * cfg.maxRedeemMarginPercent) / 100);
  // Keep QRIS invoices payable (>= Rp1), BALANCE can go to Rp0
  const minPayable = params.paymentMethod === 'QRIS' ? 1 : 0;
  const maxDiscountByPaymentFloor = Math.max(0, priceAfterCoupon - minPayable);

  const effectiveMaxDiscount = Math.min(maxDiscountByMargin, maxDiscountByPaymentFloor);
  const maxPointsByCap = Math.floor(effectiveMaxDiscount / cfg.pointValueRupiah);
  const maxUsablePoints = Math.max(0, Math.min(availablePoints, maxPointsByCap));

  const meetsMinimum = maxUsablePoints >= cfg.minRedeemPoints && maxUsablePoints > 0;
  const wantsUse = Boolean(params.usePoints) && meetsMinimum;
  const pointsUsed = wantsUse ? maxUsablePoints : 0;
  const discountAmount = pointsUsed * cfg.pointValueRupiah;

  return {
    enabled: cfg.enabled,
    availablePoints,
    pointValueRupiah: cfg.pointValueRupiah,
    maxUsablePoints: meetsMinimum ? maxUsablePoints : 0,
    pointsUsed,
    discountAmount,
    minRedeemPoints: cfg.minRedeemPoints,
    maxRedeemMarginPercent: cfg.maxRedeemMarginPercent,
    cappedByMargin: availablePoints * cfg.pointValueRupiah > maxDiscountByMargin,
    cappedByPaymentFloor: availablePoints * cfg.pointValueRupiah > maxDiscountByPaymentFloor,
  };
}

export function previewLoyaltyRedemption(params: {
  customerId: number | null;
  sellingPrice: number;
  supplierPrice: number;
  couponDiscount: number;
  paymentMethod: 'QRIS' | 'BALANCE';
  usePoints?: boolean;
  now?: Date;
}): LoyaltyRedemptionPreview {
  const db = getDb();
  if (params.customerId) {
    // Ensure yearly reset is up to date before quoting available balance
    withTransaction((txDb) => evaluateCustomerLoyaltyInTx(txDb, params.customerId!, params.now ?? new Date()), db);
  }
  return calculateLoyaltyRedemptionPreviewInDb(db, params);
}

export function debitLoyaltyPointsForOrderInTx(
  txDb: Database.Database,
  params: {
    customerId: number;
    transactionId: string;
    productName: string;
    sellingPrice: number;
    supplierPrice: number;
    couponDiscount: number;
    paymentMethod: 'QRIS' | 'BALANCE';
    usePoints?: boolean;
    actorId: string;
    actorSource: string;
    now?: Date;
  }
): LoyaltyRedemptionPreview {
  const now = params.now ?? new Date();
  evaluateCustomerLoyaltyInTx(txDb, params.customerId, now);

  const preview = calculateLoyaltyRedemptionPreviewInDb(txDb, {
    customerId: params.customerId,
    sellingPrice: params.sellingPrice,
    supplierPrice: params.supplierPrice,
    couponDiscount: params.couponDiscount,
    paymentMethod: params.paymentMethod,
    usePoints: params.usePoints,
    now,
  });

  if (preview.pointsUsed <= 0) {
    return preview;
  }

  const idemKey = `REDEEM:${params.transactionId}`;
  const ledgerId = `LPT-${crypto.randomBytes(6).toString('hex').toUpperCase()}`;
  const res = txDb
    .prepare(
      `INSERT OR IGNORE INTO loyalty_point_ledger (
         ledger_id, customer_id, transaction_id, entry_type, points_delta,
         description, actor_id, actor_source, idempotency_key, created_at
       ) VALUES (?, ?, ?, 'REDEEM_ORDER_DEBIT', ?, ?, ?, ?, ?, ?)`
    )
    .run(
      ledgerId,
      params.customerId,
      params.transactionId,
      -preview.pointsUsed,
      `Tukar ${preview.pointsUsed.toLocaleString('id-ID')} koin loyalitas untuk pesanan ${params.transactionId} (${params.productName})`,
      params.actorId,
      params.actorSource,
      idemKey,
      now.toISOString()
    );

  if (res.changes === 0) {
    return { ...preview, pointsUsed: 0, discountAmount: 0 };
  }

  return preview;
}

export function refundLoyaltyPointsForTransactionInTx(
  txDb: Database.Database,
  params: {
    transactionId: string;
    reason: string;
    actorId: string;
    actorSource: string;
    now?: Date;
  }
): { refunded: boolean; pointsRefunded: number } {
  const nowIso = (params.now ?? new Date()).toISOString();
  const tx = txDb
    .prepare(
      `SELECT transaction_id, customer_id, loyalty_points_used
       FROM transactions
       WHERE transaction_id = ?`
    )
    .get(params.transactionId) as { transaction_id: string; customer_id: number; loyalty_points_used: number } | undefined;

  if (!tx) return { refunded: false, pointsRefunded: 0 };

  const used = Math.max(0, Number(tx.loyalty_points_used || 0));
  if (used <= 0) return { refunded: false, pointsRefunded: 0 };

  // Confirm points were actually debited for this transaction
  const debited = txDb
    .prepare(
      `SELECT COALESCE(SUM(CASE WHEN entry_type = 'REDEEM_ORDER_DEBIT' THEN -points_delta ELSE 0 END), 0) as debited,
              COALESCE(SUM(CASE WHEN entry_type = 'REDEEM_REFUND_CREDIT' THEN points_delta ELSE 0 END), 0) as refunded
       FROM loyalty_point_ledger
       WHERE transaction_id = ?`
    )
    .get(params.transactionId) as { debited: number; refunded: number } | undefined;

  const netOutstanding = Math.max(0, Number(debited?.debited ?? 0) - Number(debited?.refunded ?? 0));
  if (netOutstanding <= 0) return { refunded: false, pointsRefunded: 0 };

  const idemKey = `REFUND_REDEEM:${params.transactionId}`;
  const ledgerId = `LPT-${crypto.randomBytes(6).toString('hex').toUpperCase()}`;
  const res = txDb
    .prepare(
      `INSERT OR IGNORE INTO loyalty_point_ledger (
         ledger_id, customer_id, transaction_id, entry_type, points_delta,
         description, actor_id, actor_source, idempotency_key, created_at
       ) VALUES (?, ?, ?, 'REDEEM_REFUND_CREDIT', ?, ?, ?, ?, ?, ?)`
    )
    .run(
      ledgerId,
      tx.customer_id,
      params.transactionId,
      netOutstanding,
      `Pengembalian ${netOutstanding.toLocaleString('id-ID')} koin loyalitas: ${params.reason}`,
      params.actorId,
      params.actorSource,
      idemKey,
      nowIso
    );

  return {
    refunded: res.changes > 0,
    pointsRefunded: res.changes > 0 ? netOutstanding : 0,
  };
}

export function processLoyaltyForSuccessfulTransaction(
  transactionId: string,
  now?: Date
): {
  processed: boolean;
  pointsEarned: number;
  tierBefore: LoyaltyTier;
  tierAfter: LoyaltyTier;
  upgraded: boolean;
} {
  return withTransaction((txDb) => {
    const tx = txDb
      .prepare(
        `SELECT transaction_id, customer_id, payment_amount, transaction_status,
                completed_at, paid_at, updated_at, created_at, product_name_snapshot
         FROM transactions
         WHERE transaction_id = ?`
      )
      .get(transactionId) as
      | {
          transaction_id: string;
          customer_id: number;
          payment_amount: number;
          transaction_status: string;
          completed_at: string | null;
          paid_at: string | null;
          updated_at: string;
          created_at: string;
          product_name_snapshot: string;
        }
      | undefined;

    if (!tx || tx.transaction_status !== 'SUCCESS') {
      return {
        processed: false,
        pointsEarned: 0,
        tierBefore: 'Member',
        tierAfter: 'Member',
        upgraded: false,
      };
    }

    const evalDate = now ?? (() => {
      const candidate = new Date(tx.completed_at || tx.paid_at || tx.updated_at || tx.created_at);
      return Number.isNaN(candidate.getTime()) ? new Date() : candidate;
    })();

    const preState = evaluateCustomerLoyaltyInTx(txDb, tx.customer_id, evalDate, {
      excludeTransactionId: tx.transaction_id,
    });
    const cfg = preState.cfg;
    const tierBefore = preState.tier;
    let pointsEarned = 0;

    if (cfg.enabled) {
      const rate = cfg.tiers[tierBefore].earnPer1000;
      const units = Math.floor(Math.max(0, Number(tx.payment_amount || 0)) / 1000);
      pointsEarned = units * rate;

      if (pointsEarned > 0) {
        const idemKey = `EARN:${tx.transaction_id}`;
        const ledgerId = `LPT-${crypto.randomBytes(6).toString('hex').toUpperCase()}`;
        const ins = txDb
          .prepare(
            `INSERT OR IGNORE INTO loyalty_point_ledger (
               ledger_id, customer_id, transaction_id, entry_type, points_delta,
               description, actor_id, actor_source, idempotency_key, created_at
             ) VALUES (?, ?, ?, 'EARN_TX', ?, ?, 'SYSTEM', 'LOYALTY_EARN', ?, ?)`
          )
          .run(
            ledgerId,
            tx.customer_id,
            tx.transaction_id,
            pointsEarned,
            `Bonus ${pointsEarned.toLocaleString('id-ID')} koin (${rate}/Rp1.000, Tier ${tierBefore}) dari ${tx.transaction_id} (${tx.product_name_snapshot})`,
            idemKey,
            evalDate.toISOString()
          );

        if (ins.changes > 0) {
          txDb
            .prepare('UPDATE transactions SET loyalty_points_earned = ? WHERE transaction_id = ?')
            .run(pointsEarned, tx.transaction_id);
        } else {
          pointsEarned = 0;
        }
      }
    }

    // Re-evaluate after earning in case this transaction triggers a rank upgrade
    const postState = evaluateCustomerLoyaltyInTx(txDb, tx.customer_id, evalDate);
    const tierAfter = postState.tier;

    return {
      processed: true,
      pointsEarned,
      tierBefore,
      tierAfter,
      upgraded: getTierIndex(tierAfter) > getTierIndex(tierBefore),
    };
  });
}

export function runScheduledLoyaltyMaintenance(now: Date = new Date()): {
  customersEvaluated: number;
  pointsResetsExecuted: number;
  tiersChanged: number;
} {
  const db = getDb();
  const customers = db.prepare('SELECT id FROM customers ORDER BY id ASC').all() as Array<{ id: number }>;
  let pointsResetsExecuted = 0;
  let tiersChanged = 0;

  for (const c of customers) {
    try {
      const res = evaluateCustomerLoyaltyState(c.id, now);
      if (res.pointsResetExecuted) pointsResetsExecuted++;
      if (res.tierChanged) tiersChanged++;
    } catch (err) {
      logger.warn('Loyalty maintenance skipped for customer due to error', {
        service: 'loyalty',
        details: { customerId: c.id, error: err instanceof Error ? err.message : 'unknown' },
      });
    }
  }

  if (pointsResetsExecuted > 0 || tiersChanged > 0) {
    logger.info('Scheduled loyalty maintenance completed', {
      service: 'loyalty',
      details: {
        customersEvaluated: customers.length,
        pointsResetsExecuted,
        tiersChanged,
      },
    });
  }

  return {
    customersEvaluated: customers.length,
    pointsResetsExecuted,
    tiersChanged,
  };
}

export function getLoyaltyAdminOverview(): LoyaltyAdminOverview {
  const db = getDb();
  const cfg = getLoyaltyConfig(db);

  const tierRows = db
    .prepare(
      `SELECT loyalty_tier as tier, COUNT(*) as cnt
       FROM customers
       GROUP BY loyalty_tier`
    )
    .all() as Array<{ tier: string | null; cnt: number }>;

  const tierCounts: Record<LoyaltyTier, number> = {
    Member: 0,
    Silver: 0,
    Gold: 0,
    Platinum: 0,
  };
  for (const row of tierRows) {
    const t = sanitizeTier(row.tier);
    tierCounts[t] += Number(row.cnt || 0);
  }

  const ledgerAgg = db
    .prepare(
      `SELECT
         COALESCE(SUM(CASE WHEN entry_type = 'EARN_TX' THEN points_delta ELSE 0 END), 0) as earned,
         COALESCE(SUM(CASE WHEN entry_type = 'REDEEM_ORDER_DEBIT' THEN -points_delta ELSE 0 END), 0) as redeemed,
         COALESCE(SUM(points_delta), 0) as net
       FROM loyalty_point_ledger`
    )
    .get() as { earned: number; redeemed: number; net: number } | undefined;

  return {
    config: cfg,
    stats: {
      totalActivePoints: Math.max(0, Number(ledgerAgg?.net ?? 0)),
      totalEarnedPoints: Math.max(0, Number(ledgerAgg?.earned ?? 0)),
      totalRedeemedPoints: Math.max(0, Number(ledgerAgg?.redeemed ?? 0)),
      tierCounts,
    },
  };
}
