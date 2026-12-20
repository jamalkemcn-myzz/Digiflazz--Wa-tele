import React, { useEffect, useState } from 'react';
import { HardDriveDownload, ShieldAlert, UserPlus, RefreshCw, RotateCcw, Plus, X, Activity, Globe, Power, Users, Award, Megaphone, Send, Eye } from 'lucide-react';
import { api } from '../api/client';
import { CopyButton } from './CopyButton';
import type {
  OutboundIpMonitorSummary,
  ReferralAdminOverview,
  ReferralConfig,
  LoyaltyAdminOverview,
  LoyaltyConfig,
  LoyaltyTier,
  CustomerChannelsConfig,
  CustomerChannelsOverview,
  ForceJoinStatusResponse,
} from '../types/admin';

function sanitizeNumericDraft(raw: string): string {
  const digits = raw.replace(/\D/g, '');
  if (digits === '') return '';
  return digits.replace(/^0+(?=\d)/, '');
}

type ReferralFormDraft = {
  enabled: boolean;
  commissionMode: 'PERCENT_MARGIN' | 'FIXED';
  commissionPercent: string;
  commissionFixed: string;
  minMargin: string;
  maxCommissionPerTx: string;
  maxRewardedTxPerInvitee: string;
  claimWindowHours: string;
};

function toReferralFormDraft(cfg: ReferralConfig): ReferralFormDraft {
  return {
    enabled: cfg.enabled,
    commissionMode: cfg.commissionMode,
    commissionPercent: String(cfg.commissionPercent ?? ''),
    commissionFixed: String(cfg.commissionFixed ?? ''),
    minMargin: String(cfg.minMargin ?? 0),
    maxCommissionPerTx: String(cfg.maxCommissionPerTx ?? 0),
    maxRewardedTxPerInvitee: String(cfg.maxRewardedTxPerInvitee ?? 0),
    claimWindowHours: String(cfg.claimWindowHours ?? 0),
  };
}

type LoyaltyTierFormDraft = {
  maintainAmount: string;
  upgradeAmount: string;
  earnPer1000: string;
};

type LoyaltyFormDraft = {
  enabled: boolean;
  pointValueRupiah: string;
  minRedeemPoints: string;
  maxRedeemMarginPercent: string;
  tiers: Record<LoyaltyTier, LoyaltyTierFormDraft>;
};

function toLoyaltyFormDraft(cfg: LoyaltyConfig): LoyaltyFormDraft {
  return {
    enabled: cfg.enabled,
    pointValueRupiah: String(cfg.pointValueRupiah ?? ''),
    minRedeemPoints: String(cfg.minRedeemPoints ?? 0),
    maxRedeemMarginPercent: String(cfg.maxRedeemMarginPercent ?? 0),
    tiers: {
      Member: {
        maintainAmount: String(cfg.tiers.Member.maintainAmount ?? 0),
        upgradeAmount: String(cfg.tiers.Member.upgradeAmount ?? 0),
        earnPer1000: String(cfg.tiers.Member.earnPer1000 ?? 0),
      },
      Silver: {
        maintainAmount: String(cfg.tiers.Silver.maintainAmount ?? 0),
        upgradeAmount: String(cfg.tiers.Silver.upgradeAmount ?? 0),
        earnPer1000: String(cfg.tiers.Silver.earnPer1000 ?? 0),
      },
      Gold: {
        maintainAmount: String(cfg.tiers.Gold.maintainAmount ?? 0),
        upgradeAmount: String(cfg.tiers.Gold.upgradeAmount ?? 0),
        earnPer1000: String(cfg.tiers.Gold.earnPer1000 ?? 0),
      },
      Platinum: {
        maintainAmount: String(cfg.tiers.Platinum.maintainAmount ?? 0),
        upgradeAmount: String(cfg.tiers.Platinum.upgradeAmount ?? 0),
        earnPer1000: String(cfg.tiers.Platinum.earnPer1000 ?? 0),
      },
    },
  };
}

export function SettingsPage({ permissions }: { permissions: string[] }) {
  const [data, setData] = useState<any | null>(null);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [reason, setReason] = useState('');
  const [message, setMessage] = useState<{ type: 'ok' | 'err'; text: string } | null>(null);

  // Admin management & reset state
  const [newAdmin, setNewAdmin] = useState({
    name: '',
    role: 'OPERATOR' as 'OWNER' | 'ADMIN' | 'OPERATOR',
    platform: 'TELEGRAM' as 'TELEGRAM' | 'WHATSAPP' | 'DASHBOARD',
    platformUserId: '',
  });
  const [identityDrafts, setIdentityDrafts] = useState<
    Record<number, { platform: 'TELEGRAM' | 'WHATSAPP' | 'DASHBOARD'; platformUserId: string }>
  >({});
  const [confirmFullReset, setConfirmFullReset] = useState(false);
  const [diagBusy, setDiagBusy] = useState(false);
  const [diagProbe, setDiagProbe] = useState<{
    checkedAt: string;
    outboundIp: string | null;
    balanceCheck: { ok: boolean; balance?: number; errorMessage?: string };
  } | null>(null);
  const [confDesc, setConfDesc] = useState('');
  const [confDescBusy, setConfDescBusy] = useState(false);
  const [ipMonitorBusy, setIpMonitorBusy] = useState(false);
  const [confirmResetIpMonitor, setConfirmResetIpMonitor] = useState(false);
  const [resetIpTargetGroup, setResetIpTargetGroup] = useState(false);
  const [referralDraft, setReferralDraft] = useState<ReferralFormDraft | null>(null);
  const [referralBusy, setReferralBusy] = useState(false);
  const [loyaltyDraft, setLoyaltyDraft] = useState<LoyaltyFormDraft | null>(null);
  const [loyaltyBusy, setLoyaltyBusy] = useState(false);
  const [channelsDraft, setChannelsDraft] = useState<CustomerChannelsConfig | null>(null);
  const [channelsBusy, setChannelsBusy] = useState(false);
  const [forceJoinStatus, setForceJoinStatus] = useState<ForceJoinStatusResponse | null>(null);
  const [forceJoinChecking, setForceJoinChecking] = useState(false);
  const [channelPreview, setChannelPreview] = useState<{
    kind: 'info-maintenance' | 'info-product' | 'pricelist' | 'price-changes';
    label: string;
    nonce: number;
  } | null>(null);

  const canManageAdmins = permissions.includes('admins:manage');
  const canWriteSettings = permissions.includes('settings:write');
  const canManageIpMonitor = canWriteSettings || permissions.includes('bots:manage');

  async function load() {
    setLoading(true);
    try {
      const res = await api.getSettings();
      setData(res.data);
      setConfDesc(res.data.confirmationDescription ?? '');
      if (res.data.referral?.config) {
        setReferralDraft(toReferralFormDraft(res.data.referral.config));
      }
      if (res.data.loyalty?.config) {
        setLoyaltyDraft(toLoyaltyFormDraft(res.data.loyalty.config));
      }
      if (res.data.customerChannels?.config) {
        setChannelsDraft(res.data.customerChannels.config);
      }
    } catch (err) {
      setMessage({ type: 'err', text: err instanceof Error ? err.message : 'Gagal memuat pengaturan' });
    } finally {
      setLoading(false);
    }
  }

  useEffect(() => {
    void load();
  }, []);

  async function handleToggleMaintenance() {
    if (!data) return;
    setBusy(true);
    setMessage(null);
    try {
      const next = !data.maintenanceMode;
      await api.setMaintenanceMode(next, reason.trim() || undefined);
      setReason('');
      setMessage({
        type: 'ok',
        text: `Maintenance mode berhasil diubah menjadi ${next ? 'AKTIF' : 'NONAKTIF'}.`,
      });
      await load();
    } catch (err) {
      setMessage({ type: 'err', text: err instanceof Error ? err.message : 'Gagal mengubah maintenance mode' });
    } finally {
      setBusy(false);
    }
  }

  async function handleManualBackup() {
    setBusy(true);
    setMessage(null);
    try {
      const res = await api.runBackup();
      const tg = res.data?.telegram;
      const tgNote =
        tg?.status === 'SENT'
          ? ' · Terkirim terenkripsi ke grup Telegram'
          : tg?.status === 'FAILED'
            ? ` · Gagal kirim Telegram (${tg.errorMessage || 'cek log'})`
            : tg?.status === 'SKIPPED_NO_PASSWORD'
              ? ' · Pengiriman Telegram dilewati (password belum diset)'
              : tg?.status === 'SKIPPED_TOO_LARGE'
                ? ' · Pengiriman Telegram dilewati (>50 MB)'
                : '';
      setMessage({
        type: 'ok',
        text: `Backup SQLite berhasil: ${res.data.fileName} (${(res.data.sizeBytes / 1024).toFixed(1)} KB)${tgNote}`,
      });
      await load();
    } catch (err) {
      setMessage({ type: 'err', text: err instanceof Error ? err.message : 'Backup gagal' });
    } finally {
      setBusy(false);
    }
  }

  async function handleRunDigiflazzDiagnostic() {
    setDiagBusy(true);
    setMessage(null);
    try {
      const res = await api.runDigiflazzDiagnostic();
      setDiagProbe({
        checkedAt: res.data.checkedAt,
        outboundIp: res.data.outboundIp,
        balanceCheck: res.data.balanceCheck,
      });
      setData((prev: any) =>
        prev
          ? {
              ...prev,
              digiflazzDiagnostic: res.data.env,
              ...(res.data.outboundIpMonitor ? { outboundIpMonitor: res.data.outboundIpMonitor } : {}),
            }
          : prev
      );
    } catch (err) {
      setMessage({ type: 'err', text: err instanceof Error ? err.message : 'Gagal menjalankan diagnostik Digiflazz' });
    } finally {
      setDiagBusy(false);
    }
  }

  async function handleToggleOutboundIpMonitor() {
    const monitor = data?.outboundIpMonitor as OutboundIpMonitorSummary | undefined;
    if (!monitor) return;
    setIpMonitorBusy(true);
    setMessage(null);
    try {
      const nextEnabled = !monitor.enabled;
      const res = await api.setOutboundIpMonitorEnabled(nextEnabled);
      setData((prev: any) => (prev ? { ...prev, outboundIpMonitor: res.data } : prev));
      setMessage({
        type: 'ok',
        text: nextEnabled
          ? `Monitor IP Keluar diaktifkan (pengecekan otomatis setiap ${res.data.intervalSeconds} detik).`
          : 'Monitor IP Keluar dimatikan. Pengecekan berkala & alert RC 45 otomatis dihentikan sementara.',
      });
    } catch (err) {
      setMessage({ type: 'err', text: err instanceof Error ? err.message : 'Gagal mengubah status Monitor IP Keluar' });
    } finally {
      setIpMonitorBusy(false);
    }
  }

  async function handleCheckOutboundIpNow() {
    setIpMonitorBusy(true);
    setMessage(null);
    try {
      const res = await api.checkOutboundIpNow();
      setData((prev: any) => (prev ? { ...prev, outboundIpMonitor: res.data.monitor } : prev));
      setMessage({
        type: res.data.checkOk ? 'ok' : 'err',
        text: res.data.checkOk
          ? res.data.changed
            ? `IP keluar berubah menjadi ${res.data.ip} dan notifikasi telah dikirim ke tujuan log.`
            : `IP keluar saat ini terdeteksi: ${res.data.ip}.`
          : res.data.error || 'Gagal mendeteksi IP keluar publik saat ini.',
      });
    } catch (err) {
      setMessage({ type: 'err', text: err instanceof Error ? err.message : 'Gagal mengecek IP keluar' });
    } finally {
      setIpMonitorBusy(false);
    }
  }

  async function handleResetOutboundIpMonitor() {
    setIpMonitorBusy(true);
    setMessage(null);
    try {
      const res = await api.resetOutboundIpMonitor(resetIpTargetGroup);
      setData((prev: any) => (prev ? { ...prev, outboundIpMonitor: res.data } : prev));
      setConfirmResetIpMonitor(false);
      setResetIpTargetGroup(false);
      setMessage({
        type: 'ok',
        text: resetIpTargetGroup
          ? 'Riwayat IP keluar dan override grup log khusus berhasil direset.'
          : 'Riwayat IP keluar, IP aktif tercatat, dan counter pergantian berhasil direset.',
      });
    } catch (err) {
      setMessage({ type: 'err', text: err instanceof Error ? err.message : 'Gagal mereset Monitor IP Keluar' });
    } finally {
      setIpMonitorBusy(false);
    }
  }

  async function handleSaveConfirmationDescription(nextValue: string | null) {
    setConfDescBusy(true);
    setMessage(null);
    try {
      const res = await api.setConfirmationDescription(nextValue);
      const saved = res.data.confirmationDescription ?? '';
      setConfDesc(saved);
      setData((prev: any) => (prev ? { ...prev, confirmationDescription: res.data.confirmationDescription } : prev));
      setMessage({
        type: 'ok',
        text: saved ? 'Keterangan konfirmasi pembayaran berhasil disimpan.' : 'Keterangan konfirmasi pembayaran dikosongkan.',
      });
    } catch (err) {
      setMessage({ type: 'err', text: err instanceof Error ? err.message : 'Gagal menyimpan keterangan konfirmasi' });
    } finally {
      setConfDescBusy(false);
    }
  }

  async function handleCheckForceJoinStatus() {
    setForceJoinChecking(true);
    try {
      const res = await api.checkForceJoinStatus();
      setForceJoinStatus(res.data);
    } catch (err) {
      setMessage({
        type: 'err',
        text: err instanceof Error ? err.message : 'Gagal mengecek status prasyarat wajib gabung.',
      });
    } finally {
      setForceJoinChecking(false);
    }
  }

  async function handleSaveCustomerChannels(override?: Partial<CustomerChannelsConfig>) {
    if (!channelsDraft && !override) return;
    setChannelsBusy(true);
    setMessage(null);
    try {
      const payload = override ?? {
        requireInfoJoin: channelsDraft!.requireInfoJoin,
        notifyMaintenance: channelsDraft!.notifyMaintenance,
        notifyNewProducts: channelsDraft!.notifyNewProducts,
        notifyUnavailableProducts: channelsDraft!.notifyUnavailableProducts,
        notifyRestoredProducts: channelsDraft!.notifyRestoredProducts,
        notifyPriceChanges: channelsDraft!.notifyPriceChanges,
        dailyPricelistEnabled: channelsDraft!.dailyPricelistEnabled,
        dailyPricelistTime: channelsDraft!.dailyPricelistTime.trim(),
        useImageCards: channelsDraft!.useImageCards,
        excludedPricelistCategoryIds: channelsDraft!.excludedPricelistCategoryIds,
      };
      const res = await api.updateCustomerChannelsConfig(payload);
      setData((prev: any) => (prev ? { ...prev, customerChannels: res.data } : prev));
      setChannelsDraft(res.data.config);
      setForceJoinStatus(null);
      setMessage({ type: 'ok', text: 'Pengaturan Saluran Info & Pricelist berhasil disimpan.' });
    } catch (err) {
      setMessage({
        type: 'err',
        text: err instanceof Error ? err.message : 'Gagal menyimpan pengaturan saluran pelanggan',
      });
    } finally {
      setChannelsBusy(false);
    }
  }

  async function handleTestInfoChannel() {
    setChannelsBusy(true);
    setMessage(null);
    try {
      const res = await api.testInfoChannel();
      setMessage({
        type: res.ok ? 'ok' : 'err',
        text: res.ok ? 'Pesan uji berhasil dikirim ke Saluran Info.' : res.data?.errorMessage || 'Gagal mengirim uji Saluran Info.',
      });
    } catch (err) {
      setMessage({ type: 'err', text: err instanceof Error ? err.message : 'Gagal mengirim uji Saluran Info' });
    } finally {
      setChannelsBusy(false);
    }
  }

  async function handleSendPricelistNow() {
    setChannelsBusy(true);
    setMessage(null);
    try {
      const res = await api.sendDailyPricelistNow();
      setMessage({
        type: res.ok ? 'ok' : 'err',
        text: res.ok
          ? `Pricelist berhasil dikirim ke Saluran Pricelist (${res.data.chunksSent} pesan).`
          : res.data?.errorMessage || 'Gagal mengirim pricelist.',
      });
      if (res.ok) await load();
    } catch (err) {
      setMessage({ type: 'err', text: err instanceof Error ? err.message : 'Gagal mengirim pricelist' });
    } finally {
      setChannelsBusy(false);
    }
  }

  async function handleSaveReferralConfig(override?: Partial<ReferralConfig>) {
    if (!referralDraft && !override) return;
    setReferralBusy(true);
    setMessage(null);
    try {
      let payload: Partial<ReferralConfig>;
      if (override) {
        payload = { ...override };
      } else {
        const d = referralDraft!;
        const pct = d.commissionPercent === '' ? 0 : Number(d.commissionPercent);
        const fixed = d.commissionFixed === '' ? 0 : Number(d.commissionFixed);
        if (d.commissionMode === 'PERCENT_MARGIN' && (pct < 1 || pct > 90)) {
          setMessage({ type: 'err', text: 'Persentase margin referral harus antara 1 sampai 90%.' });
          setReferralBusy(false);
          return;
        }
        if (d.commissionMode === 'FIXED' && (fixed < 1 || fixed > 100000)) {
          setMessage({ type: 'err', text: 'Nominal komisi tetap referral harus antara Rp1 sampai Rp100.000.' });
          setReferralBusy(false);
          return;
        }
        payload = {
          enabled: d.enabled,
          commissionMode: d.commissionMode,
          commissionPercent: pct || 1,
          commissionFixed: fixed || 1,
          minMargin: d.minMargin === '' ? 0 : Number(d.minMargin),
          maxCommissionPerTx: d.maxCommissionPerTx === '' ? 0 : Number(d.maxCommissionPerTx),
          maxRewardedTxPerInvitee: d.maxRewardedTxPerInvitee === '' ? 0 : Number(d.maxRewardedTxPerInvitee),
          claimWindowHours: d.claimWindowHours === '' ? 0 : Number(d.claimWindowHours),
        };
      }
      const res = await api.updateReferralConfig(payload);
      setReferralDraft(toReferralFormDraft(res.data.config));
      setData((prev: any) => (prev ? { ...prev, referral: res.data } : prev));
      setMessage({
        type: 'ok',
        text: res.data.config.enabled
          ? 'Pengaturan Program Referral berhasil disimpan dan aktif.'
          : 'Pengaturan Program Referral disimpan (status: NONAKTIF).',
      });
    } catch (err) {
      setMessage({ type: 'err', text: err instanceof Error ? err.message : 'Gagal menyimpan pengaturan referral' });
    } finally {
      setReferralBusy(false);
    }
  }

  async function handleSaveLoyaltyConfig(override?: Partial<LoyaltyConfig>) {
    if (!loyaltyDraft && !override) return;
    setLoyaltyBusy(true);
    setMessage(null);
    try {
      let payload: Partial<LoyaltyConfig>;
      if (override) {
        payload = { ...override };
      } else {
        const d = loyaltyDraft!;
        const pointVal = d.pointValueRupiah === '' ? 0 : Number(d.pointValueRupiah);
        if (pointVal < 1 || pointVal > 10000) {
          setMessage({ type: 'err', text: 'Nilai 1 poin harus antara Rp1 sampai Rp10.000.' });
          setLoyaltyBusy(false);
          return;
        }
        const toNum = (v: string) => (v === '' ? 0 : Number(v));
        payload = {
          enabled: d.enabled,
          pointValueRupiah: pointVal,
          minRedeemPoints: toNum(d.minRedeemPoints),
          maxRedeemMarginPercent: toNum(d.maxRedeemMarginPercent),
          tiers: {
            Member: {
              maintainAmount: toNum(d.tiers.Member.maintainAmount),
              upgradeAmount: toNum(d.tiers.Member.upgradeAmount),
              earnPer1000: toNum(d.tiers.Member.earnPer1000),
            },
            Silver: {
              maintainAmount: toNum(d.tiers.Silver.maintainAmount),
              upgradeAmount: toNum(d.tiers.Silver.upgradeAmount),
              earnPer1000: toNum(d.tiers.Silver.earnPer1000),
            },
            Gold: {
              maintainAmount: toNum(d.tiers.Gold.maintainAmount),
              upgradeAmount: toNum(d.tiers.Gold.upgradeAmount),
              earnPer1000: toNum(d.tiers.Gold.earnPer1000),
            },
            Platinum: {
              maintainAmount: toNum(d.tiers.Platinum.maintainAmount),
              upgradeAmount: toNum(d.tiers.Platinum.upgradeAmount),
              earnPer1000: toNum(d.tiers.Platinum.earnPer1000),
            },
          },
        };
      }
      const res = await api.updateLoyaltyConfig(payload);
      setLoyaltyDraft(toLoyaltyFormDraft(res.data.config));
      setData((prev: any) => (prev ? { ...prev, loyalty: res.data } : prev));
      setMessage({
        type: 'ok',
        text: res.data.config.enabled
          ? 'Pengaturan Program Loyalitas berhasil disimpan dan aktif.'
          : 'Pengaturan Program Loyalitas disimpan (status: NONAKTIF).',
      });
    } catch (err) {
      setMessage({ type: 'err', text: err instanceof Error ? err.message : 'Gagal menyimpan pengaturan loyalitas' });
    } finally {
      setLoyaltyBusy(false);
    }
  }

  async function handleCreateAdmin(e: React.FormEvent) {
    e.preventDefault();
    if (!newAdmin.name.trim()) {
      setMessage({ type: 'err', text: 'Nama admin wajib diisi.' });
      return;
    }
    setBusy(true);
    setMessage(null);
    try {
      await api.createAdmin({
        name: newAdmin.name.trim(),
        role: newAdmin.role,
        platform: newAdmin.platformUserId.trim() ? newAdmin.platform : undefined,
        platformUserId: newAdmin.platformUserId.trim() || undefined,
      });
      setNewAdmin({ name: '', role: 'OPERATOR', platform: 'TELEGRAM', platformUserId: '' });
      setMessage({ type: 'ok', text: 'Admin baru berhasil ditambahkan.' });
      await load();
    } catch (err) {
      setMessage({ type: 'err', text: err instanceof Error ? err.message : 'Gagal menambahkan admin' });
    } finally {
      setBusy(false);
    }
  }

  async function handleUpdateAdmin(adminId: number, role: string, status: string) {
    setBusy(true);
    setMessage(null);
    try {
      await api.updateAdminRole(adminId, role, status);
      setMessage({ type: 'ok', text: 'Role & status admin berhasil diperbarui.' });
      await load();
    } catch (err) {
      setMessage({ type: 'err', text: err instanceof Error ? err.message : 'Gagal memperbarui admin' });
    } finally {
      setBusy(false);
    }
  }

  async function handleAddIdentity(e: React.FormEvent, adminId: number) {
    e.preventDefault();
    const draft = identityDrafts[adminId] || { platform: 'TELEGRAM', platformUserId: '' };
    if (!draft.platformUserId.trim()) {
      setMessage({ type: 'err', text: 'ID platform admin wajib diisi.' });
      return;
    }
    setBusy(true);
    setMessage(null);
    try {
      await api.addAdminIdentity(adminId, draft.platform, draft.platformUserId.trim());
      setIdentityDrafts((prev) => ({
        ...prev,
        [adminId]: { platform: draft.platform, platformUserId: '' },
      }));
      setMessage({ type: 'ok', text: 'Identitas platform admin ditambahkan.' });
      await load();
    } catch (err) {
      setMessage({ type: 'err', text: err instanceof Error ? err.message : 'Gagal menambah identitas' });
    } finally {
      setBusy(false);
    }
  }

  async function handleRemoveIdentity(adminId: number, identityId: number) {
    setBusy(true);
    setMessage(null);
    try {
      await api.removeAdminIdentity(adminId, identityId);
      setMessage({ type: 'ok', text: 'Identitas admin dihapus.' });
      await load();
    } catch (err) {
      setMessage({ type: 'err', text: err instanceof Error ? err.message : 'Gagal menghapus identitas' });
    } finally {
      setBusy(false);
    }
  }

  async function handleResetAdmins(mode: 'SYNC_OWNER_FROM_ENV' | 'RESET_TO_PRIMARY_OWNER') {
    setBusy(true);
    setMessage(null);
    try {
      await api.resetAdmins(mode);
      setConfirmFullReset(false);
      setMessage({
        type: 'ok',
        text:
          mode === 'RESET_TO_PRIMARY_OWNER'
            ? 'Daftar admin berhasil diatur ulang ke Primary Owner berdasarkan .env.'
            : 'Identitas Primary Owner berhasil disinkronkan dari .env.',
      });
      await load();
    } catch (err) {
      setMessage({ type: 'err', text: err instanceof Error ? err.message : 'Gagal mengatur ulang admin' });
    } finally {
      setBusy(false);
    }
  }

  if (loading && !data) {
    return <div className="p-6 bg-[#131c2e] border border-[#1f2b42] rounded-lg text-sm text-slate-400">Memuat pengaturan...</div>;
  }

  if (!data) return null;

  const cfg = data.config;

  return (
    <div className="space-y-6">
      <div>
        <h2 className="text-xl font-bold text-slate-100">Pengaturan Sistem, Maintenance & Backup</h2>
        <p className="text-sm text-slate-400">
          Seluruh kredensial dan secret hanya disimpan pada environment server dan tidak pernah dikirim ke browser.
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

      {/* Maintenance Mode */}
      <div className="bg-[#131c2e] border border-[#1f2b42] rounded-lg p-6 space-y-4">
        <div className="flex flex-wrap items-center justify-between gap-4">
          <div className="flex items-start gap-3">
            <ShieldAlert className="w-5 h-5 text-amber-400 mt-0.5 shrink-0" />
            <div>
              <h3 className="text-base font-bold text-slate-100">
                Maintenance Mode: {data.maintenanceMode ? 'AKTIF' : 'NONAKTIF'}
              </h3>
              <p className="text-xs text-slate-400 mt-0.5">
                Saat aktif, pesanan baru dari WhatsApp & Telegram ditolak dengan pesan informatif. Transaksi pending, callback gateway, supplier, dan refund yang sah tetap diproses.
              </p>
            </div>
          </div>
          {permissions.includes('maintenance:toggle') && (
            <button
              disabled={busy}
              onClick={() => void handleToggleMaintenance()}
              className={`px-4 py-2 text-xs font-semibold rounded-lg cursor-pointer whitespace-nowrap ${
                data.maintenanceMode
                  ? 'bg-emerald-600 text-white hover:bg-emerald-500'
                  : 'bg-amber-600 text-white hover:bg-amber-500'
              }`}
            >
              {data.maintenanceMode ? 'Nonaktifkan Maintenance' : 'Aktifkan Maintenance'}
            </button>
          )}
        </div>
        {permissions.includes('maintenance:toggle') && (
          <div>
            <label htmlFor="maint-reason" className="block text-xs font-medium text-slate-400 mb-1">
              Catatan Audit (Opsional)
            </label>
            <input
              id="maint-reason"
              type="text"
              value={reason}
              onChange={(e) => setReason(e.target.value)}
              placeholder="Contoh: Pembaruan jadwal sinkronisasi supplier"
              className="w-full max-w-md px-3 py-2 text-sm bg-[#0d1422] border border-[#28354e] text-slate-100 placeholder:text-slate-500 rounded-lg"
            />
          </div>
        )}
      </div>

      {/* Keterangan Konfirmasi Pembayaran (Opsional) */}
      <div className="bg-[#131c2e] border border-[#1f2b42] rounded-lg p-6 space-y-3">
        <div>
          <h3 className="text-sm font-semibold text-slate-100">Keterangan Konfirmasi Pembayaran (Opsional)</h3>
          <p className="text-xs text-slate-400 mt-0.5">
            Catatan global ini ditampilkan pada menu Konfirmasi Pesanan Anda (WhatsApp & Telegram) apabila diisi. Jika kosong, baris catatan dilewati secara otomatis. Anda juga dapat menambahkan keterangan per produk pada menu Katalog.
          </p>
        </div>
        <textarea
          id="confirmation-description"
          rows={3}
          maxLength={500}
          disabled={!canWriteSettings || confDescBusy}
          value={confDesc}
          onChange={(e) => setConfDesc(e.target.value)}
          placeholder="Contoh: Pastikan nomor tujuan aktif dan tidak dalam masa tenggang sebelum membayar."
          className="w-full px-3 py-2 text-sm bg-[#0d1422] border border-[#28354e] text-slate-100 placeholder:text-slate-500 rounded-lg disabled:opacity-60"
        />
        <div className="flex flex-wrap items-center justify-between gap-2">
          <span className="text-[11px] font-mono text-slate-500 tabular-nums">{confDesc.length}/500 karakter</span>
          {canWriteSettings && (
            <div className="flex items-center gap-2">
              <button
                type="button"
                disabled={confDescBusy}
                onClick={() => void handleSaveConfirmationDescription(null)}
                className="px-3 py-1.5 text-xs font-medium text-slate-200 bg-[#192233] border border-[#2a3852] rounded-lg hover:bg-[#232e42] disabled:opacity-50 cursor-pointer whitespace-nowrap"
              >
                Kosongkan
              </button>
              <button
                type="button"
                disabled={confDescBusy}
                onClick={() => void handleSaveConfirmationDescription(confDesc.trim() || null)}
                className="px-4 py-1.5 text-xs font-semibold text-white bg-[#1668ff] rounded-lg hover:bg-[#2574ff] disabled:opacity-50 cursor-pointer whitespace-nowrap"
              >
                {confDescBusy ? 'Menyimpan...' : 'Simpan Keterangan'}
              </button>
            </div>
          )}
        </div>
      </div>

      {/* Saluran Info & Pricelist Telegram (Pelanggan) */}
      {data.customerChannels && channelsDraft && (() => {
        const chOverview = data.customerChannels as CustomerChannelsOverview;
        return (
          <div className="bg-[#131c2e] border border-[#1f2b42] rounded-lg overflow-hidden">
            <div className="px-5 py-4 border-b border-[#1f2b42] flex flex-wrap items-center justify-between gap-3">
              <div className="flex items-start gap-3">
                <Megaphone className="w-5 h-5 mt-0.5 shrink-0 text-[#60a5fa]" />
                <div>
                  <h3 className="text-sm font-semibold text-slate-100">
                    Saluran Info &amp; Pricelist Pelanggan (Telegram)
                  </h3>
                  <p className="text-xs text-slate-400 mt-0.5">
                    Kirim info maintenance, produk baru, produk nonaktif/tidak tersedia, kembali tersedia, serta update harga harian &amp; perubahan harga otomatis. Mendukung format <span className="font-mono text-slate-300">@channel</span>, <span className="font-mono text-slate-300">-100...</span>, atau <span className="font-mono text-slate-300">CHAT_ID:TOPIC_ID</span>.
                  </p>
                </div>
              </div>
              {canWriteSettings && (
                <div className="flex flex-wrap items-center gap-2">
                  <button
                    type="button"
                    disabled={channelsBusy || !chOverview.effective.infoChatId}
                    onClick={() => void handleTestInfoChannel()}
                    className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium text-slate-200 bg-[#192233] border border-[#2a3852] rounded-lg hover:bg-[#232e42] disabled:opacity-50 cursor-pointer whitespace-nowrap"
                  >
                    <Send className="w-3.5 h-3.5" />
                    Tes Info
                  </button>
                  <button
                    type="button"
                    disabled={channelsBusy || !chOverview.effective.pricelistChatId}
                    onClick={() => void handleSendPricelistNow()}
                    className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium text-slate-200 bg-[#192233] border border-[#2a3852] rounded-lg hover:bg-[#232e42] disabled:opacity-50 cursor-pointer whitespace-nowrap"
                  >
                    <Send className="w-3.5 h-3.5" />
                    Kirim Pricelist
                  </button>
                </div>
              )}
            </div>

            <div className="p-5 space-y-4">
              {/* Read-only .env target summary (no duplicate ID inputs on Dashboard) */}
              <div className="grid grid-cols-1 md:grid-cols-3 gap-3 text-xs">
                <div className="p-3 rounded-lg bg-[#0f1727] border border-[#1f2b42]">
                  <p className="text-[11px] text-slate-400 font-mono">TELEGRAM_INFO_CHAT_ID (.env)</p>
                  <p className={`mt-1 font-mono font-medium truncate ${chOverview.effective.infoChatId ? 'text-emerald-400' : 'text-amber-400'}`}>
                    {chOverview.effective.infoChatId || 'Belum diisi di .env'}
                  </p>
                </div>
                <div className="p-3 rounded-lg bg-[#0f1727] border border-[#1f2b42]">
                  <p className="text-[11px] text-slate-400 font-mono">TELEGRAM_PRICELIST_CHAT_ID (.env)</p>
                  <p className={`mt-1 font-mono font-medium truncate ${chOverview.effective.pricelistChatId ? 'text-emerald-400' : 'text-amber-400'}`}>
                    {chOverview.effective.pricelistChatId || 'Belum diisi di .env'}
                  </p>
                </div>
                <div className="p-3 rounded-lg bg-[#0f1727] border border-[#1f2b42]">
                  <p className="text-[11px] text-slate-400 font-mono">TELEGRAM_INFO_INVITE_URL (.env)</p>
                  <p className={`mt-1 font-mono font-medium truncate ${chOverview.effective.infoJoinUrl ? 'text-slate-200' : 'text-slate-500'}`}>
                    {chOverview.effective.infoJoinUrl
                      ? chOverview.effective.infoInviteUrlSource === 'AUTO'
                        ? `Otomatis (${chOverview.effective.infoJoinUrl})`
                        : chOverview.effective.infoJoinUrl
                      : 'Opsional (wajib jika -100... privat)'}
                  </p>
                </div>
              </div>

              <div className="p-3.5 rounded-lg bg-[#0f1727] border border-[#1f2b42] space-y-2.5">
                <div className="flex flex-wrap items-start justify-between gap-3">
                  <label className="flex items-start gap-2.5 cursor-pointer text-xs text-slate-200 flex-1 min-w-[240px]">
                    <input
                      type="checkbox"
                      disabled={!canWriteSettings || channelsBusy}
                      checked={channelsDraft.requireInfoJoin}
                      onChange={(e) =>
                        setChannelsDraft((d) => (d ? { ...d, requireInfoJoin: e.target.checked } : d))
                      }
                      className="mt-0.5 rounded border-[#2a3852] bg-[#0d1422] text-[#1668ff]"
                    />
                    <span>
                      <span className="font-semibold text-slate-100">
                        Wajib Gabung Saluran Info Sebelum Mulai Bot
                      </span>
                      <span className="block text-[11px] text-slate-400 mt-0.5">
                        Bot wajib dijadikan <strong className="text-slate-300">Admin</strong> di Saluran Info agar bisa mengecek keanggotaan. Akun Admin/Owner otomatis dikecualikan agar tidak terkunci — uji pakai akun Telegram non-admin. Link referral (<span className="font-mono text-slate-300">ref_...</span>) otomatis disimpan sampai user selesai bergabung.
                      </span>
                    </span>
                  </label>
                  <button
                    type="button"
                    disabled={forceJoinChecking}
                    onClick={() => void handleCheckForceJoinStatus()}
                    className="inline-flex items-center gap-1.5 px-3 py-1.5 text-[11px] font-medium text-slate-200 bg-[#192233] border border-[#2a3852] rounded-md hover:bg-[#232e42] disabled:opacity-50 cursor-pointer whitespace-nowrap"
                  >
                    <RefreshCw className={`w-3 h-3 ${forceJoinChecking ? 'animate-spin' : ''}`} />
                    {forceJoinChecking ? 'Mengecek...' : 'Cek Status'}
                  </button>
                </div>

                <div className="flex flex-wrap items-center gap-2 text-[11px] pt-1 border-t border-[#1e293d]">
                  {(() => {
                    if (!channelsDraft.requireInfoJoin) {
                      return <span className="font-mono text-slate-400">Status Prasyarat: NONAKTIF (dimatikan)</span>;
                    }
                    if (!chOverview.effective.infoChatId) {
                      return (
                        <span className="font-mono text-amber-400">
                          Status Prasyarat: BELUM AKTIF — isi TELEGRAM_INFO_CHAT_ID di .env terlebih dahulu
                        </span>
                      );
                    }
                    if (forceJoinStatus) {
                      if (forceJoinStatus.active) {
                        return (
                          <span className="font-mono text-emerald-400">
                            Status Prasyarat: AKTIF — bot terkonfirmasi sebagai Admin di {forceJoinStatus.infoChatId}
                          </span>
                        );
                      }
                      return (
                        <span className="font-mono text-amber-400">
                          Status Prasyarat: BELUM AKTIF — {forceJoinStatus.errorMessage || 'Bot belum bisa mengecek anggota (fail-open)'}
                        </span>
                      );
                    }
                    return (
                      <span className="font-mono text-sky-400">
                        Status Prasyarat: SIAP (toggle ON &amp; TELEGRAM_INFO_CHAT_ID terpasang) — klik &quot;Cek Status&quot; untuk memverifikasi izin Admin bot
                      </span>
                    );
                  })()}
                </div>
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-2.5 text-xs">
                {[
                  { key: 'notifyMaintenance' as const, label: 'Info Maintenance ON/OFF' },
                  { key: 'notifyNewProducts' as const, label: 'Info Produk Baru' },
                  { key: 'notifyUnavailableProducts' as const, label: 'Info Produk Nonaktif / Tidak Tersedia' },
                  { key: 'notifyRestoredProducts' as const, label: 'Info Produk Kembali Tersedia' },
                  { key: 'notifyPriceChanges' as const, label: 'Update Harga Saat Berubah' },
                  { key: 'dailyPricelistEnabled' as const, label: 'Pricelist Harian Otomatis' },
                ].map((opt) => (
                  <label
                    key={opt.key}
                    className="flex items-center gap-2.5 p-2.5 rounded-lg bg-[#0f1727] border border-[#1f2b42] cursor-pointer text-slate-200"
                  >
                    <input
                      type="checkbox"
                      disabled={!canWriteSettings || channelsBusy}
                      checked={channelsDraft[opt.key]}
                      onChange={(e) =>
                        setChannelsDraft((d) => (d ? { ...d, [opt.key]: e.target.checked } : d))
                      }
                      className="rounded border-[#2a3852] bg-[#0d1422] text-[#1668ff]"
                    />
                    <span>{opt.label}</span>
                  </label>
                ))}
              </div>

              {/* Mode Kartu Gambar Dark Slate & Pratinjau */}
              <div className="p-3.5 rounded-lg bg-[#0f1727] border border-[#1f2b42] space-y-3">
                <div className="flex flex-wrap items-start justify-between gap-3">
                  <label className="flex items-start gap-2.5 cursor-pointer text-xs text-slate-200 flex-1 min-w-[220px]">
                    <input
                      type="checkbox"
                      disabled={!canWriteSettings || channelsBusy}
                      checked={channelsDraft.useImageCards}
                      onChange={(e) =>
                        setChannelsDraft((d) => (d ? { ...d, useImageCards: e.target.checked } : d))
                      }
                      className="mt-0.5 rounded border-[#2a3852] bg-[#0d1422] text-[#1668ff]"
                    />
                    <span>
                      <span className="font-semibold text-slate-100">Gunakan Kartu Gambar Dark Slate (Versi Ringkas)</span>
                      <span className="block text-[11px] text-slate-400 mt-0.5">
                        Pengumuman Info, pricelist per kategori/operator/seri (seperti Data | XL | FlexMax), dan update harga dikirim sebagai gambar ringkas yang langsung dibersihkan dari RAM setelah selesai, dengan caption nama produk dan tombol Order via Bot (khusus Pricelist).
                      </span>
                    </span>
                  </label>
                  <div className="flex flex-wrap items-center gap-1.5">
                    {(
                      [
                        { kind: 'info-maintenance', label: 'Info Maintenance' },
                        { kind: 'info-product', label: 'Info Produk' },
                        { kind: 'pricelist', label: 'Pricelist' },
                        { kind: 'price-changes', label: 'Update Harga' },
                      ] as const
                    ).map((btn) => (
                      <button
                        key={btn.kind}
                        type="button"
                        onClick={() => setChannelPreview({ kind: btn.kind, label: btn.label, nonce: Date.now() })}
                        className="inline-flex items-center gap-1 px-2.5 py-1.5 text-[11px] font-medium text-slate-200 bg-[#192233] border border-[#2a3852] rounded-md hover:bg-[#232e42] cursor-pointer whitespace-nowrap"
                      >
                        <Eye className="w-3 h-3" />
                        {btn.label}
                      </button>
                    ))}
                  </div>
                </div>

                {chOverview.availableCategories && chOverview.availableCategories.length > 0 && (
                  <div className="pt-2.5 border-t border-[#1e293d]">
                    <p className="text-[11px] font-medium text-slate-400 mb-2">
                      Kategori yang disertakan dalam Pricelist Harian (centang untuk ikut dikirim):
                    </p>
                    <div className="flex flex-wrap gap-2">
                      {chOverview.availableCategories.map((cat) => {
                        const excluded = channelsDraft.excludedPricelistCategoryIds.includes(cat.id);
                        return (
                          <label
                            key={cat.id}
                            className={`inline-flex items-center gap-1.5 px-2.5 py-1 rounded-md border text-[11px] cursor-pointer ${
                              excluded
                                ? 'bg-[#0d1422] border-[#1f2b42] text-slate-500'
                                : 'bg-[#162749] border-[#24417a] text-slate-100'
                            }`}
                          >
                            <input
                              type="checkbox"
                              disabled={!canWriteSettings || channelsBusy}
                              checked={!excluded}
                              onChange={(e) =>
                                setChannelsDraft((d) => {
                                  if (!d) return d;
                                  const nextSet = new Set(d.excludedPricelistCategoryIds);
                                  if (e.target.checked) nextSet.delete(cat.id);
                                  else nextSet.add(cat.id);
                                  return { ...d, excludedPricelistCategoryIds: Array.from(nextSet) };
                                })
                              }
                              className="rounded border-[#2a3852] bg-[#0d1422] text-[#1668ff]"
                            />
                            <span>{cat.name}</span>
                          </label>
                        );
                      })}
                    </div>
                  </div>
                )}
              </div>

              {channelPreview && (
                <div
                  className="fixed inset-0 z-50 flex items-center justify-center bg-black/75 p-4"
                  onClick={() => setChannelPreview(null)}
                >
                  <div
                    className="bg-[#131c2e] border border-[#2a3852] rounded-xl max-w-2xl w-full overflow-hidden shadow-2xl"
                    onClick={(e) => e.stopPropagation()}
                  >
                    <div className="px-4 py-3 border-b border-[#1f2b42] flex items-center justify-between">
                      <span className="text-sm font-semibold text-slate-100">
                        Pratinjau Kartu — {channelPreview.label}
                      </span>
                      <button
                        type="button"
                        onClick={() => setChannelPreview(null)}
                        className="p-1 text-slate-400 hover:text-white cursor-pointer"
                        aria-label="Tutup pratinjau"
                      >
                        <X className="w-4 h-4" />
                      </button>
                    </div>
                    <div className="p-4 bg-[#0b111e] flex items-center justify-center max-h-[75vh] overflow-auto">
                      <img
                        src={`/api/admin/settings/customer-channels/preview/${channelPreview.kind}?t=${channelPreview.nonce}`}
                        alt={`Pratinjau ${channelPreview.label}`}
                        className="max-w-full max-h-[68vh] rounded-lg border border-[#1f2b42]"
                      />
                    </div>
                  </div>
                </div>
              )}

              <div className="flex flex-wrap items-end justify-between gap-4 pt-2 border-t border-[#1e293d]">
                <div className="flex flex-wrap items-end gap-3">
                  <div>
                    <label htmlFor="daily-pricelist-time" className="block text-xs font-medium text-slate-400 mb-1">
                      Jam Kirim Pricelist Harian (WIB)
                    </label>
                    <input
                      id="daily-pricelist-time"
                      type="text"
                      disabled={!canWriteSettings || channelsBusy}
                      value={channelsDraft.dailyPricelistTime}
                      onChange={(e) =>
                        setChannelsDraft((d) => (d ? { ...d, dailyPricelistTime: e.target.value } : d))
                      }
                      placeholder="07:00"
                      className="w-28 px-3 py-1.5 text-sm bg-[#0d1422] border border-[#28354e] text-slate-100 rounded-lg font-mono disabled:opacity-60"
                    />
                  </div>
                  <p className="text-[11px] text-slate-400 pb-2">
                    Terakhir terkirim:{' '}
                    <span className="font-mono text-slate-300">
                      {chOverview.lastDailyPricelistSentAt
                        ? new Date(chOverview.lastDailyPricelistSentAt).toLocaleString('id-ID')
                        : 'Belum pernah'}
                    </span>
                  </p>
                </div>

                {canWriteSettings && (
                  <button
                    type="button"
                    disabled={channelsBusy}
                    onClick={() => void handleSaveCustomerChannels()}
                    className="px-4 py-2 text-xs font-semibold text-white bg-[#1668ff] rounded-lg hover:bg-[#2574ff] disabled:opacity-50 cursor-pointer whitespace-nowrap"
                  >
                    {channelsBusy ? 'Menyimpan...' : 'Simpan Pengaturan Saluran'}
                  </button>
                )}
              </div>
            </div>
          </div>
        );
      })()}

      {/* Program Referral */}
      {data.referral && referralDraft && (() => {
        const refData = data.referral as ReferralAdminOverview;
        return (
          <div className="bg-[#131c2e] border border-[#1f2b42] rounded-lg overflow-hidden">
            <div className="px-5 py-4 border-b border-[#1f2b42] flex flex-wrap items-center justify-between gap-3">
              <div className="flex items-start gap-3">
                <Users className={`w-5 h-5 mt-0.5 shrink-0 ${refData.config.enabled ? 'text-emerald-400' : 'text-slate-500'}`} />
                <div>
                  <h3 className="text-sm font-semibold text-slate-100">
                    Program Referral Pelanggan —{' '}
                    <span className={refData.config.enabled ? 'text-emerald-400' : 'text-slate-400'}>
                      {refData.config.enabled ? 'AKTIF' : 'NONAKTIF'}
                    </span>
                  </h3>
                  <p className="text-xs text-slate-400 mt-0.5">
                    Khusus pengguna Telegram (link statis <span className="font-mono text-slate-300">ref_&lt;ID_Telegram&gt;</span>). Komisi dihitung aman dari margin bersih setelah transaksi teman SUKSES — aturan margin tidak ditampilkan ke pelanggan.
                  </p>
                </div>
              </div>
              {canWriteSettings && (
                <button
                  type="button"
                  disabled={referralBusy}
                  onClick={() => void handleSaveReferralConfig({ enabled: !refData.config.enabled })}
                  className={`inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-semibold text-white rounded-lg disabled:opacity-50 cursor-pointer whitespace-nowrap ${
                    refData.config.enabled ? 'bg-amber-600 hover:bg-amber-500' : 'bg-emerald-600 hover:bg-emerald-500'
                  }`}
                >
                  <Power className="w-3.5 h-3.5" />
                  {refData.config.enabled ? 'Matikan Referral' : 'Aktifkan Referral'}
                </button>
              )}
            </div>

            <div className="p-5 space-y-4 text-xs">
              <div className="grid grid-cols-2 md:grid-cols-4 gap-3">
                <div className="p-3 bg-[#0f1727] border border-[#1f2b42] rounded-lg">
                  <p className="text-slate-400">Pengundang Aktif</p>
                  <p className="font-mono font-semibold text-slate-100 mt-1 tabular-nums">{refData.stats.totalReferrers}</p>
                </div>
                <div className="p-3 bg-[#0f1727] border border-[#1f2b42] rounded-lg">
                  <p className="text-slate-400">Teman Terundang</p>
                  <p className="font-mono font-semibold text-slate-100 mt-1 tabular-nums">{refData.stats.totalReferredCustomers}</p>
                </div>
                <div className="p-3 bg-[#0f1727] border border-[#1f2b42] rounded-lg">
                  <p className="text-slate-400">Transaksi Berkomisi</p>
                  <p className="font-mono font-semibold text-slate-100 mt-1 tabular-nums">{refData.stats.totalCommissionTransactions}x</p>
                </div>
                <div className="p-3 bg-[#0f1727] border border-[#1f2b42] rounded-lg">
                  <p className="text-slate-400">Total Komisi Dibayar</p>
                  <p className="font-mono font-semibold text-[#60a5fa] mt-1 tabular-nums">
                    Rp{refData.stats.totalCommissionPaid.toLocaleString('id-ID')}
                  </p>
                </div>
              </div>

              <div className="grid grid-cols-1 md:grid-cols-3 gap-3 bg-[#0f1727] border border-[#1f2b42] rounded-lg p-4">
                <div>
                  <label htmlFor="ref-mode" className="block text-slate-400 mb-1">Mode Komisi</label>
                  <select
                    id="ref-mode"
                    disabled={!canWriteSettings || referralBusy}
                    value={referralDraft.commissionMode}
                    onChange={(e) =>
                      setReferralDraft({
                        ...referralDraft,
                        commissionMode: e.target.value === 'FIXED' ? 'FIXED' : 'PERCENT_MARGIN',
                      })
                    }
                    className="w-full px-3 py-2 text-xs bg-[#0d1422] border border-[#28354e] text-slate-100 rounded-lg disabled:opacity-60"
                  >
                    <option value="PERCENT_MARGIN">Persentase Margin Bersih (%)</option>
                    <option value="FIXED">Nominal Tetap per Transaksi (Rp)</option>
                  </select>
                </div>
                {referralDraft.commissionMode === 'PERCENT_MARGIN' ? (
                  <div>
                    <label htmlFor="ref-percent" className="block text-slate-400 mb-1">Persentase Margin (1–90%)</label>
                    <input
                      id="ref-percent"
                      type="text"
                      inputMode="numeric"
                      disabled={!canWriteSettings || referralBusy}
                      value={referralDraft.commissionPercent}
                      onChange={(e) =>
                        setReferralDraft({ ...referralDraft, commissionPercent: sanitizeNumericDraft(e.target.value) })
                      }
                      placeholder="10"
                      className="w-full px-3 py-2 text-xs bg-[#0d1422] border border-[#28354e] text-slate-100 rounded-lg font-mono disabled:opacity-60"
                    />
                  </div>
                ) : (
                  <div>
                    <label htmlFor="ref-fixed" className="block text-slate-400 mb-1">Nominal Komisi Tetap (Rp)</label>
                    <input
                      id="ref-fixed"
                      type="text"
                      inputMode="numeric"
                      disabled={!canWriteSettings || referralBusy}
                      value={referralDraft.commissionFixed}
                      onChange={(e) =>
                        setReferralDraft({ ...referralDraft, commissionFixed: sanitizeNumericDraft(e.target.value) })
                      }
                      placeholder="500"
                      className="w-full px-3 py-2 text-xs bg-[#0d1422] border border-[#28354e] text-slate-100 rounded-lg font-mono disabled:opacity-60"
                    />
                  </div>
                )}
                <div>
                  <label htmlFor="ref-min-margin" className="block text-slate-400 mb-1">Margin Minimum Transaksi (Rp)</label>
                  <input
                    id="ref-min-margin"
                    type="text"
                    inputMode="numeric"
                    disabled={!canWriteSettings || referralBusy}
                    value={referralDraft.minMargin}
                    onChange={(e) =>
                      setReferralDraft({ ...referralDraft, minMargin: sanitizeNumericDraft(e.target.value) })
                    }
                    placeholder="0"
                    className="w-full px-3 py-2 text-xs bg-[#0d1422] border border-[#28354e] text-slate-100 rounded-lg font-mono disabled:opacity-60"
                  />
                </div>
                <div>
                  <label htmlFor="ref-max-comm" className="block text-slate-400 mb-1">Maks. Komisi/Transaksi (0 = tanpa batas)</label>
                  <input
                    id="ref-max-comm"
                    type="text"
                    inputMode="numeric"
                    disabled={!canWriteSettings || referralBusy}
                    value={referralDraft.maxCommissionPerTx}
                    onChange={(e) =>
                      setReferralDraft({ ...referralDraft, maxCommissionPerTx: sanitizeNumericDraft(e.target.value) })
                    }
                    placeholder="0"
                    className="w-full px-3 py-2 text-xs bg-[#0d1422] border border-[#28354e] text-slate-100 rounded-lg font-mono disabled:opacity-60"
                  />
                </div>
                <div>
                  <label htmlFor="ref-max-tx" className="block text-slate-400 mb-1">Maks. Trx Berkomisi/Teman (0 = tanpa batas)</label>
                  <input
                    id="ref-max-tx"
                    type="text"
                    inputMode="numeric"
                    disabled={!canWriteSettings || referralBusy}
                    value={referralDraft.maxRewardedTxPerInvitee}
                    onChange={(e) =>
                      setReferralDraft({ ...referralDraft, maxRewardedTxPerInvitee: sanitizeNumericDraft(e.target.value) })
                    }
                    placeholder="0"
                    className="w-full px-3 py-2 text-xs bg-[#0d1422] border border-[#28354e] text-slate-100 rounded-lg font-mono disabled:opacity-60"
                  />
                </div>
                <div>
                  <label htmlFor="ref-window" className="block text-slate-400 mb-1">Batas Waktu Klaim Kode (Jam, 0 = bebas)</label>
                  <input
                    id="ref-window"
                    type="text"
                    inputMode="numeric"
                    disabled={!canWriteSettings || referralBusy}
                    value={referralDraft.claimWindowHours}
                    onChange={(e) =>
                      setReferralDraft({ ...referralDraft, claimWindowHours: sanitizeNumericDraft(e.target.value) })
                    }
                    placeholder="0"
                    className="w-full px-3 py-2 text-xs bg-[#0d1422] border border-[#28354e] text-slate-100 rounded-lg font-mono disabled:opacity-60"
                  />
                </div>
              </div>

              {canWriteSettings && (
                <div className="flex justify-end">
                  <button
                    type="button"
                    disabled={referralBusy}
                    onClick={() => void handleSaveReferralConfig()}
                    className="px-4 py-2 text-xs font-semibold text-white bg-[#1668ff] rounded-lg hover:bg-[#2574ff] disabled:opacity-50 cursor-pointer whitespace-nowrap"
                  >
                    {referralBusy ? 'Menyimpan...' : 'Simpan Aturan Referral'}
                  </button>
                </div>
              )}

              {refData.recentCommissions.length > 0 && (
                <div className="overflow-x-auto border border-[#1f2b42] rounded-lg">
                  <table className="w-full text-left border-collapse">
                    <thead>
                      <tr className="border-b border-[#1f2b42] bg-[#0f1727] text-xs font-semibold text-slate-400">
                        <th className="py-2 px-3">Transaksi</th>
                        <th className="py-2 px-3">Pengundang</th>
                        <th className="py-2 px-3">Teman</th>
                        <th className="py-2 px-3 text-right">Margin</th>
                        <th className="py-2 px-3 text-right">Komisi</th>
                        <th className="py-2 px-3">Waktu</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-[#1e293d]">
                      {refData.recentCommissions.slice(0, 8).map((rc) => (
                        <tr key={rc.commission_id} className="hover:bg-[#19243b]">
                          <td className="py-2 px-3 font-mono text-[#60a5fa]">{rc.transaction_id}</td>
                          <td className="py-2 px-3 text-slate-200">{rc.referrer_display_id}</td>
                          <td className="py-2 px-3 text-slate-300">{rc.referred_display_id}</td>
                          <td className="py-2 px-3 text-right font-mono tabular-nums text-slate-300">
                            Rp{rc.margin_snapshot.toLocaleString('id-ID')}
                          </td>
                          <td className="py-2 px-3 text-right font-mono tabular-nums text-emerald-400">
                            +Rp{rc.commission_amount.toLocaleString('id-ID')}
                          </td>
                          <td className="py-2 px-3 font-mono tabular-nums text-slate-400">
                            {new Date(rc.created_at).toLocaleString('id-ID')}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
            </div>
          </div>
        );
      })()}

      {/* Program Loyalitas */}
      {data.loyalty && loyaltyDraft && (() => {
        const loyData = data.loyalty as LoyaltyAdminOverview;
        const tiers: LoyaltyTier[] = ['Member', 'Silver', 'Gold', 'Platinum'];
        return (
          <div className="bg-[#131c2e] border border-[#1f2b42] rounded-lg overflow-hidden">
            <div className="px-5 py-4 border-b border-[#1f2b42] flex flex-wrap items-center justify-between gap-3">
              <div className="flex items-start gap-3">
                <Award className={`w-5 h-5 mt-0.5 shrink-0 ${loyData.config.enabled ? 'text-blue-400' : 'text-slate-500'}`} />
                <div>
                  <h3 className="text-sm font-semibold text-slate-100">
                    Program Loyalitas & Tier —{' '}
                    <span className={loyData.config.enabled ? 'text-emerald-400' : 'text-slate-400'}>
                      {loyData.config.enabled ? 'AKTIF' : 'NONAKTIF'}
                    </span>
                  </h3>
                  <p className="text-xs text-slate-400 mt-0.5">
                    Reset target pertahankan tiap tanggal 1 awal bulan (dan saat naik tier). Sisa koin reset otomatis tiap 1 Januari.
                  </p>
                </div>
              </div>
              {canWriteSettings && (
                <button
                  type="button"
                  disabled={loyaltyBusy}
                  onClick={() => void handleSaveLoyaltyConfig({ enabled: !loyData.config.enabled })}
                  className={`inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-semibold text-white rounded-lg disabled:opacity-50 cursor-pointer whitespace-nowrap ${
                    loyData.config.enabled ? 'bg-amber-600 hover:bg-amber-500' : 'bg-emerald-600 hover:bg-emerald-500'
                  }`}
                >
                  <Power className="w-3.5 h-3.5" />
                  {loyData.config.enabled ? 'Matikan Loyalitas' : 'Aktifkan Loyalitas'}
                </button>
              )}
            </div>

            <div className="p-5 space-y-4 text-xs">
              <div className="grid grid-cols-2 md:grid-cols-4 gap-3">
                <div className="p-3 bg-[#0f1727] border border-[#1f2b42] rounded-lg">
                  <p className="text-slate-400">Koin Aktif Beredar</p>
                  <p className="font-mono font-semibold text-slate-100 mt-1 tabular-nums">
                    {loyData.stats.totalActivePoints.toLocaleString('id-ID')} poin
                  </p>
                </div>
                <div className="p-3 bg-[#0f1727] border border-[#1f2b42] rounded-lg">
                  <p className="text-slate-400">Total Diperoleh</p>
                  <p className="font-mono font-semibold text-emerald-400 mt-1 tabular-nums">
                    {loyData.stats.totalEarnedPoints.toLocaleString('id-ID')} poin
                  </p>
                </div>
                <div className="p-3 bg-[#0f1727] border border-[#1f2b42] rounded-lg">
                  <p className="text-slate-400">Total Ditukar</p>
                  <p className="font-mono font-semibold text-[#60a5fa] mt-1 tabular-nums">
                    {loyData.stats.totalRedeemedPoints.toLocaleString('id-ID')} poin
                  </p>
                </div>
                <div className="p-3 bg-[#0f1727] border border-[#1f2b42] rounded-lg">
                  <p className="text-slate-400">Distribusi Tier</p>
                  <p className="font-mono text-[11px] text-slate-200 mt-1 tabular-nums">
                    M:{loyData.stats.tierCounts.Member} · S:{loyData.stats.tierCounts.Silver} · G:{loyData.stats.tierCounts.Gold} · P:{loyData.stats.tierCounts.Platinum}
                  </p>
                </div>
              </div>

              <div className="grid grid-cols-1 md:grid-cols-3 gap-3 bg-[#0f1727] border border-[#1f2b42] rounded-lg p-4">
                <div>
                  <label htmlFor="loy-val" className="block text-slate-400 mb-1">Nilai 1 Poin (Rp)</label>
                  <input
                    id="loy-val"
                    type="text"
                    inputMode="numeric"
                    disabled={!canWriteSettings || loyaltyBusy}
                    value={loyaltyDraft.pointValueRupiah}
                    onChange={(e) =>
                      setLoyaltyDraft({ ...loyaltyDraft, pointValueRupiah: sanitizeNumericDraft(e.target.value) })
                    }
                    placeholder="1"
                    className="w-full px-3 py-2 text-xs bg-[#0d1422] border border-[#28354e] text-slate-100 rounded-lg font-mono disabled:opacity-60"
                  />
                </div>
                <div>
                  <label htmlFor="loy-min" className="block text-slate-400 mb-1">Minimal Tukar Poin (0 = bebas)</label>
                  <input
                    id="loy-min"
                    type="text"
                    inputMode="numeric"
                    disabled={!canWriteSettings || loyaltyBusy}
                    value={loyaltyDraft.minRedeemPoints}
                    onChange={(e) =>
                      setLoyaltyDraft({ ...loyaltyDraft, minRedeemPoints: sanitizeNumericDraft(e.target.value) })
                    }
                    placeholder="0"
                    className="w-full px-3 py-2 text-xs bg-[#0d1422] border border-[#28354e] text-slate-100 rounded-lg font-mono disabled:opacity-60"
                  />
                </div>
                <div>
                  <label htmlFor="loy-cap" className="block text-slate-400 mb-1">Batas Potongan dari Margin (%)</label>
                  <input
                    id="loy-cap"
                    type="text"
                    inputMode="numeric"
                    disabled={!canWriteSettings || loyaltyBusy}
                    value={loyaltyDraft.maxRedeemMarginPercent}
                    onChange={(e) =>
                      setLoyaltyDraft({
                        ...loyaltyDraft,
                        maxRedeemMarginPercent: sanitizeNumericDraft(e.target.value),
                      })
                    }
                    placeholder="0"
                    className="w-full px-3 py-2 text-xs bg-[#0d1422] border border-[#28354e] text-slate-100 rounded-lg font-mono disabled:opacity-60"
                  />
                </div>
              </div>

              <div className="overflow-x-auto border border-[#1f2b42] rounded-lg">
                <table className="w-full text-left border-collapse">
                  <thead>
                    <tr className="border-b border-[#1f2b42] bg-[#0f1727] text-xs font-semibold text-slate-400">
                      <th className="py-2 px-3">Tier</th>
                      <th className="py-2 px-3">Pertahankan / Bulan (Rp)</th>
                      <th className="py-2 px-3">Naik 3 Bulan (Rp)</th>
                      <th className="py-2 px-3">Poin / Rp1.000</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-[#1e293d]">
                    {tiers.map((tier) => {
                      const rule = loyaltyDraft.tiers[tier];
                      return (
                        <tr key={tier} className="hover:bg-[#19243b]">
                          <td className="py-2 px-3 font-semibold text-slate-100">{tier}</td>
                          <td className="py-2 px-3">
                            <input
                              type="text"
                              inputMode="numeric"
                              disabled={!canWriteSettings || loyaltyBusy || tier === 'Member'}
                              value={rule.maintainAmount}
                              onChange={(e) =>
                                setLoyaltyDraft({
                                  ...loyaltyDraft,
                                  tiers: {
                                    ...loyaltyDraft.tiers,
                                    [tier]: { ...rule, maintainAmount: sanitizeNumericDraft(e.target.value) },
                                  },
                                })
                              }
                              placeholder="0"
                              className="w-36 px-2.5 py-1.5 text-xs bg-[#0d1422] border border-[#28354e] text-slate-100 rounded font-mono disabled:opacity-50"
                            />
                          </td>
                          <td className="py-2 px-3">
                            <input
                              type="text"
                              inputMode="numeric"
                              disabled={!canWriteSettings || loyaltyBusy || tier === 'Member'}
                              value={rule.upgradeAmount}
                              onChange={(e) =>
                                setLoyaltyDraft({
                                  ...loyaltyDraft,
                                  tiers: {
                                    ...loyaltyDraft.tiers,
                                    [tier]: { ...rule, upgradeAmount: sanitizeNumericDraft(e.target.value) },
                                  },
                                })
                              }
                              placeholder="0"
                              className="w-36 px-2.5 py-1.5 text-xs bg-[#0d1422] border border-[#28354e] text-slate-100 rounded font-mono disabled:opacity-50"
                            />
                          </td>
                          <td className="py-2 px-3">
                            <input
                              type="text"
                              inputMode="numeric"
                              disabled={!canWriteSettings || loyaltyBusy}
                              value={rule.earnPer1000}
                              onChange={(e) =>
                                setLoyaltyDraft({
                                  ...loyaltyDraft,
                                  tiers: {
                                    ...loyaltyDraft.tiers,
                                    [tier]: { ...rule, earnPer1000: sanitizeNumericDraft(e.target.value) },
                                  },
                                })
                              }
                              placeholder="0"
                              className="w-24 px-2.5 py-1.5 text-xs bg-[#0d1422] border border-[#28354e] text-slate-100 rounded font-mono disabled:opacity-50"
                            />
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>

              {canWriteSettings && (
                <div className="flex justify-end">
                  <button
                    type="button"
                    disabled={loyaltyBusy}
                    onClick={() => void handleSaveLoyaltyConfig()}
                    className="px-4 py-2 text-xs font-semibold text-white bg-[#1668ff] rounded-lg hover:bg-[#2574ff] disabled:opacity-50 cursor-pointer whitespace-nowrap"
                  >
                    {loyaltyBusy ? 'Menyimpan...' : 'Simpan Aturan Loyalitas'}
                  </button>
                </div>
              )}
            </div>
          </div>
        );
      })()}

      {/* Safe Config Summary */}
      <div className="bg-[#131c2e] border border-[#1f2b42] rounded-lg overflow-hidden">
        <div className="px-5 py-3.5 border-b border-[#1f2b42]">
          <h3 className="text-sm font-semibold text-slate-100">Konfigurasi Runtime Aman (Tanpa Secret)</h3>
        </div>
        <div className="grid grid-cols-1 md:grid-cols-2 divide-y md:divide-y-0 md:divide-x divide-[#1f2b42] text-xs">
          <div className="p-5 space-y-2.5 min-w-0">
            <p className="font-semibold text-slate-100">Parameter Transaksi & Scheduler</p>
            <div className="flex justify-between gap-2"><span className="text-slate-400">Masa Berlaku Invoice QRIS</span><span className="font-mono text-slate-200 text-right shrink-0">{cfg.transaction.invoiceExpiryMinutes} menit</span></div>
            <div className="flex justify-between gap-2"><span className="text-slate-400">Cooldown Gagal/Expired</span><span className="font-mono text-slate-200 text-right shrink-0">{cfg.transaction.cooldownSeconds} detik</span></div>
            <div className="flex justify-between gap-2"><span className="text-slate-400">Polling Pembayaran</span><span className="font-mono text-slate-200 text-right shrink-0">setiap {cfg.scheduler.paymentPollIntervalSeconds} detik</span></div>
            <div className="flex justify-between gap-2"><span className="text-slate-400">Polling Supplier</span><span className="font-mono text-slate-200 text-right shrink-0">setiap {cfg.scheduler.supplierPollIntervalSeconds} detik</span></div>
            <div className="flex justify-between gap-2"><span className="text-slate-400">Auto Refresh Produk</span><span className="font-mono text-slate-200 text-right shrink-0">{data.productAutoRefresh?.summary || cfg.digiflazz.priceSyncCron}</span></div>
          </div>
          <div className="p-5 space-y-2.5 min-w-0">
            <p className="font-semibold text-slate-100">Kesiapan Integrasi Eksternal</p>
            <div>
              <span className="text-slate-400">MyZZStore Gateway ({cfg.readiness.myzzstore.baseUrl}):</span>
              <p className="font-mono mt-0.5 text-slate-200 break-words">
                {cfg.readiness.myzzstore.configured && cfg.readiness.myzzstore.apiSpecConfigured
                  ? 'SIAP PRODUKSI'
                  : `Menunggu .env / spesifikasi endpoint: ${cfg.readiness.myzzstore.missingFields.join(', ')}`}
              </p>
            </div>
            <div>
              <span className="text-slate-400">Digiflazz ({cfg.readiness.digiflazz.baseUrl}):</span>
              <p className="font-mono mt-0.5 text-slate-200 break-words">
                {cfg.readiness.digiflazz.configured
                  ? 'SIAP PRODUKSI'
                  : `Menunggu .env: ${cfg.readiness.digiflazz.missingFields.join(', ')}`}
              </p>
            </div>
            <div>
              <span className="text-slate-400">Webhook Digiflazz (Real-Time Update):</span>
              <p className="font-mono mt-0.5 text-[#60a5fa] break-all">
                {cfg.digiflazz?.webhookUrl || `${window.location.origin}/api/webhooks/digiflazz`}
              </p>
              <p className={`text-[11px] font-mono mt-0.5 ${cfg.digiflazz?.webhookConfigured ? 'text-emerald-400' : 'text-amber-400'}`}>
                {cfg.digiflazz?.webhookConfigured
                  ? 'DIGIFLAZZ_WEBHOOK_SECRET: TERPASANG (X-Hub-Signature aktif)'
                  : 'DIGIFLAZZ_WEBHOOK_SECRET belum diisi di .env (wajib disamakan dengan Secret Key di Digiflazz)'}
              </p>
            </div>
            <div className="flex justify-between gap-2"><span className="text-slate-400">Auto Backup Cron</span><span className="font-mono text-slate-200 text-right">{cfg.backup.cron} ({cfg.backup.retentionDays} hari)</span></div>
          </div>
        </div>
      </div>

      {/* Digiflazz Safe Diagnostic */}
      {data.digiflazzDiagnostic && (
        <div className="bg-[#131c2e] border border-[#1f2b42] rounded-lg overflow-hidden">
          <div className="px-5 py-4 border-b border-[#1f2b42] flex flex-wrap items-center justify-between gap-3">
            <div>
              <h3 className="text-sm font-semibold text-slate-100">Diagnostik Aman Digiflazz (Tanpa Secret)</h3>
              <p className="text-xs text-slate-400">
                Memeriksa nilai yang benar-benar terbaca oleh server dari <code className="font-mono text-[#60a5fa]">.env</code> / environment container serta IP keluar server.
              </p>
            </div>
            <button
              type="button"
              disabled={diagBusy}
              onClick={() => void handleRunDigiflazzDiagnostic()}
              className="inline-flex items-center gap-1.5 px-4 py-2 text-xs font-semibold text-white bg-[#1668ff] rounded-lg hover:bg-[#2574ff] disabled:opacity-50 cursor-pointer whitespace-nowrap"
            >
              <Activity className="w-3.5 h-3.5" />
              {diagBusy ? 'Menguji...' : 'Uji Koneksi & Cek IP Keluar'}
            </button>
          </div>

          <div className="p-5 space-y-4 text-xs">
            <div className="grid grid-cols-1 md:grid-cols-4 gap-3">
              <div className="p-3 bg-[#0f1727] border border-[#1f2b42] rounded-lg">
                <p className="text-slate-400">Username API Terbaca</p>
                <p className="font-mono font-semibold text-slate-100 mt-1">
                  {data.digiflazzDiagnostic.usernameMasked}{' '}
                  <span className="text-slate-400 font-normal">({data.digiflazzDiagnostic.usernameLength} char)</span>
                </p>
              </div>
              <div className="p-3 bg-[#0f1727] border border-[#1f2b42] rounded-lg">
                <p className="text-slate-400">Mode & Panjang API Key</p>
                <p
                  className={`font-mono font-semibold mt-1 ${
                    data.digiflazzDiagnostic.apiKeyMode === 'PRODUCTION'
                      ? 'text-emerald-400'
                      : data.digiflazzDiagnostic.apiKeyMode === 'DEVELOPMENT'
                        ? 'text-amber-400'
                        : 'text-red-400'
                  }`}
                >
                  {data.digiflazzDiagnostic.apiKeyMode}{' '}
                  <span className="text-slate-400 font-normal">({data.digiflazzDiagnostic.apiKeyLength} char)</span>
                </p>
              </div>
              <div className="p-3 bg-[#0f1727] border border-[#1f2b42] rounded-lg">
                <p className="text-slate-400">Sumber Konfigurasi</p>
                <p className="font-mono font-semibold text-slate-100 mt-1">
                  {data.digiflazzDiagnostic.envFileExists ? '.env ditemukan' : '.env tidak ada'}
                  {data.digiflazzDiagnostic.overriddenByContainerEnv ? ' (Tertimpa Env Panel!)' : ''}
                </p>
              </div>
              <div className="p-3 bg-[#0f1727] border border-[#1f2b42] rounded-lg">
                <p className="text-slate-400">IP Publik Keluar Server</p>
                <p className="font-mono font-semibold text-[#60a5fa] mt-1">
                  {diagProbe ? diagProbe.outboundIp || 'Gagal deteksi IP' : 'Klik Uji Koneksi'}
                </p>
              </div>
            </div>

            {data.digiflazzDiagnostic.warnings.length > 0 && (
              <div className="p-3.5 bg-amber-950/40 border border-amber-800/60 rounded-lg space-y-1.5">
                <p className="font-semibold text-amber-300">Peringatan Terdeteksi:</p>
                <ul className="list-disc pl-5 space-y-1 text-amber-200">
                  {data.digiflazzDiagnostic.warnings.map((w: string, idx: number) => (
                    <li key={idx}>{w}</li>
                  ))}
                </ul>
              </div>
            )}

            {diagProbe && (
              <div
                className={`p-3.5 rounded-lg border ${
                  diagProbe.balanceCheck.ok
                    ? 'bg-emerald-950/40 border-emerald-800/60 text-emerald-200'
                    : 'bg-red-950/40 border-red-800/60 text-red-200'
                }`}
              >
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span className="font-semibold">
                    Hasil Uji Endpoint /cek-saldo:{' '}
                    {diagProbe.balanceCheck.ok
                      ? `BERHASIL (Saldo: Rp ${Number(diagProbe.balanceCheck.balance || 0).toLocaleString('id-ID')})`
                      : `GAGAL — ${diagProbe.balanceCheck.errorMessage || 'Tidak diketahui'}`}
                  </span>
                  <span className="font-mono text-[11px] opacity-80">
                    {new Date(diagProbe.checkedAt).toLocaleString('id-ID')}
                  </span>
                </div>
                {!diagProbe.balanceCheck.ok && diagProbe.balanceCheck.errorMessage?.includes('RC 41') && (
                  <p className="mt-2 text-xs text-red-200/90">
                    Tip RC 41: Cocokkan apakah IP keluar <code className="font-mono">{diagProbe.outboundIp || 'server'}</code> terdaftar di kolom <strong>IP Production</strong> atau <strong>IP Development</strong> pada Digiflazz. Jika terdaftar di IP Production, API Key wajib menggunakan <strong>Production Key</strong> (bukan <code className="font-mono">dev-...</code>), dan pastikan tidak terpotong karakter <code className="font-mono">#</code> tanpa kutip di <code className="font-mono">.env</code>.
                  </p>
                )}
                {!diagProbe.balanceCheck.ok && diagProbe.balanceCheck.errorMessage?.includes('RC 45') && (
                  <p className="mt-2 text-xs text-red-200/90">
                    Tip RC 45: Daftarkan IP keluar <code className="font-mono">{diagProbe.outboundIp || 'server'}</code> pada whitelist IP di dashboard Digiflazz (Atur Koneksi → API).
                  </p>
                )}
              </div>
            )}
          </div>
        </div>
      )}

      {/* Outbound IP Monitor Control & History */}
      {data.outboundIpMonitor && (() => {
        const ipMon = data.outboundIpMonitor as OutboundIpMonitorSummary;
        const targetLabel =
          ipMon.target.mode === 'GROUP'
            ? `${ipMon.target.platform === 'TELEGRAM' ? 'Telegram' : 'WhatsApp'} ${ipMon.target.recipientId}`
            : `DM Admin (${ipMon.target.recipientCount} akun — belum ada grup diset)`;
        return (
          <div className="bg-[#131c2e] border border-[#1f2b42] rounded-lg overflow-hidden">
            <div className="px-5 py-4 border-b border-[#1f2b42] flex flex-wrap items-center justify-between gap-3">
              <div className="flex items-start gap-3">
                <Globe className={`w-5 h-5 mt-0.5 shrink-0 ${ipMon.enabled ? 'text-emerald-400' : 'text-slate-500'}`} />
                <div>
                  <div className="flex flex-wrap items-center gap-2">
                    <h3 className="text-sm font-semibold text-slate-100">Monitor IP Keluar Server</h3>
                    <span
                      className={`px-2 py-0.5 text-[11px] font-semibold rounded border ${
                        ipMon.enabled
                          ? 'bg-emerald-950/60 border-emerald-700/60 text-emerald-300'
                          : 'bg-slate-800/80 border-slate-700 text-slate-300'
                      }`}
                    >
                      {ipMon.enabled ? `AKTIF · tiap ${ipMon.intervalSeconds} dtk` : 'NONAKTIF'}
                    </span>
                  </div>
                  <p className="text-xs text-slate-400 mt-0.5">
                    Memantau perubahan IP publik server & penolakan Digiflazz RC 45, lalu mengirim log ke:{' '}
                    <span className="font-mono text-slate-200">{targetLabel}</span>
                  </p>
                </div>
              </div>

              <div className="flex flex-wrap items-center gap-2">
                <button
                  type="button"
                  disabled={ipMonitorBusy}
                  onClick={() => void handleCheckOutboundIpNow()}
                  className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-semibold text-[#60a5fa] bg-[#142b59] border border-[#254e9c] rounded-lg hover:bg-[#19356e] disabled:opacity-50 cursor-pointer whitespace-nowrap"
                >
                  <RefreshCw className={`w-3.5 h-3.5 ${ipMonitorBusy ? 'animate-spin' : ''}`} />
                  Cek IP Sekarang
                </button>
                {canManageIpMonitor && (
                  <>
                    <button
                      type="button"
                      disabled={ipMonitorBusy}
                      onClick={() => void handleToggleOutboundIpMonitor()}
                      className={`inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-semibold text-white rounded-lg disabled:opacity-50 cursor-pointer whitespace-nowrap ${
                        ipMon.enabled
                          ? 'bg-amber-600 hover:bg-amber-500'
                          : 'bg-emerald-600 hover:bg-emerald-500'
                      }`}
                    >
                      <Power className="w-3.5 h-3.5" />
                      {ipMon.enabled ? 'Matikan Cek IP' : 'Hidupkan Cek IP'}
                    </button>
                    <button
                      type="button"
                      disabled={ipMonitorBusy}
                      onClick={() => setConfirmResetIpMonitor((v) => !v)}
                      className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-semibold text-red-400 border border-red-900/60 rounded-lg hover:bg-red-950/50 disabled:opacity-50 cursor-pointer whitespace-nowrap"
                    >
                      <RotateCcw className="w-3.5 h-3.5" />
                      Reset IP
                    </button>
                  </>
                )}
              </div>
            </div>

            {confirmResetIpMonitor && canManageIpMonitor && (
              <div className="px-5 py-4 bg-red-950/50 border-b border-red-800/60 flex flex-wrap items-center justify-between gap-3">
                <div className="space-y-1.5">
                  <p className="text-xs text-red-200">
                    <strong>Konfirmasi Reset Monitor IP:</strong> Menghapus IP aktif tercatat, IP sebelumnya, counter pergantian, dan seluruh riwayat IP yang sudah terkumpul.
                  </p>
                  {ipMon.target.hasOverride && (
                    <label className="inline-flex items-center gap-2 text-xs text-red-200/90 cursor-pointer">
                      <input
                        type="checkbox"
                        checked={resetIpTargetGroup}
                        onChange={(e) => setResetIpTargetGroup(e.target.checked)}
                        className="rounded border-red-700 bg-[#0d1422]"
                      />
                      Sekalian reset grup log khusus (`/cekip pakaisini`) agar kembali mengikuti .env
                    </label>
                  )}
                </div>
                <div className="flex items-center gap-2 shrink-0">
                  <button
                    type="button"
                    disabled={ipMonitorBusy}
                    onClick={() => void handleResetOutboundIpMonitor()}
                    className="px-3.5 py-1.5 text-xs font-semibold text-white bg-red-600 rounded-lg hover:bg-red-500 disabled:opacity-50 cursor-pointer whitespace-nowrap"
                  >
                    Ya, Reset Riwayat IP
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      setConfirmResetIpMonitor(false);
                      setResetIpTargetGroup(false);
                    }}
                    className="px-3 py-1.5 text-xs font-medium text-slate-200 bg-[#192233] border border-[#2a3852] rounded-lg hover:bg-[#232e42] cursor-pointer whitespace-nowrap"
                  >
                    Batal
                  </button>
                </div>
              </div>
            )}

            <div className="p-5 space-y-4 text-xs">
              <div className="grid grid-cols-1 md:grid-cols-4 gap-3">
                <div className="p-3 bg-[#0f1727] border border-[#1f2b42] rounded-lg">
                  <p className="text-slate-400">IP Aktif Tercatat</p>
                  <div className="mt-1 flex items-center justify-between gap-2">
                    <span className="font-mono font-semibold text-[#60a5fa] truncate">
                      {ipMon.state.currentIp || 'Belum ada'}
                    </span>
                    <CopyButton value={ipMon.state.currentIp} label="IP Aktif" />
                  </div>
                </div>
                <div className="p-3 bg-[#0f1727] border border-[#1f2b42] rounded-lg">
                  <p className="text-slate-400">IP Sebelumnya</p>
                  <div className="mt-1 flex items-center justify-between gap-2">
                    <span className="font-mono font-semibold text-slate-200 truncate">
                      {ipMon.state.previousIp || '-'}
                    </span>
                    <CopyButton value={ipMon.state.previousIp} label="IP Sebelumnya" />
                  </div>
                </div>
                <div className="p-3 bg-[#0f1727] border border-[#1f2b42] rounded-lg">
                  <p className="text-slate-400">Total Pergantian</p>
                  <p className="font-mono font-semibold text-slate-100 mt-1 tabular-nums">
                    {ipMon.state.changeCount}x ({ipMon.state.knownIps.length} IP unik)
                  </p>
                </div>
                <div className="p-3 bg-[#0f1727] border border-[#1f2b42] rounded-lg">
                  <p className="text-slate-400">Cek Terakhir</p>
                  <p className="font-mono text-slate-200 mt-1 tabular-nums">
                    {ipMon.state.lastCheckedAt ? new Date(ipMon.state.lastCheckedAt).toLocaleString('id-ID') : '-'}
                  </p>
                </div>
              </div>

              {ipMon.state.knownIps.length > 0 ? (
                <div className="overflow-x-auto border border-[#1f2b42] rounded-lg">
                  <table className="w-full text-left border-collapse">
                    <thead>
                      <tr className="border-b border-[#1f2b42] bg-[#0f1727] text-xs font-semibold text-slate-400">
                        <th className="py-2 px-3">Alamat IP</th>
                        <th className="py-2 px-3">Kemunculan</th>
                        <th className="py-2 px-3">Pertama Tercatat</th>
                        <th className="py-2 px-3">Terakhir Terlihat</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-[#1e293d]">
                      {ipMon.state.knownIps.map((entry) => (
                        <tr key={entry.ip} className="hover:bg-[#19243b]">
                          <td className="py-2 px-3 font-mono text-slate-100">
                            <div className="inline-flex items-center gap-1.5">
                              <span>{entry.ip}</span>
                              <CopyButton value={entry.ip} label={entry.ip} />
                              {entry.ip === ipMon.state.currentIp && (
                                <span className="px-1.5 py-0.5 text-[10px] font-semibold bg-emerald-950/70 border border-emerald-700/60 text-emerald-300 rounded">
                                  AKTIF
                                </span>
                              )}
                            </div>
                          </td>
                          <td className="py-2 px-3 font-mono tabular-nums text-slate-300">{entry.hitCount}x</td>
                          <td className="py-2 px-3 font-mono tabular-nums text-slate-400">
                            {new Date(entry.firstSeenAt).toLocaleString('id-ID')}
                          </td>
                          <td className="py-2 px-3 font-mono tabular-nums text-slate-400">
                            {new Date(entry.lastSeenAt).toLocaleString('id-ID')}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              ) : (
                <p className="text-slate-400">
                  Belum ada riwayat IP keluar tersimpan. Klik <strong>Cek IP Sekarang</strong> atau tunggu siklus monitor otomatis.
                </p>
              )}
            </div>
          </div>
        );
      })()}

      {/* Backup Management */}
      <div className="bg-[#131c2e] border border-[#1f2b42] rounded-lg overflow-hidden">
        <div className="px-5 py-4 border-b border-[#1f2b42] flex flex-wrap items-center justify-between gap-3">
          <div>
            <h3 className="text-sm font-semibold text-slate-100">Backup Database SQLite</h3>
            <p className="text-xs text-slate-400">
              Menggunakan SQLite Online Backup API. Setelah backup lokal selesai, file <span className="font-mono text-slate-300">.sqlite</span> langsung (tanpa enkripsi) otomatis dikirim ke grup/topik privat Telegram jika dikonfigurasi.
            </p>
            <div className="mt-2 flex flex-wrap items-center gap-x-4 gap-y-1 text-[11px] font-mono">
              <span className={cfg.backup?.telegramReady ? 'text-emerald-400' : 'text-slate-400'}>
                Telegram Backup: {cfg.backup?.telegramReady ? 'AKTIF (TELEGRAM_BACKUP_CHAT_ID)' : 'Belum diset'}
              </span>
              <span className="text-slate-400">Format Telegram: .sqlite (tanpa enkripsi)</span>
            </div>
          </div>
          {permissions.includes('backups:manage') && (
            <button
              disabled={busy}
              onClick={() => void handleManualBackup()}
              className="inline-flex items-center gap-1.5 px-4 py-2 text-xs font-semibold text-white bg-[#1668ff] rounded-lg hover:bg-[#2574ff] disabled:opacity-50 cursor-pointer whitespace-nowrap"
            >
              <HardDriveDownload className="w-3.5 h-3.5" />
              Buat Backup Sekarang
            </button>
          )}
        </div>
        <div className="overflow-x-auto">
          <table className="w-full text-left border-collapse">
            <thead>
              <tr className="border-b border-[#1f2b42] bg-[#0f1727] text-xs font-semibold text-slate-400">
                <th className="py-2.5 px-4">Nama File</th>
                <th className="py-2.5 px-4 text-right">Ukuran</th>
                <th className="py-2.5 px-4">Waktu Dibuat</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-[#1e293d] text-xs">
              {(data.backupFiles || []).length === 0 ? (
                <tr><td colSpan={3} className="py-6 text-center text-slate-400">Belum ada file backup tersimpan.</td></tr>
              ) : (
                data.backupFiles.map((b: any) => (
                  <tr key={b.fileName} className="hover:bg-[#19243b]">
                    <td className="py-2.5 px-4 font-mono text-[#4b8bff]">{b.fileName}</td>
                    <td className="py-2.5 px-4 text-right font-mono tabular-nums text-slate-300">{(b.sizeBytes / 1024).toFixed(1)} KB</td>
                    <td className="py-2.5 px-4 font-mono tabular-nums text-slate-400">{new Date(b.createdAt).toLocaleString('id-ID')}</td>
                  </tr>
                ))
              )}
            </tbody>
          </table>
        </div>
      </div>

      {/* Admins Management & Reset */}
      <div className="bg-[#131c2e] border border-[#1f2b42] rounded-lg overflow-hidden">
        <div className="px-5 py-4 border-b border-[#1f2b42] flex flex-wrap items-center justify-between gap-3">
          <div>
            <h3 className="text-sm font-semibold text-slate-100">Manajemen & Atur Ulang Admin</h3>
            <p className="text-xs text-slate-400">
              Kelola role RBAC, tautkan ID WhatsApp/Telegram untuk perintah bot admin, atau sinkronkan ulang Owner dari <code className="font-mono text-[#60a5fa]">.env</code>.
            </p>
          </div>
          {canManageAdmins && (
            <div className="flex flex-wrap items-center gap-2">
              <button
                type="button"
                disabled={busy}
                onClick={() => void handleResetAdmins('SYNC_OWNER_FROM_ENV')}
                className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-semibold text-[#60a5fa] bg-[#142b59] border border-[#254e9c] rounded-lg hover:bg-[#19356e] disabled:opacity-50 cursor-pointer whitespace-nowrap"
              >
                <RefreshCw className="w-3.5 h-3.5" />
                Sinkronkan Owner dari .env
              </button>
              <button
                type="button"
                disabled={busy}
                onClick={() => setConfirmFullReset((v) => !v)}
                className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-semibold text-red-400 border border-red-900/60 rounded-lg hover:bg-red-950/50 disabled:opacity-50 cursor-pointer whitespace-nowrap"
              >
                <RotateCcw className="w-3.5 h-3.5" />
                Atur Ulang Admin
              </button>
            </div>
          )}
        </div>

        {confirmFullReset && canManageAdmins && (
          <div className="px-5 py-4 bg-red-950/50 border-b border-red-800/60 flex flex-wrap items-center justify-between gap-3">
            <p className="text-xs text-red-200">
              <strong>Konfirmasi Atur Ulang Penuh:</strong> Tindakan ini menghapus semua admin tambahan & identitas lama lalu membangun ulang <strong>Primary Owner</strong> sesuai <code className="font-mono">DASHBOARD_AUTH_USER</code>, <code className="font-mono">OWNER_WHATSAPP_JID</code>, dan <code className="font-mono">OWNER_TELEGRAM_ID</code> pada server.
            </p>
            <div className="flex items-center gap-2 shrink-0">
              <button
                type="button"
                disabled={busy}
                onClick={() => void handleResetAdmins('RESET_TO_PRIMARY_OWNER')}
                className="px-3.5 py-1.5 text-xs font-semibold text-white bg-red-600 rounded-lg hover:bg-red-500 cursor-pointer whitespace-nowrap"
              >
                Ya, Reset ke Primary Owner
              </button>
              <button
                type="button"
                onClick={() => setConfirmFullReset(false)}
                className="px-3 py-1.5 text-xs font-medium text-slate-200 bg-[#192233] border border-[#2a3852] rounded-lg hover:bg-[#232e42] cursor-pointer whitespace-nowrap"
              >
                Batal
              </button>
            </div>
          </div>
        )}

        {canManageAdmins && (
          <form onSubmit={handleCreateAdmin} className="p-5 border-b border-[#1f2b42] bg-[#0f1727] grid grid-cols-1 md:grid-cols-5 gap-3 items-end">
            <div>
              <label htmlFor="new-admin-name" className="block text-xs font-medium text-slate-400 mb-1">Nama Admin Baru</label>
              <input
                id="new-admin-name"
                type="text"
                value={newAdmin.name}
                onChange={(e) => setNewAdmin({ ...newAdmin, name: e.target.value })}
                placeholder="Operator Shift Pagi"
                className="w-full px-3 py-2 text-xs bg-[#0d1422] border border-[#28354e] text-slate-100 placeholder:text-slate-500 rounded-lg"
              />
            </div>
            <div>
              <label htmlFor="new-admin-role" className="block text-xs font-medium text-slate-400 mb-1">Role</label>
              <select
                id="new-admin-role"
                value={newAdmin.role}
                onChange={(e) => setNewAdmin({ ...newAdmin, role: e.target.value as 'OWNER' | 'ADMIN' | 'OPERATOR' })}
                className="w-full px-3 py-2 text-xs bg-[#0d1422] border border-[#28354e] text-slate-100 rounded-lg"
              >
                <option value="OPERATOR">OPERATOR</option>
                <option value="ADMIN">ADMIN</option>
                <option value="OWNER">OWNER</option>
              </select>
            </div>
            <div>
              <label htmlFor="new-admin-platform" className="block text-xs font-medium text-slate-400 mb-1">Platform Awal</label>
              <select
                id="new-admin-platform"
                value={newAdmin.platform}
                onChange={(e) => setNewAdmin({ ...newAdmin, platform: e.target.value as 'TELEGRAM' | 'WHATSAPP' | 'DASHBOARD' })}
                className="w-full px-3 py-2 text-xs bg-[#0d1422] border border-[#28354e] text-slate-100 rounded-lg"
              >
                <option value="TELEGRAM">TELEGRAM (User ID)</option>
                <option value="WHATSAPP">WHATSAPP (628...)</option>
                <option value="DASHBOARD">DASHBOARD</option>
              </select>
            </div>
            <div>
              <label htmlFor="new-admin-pid" className="block text-xs font-medium text-slate-400 mb-1">ID Platform (Opsional)</label>
              <input
                id="new-admin-pid"
                type="text"
                value={newAdmin.platformUserId}
                onChange={(e) => setNewAdmin({ ...newAdmin, platformUserId: e.target.value })}
                placeholder={newAdmin.platform === 'TELEGRAM' ? '123456789' : '6281234567890'}
                className="w-full px-3 py-2 text-xs bg-[#0d1422] border border-[#28354e] text-slate-100 placeholder:text-slate-500 rounded-lg font-mono"
              />
            </div>
            <button
              type="submit"
              disabled={busy}
              className="inline-flex items-center justify-center gap-1.5 px-4 py-2 text-xs font-semibold text-white bg-[#1668ff] rounded-lg hover:bg-[#2574ff] disabled:opacity-50 cursor-pointer whitespace-nowrap"
            >
              <UserPlus className="w-3.5 h-3.5" />
              Tambah Admin
            </button>
          </form>
        )}

        <div className="divide-y divide-[#1e293d]">
          {(data.admins || []).map((a: any) => {
            const draft = identityDrafts[a.id] || { platform: 'TELEGRAM', platformUserId: '' };
            return (
              <div key={a.id} className="p-5 space-y-3">
                <div className="flex flex-wrap items-center justify-between gap-3">
                  <div>
                    <div className="flex items-center gap-2">
                      <span className="text-sm font-semibold text-slate-100">{a.name}</span>
                      <span className="font-mono text-[11px] font-semibold text-[#4b8bff]">#{a.id}</span>
                    </div>
                    <p className="text-xs text-slate-400 mt-0.5">
                      Role: <span className="font-mono font-semibold text-slate-200">{a.role}</span> · Status:{' '}
                      <span className={`font-mono font-semibold ${a.status === 'ACTIVE' ? 'text-emerald-400' : 'text-red-400'}`}>
                        {a.status}
                      </span>
                    </p>
                  </div>

                  {canManageAdmins && (
                    <div className="flex flex-wrap items-center gap-2">
                      <select
                        aria-label={`Ubah role ${a.name}`}
                        value={a.role}
                        disabled={busy}
                        onChange={(e) => void handleUpdateAdmin(a.id, e.target.value, a.status)}
                        className="px-2.5 py-1.5 text-xs font-mono bg-[#0d1422] border border-[#28354e] text-slate-100 rounded-md"
                      >
                        <option value="OWNER">OWNER</option>
                        <option value="ADMIN">ADMIN</option>
                        <option value="OPERATOR">OPERATOR</option>
                      </select>
                      <button
                        type="button"
                        disabled={busy}
                        onClick={() => void handleUpdateAdmin(a.id, a.role, a.status === 'ACTIVE' ? 'DISABLED' : 'ACTIVE')}
                        className="px-3 py-1.5 text-xs font-medium text-slate-200 bg-[#192233] border border-[#2a3852] rounded-md hover:bg-[#232e42] cursor-pointer whitespace-nowrap"
                      >
                        {a.status === 'ACTIVE' ? 'Nonaktifkan' : 'Aktifkan'}
                      </button>
                    </div>
                  )}
                </div>

                {/* Identities */}
                <div className="flex flex-wrap items-center gap-2">
                  {(a.identities || []).length === 0 ? (
                    <span className="text-xs text-slate-500">Belum ada identitas platform tertaut.</span>
                  ) : (
                    (a.identities || []).map((i: any) => (
                      <span
                        key={i.id}
                        className="inline-flex items-center gap-1.5 px-2.5 py-1 text-xs font-mono bg-[#192233] text-slate-200 border border-[#2a3852] rounded-md"
                      >
                        <span>{i.platform}:{i.platform_user_id}</span>
                        {canManageAdmins && (
                          <button
                            type="button"
                            disabled={busy}
                            onClick={() => void handleRemoveIdentity(a.id, i.id)}
                            aria-label={`Hapus identitas ${i.platform} ${i.platform_user_id}`}
                            className="text-slate-400 hover:text-red-400 cursor-pointer"
                          >
                            <X className="w-3 h-3" />
                          </button>
                        )}
                      </span>
                    ))
                  )}
                </div>

                {canManageAdmins && (
                  <form onSubmit={(e) => void handleAddIdentity(e, a.id)} className="flex flex-wrap items-center gap-2 pt-1">
                    <select
                      aria-label={`Platform identitas baru untuk ${a.name}`}
                      value={draft.platform}
                      onChange={(e) =>
                        setIdentityDrafts((prev) => ({
                          ...prev,
                          [a.id]: { ...draft, platform: e.target.value as 'TELEGRAM' | 'WHATSAPP' | 'DASHBOARD' },
                        }))
                      }
                      className="px-2.5 py-1.5 text-xs bg-[#0d1422] border border-[#28354e] text-slate-100 rounded-md"
                    >
                      <option value="TELEGRAM">TELEGRAM</option>
                      <option value="WHATSAPP">WHATSAPP</option>
                      <option value="DASHBOARD">DASHBOARD</option>
                    </select>
                    <input
                      type="text"
                      aria-label={`ID platform baru untuk ${a.name}`}
                      value={draft.platformUserId}
                      onChange={(e) =>
                        setIdentityDrafts((prev) => ({
                          ...prev,
                          [a.id]: { ...draft, platformUserId: e.target.value },
                        }))
                      }
                      placeholder={draft.platform === 'TELEGRAM' ? 'User ID numerik (123456789)' : draft.platform === 'WHATSAPP' ? '6281234567890' : 'username dashboard'}
                      className="flex-1 min-w-[180px] max-w-xs px-3 py-1.5 text-xs font-mono bg-[#0d1422] border border-[#28354e] text-slate-100 placeholder:text-slate-500 rounded-md"
                    />
                    <button
                      type="submit"
                      disabled={busy}
                      className="inline-flex items-center gap-1 px-3 py-1.5 text-xs font-semibold text-slate-200 bg-[#192233] border border-[#2a3852] rounded-md hover:bg-[#232e42] cursor-pointer whitespace-nowrap"
                    >
                      <Plus className="w-3 h-3" />
                      Tautkan Identitas
                    </button>
                  </form>
                )}
              </div>
            );
          })}
        </div>
      </div>
    </div>
  );
}
