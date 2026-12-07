import React, { useEffect, useState } from 'react';
import { Gift, Users, CheckCircle2, Clock, Coins, Save } from 'lucide-react';
import { api } from '../api/client';
import type { ReferralAdminOverview } from '../types/admin';

function formatRp(n: number) {
  return `Rp${n.toLocaleString('id-ID')}`;
}

export function ReferralsPage({ permissions }: { permissions: string[] }) {
  const [data, setData] = useState<ReferralAdminOverview | null>(null);
  const [statusFilter, setStatusFilter] = useState<'ALL' | 'PENDING' | 'QUALIFIED'>('ALL');
  const [page, setPage] = useState(1);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [message, setMessage] = useState<{ type: 'ok' | 'err'; text: string } | null>(null);

  const [enabled, setEnabled] = useState(true);
  const [referrerBonus, setReferrerBonus] = useState('1500');
  const [refereeBonus, setRefereeBonus] = useState('500');
  const [minTxAmount, setMinTxAmount] = useState('10000');

  const canWriteSettings = permissions.includes('settings:write');

  async function load(targetPage = page, targetStatus = statusFilter) {
    setLoading(true);
    try {
      const res = await api.getReferralOverview({
        page: targetPage,
        limit: 20,
        status: targetStatus === 'ALL' ? undefined : targetStatus,
      });
      setData(res.data);
      setEnabled(res.data.config.enabled);
      setReferrerBonus(String(res.data.config.referrerBonus));
      setRefereeBonus(String(res.data.config.refereeBonus));
      setMinTxAmount(String(res.data.config.minTransactionAmount));
    } catch (err) {
      setMessage({
        type: 'err',
        text: err instanceof Error ? err.message : 'Gagal memuat data program referral',
      });
    } finally {
      setLoading(false);
    }
  }

  useEffect(() => {
    void load(page, statusFilter);
  }, [page, statusFilter]);

  async function handleSaveSettings(e: React.FormEvent) {
    e.preventDefault();
    if (!canWriteSettings) return;
    setSaving(true);
    setMessage(null);
    try {
      await api.updateReferralSettings({
        enabled,
        referrerBonus: Number(referrerBonus),
        refereeBonus: Number(refereeBonus),
        minTransactionAmount: Number(minTxAmount),
      });
      setMessage({ type: 'ok', text: 'Pengaturan program referral berhasil disimpan.' });
      await load(page, statusFilter);
    } catch (err) {
      setMessage({
        type: 'err',
        text: err instanceof Error ? err.message : 'Gagal menyimpan pengaturan referral',
      });
    } finally {
      setSaving(false);
    }
  }

  return (
    <div className="space-y-6">
      <div>
        <h2 className="text-xl font-bold text-slate-100">Program Referral Otomatis</h2>
        <p className="text-sm text-slate-400">
          Link undangan Telegram & WhatsApp dibuat otomatis untuk setiap pengguna. Klaim berjalan otomatis saat teman baru klik link tanpa input kode manual.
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

      {/* KPI Cards */}
      <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4">
        <div className="bg-[#131c2e] border border-[#1f2b42] rounded-lg p-4">
          <div className="flex items-center justify-between text-xs text-slate-400 mb-2">
            <span>Total Undangan</span>
            <Users className="w-4 h-4 text-[#4b8bff]" />
          </div>
          <p className="text-2xl font-bold font-mono tabular-nums text-slate-100">
            {data ? data.stats.totalReferrals.toLocaleString('id-ID') : '—'}
          </p>
        </div>

        <div className="bg-[#131c2e] border border-[#1f2b42] rounded-lg p-4">
          <div className="flex items-center justify-between text-xs text-slate-400 mb-2">
            <span>Berhasil (Bonus Cair)</span>
            <CheckCircle2 className="w-4 h-4 text-emerald-400" />
          </div>
          <p className="text-2xl font-bold font-mono tabular-nums text-emerald-400">
            {data ? data.stats.qualifiedCount.toLocaleString('id-ID') : '—'}
          </p>
        </div>

        <div className="bg-[#131c2e] border border-[#1f2b42] rounded-lg p-4">
          <div className="flex items-center justify-between text-xs text-slate-400 mb-2">
            <span>Menunggu Transaksi Pertama</span>
            <Clock className="w-4 h-4 text-amber-400" />
          </div>
          <p className="text-2xl font-bold font-mono tabular-nums text-amber-400">
            {data ? data.stats.pendingCount.toLocaleString('id-ID') : '—'}
          </p>
        </div>

        <div className="bg-[#131c2e] border border-[#1f2b42] rounded-lg p-4">
          <div className="flex items-center justify-between text-xs text-slate-400 mb-2">
            <span>Total Bonus Dicairkan</span>
            <Coins className="w-4 h-4 text-[#4b8bff]" />
          </div>
          <p className="text-2xl font-bold font-mono tabular-nums text-slate-100">
            {data ? formatRp(data.stats.totalBonusPaid) : '—'}
          </p>
        </div>
      </div>

      {/* Settings Form */}
      <form
        onSubmit={handleSaveSettings}
        className="bg-[#131c2e] border border-[#1f2b42] rounded-lg p-5 space-y-4"
      >
        <div className="flex items-center justify-between gap-4 flex-wrap">
          <div className="flex items-center gap-2">
            <Gift className="w-4 h-4 text-[#4b8bff]" />
            <h3 className="text-sm font-semibold text-slate-100">Konfigurasi Skema Bonus Referral</h3>
          </div>
          <label className="inline-flex items-center gap-2 text-sm text-slate-200 cursor-pointer">
            <input
              type="checkbox"
              checked={enabled}
              disabled={!canWriteSettings}
              onChange={(e) => setEnabled(e.target.checked)}
              className="rounded border-[#28354e] bg-[#0d1422] text-[#1668ff]"
            />
            <span>Program Referral Aktif</span>
          </label>
        </div>

        <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
          <div>
            <label htmlFor="ref-referrer-bonus" className="block text-xs font-medium text-slate-400 mb-1">
              Bonus Pengundang (Rp)
            </label>
            <input
              id="ref-referrer-bonus"
              type="number"
              min={0}
              max={1000000}
              disabled={!canWriteSettings}
              value={referrerBonus}
              onChange={(e) => setReferrerBonus(e.target.value)}
              className="w-full px-3 py-2 text-sm bg-[#0d1422] border border-[#28354e] text-slate-100 rounded-lg font-mono disabled:opacity-60"
            />
          </div>

          <div>
            <label htmlFor="ref-referee-bonus" className="block text-xs font-medium text-slate-400 mb-1">
              Bonus Teman Baru (Rp)
            </label>
            <input
              id="ref-referee-bonus"
              type="number"
              min={0}
              max={1000000}
              disabled={!canWriteSettings}
              value={refereeBonus}
              onChange={(e) => setRefereeBonus(e.target.value)}
              className="w-full px-3 py-2 text-sm bg-[#0d1422] border border-[#28354e] text-slate-100 rounded-lg font-mono disabled:opacity-60"
            />
          </div>

          <div>
            <label htmlFor="ref-min-tx" className="block text-xs font-medium text-slate-400 mb-1">
              Minimal Transaksi Pertama (Rp)
            </label>
            <input
              id="ref-min-tx"
              type="number"
              min={0}
              max={10000000}
              disabled={!canWriteSettings}
              value={minTxAmount}
              onChange={(e) => setMinTxAmount(e.target.value)}
              className="w-full px-3 py-2 text-sm bg-[#0d1422] border border-[#28354e] text-slate-100 rounded-lg font-mono disabled:opacity-60"
            />
          </div>
        </div>

        <div className="flex items-center justify-between gap-4 flex-wrap">
          <p className="text-xs text-slate-400">
            Bonus otomatis masuk ke Saldo Akun ketika transaksi pertama teman mencapai status SUCCESS dengan nominal memenuhi syarat.
          </p>
          {canWriteSettings ? (
            <button
              type="submit"
              disabled={saving}
              className="inline-flex items-center gap-1.5 px-4 py-2 text-sm font-semibold text-white bg-[#1668ff] rounded-lg hover:bg-[#2574ff] disabled:opacity-60 cursor-pointer"
            >
              <Save className="w-4 h-4" />
              {saving ? 'Menyimpan...' : 'Simpan Pengaturan'}
            </button>
          ) : (
            <span className="text-xs text-slate-500">Hanya Owner yang dapat mengubah pengaturan bonus referral.</span>
          )}
        </div>
      </form>

      {/* Leaderboard */}
      <div className="bg-[#131c2e] border border-[#1f2b42] rounded-lg overflow-hidden">
        <div className="px-5 py-3.5 border-b border-[#1f2b42]">
          <h3 className="text-sm font-semibold text-slate-100">Top Pengundang (Leaderboard)</h3>
        </div>
        <div className="overflow-x-auto">
          <table className="w-full text-left border-collapse">
            <thead>
              <tr className="border-b border-[#1f2b42] bg-[#0f1727] text-xs font-semibold text-slate-400">
                <th className="py-2.5 px-4">#</th>
                <th className="py-2.5 px-4">Pengguna</th>
                <th className="py-2.5 px-4">Kode Referral</th>
                <th className="py-2.5 px-4 text-right">Total Diundang</th>
                <th className="py-2.5 px-4 text-right">Berhasil</th>
                <th className="py-2.5 px-4 text-right">Total Bonus Diperoleh</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-[#1e293d] text-sm">
              {loading ? (
                <tr>
                  <td colSpan={6} className="py-8 text-center text-slate-400">
                    Memuat leaderboard...
                  </td>
                </tr>
              ) : !data || data.leaderboard.length === 0 ? (
                <tr>
                  <td colSpan={6} className="py-8 text-center text-slate-400">
                    Belum ada data undangan referral.
                  </td>
                </tr>
              ) : (
                data.leaderboard.map((row, idx) => (
                  <tr key={row.customerId} className="hover:bg-[#19243b]">
                    <td className="py-3 px-4 font-mono text-xs text-slate-400">{idx + 1}</td>
                    <td className="py-3 px-4 font-mono text-xs text-slate-100">{row.displayUserId}</td>
                    <td className="py-3 px-4 font-mono text-xs font-bold text-[#4b8bff]">{row.code}</td>
                    <td className="py-3 px-4 text-right font-mono text-xs tabular-nums text-slate-300">
                      {row.totalInvited}
                    </td>
                    <td className="py-3 px-4 text-right font-mono text-xs tabular-nums text-emerald-400 font-semibold">
                      {row.qualifiedCount}
                    </td>
                    <td className="py-3 px-4 text-right font-mono text-xs tabular-nums text-slate-100">
                      {formatRp(row.totalEarned)}
                    </td>
                  </tr>
                ))
              )}
            </tbody>
          </table>
        </div>
      </div>

      {/* Referral History */}
      <div className="bg-[#131c2e] border border-[#1f2b42] rounded-lg overflow-hidden">
        <div className="px-5 py-3.5 border-b border-[#1f2b42] flex items-center justify-between gap-3 flex-wrap">
          <h3 className="text-sm font-semibold text-slate-100">Riwayat Klaim & Pencairan Referral</h3>
          <div className="flex items-center gap-2">
            {(['ALL', 'PENDING', 'QUALIFIED'] as const).map((st) => (
              <button
                key={st}
                type="button"
                onClick={() => {
                  setPage(1);
                  setStatusFilter(st);
                }}
                className={`px-3 py-1 text-xs font-medium rounded-md border cursor-pointer ${
                  statusFilter === st
                    ? 'bg-[#1668ff] border-[#1668ff] text-white'
                    : 'bg-[#0d1422] border-[#28354e] text-slate-300 hover:bg-[#1b273e]'
                }`}
              >
                {st === 'ALL' ? 'Semua' : st}
              </button>
            ))}
          </div>
        </div>
        <div className="overflow-x-auto">
          <table className="w-full text-left border-collapse">
            <thead>
              <tr className="border-b border-[#1f2b42] bg-[#0f1727] text-xs font-semibold text-slate-400">
                <th className="py-2.5 px-4">Pengundang</th>
                <th className="py-2.5 px-4">Teman Diundang</th>
                <th className="py-2.5 px-4">Kode</th>
                <th className="py-2.5 px-4">Platform</th>
                <th className="py-2.5 px-4">Status</th>
                <th className="py-2.5 px-4">Transaksi Pemicu</th>
                <th className="py-2.5 px-4 text-right">Bonus (Pengundang / Teman)</th>
                <th className="py-2.5 px-4">Waktu Klaim</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-[#1e293d] text-sm">
              {loading ? (
                <tr>
                  <td colSpan={8} className="py-8 text-center text-slate-400">
                    Memuat riwayat referral...
                  </td>
                </tr>
              ) : !data || data.items.length === 0 ? (
                <tr>
                  <td colSpan={8} className="py-8 text-center text-slate-400">
                    Belum ada riwayat referral untuk filter ini.
                  </td>
                </tr>
              ) : (
                data.items.map((item) => (
                  <tr key={item.id} className="hover:bg-[#19243b]">
                    <td className="py-3 px-4 font-mono text-xs text-slate-200">{item.referrerDisplayId}</td>
                    <td className="py-3 px-4 font-mono text-xs text-slate-200">{item.refereeDisplayId}</td>
                    <td className="py-3 px-4 font-mono text-xs font-bold text-[#4b8bff]">{item.referralCode}</td>
                    <td className="py-3 px-4 font-mono text-xs text-slate-300">{item.sourcePlatform}</td>
                    <td className="py-3 px-4 font-mono text-xs font-semibold">
                      <span
                        className={
                          item.status === 'QUALIFIED'
                            ? 'text-emerald-400'
                            : item.status === 'PENDING'
                              ? 'text-amber-400'
                              : 'text-red-400'
                        }
                      >
                        {item.status}
                      </span>
                    </td>
                    <td className="py-3 px-4 font-mono text-xs text-slate-300">
                      {item.qualifiedTransactionId || '—'}
                    </td>
                    <td className="py-3 px-4 text-right font-mono text-xs tabular-nums text-slate-300">
                      {item.status === 'QUALIFIED'
                        ? `${formatRp(item.referrerRewardAmount)} / ${formatRp(item.refereeRewardAmount)}`
                        : 'Menunggu'}
                    </td>
                    <td className="py-3 px-4 font-mono text-xs text-slate-400 tabular-nums">
                      {new Date(item.createdAt).toLocaleString('id-ID')}
                    </td>
                  </tr>
                ))
              )}
            </tbody>
          </table>
        </div>

        {data && data.pagination.totalPages > 1 && (
          <div className="px-5 py-3 border-t border-[#1f2b42] flex items-center justify-between text-xs text-slate-400">
            <span>
              Halaman {data.pagination.page} dari {data.pagination.totalPages} ({data.pagination.total} data)
            </span>
            <div className="flex gap-2">
              <button
                type="button"
                disabled={page <= 1}
                onClick={() => setPage((p) => Math.max(1, p - 1))}
                className="px-3 py-1 rounded bg-[#0d1422] border border-[#28354e] text-slate-300 disabled:opacity-40 cursor-pointer"
              >
                Sebelumnya
              </button>
              <button
                type="button"
                disabled={page >= data.pagination.totalPages}
                onClick={() => setPage((p) => p + 1)}
                className="px-3 py-1 rounded bg-[#0d1422] border border-[#28354e] text-slate-300 disabled:opacity-40 cursor-pointer"
              >
                Berikutnya
              </button>
            </div>
          </div>
        )}
      </div>
    </div>
  );
}
