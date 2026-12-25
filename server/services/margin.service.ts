import { getDb, withTransaction } from '../database/connection';
import {
  buildCategoryMarginRule,
  formatMarginTiersSummary,
  parseMarginTiersJson,
  resolveEffectiveMargin,
  validateAndNormalizeMarginTiers,
  type MarginRule,
  type MarginTier,
  type MarginType,
} from '../domain/pricing';
import { getGlobalMarginRule } from './product.service';
import { recordAuditLog } from './audit.service';
import { logger } from '../logging/logger';
import {
  emitPriceChangesToPricelistChannel,
  type ChannelPriceChangeItem,
} from './customer-channel.service';

function recalculateAllProductSellingPricesWithDiff(): {
  updatedCount: number;
  priceChanges: ChannelPriceChangeItem[];
} {
  const db = getDb();
  const globalMargin = getGlobalMarginRule();
  const now = new Date().toISOString();

  return withTransaction((txDb) => {
    const categories = txDb
      .prepare('SELECT id, name, margin_type, margin_value, max_margin, margin_tiers_json FROM categories')
      .all() as Array<{
      id: number;
      name: string;
      margin_type: MarginType | null;
      margin_value: number | null;
      max_margin: number | null;
      margin_tiers_json: string | null;
    }>;
    const catMap = new Map(categories.map((c) => [c.id, c]));

    const products = txDb
      .prepare(
        'SELECT id, sku, name, brand, category_id, supplier_price, selling_price, margin_type, margin_value, max_margin, status, is_available FROM products'
      )
      .all() as Array<{
      id: number;
      sku: string;
      name: string;
      brand: string | null;
      category_id: number | null;
      supplier_price: number;
      selling_price: number;
      margin_type: MarginType | null;
      margin_value: number | null;
      max_margin: number | null;
      status: 'ACTIVE' | 'INACTIVE';
      is_available: number;
    }>;

    const updateStmt = txDb.prepare('UPDATE products SET selling_price = ?, updated_at = ? WHERE id = ?');
    const priceChanges: ChannelPriceChangeItem[] = [];
    let updatedCount = 0;

    for (const p of products) {
      const cat = p.category_id ? catMap.get(p.category_id) : undefined;
      const productMargin: MarginRule | null =
        p.margin_type && p.margin_value !== null
          ? { type: p.margin_type, value: p.margin_value, maxMargin: p.max_margin }
          : null;
      const categoryMargin = buildCategoryMarginRule(cat);

      const resolved = resolveEffectiveMargin({
        supplierPrice: p.supplier_price,
        productMargin,
        categoryMargin,
        globalMargin,
      });

      const oldPrice = Math.round(p.selling_price);
      const newPrice = Math.round(resolved.sellingPrice);
      updateStmt.run(resolved.sellingPrice, now, p.id);
      updatedCount++;

      if (p.status === 'ACTIVE' && p.is_available === 1 && oldPrice !== newPrice) {
        priceChanges.push({
          sku: p.sku,
          name: p.name,
          categoryName: cat?.name ?? null,
          brand: p.brand,
          oldPrice,
          newPrice,
        });
      }
    }

    return { updatedCount, priceChanges };
  }, db);
}

function broadcastMarginPriceChanges(priceChanges: ChannelPriceChangeItem[], eventKey: string): void {
  if (priceChanges.length === 0) return;
  try {
    emitPriceChangesToPricelistChannel(priceChanges, eventKey);
  } catch (err) {
    logger.warn('Failed to emit price changes to pricelist channel after margin update', {
      service: 'margin',
      details: { eventKey, error: err instanceof Error ? err.message : 'unknown' },
    });
  }
}

export function recalculateAllProductSellingPrices(): number {
  return recalculateAllProductSellingPricesWithDiff().updatedCount;
}

export function setGlobalMargin(
  marginType: MarginType | 'TIERED',
  marginValue: number | null,
  actor: { id: string; role: string },
  maxMargin: number | null = null,
  tiers: MarginTier[] | null = null
) {
  const isTiered = marginType === 'TIERED' || (Array.isArray(tiers) && tiers.length > 0);
  const old = getGlobalMarginRule();
  const oldHistoryType = old.tiers && old.tiers.length > 0 ? 'TIERED' : old.type;
  const oldHistoryValue = old.tiers && old.tiers.length > 0 ? old.tiers.length : old.value;
  const oldHistoryMax = old.tiers && old.tiers.length > 0 ? null : (old.maxMargin ?? null);
  const now = new Date().toISOString();

  if (isTiered) {
    const normalizedTiers = validateAndNormalizeMarginTiers(tiers);
    const tiersJson = JSON.stringify(normalizedTiers);
    const fallbackType = normalizedTiers[0].type;
    const fallbackValue = normalizedTiers[0].value;
    const fallbackMax =
      fallbackType === 'PERCENT' && normalizedTiers[0].maxMargin !== null && normalizedTiers[0].maxMargin !== undefined
        ? Math.round(normalizedTiers[0].maxMargin)
        : null;

    withTransaction((txDb) => {
      const upsert = txDb.prepare(
        `INSERT INTO settings (setting_key, setting_value, updated_at)
         VALUES (?, ?, ?)
         ON CONFLICT(setting_key) DO UPDATE SET setting_value = excluded.setting_value, updated_at = excluded.updated_at`
      );
      upsert.run('global_margin_type', fallbackType, now);
      upsert.run('global_margin_value', String(fallbackValue), now);
      upsert.run('global_margin_max', fallbackMax !== null ? String(fallbackMax) : '', now);
      upsert.run('global_margin_tiers_json', tiersJson, now);

      txDb
        .prepare(
          `INSERT INTO margin_history (scope_type, scope_id, old_margin_type, old_margin_value, old_max_margin, new_margin_type, new_margin_value, new_max_margin, actor_id, created_at)
           VALUES ('GLOBAL', 'GLOBAL', ?, ?, ?, 'TIERED', ?, NULL, ?, ?)`
        )
        .run(oldHistoryType, oldHistoryValue, oldHistoryMax, normalizedTiers.length, actor.id, now);
    });

    const { updatedCount: updatedProducts, priceChanges } = recalculateAllProductSellingPricesWithDiff();
    broadcastMarginPriceChanges(priceChanges, `margin-global-${now}`);

    recordAuditLog({
      actorId: actor.id,
      actorRole: actor.role,
      action: 'GLOBAL_MARGIN_UPDATED',
      targetType: 'MARGIN',
      targetId: 'GLOBAL',
      details: {
        old,
        new: { type: 'TIERED', tiers: normalizedTiers, summary: formatMarginTiersSummary(normalizedTiers) },
        updatedProducts,
        priceChangesCount: priceChanges.length,
      },
    });

    return {
      marginType: 'TIERED' as const,
      marginValue: normalizedTiers.length,
      maxMargin: null,
      tiers: normalizedTiers,
      updatedProducts,
    };
  }

  const singleType: MarginType = marginType === 'PERCENT' ? 'PERCENT' : 'FIXED';
  const singleValue = Number(marginValue);
  if (!Number.isFinite(singleValue) || singleValue < 0) {
    throw new Error('Nilai margin tidak boleh negatif');
  }
  if (maxMargin !== null && (!Number.isFinite(maxMargin) || maxMargin < 0)) {
    throw new Error('Maksimal margin tidak boleh negatif');
  }

  const normalizedMax = singleType === 'PERCENT' && maxMargin !== null ? Math.round(maxMargin) : null;

  withTransaction((txDb) => {
    const upsert = txDb.prepare(
      `INSERT INTO settings (setting_key, setting_value, updated_at)
       VALUES (?, ?, ?)
       ON CONFLICT(setting_key) DO UPDATE SET setting_value = excluded.setting_value, updated_at = excluded.updated_at`
    );
    upsert.run('global_margin_type', singleType, now);
    upsert.run('global_margin_value', String(singleValue), now);
    upsert.run('global_margin_max', normalizedMax !== null ? String(normalizedMax) : '', now);
    upsert.run('global_margin_tiers_json', '', now);

    txDb
      .prepare(
        `INSERT INTO margin_history (scope_type, scope_id, old_margin_type, old_margin_value, old_max_margin, new_margin_type, new_margin_value, new_max_margin, actor_id, created_at)
         VALUES ('GLOBAL', 'GLOBAL', ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(oldHistoryType, oldHistoryValue, oldHistoryMax, singleType, singleValue, normalizedMax, actor.id, now);
  });

  const { updatedCount: updatedProducts, priceChanges } = recalculateAllProductSellingPricesWithDiff();
  broadcastMarginPriceChanges(priceChanges, `margin-global-${now}`);

  recordAuditLog({
    actorId: actor.id,
    actorRole: actor.role,
    action: 'GLOBAL_MARGIN_UPDATED',
    targetType: 'MARGIN',
    targetId: 'GLOBAL',
    details: {
      old,
      new: { type: singleType, value: singleValue, maxMargin: normalizedMax, tiers: null },
      updatedProducts,
      priceChangesCount: priceChanges.length,
    },
  });

  return { marginType: singleType, marginValue: singleValue, maxMargin: normalizedMax, tiers: null, updatedProducts };
}

export function setCategoryMargin(
  categoryId: number,
  marginType: MarginType | 'TIERED' | null,
  marginValue: number | null,
  actor: { id: string; role: string },
  maxMargin: number | null = null,
  tiers: MarginTier[] | null = null
) {
  const isTiered = marginType === 'TIERED' || (Array.isArray(tiers) && tiers.length > 0);
  const now = new Date().toISOString();

  if (isTiered) {
    const normalizedTiers = validateAndNormalizeMarginTiers(tiers);
    const tiersJson = JSON.stringify(normalizedTiers);

    withTransaction((txDb) => {
      const existing = txDb
        .prepare('SELECT id, margin_type, margin_value, max_margin, margin_tiers_json FROM categories WHERE id = ?')
        .get(categoryId) as
        | {
            id: number;
            margin_type: MarginType | null;
            margin_value: number | null;
            max_margin: number | null;
            margin_tiers_json: string | null;
          }
        | undefined;
      if (!existing) throw new Error('Kategori tidak ditemukan');

      const oldTiers = parseMarginTiersJson(existing.margin_tiers_json);
      const oldHistoryType = oldTiers && oldTiers.length > 0 ? 'TIERED' : existing.margin_type;
      const oldHistoryValue = oldTiers && oldTiers.length > 0 ? oldTiers.length : existing.margin_value;
      const oldHistoryMax = oldTiers && oldTiers.length > 0 ? null : (existing.max_margin ?? null);

      txDb
        .prepare(
          'UPDATE categories SET margin_type = NULL, margin_value = NULL, max_margin = NULL, margin_tiers_json = ?, updated_at = ? WHERE id = ?'
        )
        .run(tiersJson, now, categoryId);

      txDb
        .prepare(
          `INSERT INTO margin_history (scope_type, scope_id, old_margin_type, old_margin_value, old_max_margin, new_margin_type, new_margin_value, new_max_margin, actor_id, created_at)
           VALUES ('CATEGORY', ?, ?, ?, ?, 'TIERED', ?, NULL, ?, ?)`
        )
        .run(String(categoryId), oldHistoryType, oldHistoryValue, oldHistoryMax, normalizedTiers.length, actor.id, now);
    });

    const { updatedCount: updatedProducts, priceChanges } = recalculateAllProductSellingPricesWithDiff();
    broadcastMarginPriceChanges(priceChanges, `margin-cat-${categoryId}-${now}`);

    recordAuditLog({
      actorId: actor.id,
      actorRole: actor.role,
      action: 'CATEGORY_MARGIN_UPDATED',
      targetType: 'CATEGORY',
      targetId: String(categoryId),
      details: {
        marginType: 'TIERED',
        tiers: normalizedTiers,
        summary: formatMarginTiersSummary(normalizedTiers),
        updatedProducts,
        priceChangesCount: priceChanges.length,
      },
    });

    return {
      categoryId,
      marginType: 'TIERED' as const,
      marginValue: normalizedTiers.length,
      maxMargin: null,
      tiers: normalizedTiers,
      updatedProducts,
    };
  }

  if (marginValue !== null && (!Number.isFinite(marginValue) || marginValue < 0)) {
    throw new Error('Nilai margin kategori tidak valid');
  }
  if (maxMargin !== null && (!Number.isFinite(maxMargin) || maxMargin < 0)) {
    throw new Error('Maksimal margin kategori tidak valid');
  }

  const singleType: MarginType | null = marginType === 'PERCENT' ? 'PERCENT' : marginType === 'FIXED' ? 'FIXED' : null;
  const singleValue = singleType ? marginValue : null;
  const normalizedMax = singleType === 'PERCENT' && maxMargin !== null ? Math.round(maxMargin) : null;

  withTransaction((txDb) => {
    const existing = txDb
      .prepare('SELECT id, margin_type, margin_value, max_margin, margin_tiers_json FROM categories WHERE id = ?')
      .get(categoryId) as
      | {
          id: number;
          margin_type: MarginType | null;
          margin_value: number | null;
          max_margin: number | null;
          margin_tiers_json: string | null;
        }
      | undefined;
    if (!existing) throw new Error('Kategori tidak ditemukan');

    const oldTiers = parseMarginTiersJson(existing.margin_tiers_json);
    const oldHistoryType = oldTiers && oldTiers.length > 0 ? 'TIERED' : existing.margin_type;
    const oldHistoryValue = oldTiers && oldTiers.length > 0 ? oldTiers.length : existing.margin_value;
    const oldHistoryMax = oldTiers && oldTiers.length > 0 ? null : (existing.max_margin ?? null);

    txDb
      .prepare(
        'UPDATE categories SET margin_type = ?, margin_value = ?, max_margin = ?, margin_tiers_json = NULL, updated_at = ? WHERE id = ?'
      )
      .run(singleType, singleValue, normalizedMax, now, categoryId);

    txDb
      .prepare(
        `INSERT INTO margin_history (scope_type, scope_id, old_margin_type, old_margin_value, old_max_margin, new_margin_type, new_margin_value, new_max_margin, actor_id, created_at)
         VALUES ('CATEGORY', ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        String(categoryId),
        oldHistoryType,
        oldHistoryValue,
        oldHistoryMax,
        singleType ?? 'GLOBAL_INHERIT',
        singleValue ?? 0,
        normalizedMax,
        actor.id,
        now
      );
  });

  const { updatedCount: updatedProducts, priceChanges } = recalculateAllProductSellingPricesWithDiff();
  broadcastMarginPriceChanges(priceChanges, `margin-cat-${categoryId}-${now}`);

  recordAuditLog({
    actorId: actor.id,
    actorRole: actor.role,
    action: 'CATEGORY_MARGIN_UPDATED',
    targetType: 'CATEGORY',
    targetId: String(categoryId),
    details: {
      marginType: singleType,
      marginValue: singleValue,
      maxMargin: normalizedMax,
      tiers: null,
      updatedProducts,
      priceChangesCount: priceChanges.length,
    },
  });

  return {
    categoryId,
    marginType: singleType,
    marginValue: singleValue,
    maxMargin: normalizedMax,
    tiers: null,
    updatedProducts,
  };
}

export function setProductMargin(
  productId: number,
  marginType: MarginType | null,
  marginValue: number | null,
  actor: { id: string; role: string },
  maxMargin: number | null = null
) {
  if (marginValue !== null && (!Number.isFinite(marginValue) || marginValue < 0)) {
    throw new Error('Nilai margin produk tidak valid');
  }
  if (maxMargin !== null && (!Number.isFinite(maxMargin) || maxMargin < 0)) {
    throw new Error('Maksimal margin produk tidak valid');
  }

  const normalizedMax = marginType === 'PERCENT' && maxMargin !== null ? Math.round(maxMargin) : null;
  const now = new Date().toISOString();
  withTransaction((txDb) => {
    const existing = txDb
      .prepare('SELECT id, sku, margin_type, margin_value, max_margin FROM products WHERE id = ?')
      .get(productId) as
      | { id: number; sku: string; margin_type: MarginType | null; margin_value: number | null; max_margin: number | null }
      | undefined;
    if (!existing) throw new Error('Produk tidak ditemukan');

    txDb
      .prepare('UPDATE products SET margin_type = ?, margin_value = ?, max_margin = ?, updated_at = ? WHERE id = ?')
      .run(marginType, marginValue, normalizedMax, now, productId);

    txDb
      .prepare(
        `INSERT INTO margin_history (scope_type, scope_id, old_margin_type, old_margin_value, old_max_margin, new_margin_type, new_margin_value, new_max_margin, actor_id, created_at)
         VALUES ('PRODUCT', ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        existing.sku,
        existing.margin_type,
        existing.margin_value,
        existing.max_margin ?? null,
        marginType ?? 'INHERIT',
        marginValue ?? 0,
        normalizedMax,
        actor.id,
        now
      );
  });

  const { updatedCount: updatedProducts, priceChanges } = recalculateAllProductSellingPricesWithDiff();
  broadcastMarginPriceChanges(priceChanges, `margin-prod-${productId}-${now}`);

  recordAuditLog({
    actorId: actor.id,
    actorRole: actor.role,
    action: 'PRODUCT_MARGIN_UPDATED',
    targetType: 'PRODUCT',
    targetId: String(productId),
    details: {
      marginType,
      marginValue,
      maxMargin: normalizedMax,
      updatedProducts,
      priceChangesCount: priceChanges.length,
    },
  });

  return { productId, marginType, marginValue, maxMargin: normalizedMax, updatedProducts };
}

export function listMarginHistory(limit = 50) {
  const db = getDb();
  return db
    .prepare('SELECT * FROM margin_history ORDER BY id DESC LIMIT ?')
    .all(Math.min(200, Math.max(1, limit)));
}
