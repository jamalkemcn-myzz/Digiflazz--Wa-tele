import React, { useEffect, useState, useCallback } from 'react';
import { Search, Eye, RefreshCw, X, RotateCcw, AlertTriangle, Wallet } from 'lucide-react';
import { api } from '../api/client';
import type { DigiflazzBalanceResult, PaginationInfo, TransactionItem } from '../types/admin';
import { CopyButton } from './CopyButton';

function formatRp(n: number) {
  return `Rp${n.toLocaleString('id-ID')}`;
}

function statusTone(status: string): string {
  if (status === 'SUCCESS') return 'text-emerald-400';
  if (['FAILED', 'REFUNDED', 'CANCELLED'].includes(status)) return 'text-red-400';
  if (['EXPIRED', 'UNKNOWN', 'PENDING_PAYMENT', 'SUPPLIER_PENDING', 'PAID_PROCESSING'].includes(status)) {
    return 'text-amber-400';
  }
  return 'text-slate-300';
}

export function TransactionsPage({ permissions }: { permissions: string[] }) {
  const [items, setItems] = useState<TransactionItem[]>([]);
  const [pagination, setPagination] = useState<PaginationInfo>({ page: 1, limit: 20, total: 0, totalPages: 1 });
  const [search, setSearch] = useState('');
  const [status, setStatus] = useState('ALL');
  const [platform, setPlatform] = useState('ALL');
  const [dateFrom, setDateFrom] = useState('');
  const [dateTo, setDateTo] = useState('');
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [selectedDetail, setSelectedDetail] = useState<any | null>(null);
  const [detailLoading, setDetailLoading] = useState(false);
  const [reconciling, setReconciling] = useState(false);
  const [retryingSupplier, setRetryingSupplier] = useState(false);
  const [confirmRetryTxId, setConfirmRetryTxId] = useState<string | null>(null);
  const [manualResolveMode, setManualResolveMode] = useState<'EXPIRED' | 'SUCCESS' | 'FAILED_REFUND' | null>(null);
  const [manualResolveReason, setManualResolveReason] = useState('');
  const [manualResolveSn, setManualResolveSn] = useState('');
  const [manualResolving, setManualResolving] = useState(false);
  const [feedback, setFeedback] = useState<string | null>(null);
  const [digiBalance, setDigiBalance] = useState<DigiflazzBalanceResult | null>(null);
  const [digiLoading, setDigiLoading] = useState(false);

  async function handleCheckDigiBalance() {
    setDigiLoading(true);
    try {
      const res = await api.getDigiflazzBalance();
      setDigiBalance(res.data);
    } catch (err) {
      setDigiBalance({
        configured: true,
        ok: false,
        errorMessage: err instanceof Error ? err.message : 'Gagal cek saldo Digiflazz',
        checkedAt: new Date().toISOString(),
      });
    } finally {
      setDigiLoading(false);
    }
  }

  const load = useCallback(async (page = 1) => {
    setLoading(true);
    setError(null);
    try {
      const res = await api.getTransactions({
        page,
        limit: 20,
        search: search.trim() || undefined,
        status,
        platform,
        dateFrom: dateFrom || undefined,
        dateTo: dateTo ? `${dateTo}T23:59:59.999Z` : undefined,
      });
      setItems(res.data.items);
      setPagination(res.data.pagination);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Gagal memuat transaksi');
    } finally {
      setLoading(false);
    }
  }, [search, status, platform, dateFrom, dateTo]);

  useEffect(() => {
    void load(1);
  }, [load]);

  async function openDetail(txId: string, preConfirmRetry = false) {
    setDetailLoading(true);
    setFeedback(null);
    setConfirmRetryTxId(preConfirmRetry ? txId : null);
    setManualResolveMode(null);
    setManualResolveReason('');
    setManualResolveSn('');
    try {
      const res = await api.getTransactionDetail(txId);
      setSelectedDetail(res.data);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Gagal mengambil detail transaksi');
    } finally {
      setDetailLoading(false);
    }
  }

  async function handleReconcile(txId: string) {
    setReconciling(true);
    setFeedback(null);
    setConfirmRetryTxId(null);
    try {
      const res = await api.reconcileTransaction(txId);
      const updated = res.data;
      await openDetail(txId);
      const msgSuffix = updated?.supplier_message ? ` · Info Supplier: ${updated.supplier_message}` : '';
      setFeedback(
        `Rekonsiliasi untuk ${txId} selesai → Status: ${updated?.transaction_status || '-'} (Pembayaran: ${updated?.payment_status || '-'}${msgSuffix}).`
      );
      await load(pagination.page);
    } catch (err) {
      setFeedback(err instanceof Error ? err.message : 'Rekonsiliasi gagal');
    } finally {
      setReconciling(false);
    }
  }

  async function handleRetrySupplier(txId: string) {
    setRetryingSupplier(true);
    setFeedback(null);
    try {
      const res = await api.retrySupplierTransaction(txId);
      const result = res.data;
      setConfirmRetryTxId(null);
      await openDetail(txId);
      const revText =
        result.refundReversedAmount > 0
          ? ` Kredit refund Rp${result.refundReversedAmount.toLocaleString('id-ID')} otomatis dibalik.`
          : '';
      setFeedback(
        `Tembak ulang Digiflazz (${result.retryRefId}) → ${result.mappedStatus}: ${result.supplierMessage}.${revText}`
      );
      await load(pagination.page);
    } catch (err) {
      setFeedback(err instanceof Error ? err.message : 'Tembak ulang Digiflazz gagal dijalankan');
    } finally {
      setRetryingSupplier(false);
    }
  }

  async function handleManualResolve(txId: string) {
    if (!manualResolveMode) return;
    setManualResolving(true);
    setFeedback(null);
    try {
      const res = await api.manualResolveTransaction(txId, {
        resolution: manualResolveMode,
        reason: manualResolveReason.trim(),
        sn: manualResolveMode === 'SUCCESS' ? manualResolveSn.trim() || undefined : undefined,
      });
      const result = res.data;
      setManualResolveMode(null);
      setManualResolveReason('');
      setManualResolveSn('');
      await openDetail(txId);
      const refundNote =
        typeof result.refundAmount === 'number' && result.refundAmount > 0
          ? ` Saldo Rp${result.refundAmount.toLocaleString('id-ID')} otomatis di-refund ke akun user.`
          : '';
      setFeedback(
        `Penyelesaian manual untuk ${txId} berhasil → Status akhir: ${result.transaction?.transaction_status || '-'}.${refundNote}`
      );
      await load(pagination.page);
    } catch (err) {
      setFeedback(err instanceof Error ? err.message : 'Penyelesaian manual gagal diproses');
    } finally {
      setManualResolving(false);
    }
  }

  function isRowRetryCandidate(tx: TransactionItem): boolean {
    if (
      !permissions.includes('transactions:reconcile') ||
      tx.payment_status !== 'PAID' ||
      tx.supplier_status !== 'FAILED' ||
      tx.transaction_status !== 'FAILED'
    ) {
      return false;
    }
    const failedAtMs = Date.parse(tx.completed_at || tx.updated_at || tx.created_at);
    return Number.isFinite(failedAtMs) && Date.now() - failedAtMs <= 60 * 60 * 1000;
  }

  return (
    <div className="space-y-5">
      <div className="flex flex-wrap items-center justify-between gap-4">
        <div>
          <h2 className="text-xl font-bold text-slate-100">Manajemen Transaksi</h2>
          <p className="text-sm text-slate-400">
            Total {pagination.total} transaksi tercatat pada SQLite
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          {permissions.includes('overview:read') && (
            <button
              onClick={() => void handleCheckDigiBalance()}
              disabled={digiLoading}
              className="inline-flex items-center gap-2 px-3.5 py-2 text-xs font-semibold text-emerald-300 bg-emerald-950/50 border border-emerald-700/60 rounded-lg hover:bg-emerald-900/60 disabled:opacity-50 cursor-pointer whitespace-nowrap"
            >
              <Wallet className="w-3.5 h-3.5" />
              {digiLoading
                ? 'Cek Saldo...'
                : digiBalance?.ok && typeof digiBalance.balance === 'number'
                  ? `Saldo Digiflazz: ${formatRp(digiBalance.balance)}`
                  : 'Cek Saldo Digiflazz'}
            </button>
          )}
          <button
            onClick={() => void load(pagination.page)}
            className="inline-flex items-center gap-2 px-4 py-2 text-xs font-semibold text-[#60a5fa] bg-[#142b59] border border-[#254e9c] rounded-lg hover:bg-[#19356e] cursor-pointer whitespace-nowrap"
          >
            <RefreshCw className="w-3.5 h-3.5" />
            Refresh
          </button>
        </div>
      </div>

      {digiBalance && !digiBalance.ok && (
        <div className="p-3 rounded-lg bg-amber-950/50 border border-amber-800/60 text-xs text-amber-200">
          Cek Saldo Digiflazz: {digiBalance.errorMessage || 'Tidak dapat memuat saldo'}
        </div>
      )}

      {/* Filters */}
      <form
        onSubmit={(e) => {
          e.preventDefault();
          void load(1);
        }}
        className="bg-[#131c2e] border border-[#1f2b42] rounded-lg p-4 grid grid-cols-1 md:grid-cols-5 gap-3"
      >
        <div className="md:col-span-2 relative">
          <label htmlFor="tx-search" className="sr-only">Cari transaksi</label>
          <Search className="w-4 h-4 text-slate-500 absolute left-3 top-2.5" />
          <input
            id="tx-search"
            type="text"
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            placeholder="Cari ID transaksi, no WA / ID Telegram, tujuan, ref..."
            className="w-full pl-9 pr-3 py-2 text-sm bg-[#0d1422] border border-[#28354e] text-slate-100 placeholder:text-slate-500 rounded-lg focus:outline-none focus:ring-2 focus:ring-[#1668ff]"
          />
        </div>

        <div>
          <label htmlFor="tx-status" className="sr-only">Filter status</label>
          <select
            id="tx-status"
            value={status}
            onChange={(e) => setStatus(e.target.value)}
            className="w-full px-3 py-2 text-sm bg-[#0d1422] border border-[#28354e] text-slate-100 rounded-lg"
          >
            <option value="ALL">Semua Status</option>
            <option value="PENDING_PAYMENT">PENDING_PAYMENT</option>
            <option value="PAID_PROCESSING">PAID_PROCESSING</option>
            <option value="SUPPLIER_PENDING">SUPPLIER_PENDING</option>
            <option value="SUCCESS">SUCCESS</option>
            <option value="FAILED">FAILED</option>
            <option value="EXPIRED">EXPIRED</option>
            <option value="UNKNOWN">UNKNOWN</option>
            <option value="REFUNDED">REFUNDED</option>
          </select>
        </div>

        <div>
          <label htmlFor="tx-platform" className="sr-only">Filter platform</label>
          <select
            id="tx-platform"
            value={platform}
            onChange={(e) => setPlatform(e.target.value)}
            className="w-full px-3 py-2 text-sm bg-[#0d1422] border border-[#28354e] text-slate-100 rounded-lg"
          >
            <option value="ALL">Semua Platform</option>
            <option value="WHATSAPP">WHATSAPP</option>
            <option value="TELEGRAM">TELEGRAM</option>
            <option value="DASHBOARD">DASHBOARD</option>
          </select>
        </div>

        <div className="flex gap-2">
          <input
            type="date"
            aria-label="Tanggal mulai"
            value={dateFrom}
            onChange={(e) => setDateFrom(e.target.value)}
            className="w-1/2 px-2 py-2 text-xs bg-[#0d1422] border border-[#28354e] text-slate-100 rounded-lg"
          />
          <input
            type="date"
            aria-label="Tanggal akhir"
            value={dateTo}
            onChange={(e) => setDateTo(e.target.value)}
            className="w-1/2 px-2 py-2 text-xs bg-[#0d1422] border border-[#28354e] text-slate-100 rounded-lg"
          />
        </div>
      </form>

      {error && (
        <div className="p-4 bg-red-950/50 border border-red-800/60 rounded-lg text-sm text-red-200">{error}</div>
      )}

      {/* Table */}
      <div className="bg-[#131c2e] border border-[#1f2b42] rounded-lg overflow-hidden">
        <div className="overflow-x-auto">
          <table className="w-full text-left border-collapse">
            <thead>
              <tr className="border-b border-[#1f2b42] bg-[#0f1727] text-xs font-semibold text-slate-400">
                <th className="py-3 px-4">ID Transaksi</th>
                <th className="py-3 px-4">Pelanggan</th>
                <th className="py-3 px-4">Produk</th>
                <th className="py-3 px-4">Tujuan</th>
                <th className="py-3 px-4 text-right">Total Bayar</th>
                <th className="py-3 px-4">Status</th>
                <th className="py-3 px-4">Waktu</th>
                <th className="py-3 px-4 text-right">Aksi</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-[#1e293d] text-sm">
              {loading ? (
                Array.from({ length: 5 }).map((_, i) => (
                  <tr key={i}>
                    <td colSpan={8} className="py-3 px-4">
                      <div className="h-5 bg-[#19243b] rounded animate-pulse" />
                    </td>
                  </tr>
                ))
              ) : items.length === 0 ? (
                <tr>
                  <td colSpan={8} className="py-10 px-4 text-center text-sm text-slate-400">
                    Belum ada transaksi yang sesuai filter. Transaksi dari WhatsApp Bot dan Telegram Bot akan tampil di sini secara real-time.
                  </td>
                </tr>
              ) : (
                items.map((tx) => (
                  <tr key={tx.transaction_id} className="hover:bg-[#19243b]">
                    <td className="py-3 px-4 font-mono text-xs font-semibold text-[#4b8bff] tabular-nums whitespace-nowrap">
                      <span className="inline-flex items-center gap-1">
                        <span>{tx.transaction_id}</span>
                        <CopyButton value={tx.transaction_id} label="ID Transaksi" />
                      </span>
                    </td>
                    <td className="py-3 px-4 text-xs text-slate-400">
                      <span className="inline-flex items-center gap-1">
                        <span>{tx.customer_display_id || `User#${tx.customer_id}`} · {tx.platform}</span>
                        {tx.customer_display_id && (
                          <CopyButton value={tx.customer_display_id} label="ID Pelanggan" />
                        )}
                      </span>
                    </td>
                    <td className="py-3 px-4 text-slate-100">
                      <div className="font-medium text-sm">{tx.product_name_snapshot}</div>
                      <div className="text-xs font-mono text-slate-400 inline-flex items-center gap-1">
                        <span>{tx.product_sku_snapshot}</span>
                        <CopyButton value={tx.product_sku_snapshot} label="SKU" />
                      </div>
                    </td>
                    <td className="py-3 px-4 font-mono text-xs text-slate-300 tabular-nums whitespace-nowrap">
                      <span className="inline-flex items-center gap-1">
                        <span>{tx.destination || tx.destination_masked}</span>
                        <CopyButton value={tx.destination || tx.destination_masked} label="Nomor Tujuan" />
                      </span>
                    </td>
                    <td className="py-3 px-4 text-right font-mono font-semibold text-slate-100 tabular-nums">
                      {formatRp(tx.payment_amount)}
                    </td>
                    <td className="py-3 px-4">
                      <span className={`font-mono text-xs font-semibold ${statusTone(tx.transaction_status)}`}>
                        {tx.transaction_status}
                      </span>
                    </td>
                    <td className="py-3 px-4 font-mono text-xs text-slate-400 tabular-nums">
                      {new Date(tx.created_at).toLocaleString('id-ID')}
                    </td>
                    <td className="py-3 px-4 text-right">
                      <div className="inline-flex items-center justify-end gap-1.5">
                        {isRowRetryCandidate(tx) && (
                          <button
                            onClick={() => void openDetail(tx.transaction_id, true)}
                            aria-label={`Tembak ulang Digiflazz ${tx.transaction_id}`}
                            className="inline-flex items-center gap-1 px-2.5 py-1.5 text-xs font-semibold text-amber-200 bg-amber-950/60 border border-amber-700/70 rounded-md hover:bg-amber-900/70 cursor-pointer whitespace-nowrap"
                          >
                            <RotateCcw className="w-3.5 h-3.5" />
                            Tembak Ulang
                          </button>
                        )}
                        <button
                          onClick={() => void openDetail(tx.transaction_id)}
                          aria-label={`Detail transaksi ${tx.transaction_id}`}
                          className="inline-flex items-center gap-1 px-2.5 py-1.5 text-xs font-medium text-slate-200 bg-[#192233] border border-[#2a3852] rounded-md hover:bg-[#232e42] cursor-pointer whitespace-nowrap"
                        >
                          <Eye className="w-3.5 h-3.5" />
                          Detail
                        </button>
                      </div>
                    </td>
                  </tr>
                ))
              )}
            </tbody>
          </table>
        </div>

        {/* Pagination */}
        <div className="px-4 py-3 border-t border-[#1f2b42] flex items-center justify-between text-xs text-slate-400">
          <span className="tabular-nums">
            Halaman {pagination.page} dari {pagination.totalPages}
          </span>
          <div className="flex gap-2">
            <button
              disabled={pagination.page <= 1}
              onClick={() => void load(pagination.page - 1)}
              className="px-3 py-1.5 text-slate-200 bg-[#192233] border border-[#2a3852] rounded-md disabled:opacity-40 cursor-pointer"
            >
              Sebelumnya
            </button>
            <button
              disabled={pagination.page >= pagination.totalPages}
              onClick={() => void load(pagination.page + 1)}
              className="px-3 py-1.5 text-slate-200 bg-[#192233] border border-[#2a3852] rounded-md disabled:opacity-40 cursor-pointer"
            >
              Berikutnya
            </button>
          </div>
        </div>
      </div>

      {/* Transaction Detail Modal */}
      {(selectedDetail || detailLoading) && (
        <div className="fixed inset-0 z-50 bg-black/70 flex items-center justify-center p-4">
          <div
            role="dialog"
            aria-label="Detail Transaksi"
            className="bg-[#131c2e] border border-[#26334a] rounded-xl max-w-2xl w-full max-h-[90vh] overflow-y-auto p-6 space-y-5"
          >
            <div className="flex items-center justify-between border-b border-[#1f2b42] pb-4">
              <div>
                <div className="flex items-center gap-1.5">
                  <h3 className="text-lg font-bold text-[#60a5fa] font-mono">
                    {selectedDetail?.transaction?.transaction_id || 'Memuat...'}
                  </h3>
                  <CopyButton
                    value={selectedDetail?.transaction?.transaction_id}
                    label="ID Transaksi"
                  />
                </div>
                <div className="flex items-center gap-1 text-xs text-slate-400 mt-0.5">
                  <span>
                    {selectedDetail?.transaction?.customer_display_id || `User#${selectedDetail?.transaction?.customer_id || ''}`} · {selectedDetail?.transaction?.platform}
                  </span>
                  <CopyButton
                    value={selectedDetail?.transaction?.customer_display_id}
                    label="ID Pelanggan"
                  />
                </div>
              </div>
              <button
                onClick={() => {
                  setSelectedDetail(null);
                  setConfirmRetryTxId(null);
                }}
                aria-label="Tutup detail transaksi"
                className="p-2 text-slate-400 hover:text-slate-100 rounded-lg cursor-pointer"
              >
                <X className="w-5 h-5" />
              </button>
            </div>

            {feedback && (
              <div className="p-3 rounded-lg bg-[#0f1727] border border-[#1f2b42] text-xs text-slate-200">{feedback}</div>
            )}

            {selectedDetail?.transaction && (
              <>
                <div className="grid grid-cols-2 sm:grid-cols-3 gap-4 text-sm">
                  <div>
                    <p className="text-xs text-slate-400">Produk</p>
                    <p className="font-medium text-slate-100">{selectedDetail.transaction.product_name_snapshot}</p>
                    <div className="inline-flex items-center gap-1 text-xs font-mono text-slate-400 mt-0.5">
                      <span>{selectedDetail.transaction.product_sku_snapshot}</span>
                      <CopyButton value={selectedDetail.transaction.product_sku_snapshot} label="SKU" />
                    </div>
                  </div>
                  <div>
                    <p className="text-xs text-slate-400">Nomor Tujuan</p>
                    <div className="flex items-center gap-1">
                      <p className="font-mono font-semibold text-slate-100 break-all">
                        {selectedDetail.transaction.destination || selectedDetail.transaction.destination_masked}
                      </p>
                      <CopyButton
                        value={selectedDetail.transaction.destination || selectedDetail.transaction.destination_masked}
                        label="Nomor Tujuan"
                      />
                    </div>
                  </div>
                  <div>
                    <p className="text-xs text-slate-400">Status Transaksi</p>
                    <p className={`font-mono font-semibold ${statusTone(selectedDetail.transaction.transaction_status)}`}>
                      {selectedDetail.transaction.transaction_status}
                    </p>
                  </div>
                  <div>
                    <p className="text-xs text-slate-400">Status Pembayaran</p>
                    <p className="font-mono font-semibold text-slate-100">{selectedDetail.transaction.payment_status}</p>
                  </div>
                  <div>
                    <p className="text-xs text-slate-400">Status Supplier</p>
                    <p className="font-mono font-semibold text-slate-100">{selectedDetail.transaction.supplier_status}</p>
                  </div>
                  <div>
                    <p className="text-xs text-slate-400">Harga Supplier</p>
                    <p className="font-mono tabular-nums text-slate-200">{formatRp(selectedDetail.transaction.supplier_price_snapshot)}</p>
                  </div>
                  <div>
                    <p className="text-xs text-slate-400">Margin</p>
                    <p className="font-mono tabular-nums text-emerald-400">{formatRp(selectedDetail.transaction.margin_snapshot)}</p>
                  </div>
                  <div>
                    <p className="text-xs text-slate-400">Diskon</p>
                    <p className="font-mono tabular-nums text-slate-200">
                      -{formatRp(selectedDetail.transaction.discount_snapshot)}
                    </p>
                  </div>
                  <div>
                    <p className="text-xs text-slate-400">Total & Metode Bayar</p>
                    <p className="font-mono font-bold tabular-nums text-slate-100">
                      {formatRp(selectedDetail.transaction.payment_amount)}{' '}
                      <span className="text-xs font-normal text-[#60a5fa]">
                        ({selectedDetail.transaction.payment_method})
                      </span>
                    </p>
                  </div>
                  <div>
                    <p className="text-xs text-slate-400">Gateway Ref</p>
                    <div className="flex items-center gap-1">
                      <p className="font-mono text-xs text-slate-300 break-all">{selectedDetail.transaction.gateway_reference || '-'}</p>
                      <CopyButton value={selectedDetail.transaction.gateway_reference} label="Gateway Ref" />
                    </div>
                  </div>
                  <div>
                    <p className="text-xs text-slate-400">Supplier Ref</p>
                    <div className="flex items-center gap-1">
                      <p className="font-mono text-xs text-slate-300 break-all">{selectedDetail.transaction.supplier_reference || '-'}</p>
                      <CopyButton value={selectedDetail.transaction.supplier_reference} label="Supplier Ref" />
                    </div>
                  </div>
                  <div>
                    <p className="text-xs text-slate-400">SN / Token</p>
                    <div className="flex items-center gap-1">
                      <p className="font-mono text-xs text-emerald-300 break-all">{selectedDetail.transaction.supplier_sn || '-'}</p>
                      <CopyButton value={selectedDetail.transaction.supplier_sn} label="SN / Token" />
                    </div>
                  </div>
                </div>

                {selectedDetail.transaction.supplier_message && (
                  <div className="p-3 rounded-lg bg-[#0f1727] border border-[#1f2b42] text-xs">
                    <p className="text-slate-400 mb-0.5">Pesan Supplier</p>
                    <p className="font-mono text-slate-200 break-words">
                      {selectedDetail.transaction.supplier_message}
                    </p>
                  </div>
                )}

                {permissions.includes('transactions:reconcile') && (
                  <div className="pt-3 border-t border-[#1f2b42] space-y-3">
                    <div className="flex flex-wrap items-center justify-between gap-3">
                      <div className="text-xs text-slate-400 space-y-0.5 max-w-md">
                        <p>Kelayakan Refund: {selectedDetail.refundEligibility?.reason || '-'}</p>
                        {selectedDetail.supplierRetryEligibility && (
                          <p>Tembak Ulang Supplier: {selectedDetail.supplierRetryEligibility.reason}</p>
                        )}
                      </div>
                      <div className="flex flex-wrap items-center gap-2">
                        {selectedDetail.supplierRetryEligibility?.eligible &&
                          confirmRetryTxId !== selectedDetail.transaction.transaction_id && (
                            <button
                              disabled={
                                retryingSupplier ||
                                reconciling ||
                                !selectedDetail.supplierRetryEligibility.digiflazzConfigured
                              }
                              onClick={() => setConfirmRetryTxId(selectedDetail.transaction.transaction_id)}
                              className="inline-flex items-center gap-1.5 px-3.5 py-2 text-xs font-semibold text-amber-100 bg-amber-600/90 border border-amber-500/70 rounded-lg hover:bg-amber-500 disabled:opacity-50 cursor-pointer whitespace-nowrap"
                            >
                              <RotateCcw className="w-3.5 h-3.5" />
                              {selectedDetail.supplierRetryEligibility.digiflazzConfigured
                                ? 'Tembak Ulang Digiflazz'
                                : 'Digiflazz Belum Siap'}
                            </button>
                          )}
                        <button
                          disabled={reconciling || retryingSupplier}
                          onClick={() => void handleReconcile(selectedDetail.transaction.transaction_id)}
                          className="px-4 py-2 text-xs font-semibold text-white bg-[#1668ff] rounded-lg hover:bg-[#2574ff] disabled:opacity-50 cursor-pointer whitespace-nowrap"
                        >
                          {reconciling ? 'Memeriksa...' : 'Inquiry & Rekonsiliasi Manual'}
                        </button>
                      </div>
                    </div>

                    {selectedDetail.supplierRetryEligibility?.eligible &&
                      confirmRetryTxId === selectedDetail.transaction.transaction_id && (
                        <div className="p-3.5 rounded-lg bg-amber-950/50 border border-amber-700/70 space-y-2.5">
                          <div className="flex items-start gap-2.5 text-xs text-amber-100">
                            <AlertTriangle className="w-4 h-4 text-amber-400 shrink-0 mt-0.5" />
                            <div className="space-y-1">
                              <p className="font-semibold">
                                Konfirmasi Tembak Ulang Digiflazz ({selectedDetail.supplierRetryEligibility.nextRefId})
                              </p>
                              <p className="text-amber-200/90">
                                Pesanan <span className="font-mono font-semibold">{selectedDetail.transaction.product_sku_snapshot}</span> ke{' '}
                                <span className="font-mono font-semibold">{selectedDetail.transaction.destination || selectedDetail.transaction.destination_masked}</span> akan dikirim ulang ke Digiflazz menggunakan ref_id baru.
                                {selectedDetail.supplierRetryEligibility.retryDeadlineAt
                                  ? ` Batas tembak ulang berlaku hingga ${new Date(selectedDetail.supplierRetryEligibility.retryDeadlineAt).toLocaleString('id-ID')}.`
                                  : ''}
                              </p>
                            </div>
                          </div>
                          <div className="flex items-center justify-end gap-2">
                            <button
                              disabled={retryingSupplier}
                              onClick={() => setConfirmRetryTxId(null)}
                              className="px-3 py-1.5 text-xs font-medium text-slate-300 bg-[#192233] border border-[#2a3852] rounded-md hover:bg-[#232e42] disabled:opacity-50 cursor-pointer"
                            >
                              Batal
                            </button>
                            <button
                              disabled={retryingSupplier}
                              onClick={() => void handleRetrySupplier(selectedDetail.transaction.transaction_id)}
                              className="inline-flex items-center gap-1.5 px-3.5 py-1.5 text-xs font-semibold text-white bg-amber-600 rounded-md hover:bg-amber-500 disabled:opacity-50 cursor-pointer"
                            >
                              <RotateCcw className="w-3.5 h-3.5" />
                              {retryingSupplier ? 'Menembak Ulang...' : 'Ya, Tembak Ulang Sekarang'}
                            </button>
                          </div>
                        </div>
                      )}

                    {['CREATED', 'PENDING_PAYMENT', 'PAYMENT_PROCESSING', 'PAID', 'PAID_PROCESSING', 'SUPPLIER_PENDING', 'SUPPLIER_PROCESSING', 'UNKNOWN'].includes(
                      selectedDetail.transaction.transaction_status
                    ) && (
                      <div className="p-3.5 rounded-lg bg-[#0f1727] border border-[#24324d] space-y-2.5">
                        <div className="flex flex-wrap items-center justify-between gap-2">
                          <div>
                            <p className="text-xs font-semibold text-slate-200">Penyelesaian Manual Transaksi Tertahan</p>
                            <p className="text-[11px] text-slate-400">
                              {selectedDetail.transaction.payment_status !== 'PAID'
                                ? 'Pembayaran belum lunas (belum dikirim ke Digiflazz). Tutup invoice jika sudah melewati batas waktu.'
                                : 'Gunakan hanya jika transaksi tertahan di Digiflazz sudah dipastikan statusnya secara manual di portal Digiflazz.'}
                            </p>
                          </div>
                          {!manualResolveMode && (
                            <div className="flex flex-wrap items-center gap-2">
                              {selectedDetail.transaction.payment_status !== 'PAID' && (
                                <button
                                  disabled={manualResolving || reconciling}
                                  onClick={() => {
                                    setManualResolveMode('EXPIRED');
                                    setManualResolveReason('Invoice kadaluwarsa dan tidak ada pembayaran masuk');
                                  }}
                                  className="px-3 py-1.5 text-xs font-semibold text-amber-200 bg-amber-950/70 border border-amber-700/70 rounded-md hover:bg-amber-900/70 disabled:opacity-50 cursor-pointer"
                                >
                                  Tutup / Tandai Kadaluarsa
                                </button>
                              )}
                              {selectedDetail.transaction.payment_status === 'PAID' && permissions.includes('refunds:adjust') && (
                                <>
                                  <button
                                    disabled={manualResolving || reconciling}
                                    onClick={() => {
                                      setManualResolveMode('FAILED_REFUND');
                                      setManualResolveReason('Data transaksi tidak ditemukan / gagal di Digiflazz setelah reset harian');
                                    }}
                                    className="px-3 py-1.5 text-xs font-semibold text-red-200 bg-red-950/70 border border-red-700/70 rounded-md hover:bg-red-900/70 disabled:opacity-50 cursor-pointer"
                                  >
                                    Tandai Gagal &amp; Refund Saldo
                                  </button>
                                  <button
                                    disabled={manualResolving || reconciling}
                                    onClick={() => {
                                      setManualResolveMode('SUCCESS');
                                      setManualResolveReason('Terverifikasi sukses di portal Digiflazz');
                                    }}
                                    className="px-3 py-1.5 text-xs font-semibold text-emerald-200 bg-emerald-950/70 border border-emerald-700/70 rounded-md hover:bg-emerald-900/70 disabled:opacity-50 cursor-pointer"
                                  >
                                    Tandai Sukses Manual
                                  </button>
                                </>
                              )}
                            </div>
                          )}
                        </div>

                        {manualResolveMode && (
                          <div className="pt-2 border-t border-[#1e2a42] space-y-2.5">
                            <p className="text-xs font-semibold text-slate-100">
                              {manualResolveMode === 'EXPIRED'
                                ? 'Konfirmasi Tutup Invoice Belum Dibayar (EXPIRED)'
                                : manualResolveMode === 'FAILED_REFUND'
                                  ? 'Konfirmasi Tandai Gagal & Auto-Refund ke Saldo User'
                                  : 'Konfirmasi Tandai Transaksi Sukses Manual'}
                            </p>
                            {manualResolveMode === 'SUCCESS' && (
                              <div>
                                <label className="block text-[11px] text-slate-400 mb-1">SN / Token (opsional)</label>
                                <input
                                  type="text"
                                  value={manualResolveSn}
                                  onChange={(e) => setManualResolveSn(e.target.value)}
                                  placeholder="Masukkan SN dari portal Digiflazz jika ada"
                                  className="w-full px-3 py-1.5 text-xs rounded-md bg-[#121a2a] border border-[#2a3852] text-slate-100 focus:outline-none focus:border-blue-500"
                                />
                              </div>
                            )}
                            <div>
                              <label className="block text-[11px] text-slate-400 mb-1">Alasan / Catatan Audit (minimal 5 karakter)</label>
                              <input
                                type="text"
                                value={manualResolveReason}
                                onChange={(e) => setManualResolveReason(e.target.value)}
                                placeholder="Contoh: Sudah dicek di portal Digiflazz tidak ada / sukses / kadaluarsa"
                                className="w-full px-3 py-1.5 text-xs rounded-md bg-[#121a2a] border border-[#2a3852] text-slate-100 focus:outline-none focus:border-blue-500"
                              />
                            </div>
                            <div className="flex items-center justify-end gap-2">
                              <button
                                disabled={manualResolving}
                                onClick={() => setManualResolveMode(null)}
                                className="px-3 py-1.5 text-xs font-medium text-slate-300 bg-[#192233] border border-[#2a3852] rounded-md hover:bg-[#232e42] disabled:opacity-50 cursor-pointer"
                              >
                                Batal
                              </button>
                              <button
                                disabled={manualResolving || manualResolveReason.trim().length < 5}
                                onClick={() => void handleManualResolve(selectedDetail.transaction.transaction_id)}
                                className="px-3.5 py-1.5 text-xs font-semibold text-white bg-[#1668ff] rounded-md hover:bg-[#2574ff] disabled:opacity-50 cursor-pointer"
                              >
                                {manualResolving ? 'Memproses...' : 'Simpan Penyelesaian'}
                              </button>
                            </div>
                          </div>
                        )}
                      </div>
                    )}
                  </div>
                )}

                <div>
                  <h4 className="text-xs font-semibold text-slate-300 mb-2">Riwayat Perubahan Status</h4>
                  <div className="border border-[#1f2b42] rounded-lg divide-y divide-[#1e293d] bg-[#0f1727]">
                    {(selectedDetail.history || []).map((h: any) => (
                      <div key={h.id} className="px-3 py-2 text-xs flex flex-wrap justify-between gap-2">
                        <div>
                          <span className="font-mono font-semibold text-slate-100">{h.old_status || 'START'} → {h.new_status}</span>
                          <span className="text-slate-400 ml-2">({h.source})</span>
                          <p className="text-slate-400 mt-0.5">{h.description}</p>
                        </div>
                        <span className="font-mono text-slate-500 tabular-nums">
                          {new Date(h.created_at).toLocaleString('id-ID')}
                        </span>
                      </div>
                    ))}
                  </div>
                </div>
              </>
            )}
          </div>
        </div>
      )}
    </div>
  );
}
