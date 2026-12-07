import type { AppConfig } from '../config/env';
import { extractWhatsappPhoneFromJid } from '../domain/masking';
import type { CustomerProfileSummary } from '../services/customer.service';
import type { CustomerReferralSummary, ReferralClaimResult } from '../services/referral.service';

export function resolveDisplayName(
  displayName?: string | null,
  username?: string | null,
  fallback = 'Pelanggan'
): string {
  const cleanDisplay = (displayName || '').trim();
  if (cleanDisplay) return cleanDisplay;
  const cleanUsername = (username || '').replace(/^@/, '').trim();
  if (cleanUsername) return cleanUsername;
  return fallback;
}

export function formatRegistrationDate(iso: string, timezone = 'Asia/Jakarta'): string {
  const parsed = new Date(iso);
  if (Number.isNaN(parsed.getTime())) return iso;
  try {
    return new Intl.DateTimeFormat('id-ID', {
      day: '2-digit',
      month: 'short',
      year: 'numeric',
      timeZone: timezone,
    }).format(parsed);
  } catch {
    return parsed.toISOString().slice(0, 10);
  }
}

export function formatStartMessage(params: {
  displayName?: string | null;
  username?: string | null;
  shopName: string;
  userId: string;
  isAdmin: boolean;
  totalUsers?: number;
  supportsButtons?: boolean;
}): string {
  const name = resolveDisplayName(params.displayName, params.username);
  const subtitle =
    params.supportsButtons === false
      ? 'Silakan pilih menu dengan membalas angka atau ketik perintah di bawah ini:'
      : 'Silakan pilih menu lewat tombol praktis di bawah tanpa perlu mengetik perintah manual:';
  return (
    `Halo Kak ${name}!\n` +
    `Selamat datang di ${params.shopName} — Layanan Pelanggan.\n` +
    `${subtitle}\n\n` +
    `• ID User: ${params.userId}\n` +
    `• Status: ${params.isAdmin ? 'Admin' : 'Member'}`
  );
}

export function formatProfileMessage(
  summary: CustomerProfileSummary,
  timezone = 'Asia/Jakarta'
): string {
  const joinedDate = formatRegistrationDate(summary.joinedAt, timezone);
  return (
    `👤 *Profil Pengguna*\n\n` +
    `📊 *Akun*\n` +
    `• ID: ${summary.userId}\n` +
    `• Username: ${summary.username}\n` +
    `• Bergabung: ${joinedDate}\n\n` +
    `💵 *Keuangan*\n` +
    `• Saldo: Rp ${summary.balance.toLocaleString('id-ID')}\n` +
    `• Poin Loyalitas: ${summary.loyaltyPoints.toLocaleString('id-ID')}\n` +
    `• Tier: ${summary.tier}\n` +
    `• Total Belanja: Rp ${summary.totalSpent.toLocaleString('id-ID')}`
  );
}

export function formatContactAdminMessage(cfg: AppConfig): string {
  const lines: string[] = [
    `*Hubungi Admin — ${cfg.shopName}*`,
    '',
    'Butuh bantuan pesanan, kendala pembayaran QRIS, atau pertanyaan produk?',
  ];

  const contacts: string[] = [];
  if (cfg.auth.ownerWhatsappJid) {
    const waDigits = extractWhatsappPhoneFromJid(cfg.auth.ownerWhatsappJid);
    if (waDigits) {
      contacts.push(`• WhatsApp Admin: https://wa.me/${waDigits}`);
    }
  }
  if (cfg.auth.ownerTelegramId) {
    contacts.push(`• Telegram Admin: tg://user?id=${cfg.auth.ownerTelegramId} (ID: ${cfg.auth.ownerTelegramId})`);
  }

  if (contacts.length > 0) {
    lines.push('', ...contacts);
  } else {
    lines.push('', 'Silakan hubungi admin resmi toko melalui saluran chat ini.');
  }

  lines.push('', 'Mohon sertakan *ID Transaksi* agar admin dapat membantu lebih cepat ya Kak.');
  return lines.join('\n');
}

export function formatVoucherPromptMessage(
  platform: 'WHATSAPP' | 'TELEGRAM',
  activeVoucher?: string | null
): string {
  const exampleCmd = platform === 'WHATSAPP' ? 'voucher KODEPROMO' : '/voucher KODEPROMO';
  const inputHint =
    platform === 'WHATSAPP'
      ? `Balas dengan *kode voucher* Anda sekarang (contoh: *KODEPROMO* atau *${exampleCmd}*).`
      : `Kirimkan *kode voucher* Anda sekarang (contoh: KODEPROMO atau ${exampleCmd}).`;

  return (
    `🎟️ *Redeem Voucher*\n\n` +
    (activeVoucher
      ? `Voucher aktif saat ini: *${activeVoucher}* (akan otomatis dipakai pada pesanan berikutnya).\n\n`
      : '') +
    `${inputHint}`
  );
}

export function formatVoucherSuccessMessage(
  coupon: {
    code: string;
    name: string;
    discountType: 'PERCENT' | 'FIXED';
    discountValue: number;
    minPurchase: number;
    maxDiscount: number | null;
    expiresAt: string;
  },
  timezone = 'Asia/Jakarta'
): string {
  const discountLabel =
    coupon.discountType === 'PERCENT'
      ? `${coupon.discountValue}%${coupon.maxDiscount ? ` (maks. Rp ${coupon.maxDiscount.toLocaleString('id-ID')})` : ''}`
      : `Rp ${coupon.discountValue.toLocaleString('id-ID')}`;

  return (
    `✅ *Voucher Berhasil Diterapkan!*\n\n` +
    `• Kode: *${coupon.code}*\n` +
    `• Program: ${coupon.name}\n` +
    `• Potongan: ${discountLabel}\n` +
    `• Min. Belanja: Rp ${coupon.minPurchase.toLocaleString('id-ID')}\n` +
    `• Berlaku s/d: ${formatRegistrationDate(coupon.expiresAt, timezone)}\n\n` +
    `Voucher akan otomatis terpasang saat Kakak memilih produk di *Daftar Produk*.`
  );
}

export function formatReferralMessage(
  summary: CustomerReferralSummary,
  platform: 'TELEGRAM' | 'WHATSAPP',
  dryRun = false
): string {
  const { config: cfg } = summary;
  const statusBadge = cfg.enabled ? 'AKTIF' : 'NONAKTIF SEMENTARA';

  const linkLines: string[] = [];
  if (platform === 'TELEGRAM') {
    if (summary.telegramLink) {
      linkLines.push(`• Link Telegram: ${summary.telegramLink}`);
    } else {
      linkLines.push(`• Link Telegram: (Username bot Telegram belum aktif)`);
    }
    if (summary.whatsappLink) {
      linkLines.push(`• Link WhatsApp: ${summary.whatsappLink}`);
    }
  } else {
    if (summary.whatsappLink) {
      linkLines.push(`• Link WhatsApp: ${summary.whatsappLink}`);
    } else {
      linkLines.push(`• Link WhatsApp: (Nomor bot WhatsApp belum terhubung)`);
    }
    if (summary.telegramLink) {
      linkLines.push(`• Link Telegram: ${summary.telegramLink}`);
    }
  }

  const demoNotice = dryRun
    ? `\n\n_[Mode Demo: pratinjau link referral, data tidak disimpan ke database]_`
    : '';

  return (
    `🤝 *Program Referral & Bonus Otomatis* (${statusBadge})\n\n` +
    `Bagikan link undangan pribadi Kakak di bawah ini. Teman yang mendaftar lewat link tersebut *tidak perlu mengetik kode manual* — cukup klik link lalu tekan *Start* / kirim pesan pembuka!\n\n` +
    `🔗 *Link Undangan Pribadi Anda:*\n` +
    `${linkLines.join('\n')}\n` +
    `• Kode Unik Anda: \`${summary.code}\` (otomatis terpasang di link)\n\n` +
    `🎁 *Skema Bonus Saldo Akun:*\n` +
    `• Bonus Pengundang: *+Rp${cfg.referrerBonus.toLocaleString('id-ID')}* per teman sukses transaksi pertama\n` +
    `• Bonus Teman Baru: *+Rp${cfg.refereeBonus.toLocaleString('id-ID')}* setelah transaksi pertama sukses\n` +
    `• Syarat Minimal Transaksi Pertama: *Rp${cfg.minTransactionAmount.toLocaleString('id-ID')}*\n\n` +
    `📊 *Statistik Referral Anda:*\n` +
    `• Total Teman Bergabung: ${summary.totalInvited} orang\n` +
    `• Sudah Berhasil (Cair): ${summary.qualifiedCount} orang\n` +
    `• Menunggu Transaksi Pertama: ${summary.pendingCount} orang\n` +
    `• Total Bonus Masuk Saldo: *Rp${summary.totalBonusEarned.toLocaleString('id-ID')}*` +
    demoNotice
  );
}

export function formatReferralClaimWelcomeNote(claim: ReferralClaimResult): string | null {
  if (claim.claimed) {
    const bonusText =
      (claim.refereeBonus ?? 0) > 0
        ? `bonus saldo sambutan *+Rp${(claim.refereeBonus ?? 0).toLocaleString('id-ID')}*`
        : 'keuntungan program referral';
    return (
      `\n\n🎁 *Undangan Referral Tercatat Otomatis!*\n` +
      `Anda diundang oleh *${claim.referrerDisplayId || 'teman Anda'}* (Kode: ${claim.code}).\n` +
      `Selesaikan transaksi pertama minimal *Rp${(claim.minTransactionAmount ?? 0).toLocaleString('id-ID')}* hingga status *SUCCESS* untuk mendapatkan ${bonusText} langsung ke Saldo Akun!`
    );
  }

  switch (claim.reason) {
    case 'SELF_REFERRAL':
      return `\n\nℹ️ _Catatan Referral: Link referral milik sendiri tidak dapat diklaim._`;
    case 'NOT_NEW_CUSTOMER':
      return `\n\nℹ️ _Catatan Referral: Bonus referral hanya berlaku untuk pengguna baru yang belum memiliki riwayat transaksi._`;
    case 'ALREADY_REFERRED':
      return `\n\nℹ️ _Catatan Referral: Akun Anda sudah terhubung dalam program referral sebelumnya._`;
    case 'CIRCULAR_REFERRAL':
      return `\n\nℹ️ _Catatan Referral: Tidak dapat saling mengklaim link referral secara berbalasan._`;
    case 'CODE_NOT_FOUND':
      return `\n\nℹ️ _Catatan Referral: Kode undangan pada tautan tidak ditemukan atau sudah tidak berlaku._`;
    case 'DISABLED':
      return `\n\nℹ️ _Catatan Referral: Program referral sedang dinonaktifkan sementara._`;
    case 'DRY_RUN':
      return `\n\n🎁 _[Mode Demo: simulasi klaim otomatis tautan referral ${claim.code}]_`;
    default:
      return null;
  }
}
