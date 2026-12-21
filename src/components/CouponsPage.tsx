import React, { useEffect, useState } from 'react';
import { Plus, Trash2 } from 'lucide-react';
import { api } from '../api/client';
import type { CouponItem, CouponRequestItem } from '../types/admin';
import { CopyButton } from './CopyButton';

function formatRp(n: number) {
  return `Rp${n.toLocaleString('id-ID')}`;
}

function toLocalDateTimeInputValue(date: Date): string {
  const pad = (v: number) => String(v).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

function sanitizeNumericInput(raw: string): string {
  const digits = raw.replace(/\D/g, '');
  if (!digits) return '';
  return digits.replace(/^0+(?=\d)/, '');
}

export function CouponsPage({ permissions }: { permissions: string[] }) {
  const [coupons, setCoupons] = useState<CouponItem[]>([]);
  const [requests, setRequests] = useState<CouponRequestItem[]>([]);
  const [usages, setUsages] = useState<any[]>([]);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<{ type: 'ok' | 'err'; text: string } | null>(null);

  const [form, setForm] = useState(() => ({
    code: '',
    name: '',
    discountType: 'FIXED' as 'FIXED' | 'PERCENT',
    discountValue: '1000',
    minPurchase: '10000',
    maxDiscount: '',
    claimLimit: '100',
    startsAt: toLocalDateTimeInputValue(new Date()),
    expiresAt: toLocalDateTimeInputValue(new Date(Date.now() + 30 * 24 * 60 * 60 * 1000)),
  }));

  async function load() {
    setLoading(true);
    try {
      const res = await api.getCoupons();
      setCoupons(res.data.coupons);
      setUsages(res.data.usages);
      setRequests(res.data.requests?.items || []);
    } catch (err) {
      setMessage({ type: 'err', text: err instanceof Error ? err.message : 'Gagal memuat kupon' });
    } finally {
      setLoading(false);
    }
  }

  useEffect(() => {
    void load();
  }, []);

  async function handleCreate(e: React.FormEvent) {
    e.preventDefault();
    if (!form.code.trim() || !form.name.trim()) {
      setMessage({ type: 'err', text: 'Kode dan nama kupon wajib diisi.' });
      return;
    }
    const discountValue = Number(form.discountValue);
    if (!Number.isFinite(discountValue) || discountValue <= 0) {
      setMessage({ type: 'err', text: 'Nilai diskon harus lebih dari 0.' });
      return;
    }
    if (form.discountType === 'PERCENT' && discountValue > 100) {
      setMessage({ type: 'err', text: 'Diskon persentase maksimal 100%.' });
      return;
    }
    const startDate = new Date(form.startsAt);
    const expireDate = new Date(form.expiresAt);
    if (Number.isNaN(startDate.getTime()) || Number.isNaN(expireDate.getTime()) || expireDate <= startDate) {
      setMessage({ type: 'err', text: 'Waktu berakhir kupon harus lebih besar dari waktu mulai.' });
      return;
    }

    setBusy(true);
    setMessage(null);
    try {
      const res = await api.createCoupon({
        code: form.code.trim().toUpperCase(),
        name: form.name.trim(),
        discountType: form.discountType,
        discountValue,
        minPurchase: form.minPurchase === '' ? 0 : Number(form.minPurchase),
        maxDiscount: form.maxDiscount ? Number(form.maxDiscount) : null,
        claimLimit: form.claimLimit ? Number(form.claimLimit) : null,
        perCustomerLimit: 1,
        startsAt: startDate.toISOString(),
        expiresAt: expireDate.toISOString(),
      });
      setForm({
        ...form,
        code: '',
        name: '',
        startsAt: toLocalDateTimeInputValue(new Date()),
        expiresAt: toLocalDateTimeInputValue(new Date(Date.now() + 30 * 24 * 60 * 60 * 1000)),
      });
      setMessage({
        type: 'ok',
        text:
          res.data?.status === 'APPROVED'
            ? `Kupon promo ${res.data.couponCode} berhasil dibuat dan langsung aktif.`
            : `Permintaan pembuatan kupon ${res.data?.requestId || ''} (${res.data?.couponCode || ''}) telah dikirim ke Telegram Owner untuk persetujuan (ACC).`,
      });
      await load();
    } catch (err) {
      setMessage({ type: 'err', text: err instanceof Error ? err.message : 'Gagal mengajukan kupon' });
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="space-y-6">
      <div>
        <h2 className="text-xl font-bold text-slate-100">Kupon &amp; Promo</h2>
        <p className="text-sm text-slate-400">
          Validasi diskon, minimal pembelian, batas klaim, dan masa berlaku dieksekusi atomik di backend. Limit penggunaan dikunci paten <strong className="text-slate-200">1× per pengguna</strong>; pembuatan kupon dari Dashboard wajib disetujui (ACC) oleh Owner via Telegram.
        </p>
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

      {permissions.includes('coupons:write') && (
        <form onSubmit={handleCreate} className="bg-[#131c2e] border border-[#1f2b42] rounded-lg p-5 space-y-4">
          <div>
            <h3 className="text-sm font-semibold text-slate-100">Ajukan Pembuatan Kupon Promo</h3>
            <p className="text-xs text-slate-400 mt-0.5">
              Setelah diajukan, bot akan mengirim pesan konfirmasi dengan tombol Setujui / Tolak ke Telegram Owner sebelum kupon aktif. Batas pemakaian otomatis dikunci 1× per pengguna.
            </p>
          </div>
          <div className="grid grid-cols-1 md:grid-cols-4 gap-3">
            <div>
              <label htmlFor="cp-code" className="block text-xs font-medium text-slate-400 mb-1">Kode Kupon</label>
              <input
                id="cp-code"
                type="text"
                value={form.code}
                onChange={(e) => setForm({ ...form, code: e.target.value.toUpperCase() })}
                placeholder="PROMO10"
                className="w-full px-3 py-2 text-sm bg-[#0d1422] border border-[#28354e] text-slate-100 placeholder:text-slate-500 rounded-lg font-mono uppercase"
              />
            </div>
            <div>
              <label htmlFor="cp-name" className="block text-xs font-medium text-slate-400 mb-1">Nama Promo</label>
              <input
                id="cp-name"
                type="text"
                value={form.name}
                onChange={(e) => setForm({ ...form, name: e.target.value })}
                placeholder="Diskon Pelanggan"
                className="w-full px-3 py-2 text-sm bg-[#0d1422] border border-[#28354e] text-slate-100 placeholder:text-slate-500 rounded-lg"
              />
            </div>
            <div>
              <label htmlFor="cp-type" className="block text-xs font-medium text-slate-400 mb-1">Jenis Diskon</label>
              <select
                id="cp-type"
                value={form.discountType}
                onChange={(e) => setForm({ ...form, discountType: e.target.value as 'FIXED' | 'PERCENT' })}
                className="w-full px-3 py-2 text-sm bg-[#0d1422] border border-[#28354e] text-slate-100 rounded-lg"
              >
                <option value="FIXED">Nominal Tetap (Rp)</option>
                <option value="PERCENT">Persentase (%)</option>
              </select>
            </div>
            <div>
              <label htmlFor="cp-val" className="block text-xs font-medium text-slate-400 mb-1">
                {form.discountType === 'PERCENT' ? 'Nilai Diskon (%)' : 'Nilai Diskon (Rp)'}
              </label>
              <input
                id="cp-val"
                type="text"
                inputMode="numeric"
                value={form.discountValue}
                onChange={(e) => setForm({ ...form, discountValue: sanitizeNumericInput(e.target.value) })}
                placeholder={form.discountType === 'PERCENT' ? '10' : '1000'}
                className="w-full px-3 py-2 text-sm bg-[#0d1422] border border-[#28354e] text-slate-100 placeholder:text-slate-500 rounded-lg font-mono"
              />
            </div>
            <div>
              <label htmlFor="cp-min" className="block text-xs font-medium text-slate-400 mb-1">Minimal Pembelian (Rp)</label>
              <input
                id="cp-min"
                type="text"
                inputMode="numeric"
                value={form.minPurchase}
                onChange={(e) => setForm({ ...form, minPurchase: sanitizeNumericInput(e.target.value) })}
                placeholder="0"
                className="w-full px-3 py-2 text-sm bg-[#0d1422] border border-[#28354e] text-slate-100 placeholder:text-slate-500 rounded-lg font-mono"
              />
            </div>
            <div>
              <label htmlFor="cp-max" className="block text-xs font-medium text-slate-400 mb-1">Maksimal Potongan (Rp)</label>
              <input
                id="cp-max"
                type="text"
                inputMode="numeric"
                value={form.maxDiscount}
                onChange={(e) => setForm({ ...form, maxDiscount: sanitizeNumericInput(e.target.value) })}
                placeholder="Opsional"
                className="w-full px-3 py-2 text-sm bg-[#0d1422] border border-[#28354e] text-slate-100 placeholder:text-slate-500 rounded-lg font-mono"
              />
            </div>
            <div>
              <label htmlFor="cp-limit" className="block text-xs font-medium text-slate-400 mb-1">Batas Klaim Total</label>
              <input
                id="cp-limit"
                type="text"
                inputMode="numeric"
                value={form.claimLimit}
                onChange={(e) => setForm({ ...form, claimLimit: sanitizeNumericInput(e.target.value) })}
                placeholder="Kosong = tanpa batas"
                className="w-full px-3 py-2 text-sm bg-[#0d1422] border border-[#28354e] text-slate-100 placeholder:text-slate-500 rounded-lg font-mono"
              />
            </div>
            <div>
              <label className="block text-xs font-medium text-slate-400 mb-1">Batas Per Pengguna</label>
              <div className="w-full px-3 py-2 text-sm bg-[#0d1422]/60 border border-[#1f2b42] text-slate-300 rounded-lg font-mono">
                1× / user (paten)
              </div>
            </div>
            <div className="md:col-span-2">
              <label htmlFor="cp-start" className="block text-xs font-medium text-slate-400 mb-1">Mulai Berlaku (Waktu Lokal)</label>
              <input
                id="cp-start"
                type="datetime-local"
                value={form.startsAt}
                onChange={(e) => setForm({ ...form, startsAt: e.target.value })}
                className="w-full px-3 py-2 text-xs bg-[#0d1422] border border-[#28354e] text-slate-100 rounded-lg font-mono"
              />
            </div>
            <div className="md:col-span-2">
              <label htmlFor="cp-exp" className="block text-xs font-medium text-slate-400 mb-1">Berakhir Pada (Waktu Lokal)</label>
              <input
                id="cp-exp"
                type="datetime-local"
                value={form.expiresAt}
                onChange={(e) => setForm({ ...form, expiresAt: e.target.value })}
                className="w-full px-3 py-2 text-xs bg-[#0d1422] border border-[#28354e] text-slate-100 rounded-lg font-mono"
              />
            </div>
          </div>
          <div className="flex justify-end">
            <button
              type="submit"
              disabled={busy}
              className="inline-flex items-center gap-1.5 px-4 py-2 text-sm font-semibold text-white bg-[#1668ff] rounded-lg hover:bg-[#2574ff] disabled:opacity-50 cursor-pointer"
            >
              <Plus className="w-4 h-4" />
              {busy ? 'Mengirim ke Telegram Owner...' : 'Ajukan ke Telegram Owner'}
            </button>
          </div>
        </form>
      )}

      {/* Permintaan Pembuatan Kupon (ACC Owner Telegram) */}
      <div className="bg-[#131c2e] border border-[#1f2b42] rounded-lg overflow-hidden">
        <div className="px-5 py-3.5 border-b border-[#1f2b42]">
          <h3 className="text-sm font-semibold text-slate-100">Permintaan Pembuatan Kupon (ACC Owner Telegram)</h3>
        </div>
        <div className="overflow-x-auto">
          <table className="w-full text-left border-collapse">
            <thead>
              <tr className="border-b border-[#1f2b42] bg-[#0f1727] text-xs font-semibold text-slate-400">
                <th className="py-2.5 px-4">ID Request</th>
                <th className="py-2.5 px-4">Kode Kupon</th>
                <th className="py-2.5 px-4">Detail Promo</th>
                <th className="py-2.5 px-4">Pengaju</th>
                <th className="py-2.5 px-4">Status ACC</th>
                <th className="py-2.5 px-4">Catatan Keputusan</th>
                <th className="py-2.5 px-4">Waktu</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-[#1e293d] text-sm">
              {requests.length === 0 ? (
                <tr>
                  <td colSpan={7} className="py-8 text-center text-slate-400">
                    Belum ada permintaan pembuatan kupon.
                  </td>
                </tr>
              ) : (
                requests.map((req) => {
                  const p = req.payload || {};
                  const discText =
                    p.discountType && typeof p.discountValue === 'number'
                      ? p.discountType === 'PERCENT'
                        ? `${p.discountValue}%${p.maxDiscount ? ` (maks ${formatRp(p.maxDiscount)})` : ''}`
                        : formatRp(p.discountValue)
                      : '-';
                  return (
                    <tr key={req.request_id} className="hover:bg-[#19243b]">
                      <td className="py-2.5 px-4 font-mono text-xs font-semibold text-[#4b8bff] whitespace-nowrap">
                        <span className="inline-flex items-center gap-1">
                          <span>{req.request_id}</span>
                          <CopyButton value={req.request_id} label="ID Request" />
                        </span>
                      </td>
                      <td className="py-2.5 px-4 font-mono text-xs font-bold text-slate-100 whitespace-nowrap">
                        <span className="inline-flex items-center gap-1">
                          <span>{req.coupon_code}</span>
                          <CopyButton value={req.coupon_code} label="Kode Kupon" />
                        </span>
                      </td>
                      <td className="py-2.5 px-4 text-xs text-slate-300">
                        <div className="font-medium text-slate-100">{p.name || req.coupon_code}</div>
                        <div className="font-mono text-[11px] text-slate-400">
                          Diskon {discText} · Min {formatRp(p.minPurchase || 0)}
                        </div>
                      </td>
                      <td className="py-2.5 px-4 text-xs text-slate-300">
                        {req.requested_by_actor} <span className="text-slate-500">({req.requested_platform})</span>
                      </td>
                      <td className="py-2.5 px-4 font-mono text-xs font-semibold">
                        <span
                          className={
                            req.status === 'APPROVED'
                              ? 'text-emerald-400'
                              : req.status === 'REJECTED'
                                ? 'text-red-400'
                                : 'text-amber-400'
                          }
                        >
                          {req.status}
                        </span>
                      </td>
                      <td className="py-2.5 px-4 text-xs text-slate-400">
                        {req.decision_note || (req.status === 'PENDING' ? 'Menunggu ACC Owner via Telegram' : '-')}
                      </td>
                      <td className="py-2.5 px-4 font-mono text-xs text-slate-400 tabular-nums whitespace-nowrap">
                        {new Date(req.created_at).toLocaleString('id-ID')}
                      </td>
                    </tr>
                  );
                })
              )}
            </tbody>
          </table>
        </div>
      </div>

      <div className="bg-[#131c2e] border border-[#1f2b42] rounded-lg overflow-hidden">
        <div className="overflow-x-auto">
          <table className="w-full text-left border-collapse">
            <thead>
              <tr className="border-b border-[#1f2b42] bg-[#0f1727] text-xs font-semibold text-slate-400">
                <th className="py-2.5 px-4">Kode</th>
                <th className="py-2.5 px-4">Nama</th>
                <th className="py-2.5 px-4">Diskon</th>
                <th className="py-2.5 px-4 text-right">Min. Beli</th>
                <th className="py-2.5 px-4 text-right">Klaim</th>
                <th className="py-2.5 px-4">Masa Berlaku</th>
                <th className="py-2.5 px-4">Status</th>
                <th className="py-2.5 px-4 text-right">Aksi</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-[#1e293d] text-sm">
              {loading ? (
                <tr><td colSpan={8} className="py-8 text-center text-slate-400">Memuat kupon...</td></tr>
              ) : coupons.length === 0 ? (
                <tr><td colSpan={8} className="py-10 text-center text-slate-400">Belum ada kupon promo.</td></tr>
              ) : (
                coupons.map((c) => {
                  const nowMs = Date.now();
                  const isExpired = new Date(c.expires_at).getTime() < nowMs;
                  const isNotStarted = new Date(c.starts_at).getTime() > nowMs;
                  const displayStatus =
                    c.status === 'INACTIVE'
                      ? { label: 'INACTIVE', cls: 'text-slate-500' }
                      : isExpired
                        ? { label: 'EXPIRED', cls: 'text-red-400' }
                        : isNotStarted
                          ? { label: 'BELUM MULAI', cls: 'text-amber-400' }
                          : { label: 'ACTIVE', cls: 'text-emerald-400' };
                  return (
                    <tr key={c.id} className="hover:bg-[#19243b]">
                      <td className="py-3 px-4 font-mono text-xs font-bold text-[#4b8bff] whitespace-nowrap">
                        <span className="inline-flex items-center gap-1">
                          <span>{c.code}</span>
                          <CopyButton value={c.code} label="Kode Kupon" />
                        </span>
                      </td>
                      <td className="py-3 px-4 text-slate-100">{c.name}</td>
                      <td className="py-3 px-4 font-mono text-xs tabular-nums text-slate-300">
                        {c.discount_type === 'FIXED' ? formatRp(c.discount_value) : `${c.discount_value}%`}
                        {c.max_discount ? ` (maks ${formatRp(c.max_discount)})` : ''}
                      </td>
                      <td className="py-3 px-4 text-right font-mono text-xs tabular-nums text-slate-300">{formatRp(c.min_purchase)}</td>
                      <td className="py-3 px-4 text-right font-mono text-xs tabular-nums text-slate-300">
                        {c.claimed_count} / {c.claim_limit ?? '∞'}
                      </td>
                      <td className="py-3 px-4 font-mono text-xs text-slate-400 tabular-nums whitespace-nowrap">
                        <div>{new Date(c.starts_at).toLocaleString('id-ID')}</div>
                        <div>s/d {new Date(c.expires_at).toLocaleString('id-ID')}</div>
                      </td>
                      <td className="py-3 px-4 font-mono text-xs font-semibold whitespace-nowrap">
                        <span className={displayStatus.cls}>{displayStatus.label}</span>
                      </td>
                      <td className="py-3 px-4 text-right space-x-2 whitespace-nowrap">
                        {permissions.includes('coupons:write') && (
                          <>
                            <button
                              onClick={() =>
                                void api
                                  .updateCoupon(c.id, { status: c.status === 'ACTIVE' ? 'INACTIVE' : 'ACTIVE' })
                                  .then(() => {
                                    setMessage({
                                      type: 'ok',
                                      text: `Status kupon ${c.code} diubah menjadi ${c.status === 'ACTIVE' ? 'INACTIVE' : 'ACTIVE'}.`,
                                    });
                                    return load();
                                  })
                                  .catch((e) =>
                                    setMessage({
                                      type: 'err',
                                      text: e instanceof Error ? e.message : 'Gagal memperbarui status kupon',
                                    })
                                  )
                              }
                              className="px-2.5 py-1 text-xs text-slate-200 bg-[#192233] border border-[#2a3852] rounded-md hover:bg-[#232e42] cursor-pointer"
                            >
                              {c.status === 'ACTIVE' ? 'Nonaktifkan' : 'Aktifkan'}
                            </button>
                            <button
                              onClick={() =>
                                void api
                                  .deleteCoupon(c.id)
                                  .then(() => load())
                                  .catch((e) => setMessage({ type: 'err', text: e.message }))
                              }
                              aria-label={`Hapus kupon ${c.code}`}
                              className="inline-flex items-center px-2 py-1 text-xs text-red-400 border border-red-900/60 rounded-md hover:bg-red-950/50 cursor-pointer"
                            >
                              <Trash2 className="w-3.5 h-3.5" />
                            </button>
                          </>
                        )}
                      </td>
                    </tr>
                  );
                })
              )}
            </tbody>
          </table>
        </div>
      </div>

      {usages.length > 0 && (
        <div className="bg-[#131c2e] border border-[#1f2b42] rounded-lg p-5">
          <h3 className="text-sm font-semibold text-slate-100 mb-3">Riwayat Penggunaan Kupon</h3>
          <div className="divide-y divide-[#1e293d] text-xs">
            {usages.slice(0, 15).map((u: any) => (
              <div key={u.id} className="py-2 flex justify-between gap-4">
                <span className="font-mono text-slate-300">
                  {u.code} · {u.customer_display_id || `User#${u.customer_id}`} · {u.transaction_id} · -{formatRp(u.discount_amount)}
                </span>
                <span className="font-mono text-slate-400 tabular-nums">{new Date(u.created_at).toLocaleString('id-ID')}</span>
              </div>
            ))}
          </div>
        </div>
      )}
    </div>
  );
}
