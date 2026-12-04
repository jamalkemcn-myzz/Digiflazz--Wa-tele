import React, { useCallback, useEffect, useState } from 'react';
import {
  AlertCircle,
  Check,
  Copy,
  Landmark,
  RefreshCw,
  Ticket,
  Wallet,
} from 'lucide-react';
import { api } from '../api/client';
import type {
  DigiflazzBalanceResult,
  DigiflazzDepositChannel,
  DigiflazzDepositInfo,
  DigiflazzDepositTicket,
} from '../types/admin';

const DEPOSIT_PRESETS = [100_000, 200_000, 300_000, 500_000, 1_000_000, 2_000_000];
const DEFAULT_CHANNELS: DigiflazzDepositChannel[] = [
  { code: 'BCA', label: 'VA BCA', fullLabel: 'Virtual Account - BCA', category: 'VA', fee: 3330 },
  { code: 'MANDIRI', label: 'VA MANDIRI', fullLabel: 'Virtual Account - MANDIRI', category: 'VA', fee: 1332 },
  { code: 'BNI', label: 'VA BNI', fullLabel: 'Virtual Account - BNI', category: 'VA', fee: 1332 },
  { code: 'BRI', label: 'VA BRI', fullLabel: 'Virtual Account - BRI', category: 'VA', fee: 1332 },
  { code: 'CIMB', label: 'VA CIMB Niaga', fullLabel: 'Virtual Account - CIMB Niaga', category: 'VA', fee: 1332 },
  { code: 'Flip', label: 'Flip', fullLabel: 'Bank Transfer - Flip', category: 'TRANSFER', fee: 0 },
  { code: 'ShopeePay', label: 'ShopeePay', fullLabel: 'Bank Transfer - ShopeePay', category: 'TRANSFER', fee: 0 },
  { code: 'GoPay', label: 'GoPay', fullLabel: 'Bank Transfer - GoPay', category: 'TRANSFER', fee: 0 },
];

function formatRp(n: number): string {
  return `Rp${Math.round(n).toLocaleString('id-ID')}`;
}

function CopyButton({
  value,
  label,
  copyKey,
  copiedKey,
  onCopy,
}: {
  value: string;
  label: string;
  copyKey: string;
  copiedKey: string | null;
  onCopy: (key: string, val: string) => void;
}) {
  const copied = copiedKey === copyKey;
  return (
    <button
      type="button"
      onClick={() => onCopy(copyKey, value)}
      className="inline-flex items-center gap-1 px-2 py-1 text-xs font-medium text-slate-200 bg-[#192233] border border-[#2a3852] rounded hover:bg-[#232e42] cursor-pointer"
    >
      {copied ? <Check className="w-3.5 h-3.5 text-emerald-400" /> : <Copy className="w-3.5 h-3.5 text-slate-400" />}
      <span>{copied ? 'Disalin' : label}</span>
    </button>
  );
}

export function TopUpDigiflazzPage({ permissions }: { permissions: string[] }) {
  const canDeposit = permissions.includes('digiflazz:deposit');

  const [balanceInfo, setBalanceInfo] = useState<DigiflazzBalanceResult | null>(null);
  const [depositInfo, setDepositInfo] = useState<DigiflazzDepositInfo | null>(null);
  const [loading, setLoading] = useState(true);
  const [submitting, setSubmitting] = useState(false);

  const [bank, setBank] = useState('BCA');
  const [amountInput, setAmountInput] = useState('200000');
  const [ownerName, setOwnerName] = useState('');
  const [activeTicket, setActiveTicket] = useState<DigiflazzDepositTicket | null>(null);
  const [copiedKey, setCopiedKey] = useState<string | null>(null);
  const [message, setMessage] = useState<{ type: 'ok' | 'err'; text: string } | null>(null);

  const loadAll = useCallback(async () => {
    setLoading(true);
    try {
      const [infoRes, balRes] = await Promise.all([
        api.getDigiflazzDepositInfo(),
        api.getDigiflazzBalance().catch((err) => ({
          ok: true as const,
          data: {
            configured: false,
            ok: false,
            errorMessage: err instanceof Error ? err.message : 'Gagal memuat saldo Digiflazz',
            checkedAt: new Date().toISOString(),
          } satisfies DigiflazzBalanceResult,
        })),
      ]);

      setDepositInfo(infoRes.data);
      setBalanceInfo(balRes.data);

      if (infoRes.data.savedOwnerName) {
        setOwnerName((prev) => prev || infoRes.data.savedOwnerName || '');
      }
      if (infoRes.data.tickets.length > 0) {
        setActiveTicket((prev) => prev || infoRes.data.tickets[0]);
      }
    } catch (err) {
      setMessage({
        type: 'err',
        text: err instanceof Error ? err.message : 'Gagal memuat data deposit Digiflazz',
      });
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void loadAll();
  }, [loadAll]);

  function handleCopy(key: string, val: string) {
    if (navigator?.clipboard?.writeText) {
      void navigator.clipboard.writeText(val);
    }
    setCopiedKey(key);
    window.setTimeout(() => {
      setCopiedKey((curr) => (curr === key ? null : curr));
    }, 1800);
  }

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    setMessage(null);

    const parsedAmount = Number(amountInput.replace(/[^\d]/g, ''));
    if (!Number.isFinite(parsedAmount) || parsedAmount < 10_000 || parsedAmount > 1_000_000_000) {
      setMessage({
        type: 'err',
        text: 'Nominal deposit Digiflazz wajib diisi antara Rp10.000 hingga Rp1.000.000.000.',
      });
      return;
    }

    const cleanOwner = ownerName.trim();
    if (cleanOwner.length > 0 && cleanOwner.length < 2) {
      setMessage({
        type: 'err',
        text: 'Jika diisi, nama pengirim minimal 2 karakter (atau kosongkan untuk memakai default).',
      });
      return;
    }

    setSubmitting(true);
    try {
      const res = await api.createDigiflazzDeposit({
        bank,
        amount: Math.round(parsedAmount),
        ownerName: cleanOwner || undefined,
      });
      const created = res.data as DigiflazzDepositTicket;
      setActiveTicket(created);
      setMessage({
        type: 'ok',
        text: `Tiket deposit ${created.ticket_id} berhasil dibuat. Silakan transfer tepat ${formatRp(created.transfer_amount)}${created.notes ? ` dengan berita "${created.notes}"` : ''}.`,
      });
      await loadAll();
    } catch (err) {
      setMessage({
        type: 'err',
        text: err instanceof Error ? err.message : 'Gagal membuat tiket deposit ke Digiflazz.',
      });
    } finally {
      setSubmitting(false);
    }
  }

  const channels = depositInfo?.channels?.length ? depositInfo.channels : DEFAULT_CHANNELS;
  const configured = depositInfo?.configured ?? balanceInfo?.configured ?? false;

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-center justify-between gap-4">
        <div>
          <h2 className="text-xl font-bold text-slate-100">Top Up Saldo H2H Digiflazz</h2>
          <p className="text-sm text-slate-400">
            Buat tiket deposit saldo ke platform supplier H2H Digiflazz melalui Virtual Account maupun Transfer Bank bebas admin.
          </p>
        </div>
        <button
          type="button"
          onClick={() => void loadAll()}
          disabled={loading}
          className="inline-flex items-center gap-2 px-3.5 py-2 text-xs font-semibold text-slate-200 bg-[#192233] border border-[#2a3852] rounded-lg hover:bg-[#232e42] disabled:opacity-50 cursor-pointer whitespace-nowrap"
        >
          <RefreshCw className={`w-3.5 h-3.5 ${loading ? 'animate-spin' : ''}`} />
          Muat Ulang Saldo &amp; Tiket
        </button>
      </div>

      {/* Live Digiflazz Balance Summary */}
      <div className="bg-[#131c2e] border border-[#1f2b42] rounded-lg p-5 flex flex-wrap items-center justify-between gap-4">
        <div className="flex items-center gap-3.5">
          <div className="p-2.5 rounded-lg bg-[#1668ff]/15 border border-[#1668ff]/35 text-[#60a5fa]">
            <Wallet className="w-5 h-5" />
          </div>
          <div>
            <p className="text-xs font-medium text-slate-400">Saldo Akun Digiflazz Saat Ini</p>
            <p className="text-2xl font-bold font-mono tabular-nums text-white mt-0.5">
              {loading && !balanceInfo
                ? 'Memeriksa...'
                : balanceInfo?.ok && typeof balanceInfo.balance === 'number'
                ? formatRp(balanceInfo.balance)
                : 'Tidak tersedia'}
            </p>
            {balanceInfo?.errorMessage && (
              <p className="text-xs text-amber-400 mt-1 flex items-center gap-1.5">
                <AlertCircle className="w-3.5 h-3.5 shrink-0" />
                <span>{balanceInfo.errorMessage}</span>
              </p>
            )}
          </div>
        </div>
        <div className="text-xs text-slate-400 font-mono text-right">
          <div>Status API: {configured ? <span className="text-emerald-400">TERKONFIGURASI</span> : <span className="text-amber-400">BELUM KONFIG</span>}</div>
          {balanceInfo?.checkedAt && (
            <div className="mt-1">Dicek: {new Date(balanceInfo.checkedAt).toLocaleTimeString('id-ID')}</div>
          )}
        </div>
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

      <div className="grid grid-cols-1 lg:grid-cols-12 gap-6">
        {/* Form Buat Tiket Deposit */}
        <div className="lg:col-span-6 bg-[#131c2e] border border-[#1f2b42] rounded-lg p-5">
          <div className="flex items-center gap-2 mb-4">
            <Landmark className="w-4 h-4 text-[#4b8bff]" />
            <h3 className="text-sm font-semibold text-slate-100">Buat Tiket Deposit Baru</h3>
          </div>

          {!canDeposit ? (
            <div className="p-4 rounded-lg bg-[#0d1422] border border-[#1f2b42] text-sm text-slate-400">
              Akun Anda hanya memiliki akses melihat riwayat tiket. Permintaan top up saldo Digiflazz memerlukan role <span className="font-mono text-slate-200">OWNER</span> atau <span className="font-mono text-slate-200">ADMIN</span> (<span className="font-mono text-slate-300">digiflazz:deposit</span>).
            </div>
          ) : (
            <form onSubmit={handleSubmit} className="space-y-4">
              <div>
                <label className="block text-xs font-medium text-slate-400 mb-2">
                  Metode Pembayaran Digiflazz
                </label>
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                  {channels.map((ch) => {
                    const selected = bank === ch.code;
                    return (
                      <button
                        key={ch.code}
                        type="button"
                        onClick={() => setBank(ch.code)}
                        className={`px-3 py-2 text-left rounded-lg border transition-colors cursor-pointer flex items-center justify-between gap-2 ${
                          selected
                            ? 'bg-[#1668ff] border-[#3b82f6] text-white'
                            : 'bg-[#0d1422] border-[#28354e] text-slate-200 hover:bg-[#19243b]'
                        }`}
                      >
                        <span className="text-xs font-semibold truncate">{ch.fullLabel}</span>
                        <span
                          className={`text-[11px] font-mono shrink-0 ${
                            selected
                              ? 'text-blue-100'
                              : ch.fee === 0
                              ? 'text-emerald-400'
                              : 'text-slate-400'
                          }`}
                        >
                          {ch.fee === 0 ? 'Rp 0' : `+${formatRp(ch.fee)}`}
                        </span>
                      </button>
                    );
                  })}
                </div>
              </div>

              <div>
                <label className="block text-xs font-medium text-slate-400 mb-2">
                  Pilih Cepat Nominal Deposit
                </label>
                <div className="grid grid-cols-3 gap-2">
                  {DEPOSIT_PRESETS.map((preset) => {
                    const active = Number(amountInput) === preset;
                    return (
                      <button
                        key={preset}
                        type="button"
                        onClick={() => setAmountInput(String(preset))}
                        className={`px-2.5 py-2 text-xs font-mono font-semibold rounded-lg border transition-colors cursor-pointer ${
                          active
                            ? 'bg-[#1668ff]/20 border-[#4b8bff] text-[#93c5fd]'
                            : 'bg-[#0d1422] border-[#28354e] text-slate-300 hover:bg-[#19243b]'
                        }`}
                      >
                        {formatRp(preset)}
                      </button>
                    );
                  })}
                </div>
              </div>

              <div>
                <label htmlFor="digi-amount" className="block text-xs font-medium text-slate-400 mb-1.5">
                  Nominal Request
                </label>
                <input
                  id="digi-amount"
                  type="number"
                  min={10000}
                  max={1000000000}
                  step={1000}
                  required
                  value={amountInput}
                  onChange={(e) => setAmountInput(e.target.value)}
                  className="w-full px-3 py-2 text-sm font-mono tabular-nums bg-[#0d1422] border border-[#28354e] text-slate-100 rounded-lg"
                />
              </div>

              <div>
                <label htmlFor="digi-owner" className="block text-xs font-medium text-slate-400 mb-1.5">
                  Nama Pemilik Rekening Pengirim (Opsional)
                </label>
                <input
                  id="digi-owner"
                  type="text"
                  maxLength={80}
                  placeholder={`Kosongkan untuk pakai default (${depositInfo?.defaultOwnerName || 'Admin PPOB'})`}
                  value={ownerName}
                  onChange={(e) => setOwnerName(e.target.value)}
                  className="w-full px-3 py-2 text-sm bg-[#0d1422] border border-[#28354e] text-slate-100 placeholder:text-slate-500 rounded-lg"
                />
                <p className="text-[11px] text-slate-500 mt-1">
                  Opsional: boleh dikosongkan untuk memakai nama default otomatis ({depositInfo?.defaultOwnerName || 'Admin PPOB'}).
                </p>
              </div>

              <button
                type="submit"
                disabled={submitting || !configured}
                className="w-full py-2.5 px-4 text-sm font-semibold text-white bg-[#1668ff] rounded-lg hover:bg-[#2574ff] disabled:opacity-50 cursor-pointer"
              >
                {submitting ? 'Membuat Tiket ke Digiflazz...' : 'Buat Tiket Deposit'}
              </button>
            </form>
          )}
        </div>

        {/* Detail Tiket Deposit Aktif */}
        <div className="lg:col-span-6 bg-[#131c2e] border border-[#1f2b42] rounded-lg p-5 flex flex-col justify-between">
          <div>
            <div className="flex items-center justify-between gap-2 mb-4">
              <div className="flex items-center gap-2">
                <Ticket className="w-4 h-4 text-emerald-400" />
                <h3 className="text-sm font-semibold text-slate-100">Instruksi Transfer Tiket Deposit</h3>
              </div>
              {activeTicket && (
                <span className="font-mono text-xs px-2 py-0.5 rounded bg-[#0d1422] border border-[#28354e] text-[#60a5fa]">
                  {activeTicket.ticket_id}
                </span>
              )}
            </div>

            {!activeTicket ? (
              <div className="p-8 rounded-lg bg-[#0d1422] border border-[#1f2b42] text-center text-sm text-slate-400">
                Belum ada tiket deposit yang dipilih atau dibuat. Pilih metode dan nominal di sebelah kiri untuk mendapatkan nomor VA / rekening tujuan dan nominal transfer.
              </div>
            ) : (
              <div className="space-y-4">
                <div className="p-4 rounded-lg bg-[#0d1422] border border-[#28354e] space-y-3">
                  <div className="flex items-center justify-between gap-2">
                    <div>
                      <p className="text-[11px] uppercase tracking-wider text-slate-400">Bank / Metode</p>
                      <p className="text-sm font-semibold text-white">
                        {activeTicket.bank} · {activeTicket.payment_method || 'Bank Transfer'}
                      </p>
                    </div>
                    <div className="text-right">
                      <p className="text-[11px] uppercase tracking-wider text-slate-400">Pengirim Tercatat</p>
                      <p className="text-sm font-medium text-slate-200">{activeTicket.owner_name}</p>
                    </div>
                  </div>

                  <div className="pt-3 border-t border-[#1f2b42] flex items-center justify-between gap-3">
                    <div>
                      <p className="text-[11px] uppercase tracking-wider text-slate-400">Nomor Rekening / VA Tujuan</p>
                      <p className="text-lg font-bold font-mono tabular-nums text-white mt-0.5">
                        {activeTicket.account_no || '-'}
                      </p>
                    </div>
                    {activeTicket.account_no && (
                      <CopyButton
                        value={activeTicket.account_no}
                        label="Salin Nomor"
                        copyKey="acc"
                        copiedKey={copiedKey}
                        onCopy={handleCopy}
                      />
                    )}
                  </div>

                  <div className="pt-3 border-t border-[#1f2b42] flex items-center justify-between gap-3">
                    <div>
                      <p className="text-[11px] uppercase tracking-wider text-amber-300">
                        Nominal Transfer Tepat (Termasuk Biaya / Kode Unik)
                      </p>
                      <p className="text-xl font-bold font-mono tabular-nums text-amber-300 mt-0.5">
                        {formatRp(activeTicket.transfer_amount)}
                      </p>
                      <p className="text-[11px] text-slate-400 font-mono">
                        Request awal: {formatRp(activeTicket.requested_amount)}
                      </p>
                    </div>
                    <CopyButton
                      value={String(activeTicket.transfer_amount)}
                      label="Salin Nominal"
                      copyKey="amt"
                      copiedKey={copiedKey}
                      onCopy={handleCopy}
                    />
                  </div>

                  <div className="pt-3 border-t border-[#1f2b42] flex items-center justify-between gap-3">
                    <div>
                      <p className="text-[11px] uppercase tracking-wider text-emerald-300">Berita Transfer Wajib</p>
                      <p className="text-base font-bold font-mono text-emerald-300 mt-0.5">
                        {activeTicket.notes || '-'}
                      </p>
                    </div>
                    {activeTicket.notes && (
                      <CopyButton
                        value={activeTicket.notes}
                        label="Salin Berita"
                        copyKey="notes"
                        copiedKey={copiedKey}
                        onCopy={handleCopy}
                      />
                    )}
                  </div>
                </div>

                <div className="p-3 rounded-lg bg-amber-950/30 border border-amber-800/50 text-xs text-amber-200 leading-relaxed">
                  Transfer <strong>wajib sama persis</strong> sampai digit terakhir (<strong>{formatRp(activeTicket.transfer_amount)}</strong>){activeTicket.notes ? ` dan cantumkan berita "${activeTicket.notes}"` : ''} agar saldo H2H Digiflazz Anda terproses otomatis.
                </div>
              </div>
            )}
          </div>
        </div>
      </div>

      {/* Riwayat Tiket Deposit Digiflazz */}
      <div className="bg-[#131c2e] border border-[#1f2b42] rounded-lg overflow-hidden">
        <div className="p-4 border-b border-[#1f2b42] flex items-center justify-between">
          <h3 className="text-sm font-semibold text-slate-100">Riwayat Tiket Deposit Digiflazz</h3>
          <span className="text-xs font-mono text-slate-400">
            {(depositInfo?.tickets || []).length} tiket terbaru
          </span>
        </div>

        <div className="overflow-x-auto">
          <table className="w-full text-left border-collapse">
            <thead>
              <tr className="border-b border-[#1f2b42] bg-[#0f1727] text-xs font-semibold text-slate-400">
                <th className="py-2.5 px-4">ID Tiket</th>
                <th className="py-2.5 px-4">Waktu</th>
                <th className="py-2.5 px-4">Metode</th>
                <th className="py-2.5 px-4 text-right">Request</th>
                <th className="py-2.5 px-4 text-right">Transfer Tepat</th>
                <th className="py-2.5 px-4">Rekening / VA</th>
                <th className="py-2.5 px-4">Berita</th>
                <th className="py-2.5 px-4">Admin</th>
                <th className="py-2.5 px-4 text-right">Detail</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-[#1e293d] text-sm">
              {loading && !depositInfo ? (
                <tr>
                  <td colSpan={9} className="py-8 px-4 text-center text-slate-400">
                    Memuat riwayat tiket deposit Digiflazz...
                  </td>
                </tr>
              ) : (depositInfo?.tickets || []).length === 0 ? (
                <tr>
                  <td colSpan={9} className="py-8 px-4 text-center text-slate-400">
                    Belum ada tiket deposit Digiflazz yang dibuat.
                  </td>
                </tr>
              ) : (
                (depositInfo?.tickets || []).map((t) => (
                  <tr key={t.id} className="hover:bg-[#19243b]">
                    <td className="py-2.5 px-4 font-mono text-xs font-semibold text-[#60a5fa] whitespace-nowrap">
                      {t.ticket_id}
                    </td>
                    <td className="py-2.5 px-4 font-mono text-xs text-slate-400 whitespace-nowrap">
                      {new Date(t.created_at).toLocaleString('id-ID')}
                    </td>
                    <td className="py-2.5 px-4 font-semibold text-slate-200 whitespace-nowrap">{t.bank}</td>
                    <td className="py-2.5 px-4 text-right font-mono tabular-nums text-slate-300 whitespace-nowrap">
                      {formatRp(t.requested_amount)}
                    </td>
                    <td className="py-2.5 px-4 text-right font-mono tabular-nums font-semibold text-amber-300 whitespace-nowrap">
                      {formatRp(t.transfer_amount)}
                    </td>
                    <td className="py-2.5 px-4 font-mono text-xs text-slate-200 whitespace-nowrap">
                      {t.account_no || '-'}
                    </td>
                    <td className="py-2.5 px-4 font-mono text-xs text-emerald-300 whitespace-nowrap">
                      {t.notes || '-'}
                    </td>
                    <td className="py-2.5 px-4 text-xs font-mono text-slate-400 whitespace-nowrap">
                      {t.actor_id} ({t.source_platform})
                    </td>
                    <td className="py-2.5 px-4 text-right whitespace-nowrap">
                      <button
                        type="button"
                        onClick={() => setActiveTicket(t)}
                        className="px-2.5 py-1 text-xs font-semibold text-slate-200 bg-[#192233] border border-[#2a3852] rounded hover:bg-[#232e42] cursor-pointer"
                      >
                        Lihat
                      </button>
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
