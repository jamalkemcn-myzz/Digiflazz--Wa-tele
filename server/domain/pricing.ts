export type MarginType = 'FIXED' | 'PERCENT';

export interface MarginTier {
  /** Inclusive upper bound of supplier cost (HPP) in Rp; null = no upper limit (final catch-all tier). */
  maxCost: number | null;
  type: MarginType;
  value: number;
  maxMargin?: number | null;
}

export interface MarginRule {
  type: MarginType;
  value: number;
  maxMargin?: number | null;
  tiers?: MarginTier[] | null;
}

export interface MarginResolutionInput {
  supplierPrice: number;
  productMargin?: MarginRule | null;
  categoryMargin?: MarginRule | null;
  globalMargin: MarginRule;
}

export interface MarginResolutionResult {
  appliedScope: 'PRODUCT' | 'CATEGORY' | 'GLOBAL';
  marginType: MarginType;
  marginValue: number;
  maxMargin: number | null;
  marginAmount: number;
  sellingPrice: number;
  appliedTiered?: boolean;
  appliedTierMaxCost?: number | null;
}

export const MARGIN_TIER_PRESETS: Record<'PULSA' | 'DATA' | 'EMONEY' | 'FALLBACK', { label: string; tiers: MarginTier[] }> = {
  PULSA: {
    label: 'Pulsa',
    tiers: [
      { maxCost: 14999, type: 'FIXED', value: 1000 },
      { maxCost: 50000, type: 'FIXED', value: 1500 },
      { maxCost: null, type: 'FIXED', value: 2000 },
    ],
  },
  DATA: {
    label: 'Data',
    tiers: [
      { maxCost: 19999, type: 'FIXED', value: 1500 },
      { maxCost: 50000, type: 'FIXED', value: 2000 },
      { maxCost: 100000, type: 'FIXED', value: 2500 },
      { maxCost: null, type: 'FIXED', value: 3500 },
    ],
  },
  EMONEY: {
    label: 'E-Money',
    tiers: [
      { maxCost: 50000, type: 'FIXED', value: 1000 },
      { maxCost: 100000, type: 'FIXED', value: 1500 },
      { maxCost: null, type: 'FIXED', value: 2500 },
    ],
  },
  FALLBACK: {
    label: 'Fallback',
    tiers: [
      { maxCost: 50000, type: 'FIXED', value: 1500 },
      { maxCost: null, type: 'FIXED', value: 2500 },
    ],
  },
};

export function validateAndNormalizeMarginTiers(raw: unknown): MarginTier[] {
  if (!Array.isArray(raw) || raw.length === 0) {
    throw new Error('Minimal 1 jenjang markup harus diisi');
  }
  if (raw.length > 10) {
    throw new Error('Maksimal 10 jenjang markup per aturan');
  }

  const normalized: MarginTier[] = [];
  let unlimitedCount = 0;

  for (let i = 0; i < raw.length; i++) {
    const entry = raw[i] as Partial<MarginTier> | null;
    if (!entry || typeof entry !== 'object') {
      throw new Error(`Jenjang #${i + 1} tidak valid`);
    }
    const type: MarginType = entry.type === 'PERCENT' ? 'PERCENT' : entry.type === 'FIXED' ? 'FIXED' : (undefined as never);
    if (!type) {
      throw new Error(`Jenis margin pada jenjang #${i + 1} wajib FIXED atau PERCENT`);
    }
    const value = Number(entry.value);
    if (!Number.isFinite(value) || value < 0) {
      throw new Error(`Nilai markup pada jenjang #${i + 1} tidak boleh negatif`);
    }
    if (type === 'PERCENT' && value > 100) {
      throw new Error(`Markup persentase pada jenjang #${i + 1} maksimal 100%`);
    }

    let maxMargin: number | null = null;
    if (type === 'PERCENT' && entry.maxMargin !== null && entry.maxMargin !== undefined && String(entry.maxMargin).trim() !== '') {
      const parsedMax = Number(entry.maxMargin);
      if (!Number.isFinite(parsedMax) || parsedMax < 0) {
        throw new Error(`Maksimal margin pada jenjang #${i + 1} tidak valid`);
      }
      maxMargin = Math.round(parsedMax);
    }

    let maxCost: number | null = null;
    if (entry.maxCost === null || entry.maxCost === undefined || String(entry.maxCost).trim() === '') {
      maxCost = null;
      unlimitedCount++;
    } else {
      const parsedCost = Number(entry.maxCost);
      if (!Number.isFinite(parsedCost) || parsedCost < 1) {
        throw new Error(`Batas atas HPP pada jenjang #${i + 1} harus lebih dari 0`);
      }
      maxCost = Math.round(parsedCost);
    }

    normalized.push({
      maxCost,
      type,
      value: type === 'FIXED' ? Math.round(value) : value,
      ...(type === 'PERCENT' && maxMargin !== null ? { maxMargin } : { maxMargin: null }),
    });
  }

  if (unlimitedCount > 1) {
    throw new Error('Hanya boleh ada 1 jenjang tanpa batas atas (HPP tertinggi)');
  }

  // Sort finite upper bounds ascending and place catch-all (null) tier last
  normalized.sort((a, b) => {
    if (a.maxCost === null) return 1;
    if (b.maxCost === null) return -1;
    return a.maxCost - b.maxCost;
  });

  for (let i = 1; i < normalized.length; i++) {
    const prev = normalized[i - 1];
    const curr = normalized[i];
    if (prev.maxCost !== null && curr.maxCost !== null && curr.maxCost === prev.maxCost) {
      throw new Error(`Batas atas HPP Rp${curr.maxCost.toLocaleString('id-ID')} tidak boleh duplikat`);
    }
  }

  const last = normalized[normalized.length - 1];
  if (last.maxCost !== null) {
    throw new Error('Jenjang terakhir wajib tanpa batas atas (kosongkan batas HPP) agar tidak ada rentang harga yang terlewat');
  }

  return normalized;
}

export function parseMarginTiersJson(raw?: string | null): MarginTier[] | null {
  if (!raw || !raw.trim()) return null;
  try {
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed) || parsed.length === 0) return null;
    return validateAndNormalizeMarginTiers(parsed);
  } catch {
    return null;
  }
}

export function resolveTierForCost(tiers: MarginTier[], supplierPrice: number): MarginTier | null {
  if (!tiers || tiers.length === 0) return null;
  const cost = Math.round(supplierPrice);
  for (const tier of tiers) {
    if (tier.maxCost === null || cost <= tier.maxCost) {
      return tier;
    }
  }
  return tiers[tiers.length - 1];
}

export function formatMarginTiersSummary(tiers: MarginTier[]): string {
  return tiers
    .map((t) => {
      const bound = t.maxCost === null ? 'HPP tertinggi' : `≤Rp${Math.round(t.maxCost).toLocaleString('id-ID')}`;
      const val =
        t.type === 'PERCENT'
          ? `+${t.value}%${t.maxMargin ? ` (maks Rp${Math.round(t.maxMargin).toLocaleString('id-ID')})` : ''}`
          : `+Rp${Math.round(t.value).toLocaleString('id-ID')}`;
      return `${bound}: ${val}`;
    })
    .join(' · ');
}

export function buildCategoryMarginRule(
  cat?: {
    margin_type?: MarginType | null;
    margin_value?: number | null;
    max_margin?: number | null;
    margin_tiers_json?: string | null;
  } | null
): MarginRule | null {
  if (!cat) return null;
  const tiers = parseMarginTiersJson(cat.margin_tiers_json);
  if (tiers && tiers.length > 0) {
    return {
      type: tiers[0].type,
      value: tiers[0].value,
      maxMargin: tiers[0].maxMargin ?? null,
      tiers,
    };
  }
  if (cat.margin_type && cat.margin_value !== null && cat.margin_value !== undefined) {
    return {
      type: cat.margin_type,
      value: cat.margin_value,
      maxMargin: cat.max_margin ?? null,
      tiers: null,
    };
  }
  return null;
}

export function resolveEffectiveMargin(input: MarginResolutionInput): MarginResolutionResult {
  if (!Number.isFinite(input.supplierPrice) || input.supplierPrice < 0) {
    throw new Error('Supplier price must be a non-negative finite number');
  }

  let appliedScope: MarginResolutionResult['appliedScope'] = 'GLOBAL';
  let rule: MarginRule = input.globalMargin;

  if (input.productMargin && ((input.productMargin.tiers && input.productMargin.tiers.length > 0) || Number.isFinite(input.productMargin.value))) {
    appliedScope = 'PRODUCT';
    rule = input.productMargin;
  } else if (input.categoryMargin && ((input.categoryMargin.tiers && input.categoryMargin.tiers.length > 0) || Number.isFinite(input.categoryMargin.value))) {
    appliedScope = 'CATEGORY';
    rule = input.categoryMargin;
  }

  let appliedTiered = false;
  let appliedTierMaxCost: number | null | undefined = undefined;
  let effectiveType: MarginType = rule.type;
  let effectiveValue: number = rule.value;
  let effectiveMaxMargin: number | null | undefined = rule.maxMargin;

  if (rule.tiers && rule.tiers.length > 0) {
    const matchedTier = resolveTierForCost(rule.tiers, input.supplierPrice);
    if (matchedTier) {
      appliedTiered = true;
      appliedTierMaxCost = matchedTier.maxCost;
      effectiveType = matchedTier.type;
      effectiveValue = matchedTier.value;
      effectiveMaxMargin = matchedTier.maxMargin ?? null;
    }
  }

  if (effectiveValue < 0) {
    throw new Error('Margin value cannot be negative');
  }

  const maxCap =
    effectiveMaxMargin !== null && effectiveMaxMargin !== undefined && Number.isFinite(effectiveMaxMargin)
      ? Math.round(effectiveMaxMargin)
      : null;

  if (maxCap !== null && maxCap < 0) {
    throw new Error('Max margin cannot be negative');
  }

  let marginAmount = 0;
  if (effectiveType === 'FIXED') {
    marginAmount = Math.round(effectiveValue);
  } else {
    marginAmount = Math.ceil((input.supplierPrice * effectiveValue) / 100);
    if (maxCap !== null) {
      marginAmount = Math.min(marginAmount, maxCap);
    }
  }

  const sellingPrice = Math.round(input.supplierPrice) + marginAmount;
  if (sellingPrice < input.supplierPrice) {
    throw new Error('Selling price cannot be lower than supplier price');
  }

  return {
    appliedScope,
    marginType: effectiveType,
    marginValue: effectiveValue,
    maxMargin: effectiveType === 'PERCENT' ? maxCap : null,
    marginAmount,
    sellingPrice,
    appliedTiered,
    appliedTierMaxCost,
  };
}

export function computeFinalPaymentAmount(
  sellingPrice: number,
  discountAmount: number
): number {
  if (discountAmount < 0) throw new Error('Discount amount cannot be negative');
  const total = Math.max(0, sellingPrice - discountAmount);
  if (total <= 0) throw new Error('Final payment amount must be greater than zero');
  return total;
}

export function computeBalancePaymentAmount(
  sellingPrice: number,
  discountAmount: number
): number {
  if (discountAmount < 0) throw new Error('Discount amount cannot be negative');
  return Math.max(0, Math.round(sellingPrice) - Math.round(discountAmount));
}
