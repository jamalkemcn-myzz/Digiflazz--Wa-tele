import React, { useEffect, useState, useCallback, useRef } from 'react';
import { RefreshCw, Plus, Trash2, Pencil, X, Clock } from 'lucide-react';
import { api } from '../api/client';
import type {
  CategoryItem,
  MarginTierItem,
  ProductAutoRefreshMode,
  ProductAutoRefreshState,
  ProductItem,
} from '../types/admin';

type SubTab = 'products' | 'categories' | 'margins';

interface TierDraftRow {
  maxCost: string;
  type: 'FIXED' | 'PERCENT';
  value: string;
  maxMargin: string;
}

type MarginPresetKey = 'PULSA' | 'DATA' | 'EMONEY' | 'FALLBACK';
type MarginPresetMap = Record<MarginPresetKey, { label: string; tiers: MarginTierItem[] }>;

const DEFAULT_MARGIN_PRESETS: MarginPresetMap = {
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

function formatRp(n: number) {
  return `Rp${n.toLocaleString('id-ID')}`;
}

function sanitizeNumericInput(raw: string, allowDecimal = false): string {
  let cleaned = allowDecimal ? raw.replace(/[^\d.]/g, '') : raw.replace(/\D/g, '');
  if (allowDecimal) {
    const firstDot = cleaned.indexOf('.');
    if (firstDot !== -1) {
      cleaned = cleaned.slice(0, firstDot + 1) + cleaned.slice(firstDot + 1).replace(/\./g, '');
    }
  }
  // Normalize leading zeros like "030" -> "30" while keeping "0" or "0.xxx"
  cleaned = cleaned.replace(/^0+(?=\d)/, '');
  return cleaned;
}

function tiersToDraft(tiers?: MarginTierItem[] | null): TierDraftRow[] {
  const source = tiers && tiers.length > 0 ? tiers : DEFAULT_MARGIN_PRESETS.FALLBACK.tiers;
  return source.map((t) => ({
    maxCost: t.maxCost === null || t.maxCost === undefined ? '' : String(Math.round(t.maxCost)),
    type: t.type === 'PERCENT' ? 'PERCENT' : 'FIXED',
    value: String(t.value ?? ''),
    maxMargin:
      t.type === 'PERCENT' && t.maxMargin !== null && t.maxMargin !== undefined
        ? String(Math.round(t.maxMargin))
        : '',
  }));
}

function parseTiersJsonClient(raw?: string | null): MarginTierItem[] | null {
  if (!raw || !raw.trim()) return null;
  try {
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed) || parsed.length === 0) return null;
    return parsed as MarginTierItem[];
  } catch {
    return null;
  }
}

function formatTiersSummaryClient(tiers: MarginTierItem[]): string {
  return tiers
    .map((t) => {
      const bound = t.maxCost === null ? 'HPP tertinggi' : `≤${formatRp(Math.round(t.maxCost))}`;
      const val =
        t.type === 'PERCENT'
          ? `+${t.value}%${t.maxMargin ? ` (maks ${formatRp(Math.round(t.maxMargin))})` : ''}`
          : `+${formatRp(Math.round(t.value))}`;
      return `${bound}: ${val}`;
    })
    .join(' · ');
}

function validateAndBuildTiers(
  rows: TierDraftRow[]
): { ok: true; tiers: MarginTierItem[] } | { ok: false; error: string } {
  if (!rows.length) {
    return { ok: false, error: 'Minimal 1 jenjang markup harus diisi.' };
  }
  if (rows.length > 10) {
    return { ok: false, error: 'Maksimal 10 jenjang markup.' };
  }
  const built: MarginTierItem[] = [];
  let catchAllCount = 0;
  for (let i = 0; i < rows.length; i++) {
    const row = rows[i];
    const isLast = i === rows.length - 1;
    let maxCost: number | null = null;
    if (isLast || row.maxCost.trim() === '') {
      if (!isLast) {
        return { ok: false, error: `Batas atas HPP pada jenjang #${i + 1} wajib diisi.` };
      }
      maxCost = null;
      catchAllCount++;
    } else {
      const parsedCost = Number(row.maxCost);
      if (!Number.isFinite(parsedCost) || parsedCost < 1) {
        return { ok: false, error: `Batas atas HPP pada jenjang #${i + 1} harus lebih dari 0.` };
      }
      maxCost = Math.round(parsedCost);
    }

    if (row.value.trim() === '') {
      return { ok: false, error: `Nilai markup pada jenjang #${i + 1} wajib diisi.` };
    }
    const val = Number(row.value);
    if (!Number.isFinite(val) || val < 0) {
      return { ok: false, error: `Nilai markup pada jenjang #${i + 1} tidak boleh negatif.` };
    }
    if (row.type === 'PERCENT' && val > 100) {
      return { ok: false, error: `Markup persentase pada jenjang #${i + 1} maksimal 100%.` };
    }

    let maxMargin: number | null = null;
    if (row.type === 'PERCENT' && row.maxMargin.trim() !== '') {
      const parsedMax = Number(row.maxMargin);
      if (!Number.isFinite(parsedMax) || parsedMax < 0) {
        return { ok: false, error: `Maksimal margin pada jenjang #${i + 1} tidak valid.` };
      }
      maxMargin = Math.round(parsedMax);
    }

    built.push({
      maxCost,
      type: row.type,
      value: row.type === 'FIXED' ? Math.round(val) : val,
      maxMargin,
    });
  }

  if (catchAllCount !== 1) {
    return { ok: false, error: 'Jenjang terakhir wajib tanpa batas atas (HPP tertinggi).' };
  }

  for (let i = 1; i < built.length; i++) {
    const prev = built[i - 1];
    const curr = built[i];
    if (prev.maxCost !== null && curr.maxCost !== null) {
      if (curr.maxCost === prev.maxCost) {
        return { ok: false, error: `Batas atas HPP ${formatRp(curr.maxCost)} tidak boleh duplikat.` };
      }
      if (curr.maxCost < prev.maxCost) {
        return { ok: false, error: 'Urutan batas atas HPP harus naik dari kecil ke besar.' };
      }
    }
  }

  return { ok: true, tiers: built };
}

function getTierRangeLabel(rows: TierDraftRow[], index: number): string {
  const prevCost =
    index > 0 && rows[index - 1].maxCost.trim() !== '' ? Number(rows[index - 1].maxCost) : null;
  const curr = rows[index];
  if (index === rows.length - 1) {
    return prevCost !== null && Number.isFinite(prevCost) && prevCost > 0
      ? `HPP > ${formatRp(Math.round(prevCost))}`
      : 'Semua HPP';
  }
  const currCost = curr.maxCost.trim() !== '' ? Number(curr.maxCost) : null;
  if (currCost === null || !Number.isFinite(currCost) || currCost <= 0) {
    return `Jenjang #${index + 1}`;
  }
  if (prevCost !== null && Number.isFinite(prevCost) && prevCost > 0) {
    return `${formatRp(Math.round(prevCost) + 1)} – ${formatRp(Math.round(currCost))}`;
  }
  return `HPP ≤ ${formatRp(Math.round(currCost))}`;
}

function TierEditor({
  idPrefix,
  rows,
  presets,
  onChange,
}: {
  idPrefix: string;
  rows: TierDraftRow[];
  presets: MarginPresetMap;
  onChange: (next: TierDraftRow[]) => void;
}) {
  function updateRow(idx: number, patch: Partial<TierDraftRow>) {
    onChange(rows.map((r, i) => (i === idx ? { ...r, ...patch } : r)));
  }

  function addTier() {
    if (rows.length >= 10) return;
    const catchAll = rows[rows.length - 1];
    const finiteRows = rows.slice(0, -1);
    const lastBound =
      finiteRows.length > 0 && finiteRows[finiteRows.length - 1].maxCost.trim() !== ''
        ? Number(finiteRows[finiteRows.length - 1].maxCost)
        : 0;
    const suggested = lastBound > 0 ? String(lastBound + 50000) : '50000';
    onChange([
      ...finiteRows,
      { maxCost: suggested, type: 'FIXED', value: '1500', maxMargin: '' },
      catchAll,
    ]);
  }

  function removeTier(idx: number) {
    if (rows.length <= 1 || idx === rows.length - 1) return;
    onChange(rows.filter((_, i) => i !== idx));
  }

  return (
    <div className="space-y-3 rounded-lg bg-[#0f1727] border border-[#1f2b42] p-3.5">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <span className="text-xs font-medium text-slate-300">Jenjang Markup berdasarkan HPP</span>
        <div className="flex flex-wrap items-center gap-1.5">
          <span className="text-[11px] text-slate-400 mr-1">Preset:</span>
          {(['PULSA', 'DATA', 'EMONEY', 'FALLBACK'] as MarginPresetKey[]).map((key) => (
            <button
              key={key}
              type="button"
              onClick={() => onChange(tiersToDraft(presets[key]?.tiers ?? DEFAULT_MARGIN_PRESETS[key].tiers))}
              className="px-2 py-1 text-[11px] font-medium text-slate-200 bg-[#192233] border border-[#2a3852] rounded hover:bg-[#232e42] cursor-pointer whitespace-nowrap"
            >
              {presets[key]?.label ?? DEFAULT_MARGIN_PRESETS[key].label}
            </button>
          ))}
        </div>
      </div>

      <div className="space-y-2">
        {rows.map((row, idx) => {
          const isCatchAll = idx === rows.length - 1;
          return (
            <div
              key={`${idPrefix}-tier-${idx}`}
              className="grid grid-cols-1 sm:grid-cols-12 gap-2 items-end rounded-md bg-[#0b111e] border border-[#1f2b42] p-2.5"
            >
              <div className="sm:col-span-3">
                <label className="block text-[11px] text-slate-400 mb-1 truncate">
                  {isCatchAll ? 'Rentang Sisa' : `Batas Atas HPP (Rp)`}
                </label>
                {isCatchAll ? (
                  <div className="px-2.5 py-1.5 text-xs font-mono text-slate-300 bg-[#131c2e] border border-[#28354e] rounded-md truncate">
                    {getTierRangeLabel(rows, idx)}
                  </div>
                ) : (
                  <>
                    <input
                      type="text"
                      inputMode="numeric"
                      aria-label={`Batas atas HPP jenjang ${idx + 1}`}
                      value={row.maxCost}
                      onChange={(e) => updateRow(idx, { maxCost: sanitizeNumericInput(e.target.value, false) })}
                      placeholder="Contoh: 50000"
                      className="w-full px-2.5 py-1.5 text-xs bg-[#131c2e] border border-[#28354e] text-slate-100 placeholder:text-slate-500 rounded-md font-mono"
                    />
                    <span className="block text-[10px] text-slate-500 mt-0.5 truncate">
                      {getTierRangeLabel(rows, idx)}
                    </span>
                  </>
                )}
              </div>

              <div className="sm:col-span-2">
                <label className="block text-[11px] text-slate-400 mb-1">Jenis</label>
                <select
                  aria-label={`Jenis margin jenjang ${idx + 1}`}
                  value={row.type}
                  onChange={(e) => {
                    const nextType = e.target.value === 'PERCENT' ? 'PERCENT' : 'FIXED';
                    updateRow(idx, { type: nextType, maxMargin: nextType === 'PERCENT' ? row.maxMargin : '' });
                  }}
                  className="w-full px-2 py-1.5 text-xs bg-[#131c2e] border border-[#28354e] text-slate-100 rounded-md"
                >
                  <option value="FIXED">Rp</option>
                  <option value="PERCENT">%</option>
                </select>
              </div>

              <div className={row.type === 'PERCENT' ? 'sm:col-span-3' : 'sm:col-span-6'}>
                <label className="block text-[11px] text-slate-400 mb-1">
                  {row.type === 'PERCENT' ? 'Markup (%)' : 'Markup (+Rp)'}
                </label>
                <input
                  type="text"
                  inputMode={row.type === 'PERCENT' ? 'decimal' : 'numeric'}
                  aria-label={`Nilai markup jenjang ${idx + 1}`}
                  value={row.value}
                  onChange={(e) =>
                    updateRow(idx, {
                      value: sanitizeNumericInput(e.target.value, row.type === 'PERCENT'),
                    })
                  }
                  placeholder={row.type === 'PERCENT' ? '10' : '1500'}
                  className="w-full px-2.5 py-1.5 text-xs bg-[#131c2e] border border-[#28354e] text-slate-100 placeholder:text-slate-500 rounded-md font-mono"
                />
              </div>

              {row.type === 'PERCENT' && (
                <div className="sm:col-span-3">
                  <label className="block text-[11px] text-slate-400 mb-1">Maks (Rp)</label>
                  <input
                    type="text"
                    inputMode="numeric"
                    aria-label={`Maksimal margin jenjang ${idx + 1}`}
                    value={row.maxMargin}
                    onChange={(e) => updateRow(idx, { maxMargin: sanitizeNumericInput(e.target.value, false) })}
                    placeholder="Opsional"
                    className="w-full px-2.5 py-1.5 text-xs bg-[#131c2e] border border-[#28354e] text-slate-100 placeholder:text-slate-500 rounded-md font-mono"
                  />
                </div>
              )}

              <div className="sm:col-span-1 flex justify-end">
                {!isCatchAll ? (
                  <button
                    type="button"
                    onClick={() => removeTier(idx)}
                    aria-label={`Hapus jenjang ${idx + 1}`}
                    className="p-1.5 text-red-400 border border-red-900/60 rounded-md hover:bg-red-950/50 cursor-pointer"
                  >
                    <Trash2 className="w-3.5 h-3.5" />
                  </button>
                ) : (
                  <span className="text-[10px] text-slate-500 py-1.5 whitespace-nowrap">Akhir</span>
                )}
              </div>
            </div>
          );
        })}
      </div>

      <div className="flex flex-wrap items-center justify-between gap-2">
        <button
          type="button"
          disabled={rows.length >= 10}
          onClick={addTier}
          className="inline-flex items-center gap-1 px-2.5 py-1.5 text-xs font-medium text-slate-200 bg-[#192233] border border-[#2a3852] rounded-md hover:bg-[#232e42] disabled:opacity-40 cursor-pointer"
        >
          <Plus className="w-3.5 h-3.5" />
          Tambah Jenjang
        </button>
        <span className="text-[11px] text-slate-400">
          Baris terakhir otomatis berlaku untuk HPP di atas batas sebelumnya.
        </span>
      </div>
    </div>
  );
}

export function CatalogPage({ initialTab = 'products', permissions }: { initialTab?: SubTab; permissions: string[] }) {
  const [tab, setTab] = useState<SubTab>(initialTab);
  const [products, setProducts] = useState<ProductItem[]>([]);
  const [categories, setCategories] = useState<CategoryItem[]>([]);
  const [globalMarginType, setGlobalMarginType] = useState<'FIXED' | 'PERCENT' | 'TIERED'>('FIXED');
  const [globalMarginValueStr, setGlobalMarginValueStr] = useState('1000');
  const [globalMaxMarginStr, setGlobalMaxMarginStr] = useState('');
  const [globalTierRows, setGlobalTierRows] = useState<TierDraftRow[]>(() =>
    tiersToDraft(DEFAULT_MARGIN_PRESETS.FALLBACK.tiers)
  );
  const [marginPresets, setMarginPresets] = useState<MarginPresetMap>(DEFAULT_MARGIN_PRESETS);
  const [marginHistory, setMarginHistory] = useState<any[]>([]);
  const [syncLogs, setSyncLogs] = useState<any[]>([]);
  const [search, setSearch] = useState('');
  const [loading, setLoading] = useState(true);
  const [message, setMessage] = useState<{ type: 'ok' | 'err'; text: string } | null>(null);
  const [busy, setBusy] = useState(false);

  // Forms (numeric fields stored as sanitized strings to avoid leading-zero input glitches like "030")
  const [newCatName, setNewCatName] = useState('');
  const [editingSku, setEditingSku] = useState<string | null>(null);
  const [confirmDeleteProductId, setConfirmDeleteProductId] = useState<number | null>(null);
  const [newProd, setNewProd] = useState({
    sku: '',
    name: '',
    description: '',
    categoryId: '',
    supplierPrice: '',
    marginType: '' as '' | 'FIXED' | 'PERCENT',
    marginValue: '',
    maxMargin: '',
  });
  const [editingCategoryMargin, setEditingCategoryMargin] = useState<{
    id: number;
    name: string;
    marginType: '' | 'FIXED' | 'PERCENT' | 'TIERED';
    marginValue: string;
    maxMargin: string;
    tiers: TierDraftRow[];
  } | null>(null);
  const [previewCost, setPreviewCost] = useState('20000');

  // Auto Refresh Produk (Server Schedule + Browser Table Reload)
  const [autoRefreshState, setAutoRefreshState] = useState<ProductAutoRefreshState | null>(null);
  const [autoRefreshForm, setAutoRefreshForm] = useState<{
    mode: ProductAutoRefreshMode;
    intervalMinutesStr: string;
    dailyTime: string;
    cronExpression: string;
  }>({
    mode: 'CRON',
    intervalMinutesStr: '360',
    dailyTime: '02:00',
    cronExpression: '0 */6 * * *',
  });
  const autoRefreshInitializedRef = useRef(false);
  const [uiRefreshSeconds, setUiRefreshSeconds] = useState<number>(0);
  const [lastUiRefreshedAt, setLastUiRefreshedAt] = useState<string | null>(null);

  useEffect(() => {
    setTab(initialTab);
  }, [initialTab]);

  const loadAll = useCallback(
    async (silent = false) => {
      if (!silent) setLoading(true);
      try {
        const [prodRes, catRes, marginRes, syncRes, autoRefreshRes] = await Promise.all([
          api.getProducts({ page: 1, limit: 50, search: search.trim() || undefined }),
          api.getCategories(),
          api.getMargins(),
          api.getSyncLogs(),
          api.getProductAutoRefresh(),
        ]);
        setProducts(prodRes.data.items);
        setCategories(catRes.data);
        if (marginRes.data.presets) {
          setMarginPresets(marginRes.data.presets as MarginPresetMap);
        }
        const gm = marginRes.data.globalMargin;
        if (Array.isArray(gm.tiers) && gm.tiers.length > 0) {
          setGlobalMarginType('TIERED');
          setGlobalTierRows(tiersToDraft(gm.tiers));
        } else {
          setGlobalMarginType(gm.type === 'PERCENT' ? 'PERCENT' : 'FIXED');
        }
        setGlobalMarginValueStr(String(gm.value ?? 1000));
        setGlobalMaxMarginStr(gm.maxMargin !== null && gm.maxMargin !== undefined ? String(gm.maxMargin) : '');
        setMarginHistory(marginRes.data.history);
        setSyncLogs(syncRes.data);
        setAutoRefreshState(autoRefreshRes.data);
        if (!autoRefreshInitializedRef.current && autoRefreshRes.data?.config) {
          autoRefreshInitializedRef.current = true;
          setAutoRefreshForm({
            mode: autoRefreshRes.data.config.mode,
            intervalMinutesStr: String(autoRefreshRes.data.config.intervalMinutes ?? 360),
            dailyTime: autoRefreshRes.data.config.dailyTime ?? '02:00',
            cronExpression: autoRefreshRes.data.config.cronExpression ?? '0 */6 * * *',
          });
        }
        setLastUiRefreshedAt(new Date().toLocaleTimeString('id-ID'));
      } catch (err) {
        if (!silent) {
          setMessage({ type: 'err', text: err instanceof Error ? err.message : 'Gagal memuat katalog' });
        }
      } finally {
        if (!silent) setLoading(false);
      }
    },
    [search]
  );

  useEffect(() => {
    void loadAll(false);
  }, [loadAll]);

  useEffect(() => {
    if (uiRefreshSeconds <= 0 || tab !== 'products') return;
    const timer = window.setInterval(() => {
      if (!busy && !editingSku && !confirmDeleteProductId) {
        void loadAll(true);
      }
    }, uiRefreshSeconds * 1000);
    return () => window.clearInterval(timer);
  }, [uiRefreshSeconds, tab, busy, editingSku, confirmDeleteProductId, loadAll]);

  async function handleSaveAutoRefresh(e: React.FormEvent) {
    e.preventDefault();
    setBusy(true);
    setMessage(null);
    try {
      const payload: {
        mode: ProductAutoRefreshMode;
        intervalMinutes?: number;
        dailyTime?: string;
        cronExpression?: string;
      } = { mode: autoRefreshForm.mode };

      if (autoRefreshForm.mode === 'INTERVAL') {
        const mins = Number(autoRefreshForm.intervalMinutesStr);
        if (!Number.isInteger(mins) || mins < 5 || mins > 1440) {
          setMessage({ type: 'err', text: 'Interval auto refresh wajib diisi antara 5 hingga 1440 menit.' });
          setBusy(false);
          return;
        }
        payload.intervalMinutes = mins;
      } else if (autoRefreshForm.mode === 'DAILY_TIME') {
        payload.dailyTime = autoRefreshForm.dailyTime;
      } else if (autoRefreshForm.mode === 'CRON') {
        payload.cronExpression = autoRefreshForm.cronExpression.trim();
      }

      const res = await api.updateProductAutoRefresh(payload);
      setAutoRefreshState(res.data);
      setAutoRefreshForm({
        mode: res.data.config.mode,
        intervalMinutesStr: String(res.data.config.intervalMinutes),
        dailyTime: res.data.config.dailyTime,
        cronExpression: res.data.config.cronExpression,
      });
      setMessage({
        type: 'ok',
        text: `Jadwal auto refresh produk disimpan: ${res.data.summary}`,
      });
    } catch (err) {
      setMessage({ type: 'err', text: err instanceof Error ? err.message : 'Gagal menyimpan jadwal auto refresh' });
    } finally {
      setBusy(false);
    }
  }

  async function handleSyncDigiflazz() {
    setBusy(true);
    setMessage(null);
    try {
      const res = await api.syncDigiflazz();
      setMessage({
        type: 'ok',
        text: `Sinkronisasi selesai: ${res.data.successCount} produk diperbarui, ${res.data.deletedCount ?? 0} tidak tersedia dihapus, ${res.data.failureCount} gagal.`,
      });
      await loadAll();
    } catch (err) {
      setMessage({ type: 'err', text: err instanceof Error ? err.message : 'Sinkronisasi Digiflazz gagal' });
    } finally {
      setBusy(false);
    }
  }

  function startEditProduct(p: ProductItem) {
    setEditingSku(p.sku);
    setNewProd({
      sku: p.sku,
      name: p.name,
      description: p.description ?? '',
      categoryId: p.category_id ? String(p.category_id) : '',
      supplierPrice: String(p.supplier_price),
      marginType: p.margin_type ?? '',
      marginValue: p.margin_value !== null ? String(p.margin_value) : '',
      maxMargin: p.max_margin !== null && p.max_margin !== undefined ? String(p.max_margin) : '',
    });
    setMessage(null);
  }

  function resetProductForm() {
    setEditingSku(null);
    setNewProd({ sku: '', name: '', description: '', categoryId: '', supplierPrice: '', marginType: '', marginValue: '', maxMargin: '' });
  }

  async function handleSaveProduct(e: React.FormEvent) {
    e.preventDefault();
    if (!newProd.sku.trim() || !newProd.name.trim() || !newProd.supplierPrice) {
      setMessage({ type: 'err', text: 'SKU, nama produk, dan harga supplier wajib diisi.' });
      return;
    }
    if (newProd.marginType && newProd.marginValue === '') {
      setMessage({ type: 'err', text: 'Nilai override margin produk wajib diisi jika jenis margin dipilih.' });
      return;
    }
    setBusy(true);
    setMessage(null);
    try {
      await api.saveProduct({
        sku: newProd.sku.trim(),
        name: newProd.name.trim(),
        description: newProd.description.trim() || null,
        categoryId: newProd.categoryId ? Number(newProd.categoryId) : null,
        supplierPrice: Number(newProd.supplierPrice),
        marginType: newProd.marginType || null,
        marginValue: newProd.marginType && newProd.marginValue !== '' ? Number(newProd.marginValue) : null,
        maxMargin: newProd.marginType === 'PERCENT' && newProd.maxMargin !== '' ? Number(newProd.maxMargin) : null,
      });
      resetProductForm();
      setMessage({ type: 'ok', text: editingSku ? 'Produk berhasil diperbarui.' : 'Produk berhasil disimpan.' });
      await loadAll();
    } catch (err) {
      setMessage({ type: 'err', text: err instanceof Error ? err.message : 'Gagal menyimpan produk' });
    } finally {
      setBusy(false);
    }
  }

  async function handleToggleProduct(p: ProductItem) {
    setBusy(true);
    try {
      await api.toggleProductStatus(p.id, p.status === 'ACTIVE' ? 'INACTIVE' : 'ACTIVE');
      await loadAll();
    } catch (err) {
      setMessage({ type: 'err', text: err instanceof Error ? err.message : 'Gagal mengubah status produk' });
    } finally {
      setBusy(false);
    }
  }

  async function handleDeleteProduct(p: ProductItem) {
    setBusy(true);
    setMessage(null);
    try {
      await api.deleteProduct(p.id);
      setConfirmDeleteProductId(null);
      if (editingSku === p.sku) {
        resetProductForm();
      }
      setMessage({ type: 'ok', text: `Produk ${p.name} (${p.sku}) berhasil dihapus.` });
      await loadAll();
    } catch (err) {
      setConfirmDeleteProductId(null);
      setMessage({ type: 'err', text: err instanceof Error ? err.message : 'Gagal menghapus produk' });
    } finally {
      setBusy(false);
    }
  }

  async function handleCreateCategory(e: React.FormEvent) {
    e.preventDefault();
    if (!newCatName.trim()) {
      setMessage({ type: 'err', text: 'Nama kategori wajib diisi.' });
      return;
    }
    setBusy(true);
    try {
      await api.createCategory({ name: newCatName.trim() });
      setNewCatName('');
      setMessage({ type: 'ok', text: 'Kategori berhasil ditambahkan.' });
      await loadAll();
    } catch (err) {
      setMessage({ type: 'err', text: err instanceof Error ? err.message : 'Gagal menambah kategori' });
    } finally {
      setBusy(false);
    }
  }

  async function handleDeleteCategory(c: CategoryItem) {
    setBusy(true);
    setMessage(null);
    try {
      await api.deleteCategory(c.id);
      setMessage({ type: 'ok', text: `Kategori ${c.name} dihapus.` });
      await loadAll();
    } catch (err) {
      setMessage({ type: 'err', text: err instanceof Error ? err.message : 'Gagal menghapus kategori' });
    } finally {
      setBusy(false);
    }
  }

  async function handleSaveCategoryMargin(e: React.FormEvent) {
    e.preventDefault();
    if (!editingCategoryMargin) return;
    setMessage(null);

    if (editingCategoryMargin.marginType === 'TIERED') {
      const validated = validateAndBuildTiers(editingCategoryMargin.tiers);
      if (!validated.ok) {
        setMessage({ type: 'err', text: validated.error });
        return;
      }
      setBusy(true);
      try {
        const res = await api.setCategoryMargin(editingCategoryMargin.id, 'TIERED', null, null, validated.tiers);
        setMessage({
          type: 'ok',
          text: `Markup berjenjang kategori ${editingCategoryMargin.name} diperbarui (${res.data.updatedProducts} produk dihitung ulang).`,
        });
        setEditingCategoryMargin(null);
        await loadAll();
      } catch (err) {
        setMessage({ type: 'err', text: err instanceof Error ? err.message : 'Gagal menyimpan margin kategori' });
      } finally {
        setBusy(false);
      }
      return;
    }

    if (editingCategoryMargin.marginType && editingCategoryMargin.marginValue === '') {
      setMessage({ type: 'err', text: 'Masukkan nilai margin kategori.' });
      return;
    }
    setBusy(true);
    try {
      const mType = editingCategoryMargin.marginType || null;
      const mVal = mType ? Number(editingCategoryMargin.marginValue) : null;
      const mMax = mType === 'PERCENT' && editingCategoryMargin.maxMargin !== '' ? Number(editingCategoryMargin.maxMargin) : null;
      const res = await api.setCategoryMargin(editingCategoryMargin.id, mType, mVal, mMax, null);
      setMessage({
        type: 'ok',
        text: `Margin kategori ${editingCategoryMargin.name} diperbarui (${res.data.updatedProducts} produk dihitung ulang).`,
      });
      setEditingCategoryMargin(null);
      await loadAll();
    } catch (err) {
      setMessage({ type: 'err', text: err instanceof Error ? err.message : 'Gagal menyimpan margin kategori' });
    } finally {
      setBusy(false);
    }
  }

  async function handleSaveGlobalMargin(e: React.FormEvent) {
    e.preventDefault();
    setMessage(null);

    if (globalMarginType === 'TIERED') {
      const validated = validateAndBuildTiers(globalTierRows);
      if (!validated.ok) {
        setMessage({ type: 'err', text: validated.error });
        return;
      }
      setBusy(true);
      try {
        const res = await api.setGlobalMargin('TIERED', null, null, validated.tiers);
        setMessage({
          type: 'ok',
          text: `Markup berjenjang global diperbarui (${res.data.updatedProducts} produk dihitung ulang untuk transaksi baru).`,
        });
        await loadAll();
      } catch (err) {
        setMessage({ type: 'err', text: err instanceof Error ? err.message : 'Gagal menyimpan margin global' });
      } finally {
        setBusy(false);
      }
      return;
    }

    if (globalMarginValueStr.trim() === '') {
      setMessage({ type: 'err', text: 'Nilai margin global wajib diisi.' });
      return;
    }
    const parsedVal = Number(globalMarginValueStr);
    const parsedMax =
      globalMarginType === 'PERCENT' && globalMaxMarginStr.trim() !== '' ? Number(globalMaxMarginStr) : null;
    if (!Number.isFinite(parsedVal) || parsedVal < 0) {
      setMessage({ type: 'err', text: 'Nilai margin global tidak valid.' });
      return;
    }
    if (parsedMax !== null && (!Number.isFinite(parsedMax) || parsedMax < 0)) {
      setMessage({ type: 'err', text: 'Nilai maksimal margin tidak valid.' });
      return;
    }
    setBusy(true);
    try {
      const res = await api.setGlobalMargin(globalMarginType, parsedVal, parsedMax, null);
      setMessage({
        type: 'ok',
        text: `Margin global diperbarui (${res.data.updatedProducts} produk dihitung ulang untuk transaksi baru).`,
      });
      await loadAll();
    } catch (err) {
      setMessage({ type: 'err', text: err instanceof Error ? err.message : 'Gagal menyimpan margin global' });
    } finally {
      setBusy(false);
    }
  }

  const parsedPreviewCost = Math.max(0, Number(previewCost) || 0);
  const parsedGmVal = Math.max(0, Number(globalMarginValueStr) || 0);
  const parsedGmMax =
    globalMarginType === 'PERCENT' && globalMaxMarginStr.trim() !== ''
      ? Math.max(0, Math.round(Number(globalMaxMarginStr) || 0))
      : null;

  let previewMarginAmt = 0;
  let isPreviewCapped = false;
  let previewCapValue: number | null = parsedGmMax;
  let previewTierLabel: string | null = null;

  if (globalMarginType === 'TIERED' && globalTierRows.length > 0) {
    let matchedIdx = globalTierRows.length - 1;
    for (let i = 0; i < globalTierRows.length; i++) {
      const boundStr = globalTierRows[i].maxCost.trim();
      if (i === globalTierRows.length - 1 || boundStr === '') {
        matchedIdx = i;
        break;
      }
      const bound = Number(boundStr);
      if (Number.isFinite(bound) && parsedPreviewCost <= bound) {
        matchedIdx = i;
        break;
      }
    }
    const tier = globalTierRows[matchedIdx];
    const tVal = Math.max(0, Number(tier.value) || 0);
    const tMax =
      tier.type === 'PERCENT' && tier.maxMargin.trim() !== ''
        ? Math.max(0, Math.round(Number(tier.maxMargin) || 0))
        : null;
    const rawTierAmt = tier.type === 'FIXED' ? Math.round(tVal) : Math.ceil((parsedPreviewCost * tVal) / 100);
    isPreviewCapped = tMax !== null && rawTierAmt > tMax;
    previewCapValue = tMax;
    previewMarginAmt = isPreviewCapped ? tMax! : rawTierAmt;
    previewTierLabel = getTierRangeLabel(globalTierRows, matchedIdx);
  } else {
    const rawPreviewMarginAmt =
      globalMarginType === 'FIXED'
        ? Math.round(parsedGmVal)
        : Math.ceil((parsedPreviewCost * parsedGmVal) / 100);
    isPreviewCapped = parsedGmMax !== null && rawPreviewMarginAmt > parsedGmMax;
    previewMarginAmt = isPreviewCapped ? parsedGmMax! : rawPreviewMarginAmt;
  }
  const previewSelling = parsedPreviewCost + previewMarginAmt;

  return (
    <div className="space-y-5">
      <div className="flex flex-wrap items-center justify-between gap-4">
        <div>
          <h2 className="text-xl font-bold text-slate-100">Katalog Produk, Kategori & Margin</h2>
          <p className="text-sm text-slate-400">
            Prioritas margin: Produk → Kategori → Global. Perubahan margin hanya berlaku untuk transaksi baru.
          </p>
        </div>
        {permissions.includes('products:write') && (
          <button
            onClick={() => void handleSyncDigiflazz()}
            disabled={busy}
            className="inline-flex items-center gap-2 px-4 py-2 text-xs font-semibold text-white bg-[#1668ff] rounded-lg hover:bg-[#2574ff] disabled:opacity-50 cursor-pointer whitespace-nowrap"
          >
            <RefreshCw className={`w-3.5 h-3.5 ${busy ? 'animate-spin' : ''}`} />
            Sinkronisasi Harga Digiflazz
          </button>
        )}
      </div>

      {/* Sub-navigation segmented buttons */}
      <div className="inline-flex flex-wrap max-w-full items-center gap-1 p-1 bg-[#0f1727] rounded-lg border border-[#1f2b42]">
        {(['products', 'categories', 'margins'] as SubTab[]).map((t) => (
          <button
            key={t}
            onClick={() => setTab(t)}
            className={`px-3.5 py-1.5 text-xs font-semibold rounded-md transition-colors cursor-pointer whitespace-nowrap ${
              tab === t ? 'bg-[#1668ff] text-white shadow-xs' : 'text-slate-400 hover:text-slate-100'
            }`}
          >
            {t === 'products' ? 'Daftar Produk' : t === 'categories' ? 'Kategori' : 'Pengaturan Margin'}
          </button>
        ))}
      </div>

      {message && (
        <div
          className={`p-3.5 rounded-lg border text-sm ${
            message.type === 'ok'
              ? 'bg-emerald-950/50 border-emerald-800/60 text-emerald-200'
              : 'bg-red-950/50 border-red-800/60 text-red-200'
          }`}
        >
          {message.text}
        </div>
      )}

      {tab === 'products' && (
        <div className="space-y-5">
          {/* Server-Side Auto Refresh Schedule */}
          <form onSubmit={handleSaveAutoRefresh} className="bg-[#131c2e] border border-[#1f2b42] rounded-lg p-4 space-y-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex items-center gap-2">
                <Clock className="w-4 h-4 text-[#4b8bff] shrink-0" />
                <div>
                  <h3 className="text-xs font-semibold text-slate-100">Auto Refresh Produk Otomatis (Digiflazz)</h3>
                  <p className="text-[11px] text-slate-400">
                    Jadwal aktif:{' '}
                    <span className="font-mono text-slate-200">
                      {autoRefreshState?.summary || 'Memuat jadwal...'}
                    </span>
                    {autoRefreshState && !autoRefreshState.digiflazzConfigured && (
                      <span className="text-amber-400"> · Kredensial Digiflazz belum diisi</span>
                    )}
                  </p>
                </div>
              </div>
              {autoRefreshState?.lastProductSyncAt && (
                <span className="text-[11px] font-mono text-slate-400 tabular-nums">
                  Auto-sync terakhir: {new Date(autoRefreshState.lastProductSyncAt).toLocaleString('id-ID')}
                </span>
              )}
            </div>

            <div className="grid grid-cols-1 md:grid-cols-4 gap-3 items-end">
              <div>
                <label htmlFor="auto-refresh-mode" className="block text-xs font-medium text-slate-400 mb-1">
                  Mode Jadwal
                </label>
                <select
                  id="auto-refresh-mode"
                  value={autoRefreshForm.mode}
                  disabled={!permissions.includes('products:write')}
                  onChange={(e) =>
                    setAutoRefreshForm({
                      ...autoRefreshForm,
                      mode: e.target.value as ProductAutoRefreshMode,
                    })
                  }
                  className="w-full px-3 py-2 text-xs bg-[#0d1422] border border-[#28354e] text-slate-100 rounded-lg"
                >
                  <option value="INTERVAL">Setiap Interval Tertentu</option>
                  <option value="DAILY_TIME">Setiap Hari di Waktu Tertentu</option>
                  <option value="CRON">Jadwal Cron Kustom</option>
                  <option value="DISABLED">Nonaktif (Manual Saja)</option>
                </select>
              </div>

              {autoRefreshForm.mode === 'INTERVAL' && (
                <div className="md:col-span-2 space-y-1.5">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <label htmlFor="auto-refresh-interval" className="text-xs font-medium text-slate-400">
                      Interval (Menit, 5–1440)
                    </label>
                    <div className="flex flex-wrap gap-1">
                      {[
                        { label: '15m', val: '15' },
                        { label: '30m', val: '30' },
                        { label: '1j', val: '60' },
                        { label: '3j', val: '180' },
                        { label: '6j', val: '360' },
                        { label: '12j', val: '720' },
                      ].map((preset) => (
                        <button
                          key={preset.val}
                          type="button"
                          disabled={!permissions.includes('products:write')}
                          onClick={() =>
                            setAutoRefreshForm({ ...autoRefreshForm, intervalMinutesStr: preset.val })
                          }
                          className={`px-2 py-0.5 text-[11px] font-mono rounded border cursor-pointer ${
                            autoRefreshForm.intervalMinutesStr === preset.val
                              ? 'bg-[#1668ff] border-[#1668ff] text-white'
                              : 'bg-[#0d1422] border-[#28354e] text-slate-300 hover:border-slate-500'
                          }`}
                        >
                          {preset.label}
                        </button>
                      ))}
                    </div>
                  </div>
                  <input
                    id="auto-refresh-interval"
                    type="text"
                    inputMode="numeric"
                    disabled={!permissions.includes('products:write')}
                    value={autoRefreshForm.intervalMinutesStr}
                    onChange={(e) =>
                      setAutoRefreshForm({
                        ...autoRefreshForm,
                        intervalMinutesStr: sanitizeNumericInput(e.target.value, false),
                      })
                    }
                    placeholder="60"
                    className="w-full px-3 py-2 text-xs font-mono bg-[#0d1422] border border-[#28354e] text-slate-100 rounded-lg"
                  />
                </div>
              )}

              {autoRefreshForm.mode === 'DAILY_TIME' && (
                <div className="md:col-span-2">
                  <label htmlFor="auto-refresh-time" className="block text-xs font-medium text-slate-400 mb-1">
                    Waktu Harian ({autoRefreshState?.timezone || 'Asia/Jakarta'})
                  </label>
                  <input
                    id="auto-refresh-time"
                    type="time"
                    disabled={!permissions.includes('products:write')}
                    value={autoRefreshForm.dailyTime}
                    onChange={(e) => setAutoRefreshForm({ ...autoRefreshForm, dailyTime: e.target.value })}
                    className="w-full px-3 py-2 text-xs font-mono bg-[#0d1422] border border-[#28354e] text-slate-100 rounded-lg"
                  />
                </div>
              )}

              {autoRefreshForm.mode === 'CRON' && (
                <div className="md:col-span-2">
                  <label htmlFor="auto-refresh-cron" className="block text-xs font-medium text-slate-400 mb-1">
                    Ekspresi Cron ({autoRefreshState?.timezone || 'Asia/Jakarta'})
                  </label>
                  <input
                    id="auto-refresh-cron"
                    type="text"
                    disabled={!permissions.includes('products:write')}
                    value={autoRefreshForm.cronExpression}
                    onChange={(e) =>
                      setAutoRefreshForm({ ...autoRefreshForm, cronExpression: e.target.value })
                    }
                    placeholder="0 */6 * * *"
                    className="w-full px-3 py-2 text-xs font-mono bg-[#0d1422] border border-[#28354e] text-slate-100 rounded-lg"
                  />
                </div>
              )}

              {autoRefreshForm.mode === 'DISABLED' && (
                <div className="md:col-span-2 text-xs text-slate-400 pb-2">
                  Sinkronisasi produk otomatis dimatikan. Harga hanya diperbarui saat klik Sinkronisasi Manual.
                </div>
              )}

              {permissions.includes('products:write') && (
                <button
                  type="submit"
                  disabled={busy}
                  className="inline-flex items-center justify-center gap-1.5 px-4 py-2 text-xs font-semibold text-white bg-[#1668ff] rounded-lg hover:bg-[#2574ff] disabled:opacity-50 cursor-pointer whitespace-nowrap"
                >
                  Simpan Jadwal
                </button>
              )}
            </div>
          </form>

          {permissions.includes('products:write') && (
            <form onSubmit={handleSaveProduct} className="bg-[#131c2e] border border-[#1f2b42] rounded-lg p-4 space-y-3">
              <div className="flex items-center justify-between gap-2">
                <span className="text-xs font-semibold text-slate-200">
                  {editingSku ? `Edit Produk (${editingSku})` : 'Tambah / Perbarui Produk'}
                </span>
                {editingSku && (
                  <button
                    type="button"
                    onClick={resetProductForm}
                    className="inline-flex items-center gap-1 text-xs text-slate-400 hover:text-slate-100 cursor-pointer"
                  >
                    <X className="w-3.5 h-3.5" />
                    Batal Edit
                  </button>
                )}
              </div>

              <div className="grid grid-cols-1 md:grid-cols-6 gap-3 items-end">
                <div>
                  <label htmlFor="prod-sku" className="block text-xs font-medium text-slate-400 mb-1">SKU Digiflazz</label>
                  <input
                    id="prod-sku"
                    type="text"
                    value={newProd.sku}
                    readOnly={Boolean(editingSku)}
                    onChange={(e) => setNewProd({ ...newProd, sku: e.target.value })}
                    placeholder="TSEL10"
                    className={`w-full px-3 py-2 text-sm border border-[#28354e] rounded-lg font-mono placeholder:text-slate-500 ${
                      editingSku ? 'bg-[#192233] text-slate-400' : 'bg-[#0d1422] text-slate-100'
                    }`}
                  />
                </div>
                <div className="md:col-span-2">
                  <label htmlFor="prod-name" className="block text-xs font-medium text-slate-400 mb-1">Nama Produk</label>
                  <input
                    id="prod-name"
                    type="text"
                    value={newProd.name}
                    onChange={(e) => setNewProd({ ...newProd, name: e.target.value })}
                    placeholder="Pulsa Telkomsel 10.000"
                    className="w-full px-3 py-2 text-sm bg-[#0d1422] border border-[#28354e] text-slate-100 placeholder:text-slate-500 rounded-lg"
                  />
                </div>
                <div>
                  <label htmlFor="prod-cat" className="block text-xs font-medium text-slate-400 mb-1">Kategori</label>
                  <select
                    id="prod-cat"
                    value={newProd.categoryId}
                    onChange={(e) => setNewProd({ ...newProd, categoryId: e.target.value })}
                    className="w-full px-3 py-2 text-sm bg-[#0d1422] border border-[#28354e] text-slate-100 rounded-lg"
                  >
                    <option value="">Pilih kategori</option>
                    {categories.map((c) => (
                      <option key={c.id} value={c.id}>{c.name}</option>
                    ))}
                  </select>
                </div>
                <div>
                  <label htmlFor="prod-cost" className="block text-xs font-medium text-slate-400 mb-1">Harga Supplier (Rp)</label>
                  <input
                    id="prod-cost"
                    type="text"
                    inputMode="numeric"
                    value={newProd.supplierPrice}
                    onChange={(e) => setNewProd({ ...newProd, supplierPrice: sanitizeNumericInput(e.target.value, false) })}
                    placeholder="10200"
                    className="w-full px-3 py-2 text-sm bg-[#0d1422] border border-[#28354e] text-slate-100 placeholder:text-slate-500 rounded-lg font-mono"
                  />
                </div>
                <button
                  type="submit"
                  disabled={busy}
                  className="inline-flex items-center justify-center gap-1.5 px-4 py-2 text-sm font-semibold text-white bg-[#1668ff] rounded-lg hover:bg-[#2574ff] cursor-pointer whitespace-nowrap"
                >
                  <Plus className="w-4 h-4" />
                  {editingSku ? 'Perbarui Produk' : 'Simpan Produk'}
                </button>
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-3 gap-3 pt-1">
                <div>
                  <label htmlFor="prod-margin-type" className="block text-xs font-medium text-slate-400 mb-1">
                    Override Margin Produk
                  </label>
                  <select
                    id="prod-margin-type"
                    value={newProd.marginType}
                    onChange={(e) => {
                      const nextType = e.target.value as '' | 'FIXED' | 'PERCENT';
                      setNewProd({
                        ...newProd,
                        marginType: nextType,
                        marginValue: nextType === '' ? '' : newProd.marginValue,
                        maxMargin: nextType === 'PERCENT' ? newProd.maxMargin : '',
                      });
                    }}
                    className="w-full px-3 py-1.5 text-xs bg-[#0d1422] border border-[#28354e] text-slate-100 rounded-lg"
                  >
                    <option value="">Ikuti Kategori / Global</option>
                    <option value="FIXED">Nominal Tetap (Rp)</option>
                    <option value="PERCENT">Persentase (%)</option>
                  </select>
                </div>
                {newProd.marginType && (
                  <div>
                    <label htmlFor="prod-margin-val" className="block text-xs font-medium text-slate-400 mb-1">
                      {newProd.marginType === 'PERCENT' ? 'Nilai Margin (%)' : 'Nilai Margin (Rp)'}
                    </label>
                    <input
                      id="prod-margin-val"
                      type="text"
                      inputMode="decimal"
                      value={newProd.marginValue}
                      onChange={(e) =>
                        setNewProd({
                          ...newProd,
                          marginValue: sanitizeNumericInput(e.target.value, newProd.marginType === 'PERCENT'),
                        })
                      }
                      placeholder={newProd.marginType === 'FIXED' ? '1500' : '30'}
                      className="w-full px-3 py-1.5 text-xs bg-[#0d1422] border border-[#28354e] text-slate-100 placeholder:text-slate-500 rounded-lg font-mono"
                    />
                  </div>
                )}
                {newProd.marginType === 'PERCENT' && (
                  <div>
                    <label htmlFor="prod-margin-max" className="block text-xs font-medium text-slate-400 mb-1">
                      Maksimal Margin (Rp, Opsional)
                    </label>
                    <input
                      id="prod-margin-max"
                      type="text"
                      inputMode="numeric"
                      value={newProd.maxMargin}
                      onChange={(e) =>
                        setNewProd({
                          ...newProd,
                          maxMargin: sanitizeNumericInput(e.target.value, false),
                        })
                      }
                      placeholder="3000 (opsional)"
                      className="w-full px-3 py-1.5 text-xs bg-[#0d1422] border border-[#28354e] text-slate-100 placeholder:text-slate-500 rounded-lg font-mono"
                    />
                  </div>
                )}
              </div>

              <div>
                <label htmlFor="prod-description" className="block text-xs font-medium text-slate-400 mb-1">
                  Keterangan Konfirmasi (Opsional)
                </label>
                <input
                  id="prod-description"
                  type="text"
                  maxLength={1000}
                  value={newProd.description}
                  onChange={(e) => setNewProd({ ...newProd, description: e.target.value })}
                  placeholder="Contoh: Proses cepat 1-5 menit. Kosongkan jika tidak perlu."
                  className="w-full px-3 py-1.5 text-xs bg-[#0d1422] border border-[#28354e] text-slate-100 placeholder:text-slate-500 rounded-lg"
                />
              </div>
            </form>
          )}

          <div className="bg-[#131c2e] border border-[#1f2b42] rounded-lg overflow-hidden">
            <div className="p-4 border-b border-[#1f2b42] flex flex-wrap items-center justify-between gap-3">
              <input
                type="text"
                aria-label="Cari produk"
                value={search}
                onChange={(e) => setSearch(e.target.value)}
                placeholder="Cari SKU atau nama produk..."
                className="w-full max-w-sm px-3 py-2 text-sm bg-[#0d1422] border border-[#28354e] text-slate-100 placeholder:text-slate-500 rounded-lg"
              />
              <div className="flex flex-wrap items-center gap-3">
                <div className="flex items-center gap-2">
                  <label htmlFor="ui-table-refresh" className="text-xs text-slate-400 whitespace-nowrap">
                    Auto-refresh tabel:
                  </label>
                  <select
                    id="ui-table-refresh"
                    value={uiRefreshSeconds}
                    onChange={(e) => setUiRefreshSeconds(Number(e.target.value))}
                    className="px-2.5 py-1.5 text-xs bg-[#0d1422] border border-[#28354e] text-slate-100 rounded-md"
                  >
                    <option value={0}>Mati</option>
                    <option value={30}>30 detik</option>
                    <option value={60}>1 menit</option>
                    <option value={300}>5 menit</option>
                  </select>
                </div>
                <span className="text-xs text-slate-400 tabular-nums">
                  {products.length} produk
                  {lastUiRefreshedAt ? ` · update ${lastUiRefreshedAt}` : ''}
                </span>
              </div>
            </div>

            <div className="overflow-x-auto">
              <table className="w-full text-left border-collapse">
                <thead>
                  <tr className="border-b border-[#1f2b42] bg-[#0f1727] text-xs font-semibold text-slate-400">
                    <th className="py-2.5 px-4">SKU</th>
                    <th className="py-2.5 px-4">Nama Produk</th>
                    <th className="py-2.5 px-4">Kategori</th>
                    <th className="py-2.5 px-4 text-right">Harga Supplier</th>
                    <th className="py-2.5 px-4 text-right">Margin</th>
                    <th className="py-2.5 px-4 text-right">Harga Jual</th>
                    <th className="py-2.5 px-4">Status</th>
                    <th className="py-2.5 px-4 text-right">Aksi</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-[#1e293d] text-sm">
                  {loading ? (
                    <tr><td colSpan={8} className="py-8 px-4 text-center text-slate-400">Memuat produk...</td></tr>
                  ) : products.length === 0 ? (
                    <tr>
                      <td colSpan={8} className="py-10 px-4 text-center text-slate-400">
                        Belum ada produk. Jalankan Sinkronisasi Digiflazz atau tambahkan produk di atas.
                      </td>
                    </tr>
                  ) : (
                    products.map((p) => (
                      <tr key={p.id} className="hover:bg-[#19243b]">
                        <td className="py-3 px-4 font-mono text-xs font-semibold text-[#4b8bff]">{p.sku}</td>
                        <td className="py-3 px-4 font-medium text-slate-100">
                          <div>{p.name}</div>
                          {p.description && (
                            <div className="text-[11px] text-slate-400 mt-0.5 line-clamp-2">
                              Keterangan: {p.description}
                            </div>
                          )}
                          {p.margin_type && p.margin_value !== null && (
                            <div className="text-[11px] font-mono text-slate-400">
                              Override: {p.margin_type} ({p.margin_value}{p.margin_type === 'PERCENT' ? '%' : ''}{p.max_margin ? `, maks ${formatRp(p.max_margin)}` : ''})
                            </div>
                          )}
                        </td>
                        <td className="py-3 px-4 text-xs text-slate-400">{p.category_name || '-'}</td>
                        <td className="py-3 px-4 text-right font-mono tabular-nums text-slate-300">{formatRp(p.supplier_price)}</td>
                        <td className="py-3 px-4 text-right font-mono tabular-nums text-emerald-400">
                          {formatRp(p.selling_price - p.supplier_price)}
                        </td>
                        <td className="py-3 px-4 text-right font-mono font-semibold tabular-nums text-slate-100">
                          {formatRp(p.selling_price)}
                        </td>
                        <td className="py-3 px-4 font-mono text-xs font-semibold">
                          <span className={p.status === 'ACTIVE' ? 'text-emerald-400' : 'text-slate-500'}>
                            {p.status}
                          </span>
                        </td>
                        <td className="py-3 px-4 text-right">
                          {permissions.includes('products:write') && (
                            <div className="inline-flex items-center gap-1.5 flex-wrap justify-end">
                              <button
                                onClick={() => startEditProduct(p)}
                                aria-label={`Edit produk ${p.sku}`}
                                className="inline-flex items-center gap-1 px-2.5 py-1 text-xs font-medium text-slate-200 bg-[#192233] border border-[#2a3852] rounded-md hover:bg-[#232e42] cursor-pointer whitespace-nowrap"
                              >
                                <Pencil className="w-3 h-3" />
                                Edit
                              </button>
                              <button
                                onClick={() => void handleToggleProduct(p)}
                                className="px-2.5 py-1 text-xs font-medium text-slate-200 bg-[#192233] border border-[#2a3852] rounded-md hover:bg-[#232e42] cursor-pointer whitespace-nowrap"
                              >
                                {p.status === 'ACTIVE' ? 'Nonaktifkan' : 'Aktifkan'}
                              </button>
                              {confirmDeleteProductId === p.id ? (
                                <div className="inline-flex items-center gap-1">
                                  <button
                                    type="button"
                                    disabled={busy}
                                    onClick={() => void handleDeleteProduct(p)}
                                    aria-label={`Konfirmasi hapus produk ${p.sku}`}
                                    className="px-2.5 py-1 text-xs font-semibold text-white bg-red-600 rounded-md hover:bg-red-500 disabled:opacity-50 cursor-pointer whitespace-nowrap"
                                  >
                                    Konfirmasi
                                  </button>
                                  <button
                                    type="button"
                                    disabled={busy}
                                    onClick={() => setConfirmDeleteProductId(null)}
                                    className="px-2 py-1 text-xs text-slate-300 bg-[#192233] border border-[#2a3852] rounded-md hover:bg-[#232e42] cursor-pointer whitespace-nowrap"
                                  >
                                    Batal
                                  </button>
                                </div>
                              ) : (
                                <button
                                  type="button"
                                  disabled={busy}
                                  onClick={() => setConfirmDeleteProductId(p.id)}
                                  aria-label={`Hapus produk ${p.sku}`}
                                  className="inline-flex items-center gap-1 px-2.5 py-1 text-xs text-red-400 border border-red-900/60 rounded-md hover:bg-red-950/50 disabled:opacity-50 cursor-pointer whitespace-nowrap"
                                >
                                  <Trash2 className="w-3.5 h-3.5" />
                                  Hapus
                                </button>
                              )}
                            </div>
                          )}
                        </td>
                      </tr>
                    ))
                  )}
                </tbody>
              </table>
            </div>
          </div>

          {syncLogs.length > 0 && (
            <div className="bg-[#131c2e] border border-[#1f2b42] rounded-lg p-4">
              <h3 className="text-sm font-semibold text-slate-100 mb-3">Riwayat Sinkronisasi Digiflazz</h3>
              <div className="divide-y divide-[#1e293d] text-xs">
                {syncLogs.slice(0, 5).map((l: any) => (
                  <div key={l.id} className="py-2 flex flex-wrap justify-between gap-2">
                    <span className="font-mono text-slate-200">{l.status} · Sukses: {l.success_count} · Gagal: {l.failure_count}</span>
                    <span className="font-mono text-slate-400 tabular-nums">{new Date(l.started_at).toLocaleString('id-ID')}</span>
                  </div>
                ))}
              </div>
            </div>
          )}
        </div>
      )}

      {tab === 'categories' && (
        <div className="space-y-5">
          {permissions.includes('categories:write') && (
            <form onSubmit={handleCreateCategory} className="bg-[#131c2e] border border-[#1f2b42] rounded-lg p-4 flex flex-wrap gap-3 items-end">
              <div className="flex-1 min-w-[200px]">
                <label htmlFor="cat-name" className="block text-xs font-medium text-slate-400 mb-1">Nama Kategori Baru</label>
                <input
                  id="cat-name"
                  type="text"
                  value={newCatName}
                  onChange={(e) => setNewCatName(e.target.value)}
                  placeholder="Contoh: Voucher Game"
                  className="w-full px-3 py-2 text-sm bg-[#0d1422] border border-[#28354e] text-slate-100 placeholder:text-slate-500 rounded-lg"
                />
              </div>
              <button
                type="submit"
                disabled={busy}
                className="px-4 py-2 text-sm font-semibold text-white bg-[#1668ff] rounded-lg hover:bg-[#2574ff] cursor-pointer whitespace-nowrap"
              >
                Tambah Kategori
              </button>
            </form>
          )}

          {editingCategoryMargin && permissions.includes('margins:write') && (
            <form onSubmit={handleSaveCategoryMargin} className="bg-[#131c2e] border border-[#2a3852] rounded-lg p-4 space-y-3">
              <div className="flex items-center justify-between gap-2">
                <h3 className="text-sm font-semibold text-slate-100">
                  Atur Override Margin Kategori: {editingCategoryMargin.name}
                </h3>
                <button
                  type="button"
                  onClick={() => setEditingCategoryMargin(null)}
                  className="text-xs text-slate-400 hover:text-slate-100 cursor-pointer"
                >
                  Tutup
                </button>
              </div>
              <div className="grid grid-cols-1 sm:grid-cols-4 gap-3 items-end">
                <div>
                  <label htmlFor="cat-margin-type" className="block text-xs font-medium text-slate-400 mb-1">Jenis Margin</label>
                  <select
                    id="cat-margin-type"
                    value={editingCategoryMargin.marginType}
                    onChange={(e) => {
                      const nextType = e.target.value as '' | 'FIXED' | 'PERCENT' | 'TIERED';
                      setEditingCategoryMargin({
                        ...editingCategoryMargin,
                        marginType: nextType,
                        marginValue: nextType === '' || nextType === 'TIERED' ? '' : editingCategoryMargin.marginValue,
                        maxMargin: nextType === 'PERCENT' ? editingCategoryMargin.maxMargin : '',
                        tiers:
                          nextType === 'TIERED'
                            ? editingCategoryMargin.tiers.length > 0
                              ? editingCategoryMargin.tiers
                              : tiersToDraft(marginPresets.FALLBACK.tiers)
                            : editingCategoryMargin.tiers,
                      });
                    }}
                    className="w-full px-3 py-2 text-sm bg-[#0d1422] border border-[#28354e] text-slate-100 rounded-lg"
                  >
                    <option value="">Ikuti Margin Global</option>
                    <option value="FIXED">Nominal Tetap (Rp)</option>
                    <option value="PERCENT">Persentase (%)</option>
                    <option value="TIERED">Berjenjang (Berdasarkan HPP)</option>
                  </select>
                </div>
                {editingCategoryMargin.marginType && editingCategoryMargin.marginType !== 'TIERED' && (
                  <div>
                    <label htmlFor="cat-margin-val" className="block text-xs font-medium text-slate-400 mb-1">
                      {editingCategoryMargin.marginType === 'PERCENT' ? 'Nilai Margin (%)' : 'Nilai Margin (Rp)'}
                    </label>
                    <input
                      id="cat-margin-val"
                      type="text"
                      inputMode="decimal"
                      value={editingCategoryMargin.marginValue}
                      onChange={(e) =>
                        setEditingCategoryMargin({
                          ...editingCategoryMargin,
                          marginValue: sanitizeNumericInput(
                            e.target.value,
                            editingCategoryMargin.marginType === 'PERCENT'
                          ),
                        })
                      }
                      placeholder={editingCategoryMargin.marginType === 'PERCENT' ? '30' : '1500'}
                      className="w-full px-3 py-2 text-sm bg-[#0d1422] border border-[#28354e] text-slate-100 placeholder:text-slate-500 rounded-lg font-mono"
                    />
                  </div>
                )}
                {editingCategoryMargin.marginType === 'PERCENT' && (
                  <div>
                    <label htmlFor="cat-margin-max" className="block text-xs font-medium text-slate-400 mb-1">
                      Maksimal Margin (Rp, Opsional)
                    </label>
                    <input
                      id="cat-margin-max"
                      type="text"
                      inputMode="numeric"
                      value={editingCategoryMargin.maxMargin}
                      onChange={(e) =>
                        setEditingCategoryMargin({
                          ...editingCategoryMargin,
                          maxMargin: sanitizeNumericInput(e.target.value, false),
                        })
                      }
                      placeholder="3000 (opsional)"
                      className="w-full px-3 py-2 text-sm bg-[#0d1422] border border-[#28354e] text-slate-100 placeholder:text-slate-500 rounded-lg font-mono"
                    />
                  </div>
                )}
                {editingCategoryMargin.marginType !== 'TIERED' && (
                  <button
                    type="submit"
                    disabled={busy}
                    className="px-4 py-2 text-sm font-semibold text-white bg-[#1668ff] rounded-lg hover:bg-[#2574ff] cursor-pointer whitespace-nowrap"
                  >
                    Simpan Margin Kategori
                  </button>
                )}
              </div>
              {editingCategoryMargin.marginType === 'TIERED' && (
                <div className="space-y-3">
                  <TierEditor
                    idPrefix={`cat-${editingCategoryMargin.id}`}
                    rows={editingCategoryMargin.tiers}
                    presets={marginPresets}
                    onChange={(nextTiers) =>
                      setEditingCategoryMargin({
                        ...editingCategoryMargin,
                        tiers: nextTiers,
                      })
                    }
                  />
                  <div className="flex justify-end">
                    <button
                      type="submit"
                      disabled={busy}
                      className="px-4 py-2 text-sm font-semibold text-white bg-[#1668ff] rounded-lg hover:bg-[#2574ff] cursor-pointer whitespace-nowrap"
                    >
                      Simpan Markup Berjenjang
                    </button>
                  </div>
                </div>
              )}
            </form>
          )}

          <div className="bg-[#131c2e] border border-[#1f2b42] rounded-lg overflow-hidden">
            <div className="overflow-x-auto">
              <table className="w-full text-left border-collapse">
                <thead>
                  <tr className="border-b border-[#1f2b42] bg-[#0f1727] text-xs font-semibold text-slate-400">
                    <th className="py-2.5 px-4">Nama Kategori</th>
                    <th className="py-2.5 px-4">Margin Kategori</th>
                    <th className="py-2.5 px-4">Status</th>
                    <th className="py-2.5 px-4 text-right">Aksi</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-[#1e293d] text-sm">
                  {categories.map((c) => {
                    const catTiers = parseTiersJsonClient(c.margin_tiers_json);
                    return (
                    <tr key={c.id} className="hover:bg-[#19243b]">
                      <td className="py-3 px-4 font-medium text-slate-100">{c.name}</td>
                      <td className="py-3 px-4 font-mono text-xs text-slate-300">
                        {catTiers && catTiers.length > 0 ? (
                          <span className="text-[#60a5fa]">
                            Berjenjang ({catTiers.length}):{' '}
                            <span className="text-slate-300">{formatTiersSummaryClient(catTiers)}</span>
                          </span>
                        ) : c.margin_type && c.margin_value !== null ? (
                          `${c.margin_type} (${c.margin_value}${c.margin_type === 'PERCENT' ? '%' : ''}${c.max_margin ? `, maks ${formatRp(c.max_margin)}` : ''})`
                        ) : (
                          'Ikuti Margin Global'
                        )}
                      </td>
                      <td className="py-3 px-4 font-mono text-xs font-semibold">
                        <span className={c.status === 'ACTIVE' ? 'text-emerald-400' : 'text-slate-500'}>
                          {c.status}
                        </span>
                      </td>
                      <td className="py-3 px-4 text-right">
                        <div className="inline-flex items-center gap-2">
                          {permissions.includes('margins:write') && (
                            <button
                              onClick={() => {
                                const parsed = parseTiersJsonClient(c.margin_tiers_json);
                                setEditingCategoryMargin({
                                  id: c.id,
                                  name: c.name,
                                  marginType: parsed && parsed.length > 0 ? 'TIERED' : (c.margin_type ?? ''),
                                  marginValue: c.margin_value !== null ? String(c.margin_value) : '',
                                  maxMargin: c.max_margin !== null && c.max_margin !== undefined ? String(c.max_margin) : '',
                                  tiers: tiersToDraft(parsed ?? marginPresets.FALLBACK.tiers),
                                });
                              }}
                              className="px-2.5 py-1 text-xs text-slate-200 bg-[#192233] border border-[#2a3852] rounded-md hover:bg-[#232e42] cursor-pointer whitespace-nowrap"
                            >
                              Atur Margin
                            </button>
                          )}
                          {permissions.includes('categories:write') && (
                            <>
                              <button
                                onClick={() =>
                                  void api
                                    .updateCategory(c.id, { status: c.status === 'ACTIVE' ? 'INACTIVE' : 'ACTIVE' })
                                    .then(() => loadAll())
                                }
                                className="px-2.5 py-1 text-xs text-slate-200 bg-[#192233] border border-[#2a3852] rounded-md hover:bg-[#232e42] cursor-pointer whitespace-nowrap"
                              >
                                {c.status === 'ACTIVE' ? 'Nonaktifkan' : 'Aktifkan'}
                              </button>
                              <button
                                onClick={() => void handleDeleteCategory(c)}
                                aria-label={`Hapus kategori ${c.name}`}
                                className="inline-flex items-center gap-1 px-2.5 py-1 text-xs text-red-400 border border-red-900/60 rounded-md hover:bg-red-950/50 cursor-pointer whitespace-nowrap"
                              >
                                <Trash2 className="w-3.5 h-3.5" />
                                Hapus
                              </button>
                            </>
                          )}
                        </div>
                      </td>
                    </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          </div>
        </div>
      )}

      {tab === 'margins' && (
        <div className="space-y-6">
          <div className="grid grid-cols-1 lg:grid-cols-2 gap-6">
            <form onSubmit={handleSaveGlobalMargin} className="bg-[#131c2e] border border-[#1f2b42] rounded-lg p-5 space-y-4">
              <h3 className="text-sm font-semibold text-slate-100">Margin Global Default</h3>
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <div className={globalMarginType === 'TIERED' ? 'sm:col-span-2' : ''}>
                  <label htmlFor="gm-type" className="block text-xs font-medium text-slate-400 mb-1">Jenis Margin</label>
                  <select
                    id="gm-type"
                    value={globalMarginType}
                    onChange={(e) => {
                      const nextType = e.target.value as 'FIXED' | 'PERCENT' | 'TIERED';
                      setGlobalMarginType(nextType);
                      if (nextType === 'FIXED') setGlobalMaxMarginStr('');
                      if (nextType === 'TIERED' && globalTierRows.length === 0) {
                        setGlobalTierRows(tiersToDraft(marginPresets.FALLBACK.tiers));
                      }
                    }}
                    className="w-full px-3 py-2 text-sm bg-[#0d1422] border border-[#28354e] text-slate-100 rounded-lg"
                  >
                    <option value="FIXED">Nominal Tetap (Rp)</option>
                    <option value="PERCENT">Persentase (%)</option>
                    <option value="TIERED">Berjenjang (Berdasarkan HPP)</option>
                  </select>
                </div>
                {globalMarginType !== 'TIERED' && (
                  <div>
                    <label htmlFor="gm-val" className="block text-xs font-medium text-slate-400 mb-1">
                      {globalMarginType === 'PERCENT' ? 'Nilai Margin (%)' : 'Nilai Margin (Rp)'}
                    </label>
                    <input
                      id="gm-val"
                      type="text"
                      inputMode="decimal"
                      value={globalMarginValueStr}
                      onChange={(e) =>
                        setGlobalMarginValueStr(
                          sanitizeNumericInput(e.target.value, globalMarginType === 'PERCENT')
                        )
                      }
                      placeholder={globalMarginType === 'PERCENT' ? 'Contoh: 30' : 'Contoh: 1000'}
                      className="w-full px-3 py-2 text-sm bg-[#0d1422] border border-[#28354e] text-slate-100 placeholder:text-slate-500 rounded-lg font-mono"
                    />
                  </div>
                )}
              </div>

              {globalMarginType === 'PERCENT' && (
                <div>
                  <label htmlFor="gm-max" className="block text-xs font-medium text-slate-400 mb-1">
                    Maksimal Margin (Rp, Opsional)
                  </label>
                  <input
                    id="gm-max"
                    type="text"
                    inputMode="numeric"
                    value={globalMaxMarginStr}
                    onChange={(e) => setGlobalMaxMarginStr(sanitizeNumericInput(e.target.value, false))}
                    placeholder="Contoh: 3000 — kosongkan jika tanpa batas maksimal"
                    className="w-full px-3 py-2 text-sm bg-[#0d1422] border border-[#28354e] text-slate-100 placeholder:text-slate-500 rounded-lg font-mono"
                  />
                  <p className="mt-1 text-xs text-slate-400">
                    Jika diisi (misal 30% maks Rp3.000), keuntungan per transaksi tidak akan melebihi batas ini.
                  </p>
                </div>
              )}

              {globalMarginType === 'TIERED' && (
                <TierEditor
                  idPrefix="global"
                  rows={globalTierRows}
                  presets={marginPresets}
                  onChange={setGlobalTierRows}
                />
              )}

              <div className="p-3.5 rounded-lg bg-[#0f1727] border border-[#1f2b42] space-y-2">
                <label htmlFor="preview-cost" className="block text-xs font-medium text-slate-400">
                  Simulasi Harga Jual (Masukkan Harga Supplier)
                </label>
                <input
                  id="preview-cost"
                  type="text"
                  inputMode="numeric"
                  value={previewCost}
                  onChange={(e) => setPreviewCost(sanitizeNumericInput(e.target.value, false))}
                  className="w-full px-3 py-1.5 text-sm bg-[#0b111e] border border-[#28354e] text-slate-100 rounded-md font-mono"
                />
                <p className="text-xs font-mono tabular-nums text-slate-300">
                  {formatRp(parsedPreviewCost)} + {formatRp(previewMarginAmt)}{' '}
                  {previewTierLabel && (
                    <span className="text-emerald-400">({previewTierLabel}) </span>
                  )}
                  {isPreviewCapped && previewCapValue !== null && (
                    <span className="text-amber-400">(dibatasi maks {formatRp(previewCapValue)}) </span>
                  )}
                  = <strong className="text-[#60a5fa]">{formatRp(previewSelling)}</strong>
                </p>
              </div>

              {permissions.includes('margins:write') && (
                <button
                  type="submit"
                  disabled={busy}
                  className="px-4 py-2 text-sm font-semibold text-white bg-[#1668ff] rounded-lg hover:bg-[#2574ff] cursor-pointer"
                >
                  Simpan Margin Global
                </button>
              )}
            </form>

            <div className="bg-[#131c2e] border border-[#1f2b42] rounded-lg p-5">
              <h3 className="text-sm font-semibold text-slate-100 mb-3">Riwayat Perubahan Margin</h3>
              {marginHistory.length === 0 ? (
                <p className="text-sm text-slate-400">Belum ada perubahan margin tercatat.</p>
              ) : (
                <div className="divide-y divide-[#1e293d] text-xs max-h-80 overflow-y-auto">
                  {marginHistory.map((h: any) => (
                    <div key={h.id} className="py-2.5 flex justify-between gap-3">
                      <div>
                        <span className="font-semibold text-slate-100">{h.scope_type} ({h.scope_id})</span>
                        <p className="font-mono text-slate-300">
                          {h.old_margin_type === 'TIERED'
                            ? `Berjenjang (${h.old_margin_value ?? 0} jenjang)`
                            : `${h.old_margin_type || '-'} ${h.old_margin_value ?? ''}${h.old_max_margin ? ` (maks ${formatRp(h.old_max_margin)})` : ''}`}
                          {' → '}
                          {h.new_margin_type === 'TIERED'
                            ? `Berjenjang (${h.new_margin_value ?? 0} jenjang)`
                            : `${h.new_margin_type || 'RESET'} ${h.new_margin_value ?? ''}${h.new_max_margin ? ` (maks ${formatRp(h.new_max_margin)})` : ''}`}
                        </p>
                      </div>
                      <div className="text-right text-slate-400 font-mono tabular-nums">
                        <div>{h.actor_id}</div>
                        <div>{new Date(h.created_at).toLocaleString('id-ID')}</div>
                      </div>
                    </div>
                  ))}
                </div>
              )}
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
