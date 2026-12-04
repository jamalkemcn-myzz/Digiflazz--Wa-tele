import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { RefreshCw, Search, ShieldCheck, UserPlus, Wallet } from 'lucide-react';
import { api } from '../api/client';
import type { BalanceAdjustmentRequestItem, CustomerUserItem } from '../types/admin';

function formatRp(n: number) {
  return `Rp${n.toLocaleString('id-ID')}`;
}

const PRESET_AMOUNTS = [10_000, 25_000, 50_000, 100_000, 250_000, 500_000];

export function TopUpSaldoPage({
  permissions,
  initialCustomerId,
}: {
  permissions: string[];
  initialCustomerId?: number | null;
}) {
  const canTopUp = permissions.includes('refunds:adjust') || permissions.includes('refunds:request');
  const [users, setUsers] = useState<CustomerUserItem[]>([]);
  const [requests, setRequests] = useState<BalanceAdjustmentRequestItem[]>([]);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<{ type: 'ok' | 'err'; text: string } | null>(null);

  const [mode, setMode] = useState<'SELECT' | 'MANUAL'>('SELECT');
  const [searchQuery, setSearchQuery] = useState('');
  const [selectedCustomerId, setSelectedCustomerId] = useState<string>(
    initialCustomerId ? String(initialCustomerId) : ''
  );
  const [manualIdentifier, setManualIdentifier] = useState('');
  const [createIfMissing, setCreateIfMissing] = useState(false);
  const [newUserPlatform, setNewUserPlatform] = useState<'WHATSAPP' | 'TELEGRAM'>('WHATSAPP');
  const [amount, setAmount] = useState('');
  const [reason, setReason] = useState('');

  useEffect(() => {
    if (initialCustomerId) {
      setMode('SELECT');
      setSelectedCustomerId(String(initialCustomerId));
    }
  }, [initialCustomerId]);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const [usersRes, refRes] = await Promise.all([
        api.getUsers({ page: 1, limit: 100 }),
        api.getRefunds(1),
      ]);
      setUsers(usersRes.data.items || []);
      setRequests(refRes.data.requests?.items || []);
    } catch (err) {
      setMessage({ type: 'err', text: err instanceof Error ? err.message : 'Gagal memuat data pengguna & saldo' });
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  const filteredUsers = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    if (!q) return users;
    return users.filter((u) => {
      if ((u.display_user_id || '').toLowerCase().includes(q)) return true;
      return u.identities.some(
        (idn) =>
          idn.platform_user_id.toLowerCase().includes(q) ||
          (idn.platform_username || '').toLowerCase().includes(q)
      );
    });
  }, [users, searchQuery]);

  const selectedUser = useMemo(
    () => users.find((u) => String(u.id) === selectedCustomerId) || null,
    [users, selectedCustomerId]
  );

  const numericAmount = Number(amount);
  const validAmount = Number.isFinite(numericAmount) && numericAmount >= 1 && numericAmount <= 100_000_000;
  const roundedAmount = validAmount ? Math.round(numericAmount) : 0;

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    if (!canTopUp) return;

    if (mode === 'SELECT' && !selectedCustomerId) {
      setMessage({ type: 'err', text: 'Pilih pengguna tujuan top up terlebih dahulu.' });
      return;
    }
    if (mode === 'MANUAL' && !manualIdentifier.trim()) {
      setMessage({ type: 'err', text: 'Masukkan Nomor WhatsApp atau ID Telegram pengguna tujuan.' });
      return;
    }
    if (!validAmount) {
      setMessage({ type: 'err', text: 'Masukkan nominal top up antara Rp1 hingga Rp100.000.000.' });
      return;
    }
    const cleanReason = reason.trim();
    if (cleanReason.length > 0 && cleanReason.length < 5) {
      setMessage({ type: 'err', text: 'Catatan top up minimal 5 karakter (atau kosongkan untuk otomatis).' });
      return;
    }

    setBusy(true);
    setMessage(null);
    try {
      const res = await api.adminTopUp(
        mode === 'SELECT'
          ? {
              customerId: Number(selectedCustomerId),
              amount: roundedAmount,
              reason: cleanReason || undefined,
            }
          : {
              identifier: manualIdentifier.trim(),
              createIfMissing,
              platform: createIfMissing ? newUserPlatform : undefined,
              amount: roundedAmount,
              reason: cleanReason || undefined,
            }
      );

      setAmount('');
      setReason('');
      if (mode === 'MANUAL') {
        setManualIdentifier('');
      }
      setMessage({
        type: 'ok',
        text: `Permintaan Top Up ${res.data.requestId} sebesar +${formatRp(roundedAmount)} untuk ${res.data.customerDisplayId} telah dikirim ke akun Telegram Owner untuk persetujuan (ACC).`,
      });
      await load();
    } catch (err) {
      setMessage({ type: 'err', text: err instanceof Error ? err.message : 'Gagal mengirim permintaan top up saldo' });
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-center justify-between gap-4">
        <div>
          <h2 className="text-xl font-bold text-slate-100">Top Up Saldo User (Admin)</h2>
          <p className="text-sm text-slate-400">
            Tambahkan saldo kredit internal pelanggan langsung dari dashboard. Demi keamanan, setiap pengajuan wajib disetujui (ACC) oleh Owner melalui Telegram Owner.
          </p>
        </div>
        <button
          onClick={() => void load()}
          disabled={loading}
          className="inline-flex items-center gap-2 px-3.5 py-2 text-xs font-semibold text-slate-200 bg-[#192233] border border-[#2a3852] rounded-lg hover:bg-[#232e42] disabled:opacity-50 cursor-pointer whitespace-nowrap"
        >
          <RefreshCw className={`w-3.5 h-3.5 ${loading ? 'animate-spin' : ''}`} />
          Muat Ulang
        </button>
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

      {!canTopUp ? (
        <div className="p-5 rounded-lg bg-[#131c2e] border border-[#1f2b42] text-sm text-amber-300">
          Akun Anda tidak memiliki izin untuk mengajukan top up saldo user (`refunds:request`).
        </div>
      ) : (
        <form onSubmit={handleSubmit} className="grid grid-cols-1 lg:grid-cols-3 gap-5">
          {/* Left 2 Columns: User & Amount Selection */}
          <div className="lg:col-span-2 bg-[#131c2e] border border-[#1f2b42] rounded-lg p-5 space-y-5">
            <div className="flex flex-wrap items-center justify-between gap-3 border-b border-[#1f2b42] pb-3.5">
              <div className="flex items-center gap-2 text-sm font-semibold text-slate-100">
                <Wallet className="w-4 h-4 text-[#4b8bff]" />
                <span>Detail Top Up Saldo</span>
              </div>
              <div className="flex gap-2">
                <button
                  type="button"
                  onClick={() => setMode('SELECT')}
                  className={`px-3 py-1.5 text-xs font-semibold rounded-lg border cursor-pointer transition-colors ${
                    mode === 'SELECT'
                      ? 'bg-[#1668ff] border-[#1668ff] text-white'
                      : 'bg-[#0d1422] border-[#28354e] text-slate-300 hover:bg-[#192233]'
                  }`}
                >
                  Pilih User Terdaftar
                </button>
                <button
                  type="button"
                  onClick={() => setMode('MANUAL')}
                  className={`px-3 py-1.5 text-xs font-semibold rounded-lg border cursor-pointer transition-colors ${
                    mode === 'MANUAL'
                      ? 'bg-[#1668ff] border-[#1668ff] text-white'
                      : 'bg-[#0d1422] border-[#28354e] text-slate-300 hover:bg-[#192233]'
                  }`}
                >
                  Input No WA / ID TG
                </button>
              </div>
            </div>

            {mode === 'SELECT' ? (
              <div className="space-y-3">
                <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
                  <div>
                    <label htmlFor="topup-search" className="block text-xs font-medium text-slate-400 mb-1">
                      Filter User
                    </label>
                    <div className="relative">
                      <Search className="w-4 h-4 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none" />
                      <input
                        id="topup-search"
                        type="text"
                        value={searchQuery}
                        onChange={(e) => setSearchQuery(e.target.value)}
                        placeholder="Cari No WA, ID Telegram, username..."
                        className="w-full pl-9 pr-3 py-2 text-sm bg-[#0d1422] border border-[#28354e] text-slate-100 placeholder:text-slate-500 rounded-lg"
                      />
                    </div>
                  </div>
                  <div>
                    <label htmlFor="topup-user" className="block text-xs font-medium text-slate-400 mb-1">
                      Pengguna Tujuan
                    </label>
                    <select
                      id="topup-user"
                      value={selectedCustomerId}
                      onChange={(e) => setSelectedCustomerId(e.target.value)}
                      className="w-full px-3 py-2 text-sm bg-[#0d1422] border border-[#28354e] text-slate-100 rounded-lg"
                    >
                      <option value="">-- Pilih user tujuan --</option>
                      {filteredUsers.map((u) => (
                        <option key={u.id} value={u.id}>
                          {u.display_user_id || `User#${u.id}`} — Saldo: {formatRp(u.refund_balance)}
                        </option>
                      ))}
                    </select>
                  </div>
                </div>
              </div>
            ) : (
              <div className="space-y-3">
                <div>
                  <label htmlFor="topup-identifier" className="block text-xs font-medium text-slate-400 mb-1">
                    Nomor WhatsApp / ID Telegram / Username
                  </label>
                  <input
                    id="topup-identifier"
                    type="text"
                    value={manualIdentifier}
                    onChange={(e) => setManualIdentifier(e.target.value)}
                    placeholder="Contoh: 6281234567890 atau 8686345389"
                    className="w-full px-3 py-2 text-sm bg-[#0d1422] border border-[#28354e] text-slate-100 placeholder:text-slate-500 rounded-lg font-mono"
                  />
                </div>

                <div className="flex flex-wrap items-center justify-between gap-3 p-3 rounded-lg bg-[#0d1422] border border-[#233049]">
                  <label className="inline-flex items-center gap-2 text-xs text-slate-300 cursor-pointer">
                    <input
                      type="checkbox"
                      checked={createIfMissing}
                      onChange={(e) => setCreateIfMissing(e.target.checked)}
                      className="rounded border-slate-600 bg-[#131c2e] text-[#1668ff]"
                    />
                    <UserPlus className="w-3.5 h-3.5 text-[#4b8bff]" />
                    <span>Daftarkan user baru otomatis jika ID belum tercatat</span>
                  </label>
                  {createIfMissing && (
                    <select
                      aria-label="Platform user baru"
                      value={newUserPlatform}
                      onChange={(e) => setNewUserPlatform(e.target.value as 'WHATSAPP' | 'TELEGRAM')}
                      className="px-2.5 py-1.5 text-xs bg-[#131c2e] border border-[#28354e] text-slate-100 rounded-lg"
                    >
                      <option value="WHATSAPP">WhatsApp (No HP)</option>
                      <option value="TELEGRAM">Telegram (ID Numerik)</option>
                    </select>
                  )}
                </div>
              </div>
            )}

            {/* Quick preset amounts + custom input */}
            <div className="space-y-2.5">
              <label htmlFor="topup-amount" className="block text-xs font-medium text-slate-400">
                Nominal Top Up (Rp)
              </label>
              <div className="grid grid-cols-3 sm:grid-cols-6 gap-2">
                {PRESET_AMOUNTS.map((preset) => {
                  const isActive = Number(amount) === preset;
                  return (
                    <button
                      key={preset}
                      type="button"
                      onClick={() => setAmount(String(preset))}
                      className={`px-2.5 py-2 text-xs font-mono font-semibold rounded-lg border cursor-pointer transition-colors ${
                        isActive
                          ? 'bg-[#1668ff] border-[#1668ff] text-white'
                          : 'bg-[#0d1422] border-[#28354e] text-slate-200 hover:bg-[#192233]'
                      }`}
                    >
                      {formatRp(preset)}
                    </button>
                  );
                })}
              </div>
              <input
                id="topup-amount"
                type="number"
                min={1}
                max={100_000_000}
                value={amount}
                onChange={(e) => setAmount(e.target.value)}
                placeholder="Atau ketik nominal custom, misal: 75000"
                className="w-full px-3 py-2 text-sm bg-[#0d1422] border border-[#28354e] text-slate-100 placeholder:text-slate-500 rounded-lg font-mono"
              />
            </div>

            <div>
              <label htmlFor="topup-reason" className="block text-xs font-medium text-slate-400 mb-1">
                Catatan / Keterangan (Opsional, min. 5 karakter jika diisi)
              </label>
              <input
                id="topup-reason"
                type="text"
                value={reason}
                onChange={(e) => setReason(e.target.value)}
                placeholder="Contoh: Transfer masuk BCA a.n Budi"
                className="w-full px-3 py-2 text-sm bg-[#0d1422] border border-[#28354e] text-slate-100 placeholder:text-slate-500 rounded-lg"
              />
            </div>
          </div>

          {/* Right Column: Live Summary & Submit */}
          <div className="bg-[#131c2e] border border-[#1f2b42] rounded-lg p-5 flex flex-col justify-between space-y-5">
            <div className="space-y-4">
              <div className="flex items-center gap-2 text-sm font-semibold text-slate-100 border-b border-[#1f2b42] pb-3.5">
                <ShieldCheck className="w-4 h-4 text-emerald-400" />
                <span>Ringkasan &amp; Persetujuan</span>
              </div>

              <div className="space-y-2.5 text-sm">
                <div className="flex justify-between gap-2">
                  <span className="text-slate-400">User Tujuan</span>
                  <span className="font-mono text-xs font-semibold text-slate-100 text-right">
                    {mode === 'SELECT'
                      ? selectedUser?.display_user_id || '-'
                      : manualIdentifier.trim() || '-'}
                  </span>
                </div>
                {mode === 'SELECT' && selectedUser && (
                  <div className="flex justify-between gap-2">
                    <span className="text-slate-400">Saldo Saat Ini</span>
                    <span className="font-mono tabular-nums text-slate-200">
                      {formatRp(selectedUser.refund_balance)}
                    </span>
                  </div>
                )}
                <div className="flex justify-between gap-2">
                  <span className="text-slate-400">Nominal Top Up</span>
                  <span className="font-mono tabular-nums font-semibold text-emerald-400">
                    {roundedAmount > 0 ? `+${formatRp(roundedAmount)}` : '-'}
                  </span>
                </div>
                {mode === 'SELECT' && selectedUser && roundedAmount > 0 && (
                  <div className="flex justify-between gap-2 pt-2 border-t border-[#1f2b42]">
                    <span className="text-slate-300 font-medium">Estimasi Saldo Baru</span>
                    <span className="font-mono tabular-nums font-bold text-[#4b8bff]">
                      {formatRp(selectedUser.refund_balance + roundedAmount)}
                    </span>
                  </div>
                )}
              </div>

              <div className="p-3 rounded-lg bg-[#0d1422] border border-[#233049] text-xs text-slate-300 leading-relaxed">
                Bot Telegram akan mengirim notifikasi tombol <strong className="text-emerald-400">ACC</strong> / <strong className="text-red-400">Tolak</strong> ke akun Telegram Owner. Setelah di-ACC, saldo langsung bertambah dan pelanggan menerima notifikasi otomatis.
              </div>
            </div>

            <button
              type="submit"
              disabled={busy}
              className="w-full py-2.5 px-4 text-sm font-semibold text-white bg-[#1668ff] rounded-lg hover:bg-[#2574ff] disabled:opacity-50 cursor-pointer transition-colors"
            >
              {busy ? 'Mengirim ke Telegram Owner...' : 'Ajukan Top Up ke Owner'}
            </button>
          </div>
        </form>
      )}

      {/* History Table */}
      <div className="bg-[#131c2e] border border-[#1f2b42] rounded-lg overflow-hidden">
        <div className="px-5 py-3.5 border-b border-[#1f2b42] flex items-center justify-between">
          <h3 className="text-sm font-semibold text-slate-100">
            Riwayat Permintaan Top Up &amp; Penyesuaian Saldo (ACC Owner Telegram)
          </h3>
        </div>
        <div className="overflow-x-auto">
          <table className="w-full text-left border-collapse">
            <thead>
              <tr className="border-b border-[#1f2b42] bg-[#0f1727] text-xs font-semibold text-slate-400">
                <th className="py-2.5 px-4">ID Request</th>
                <th className="py-2.5 px-4">User</th>
                <th className="py-2.5 px-4">Nominal</th>
                <th className="py-2.5 px-4">Pengaju</th>
                <th className="py-2.5 px-4">Status ACC</th>
                <th className="py-2.5 px-4">Catatan</th>
                <th className="py-2.5 px-4">Waktu</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-[#1e293d] text-sm">
              {loading ? (
                <tr>
                  <td colSpan={7} className="py-8 text-center text-slate-400">
                    Memuat riwayat top up...
                  </td>
                </tr>
              ) : requests.length === 0 ? (
                <tr>
                  <td colSpan={7} className="py-8 text-center text-slate-400">
                    Belum ada permintaan top up atau penyesuaian saldo.
                  </td>
                </tr>
              ) : (
                requests.map((req) => (
                  <tr key={req.request_id} className="hover:bg-[#19243b]">
                    <td className="py-2.5 px-4 font-mono text-xs font-semibold text-[#4b8bff]">
                      {req.request_id}
                    </td>
                    <td className="py-2.5 px-4 font-mono text-xs text-slate-200">
                      {req.customer_display_id || `User#${req.customer_id}`}
                    </td>
                    <td className="py-2.5 px-4 font-mono text-xs font-semibold tabular-nums">
                      <span
                        className={
                          req.entry_type === 'MANUAL_ADJUSTMENT_CREDIT'
                            ? 'text-emerald-400'
                            : 'text-red-400'
                        }
                      >
                        {req.entry_type === 'MANUAL_ADJUSTMENT_CREDIT' ? '+' : '-'}
                        {formatRp(req.amount)}
                      </span>
                    </td>
                    <td className="py-2.5 px-4 text-xs text-slate-300">
                      {req.requested_by_actor}{' '}
                      <span className="text-slate-500">({req.requested_platform})</span>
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
                      <div>{req.reason}</div>
                      {req.decision_note && (
                        <div className="text-[11px] text-slate-500">{req.decision_note}</div>
                      )}
                    </td>
                    <td className="py-2.5 px-4 font-mono text-xs text-slate-400 tabular-nums">
                      {new Date(req.created_at).toLocaleString('id-ID')}
                    </td>
                  </tr>
                ))
              )}
            </tbody>
          </table>
        </div>
      </div>
    </div>
  );
}
