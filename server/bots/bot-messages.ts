import type { AppConfig } from '../config/env';
import type { TransactionStatus } from '../domain/state-machine';
import { extractWhatsappPhoneFromJid } from '../domain/masking';
import type { CustomerProfileSummary } from '../services/customer.service';

export function formatRupiah(amount: number): string {
  return `Rp${Math.round(amount).toLocaleString('id-ID')}`;
}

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

export function formatBotTimestamp(iso: string, timezone = 'Asia/Jakarta'): string {
  const parsed = new Date(iso);
  if (Number.isNaN(parsed.getTime())) return iso;
  try {
    return new Intl.DateTimeFormat('id-ID', {
      day: '2-digit',
      month: 'short',
      year: 'numeric',
      hour: '2-digit',
      minute: '2-digit',
      hour12: false,
      timeZone: timezone,
    }).format(parsed);
  } catch {
    return parsed.toISOString().slice(0, 16).replace('T', ' ');
  }
}

export function formatBotTimeOnly(iso: string, timezone = 'Asia/Jakarta'): string {
  const parsed = new Date(iso);
  if (Number.isNaN(parsed.getTime())) return iso;
  try {
    const timeStr = new Intl.DateTimeFormat('id-ID', {
      hour: '2-digit',
      minute: '2-digit',
      hour12: false,
      timeZone: timezone,
    }).format(parsed);
    const tzShort = timezone === 'Asia/Jakarta' ? 'WIB' : timezone === 'Asia/Makassar' ? 'WITA' : timezone === 'Asia/Jayapura' ? 'WIT' : '';
    return tzShort ? `${timeStr} ${tzShort}` : timeStr;
  } catch {
    return parsed.toISOString().slice(11, 16);
  }
}

export function formatCustomerTxStatusBadge(status: TransactionStatus): string {
  switch (status) {
    case 'SUCCESS':
      return '✅ Berhasil';
    case 'CREATED':
    case 'PENDING_PAYMENT':
    case 'PAYMENT_PROCESSING':
      return '⏳ Pending • Menunggu Bayar';
    case 'PAID':
    case 'PAID_PROCESSING':
    case 'SUPPLIER_PENDING':
    case 'SUPPLIER_PROCESSING':
      return '⏳ Pending • Diproses';
    case 'CANCELLED':
      return '🚫 Dibatalkan';
    case 'EXPIRED':
      return '⌛ Kedaluwarsa';
    case 'REFUNDED':
      return '↩️ Gagal • Dana Dikembalikan';
    case 'FAILED':
    case 'REFUND_PENDING':
    case 'UNKNOWN':
    default:
      return '❌ Gagal';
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
    `*${params.shopName}*\n\n` +
    `Halo Kak ${name}!\n` +
    `Selamat datang di ${params.shopName} — Layanan Pelanggan.\n\n` +
    `• ID User: ${params.userId}\n` +
    `• Status: ${params.isAdmin ? 'Admin' : 'Member'}\n\n` +
    `${subtitle}`
  );
}

export function formatTelegramStartMessage(params: {
  displayName?: string | null;
  username?: string | null;
  shopName: string;
  userId: string;
  isAdmin: boolean;
}): string {
  const userStatus = params.isAdmin ? 'Admin' : 'Member';
  return (
    `💠 *${params.shopName}*\n` +
    `*One Place, More Digital Possibilities.*\n\n` +
    `PulsaSync adalah toko digital yang menyediakan berbagai kebutuhan produk digital. Kami terus berkembang untuk menghadirkan lebih banyak pilihan serta kemudahan dalam setiap transaksi.\n\n` +
    `Jelajahi berbagai layanan dan fitur yang tersedia untukmu.\n` +
    `━━━━━━━━━━━━━━━━\n` +
    `👤 *Informasi Akun*\n` +
    `🆔 ID: ${params.userId}\n` +
    `🏷️ Status: ${userStatus}`
  );
}

export function formatProfileMessage(
  summary: CustomerProfileSummary,
  timezone = 'Asia/Jakarta',
  extra?: { displayName?: string | null; isAdmin?: boolean }
): string {
  const joinedDate = formatRegistrationDate(summary.joinedAt, timezone);
  const cleanDisplayName = resolveDisplayName(extra?.displayName, summary.username, summary.userId);
  const accountStatus = extra?.isAdmin
    ? 'Admin'
    : summary.accountStatus === 'SUSPENDED'
      ? 'Nonaktif (Suspended)'
      : 'Aktif · Member';

  return (
    `👤 *Profil Pengguna*\n\n` +
    `*Informasi Akun*\n` +
    `• ID: ${summary.userId}\n` +
    `• Nama: ${cleanDisplayName}\n` +
    `• Username: ${summary.username}\n` +
    `• Status Akun: ${accountStatus}\n` +
    `• Tanggal Bergabung: ${joinedDate}\n\n` +
    `*Keuangan & Transaksi*\n` +
    `• Saldo: ${formatRupiah(summary.balance)}\n` +
    `• Total Belanja: ${formatRupiah(summary.totalSpent)}\n` +
    `• Poin Loyalitas: ${summary.loyaltyPoints.toLocaleString('id-ID')}\n` +
    `• Tier: ${summary.tier}`
  );
}

export function formatContactAdminMessage(cfg: AppConfig): string {
  const lines: string[] = [
    `👨‍💼 *Hubungi Admin — ${cfg.shopName}*`,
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

  lines.push('', '💡 Sertakan *ID Transaksi* agar admin dapat membantu lebih cepat ya Kak.');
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
      : `Kirimkan *kode voucher* Anda sekarang.\nContoh: \`KODEPROMO\` atau \`${exampleCmd}\``;

  return (
    `🎟️ *Redeem Voucher*\n\n` +
    (activeVoucher
      ? `Voucher aktif saat ini: \`${activeVoucher}\` (otomatis terpasang pada pesanan berikutnya).\n\n`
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
      ? `${coupon.discountValue}%${coupon.maxDiscount ? ` (maks. ${formatRupiah(coupon.maxDiscount)})` : ''}`
      : formatRupiah(coupon.discountValue);

  return (
    `✅ *Voucher Berhasil Diterapkan!*\n\n` +
    `• Kode Kupon: ${coupon.code}\n` +
    `• Program: ${coupon.name}\n` +
    `• Potongan: ${discountLabel}\n` +
    `• Min. Belanja: ${formatRupiah(coupon.minPurchase)}\n` +
    `• Berlaku s/d: ${formatRegistrationDate(coupon.expiresAt, timezone)}\n\n` +
    `Voucher akan otomatis terpasang saat Kakak memesan produk di *Daftar Produk*.`
  );
}

/**
 * Formats plain/markdown-like bot text into Telegram HTML while automatically
 * wrapping important copyable values (IDs, transactions, destinations, SKUs,
 * SNs, references, and coupon codes) in <code>...</code> so users and admins can
 * copy them with a single tap or long-press on Telegram.
 */
export function toTelegramHtml(raw: string): string {
  const escaped = raw.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  const placeholders: string[] = [];
  const hold = (htmlSnippet: string): string => {
    const token = `\u0001PH_${placeholders.length}\u0002`;
    placeholders.push(htmlSnippet);
    return token;
  };
  const holdCode = (rawVal: string): string => {
    const trimmed = rawVal.trim();
    if (!trimmed) return rawVal;
    if (trimmed.startsWith('*') && trimmed.endsWith('*') && trimmed.length >= 3) {
      const inner = trimmed.slice(1, -1);
      if (!inner.includes('*')) {
        return hold(`<b><code>${inner}</code></b>`);
      }
    }
    return hold(`<code>${trimmed}</code>`);
  };
  const canWrapValue = (val: string): boolean => {
    const trimmed = val.trim();
    if (!trimmed || trimmed === '-') return false;
    if (trimmed.includes('\u0001')) return false;
    if (/\*{2,}/.test(trimmed)) return false;
    if (/^(?:https?:\/\/|tg:\/\/)/i.test(trimmed)) return false;
    return true;
  };

  // 1. Protect boxed callouts
  let stage = escaped.replace(
    /┏━+\n([\s\S]*?)\n┗━+/g,
    (_match, inner: string) => {
      const body = inner
        .split('\n')
        .map((line) => line.replace(/^┃ ?/, ''))
        .join('\n');
      return hold(`<blockquote><b><i>${body}</i></b></blockquote>`);
    }
  );

  // 2. Protect explicit inline backtick spans
  stage = stage.replace(/`([^`\n]+)`/g, (_m, codeInner: string) => hold(`<code>${codeInner}</code>`));

  // 3. Wrap structured copyable fields line by line
  const lines = stage.split('\n');
  let inSnBox = false;

  const processedLines = lines.map((line) => {
    if (/\u0001PH_\d+\u0002/.test(line) && /^╰/.test(line.trim())) {
      inSnBox = false;
      return line;
    }

    if (/^📋\s*KETERANGAN\s*\/\s*SN\s*PRODUK/i.test(line.trim())) {
      inSnBox = true;
      return line;
    }
    if (inSnBox && (/^╰─/.test(line.trim()) || line.trim() === '')) {
      inSnBox = false;
      return line;
    }

    let current = line;

    // 3a. SN / Keterangan detail box values
    if (inSnBox && !/^╭─/.test(current.trim())) {
      const snKvMatch = current.match(/^([ \t]*(?:│[ \t]*)?•[ \t]*[^:\n]{1,40}:[ \t]*)(.+)$/);
      if (snKvMatch && canWrapValue(snKvMatch[2])) {
        const trailing = snKvMatch[2].match(/[ \t]+$/)?.[0] || '';
        current = `${snKvMatch[1]}${holdCode(snKvMatch[2])}${trailing}`;
      } else {
        const snPlainMatch = current.match(/^([ \t]*(?:│[ \t]*)?•[ \t]*)(.+)$/);
        if (snPlainMatch && !snPlainMatch[2].includes(':') && canWrapValue(snPlainMatch[2])) {
          const trailing = snPlainMatch[2].match(/[ \t]+$/)?.[0] || '';
          current = `${snPlainMatch[1]}${holdCode(snPlainMatch[2])}${trailing}`;
        }
      }
    }

    // 3b. Single-value labeled lines (exclude Username so @handles stay clickable, not tap-to-copy)
    const fullFieldMatch = current.match(
      /^([ \t]*(?:[┣╰•][ \t]*)?(?:Order ID|ID Order|ID Transaksi|ID Pelanggan|ID Request|ID Tiket|ID Ledger|ID User|User ID|Tujuan|Nomor Tujuan|SN\/Token|SN \/ Token|Ref Supp|Ref Pay|Gateway Ref|Ref Transaksi|Kode Kupon|Kode Voucher|No\. Rekening|Nominal Transfer|Kode|SKU|ID)[ \t]*:[ \t]*)(.+)$/
    );
    if (fullFieldMatch && canWrapValue(fullFieldMatch[2])) {
      const trailing = fullFieldMatch[2].match(/[ \t]+$/)?.[0] || '';
      current = `${fullFieldMatch[1]}${holdCode(fullFieldMatch[2])}${trailing}`;
    }

    // 3c. Coupon confirmation line: Kupon: PROMO10 (-Rp1.000)
    const kuponMatch = current.match(/^([ \t]*(?:[┣╰•][ \t]*)?Kupon[ \t]*:[ \t]*)([^\s(\n]+)(.*)$/);
    if (kuponMatch && canWrapValue(kuponMatch[2])) {
      current = `${kuponMatch[1]}${holdCode(kuponMatch[2])}${kuponMatch[3]}`;
    }

    // 3d. Pelanggan / Diajukan Oleh line: Pelanggan: <id> (PLATFORM) — keep @username plain
    const pelangganMatch = current.match(
      /^([ \t]*(?:[┣╰•][ \t]*)?(?:Pelanggan|Diajukan Oleh)[ \t]*:[ \t]*)([^\s(|\n]+(?:\s+#\d+)?)(.*)$/
    );
    if (pelangganMatch && !pelangganMatch[2].trim().startsWith('@') && canWrapValue(pelangganMatch[2])) {
      current = `${pelangganMatch[1]}${holdCode(pelangganMatch[2])}${pelangganMatch[3]}`;
    }

    // 3e. Pembeli line: 823482 | @budi | ID:823482 (keep IDs copyable, keep @username plain/clickable, skip masked testimonies)
    const pembeliMatch = current.match(/^([ \t]*(?:[┣╰•][ \t]*)?Pembeli[ \t]*:[ \t]*)(.+)$/);
    if (pembeliMatch && !/\*{2,}/.test(pembeliMatch[2]) && !pembeliMatch[2].includes('\u0001')) {
      const formattedBuyer = pembeliMatch[2]
        .replace(/(\bID:)([A-Za-z0-9_-]+)/g, (_m, lbl: string, idVal: string) => `${lbl}${holdCode(idVal)}`)
        .replace(/^([^\s|(\u0001]+)/, (idToken) =>
          !idToken.startsWith('@') && canWrapValue(idToken) ? holdCode(idToken) : idToken
        );
      current = `${pembeliMatch[1]}${formattedBuyer}`;
    }

    // 3f. Produk line SKU suffix: Produk: XL 10.000 (XLD10)
    const prodSkuMatch = current.match(
      /^([ \t]*(?:[┣╰•][ \t]*)?Produk[ \t]*:[ \t]*.+?\()([A-Za-z0-9_-]{2,40})(\)[ \t]*)$/
    );
    if (
      prodSkuMatch &&
      /(?:[A-Z].*\d|\d.*[A-Z]|[A-Z]{2,})/.test(prodSkuMatch[2]) &&
      !prodSkuMatch[2].includes('\u0001')
    ) {
      current = `${prodSkuMatch[1]}${holdCode(prodSkuMatch[2])}${prodSkuMatch[3]}`;
    }

    // 3g. Account linking command line: hubungkan CODE
    const linkCmdMatch = current.match(/^([ \t]*)(hubungkan[ \t]+[A-Z0-9-]{4,})([ \t]*)$/);
    if (linkCmdMatch) {
      current = `${linkCmdMatch[1]}${holdCode(linkCmdMatch[2])}${linkCmdMatch[3]}`;
    }

    // 3h. Riwayat Transaksi (<userId>) header
    const riwayatHdrMatch = current.match(/^((?:(?:📜|🗂️)[ \t]*)?\*?Riwayat Transaksi\*?[ \t]*\()([^\)*\s\u0001]+)(\)\*?)$/);
    if (riwayatHdrMatch && canWrapValue(riwayatHdrMatch[2])) {
      current = `${riwayatHdrMatch[1]}${holdCode(riwayatHdrMatch[2])}${riwayatHdrMatch[3]}`;
    }

    // 3i. Detected phone number in catalog/prefix prompt
    current = current.replace(
      /\b(Nomor[ \t]+)(\*?(?:08\d{7,14}|628\d{7,14})\*?)(?=[ \t]|$)/g,
      (_m, pre: string, phone: string) => `${pre}${holdCode(phone)}`
    );

    // 3j. Standalone reference/transaction/ticket IDs anywhere outside URLs & placeholders
    const segments = current.split(/(https?:\/\/\S+|tg:\/\/\S+|\u0001PH_\d+\u0002)/g);
    current = segments
      .map((seg, idx) => {
        if (idx % 2 === 1) return seg;
        return seg.replace(
          /\b((?:TRX|REQ|CPN|DEP|LDG|LINK|TKT)-[A-Z0-9]{4,}(?:-[A-Z0-9]+)*)\b/g,
          (_m, refId: string) => holdCode(refId)
        );
      })
      .join('');

    return current;
  });

  // 4. Convert remaining *bold* spans outside placeholders to <b>...</b>
  let result = processedLines.join('\n').replace(
    /(\u0001PH_\d+\u0002)|\*([^\n*]+)\*/g,
    (_m, token: string | undefined, bold: string | undefined) => (token ? token : `<b>${bold}</b>`)
  );

  // 4b. Convert standalone _italic_ spans safely (skip snake_case, @handles, URLs, and placeholders)
  result = result
    .split(/(https?:\/\/\S+|tg:\/\/\S+|@[A-Za-z0-9_]+|\u0001PH_\d+\u0002)/g)
    .map((seg, idx) => {
      if (idx % 2 === 1) return seg;
      return seg.replace(
        /(^|[\s([{"'])_([^\n_]+?)_(?=$|[\s.,!?;:)\]}"'])/g,
        (_m, prefix: string, italic: string) => (italic.trim() ? `${prefix}<i>${italic}</i>` : _m)
      );
    })
    .join('');

  // 5. Restore protected HTML snippets
  result = result.replace(/\u0001PH_(\d+)\u0002/g, (_m, idxStr: string) => placeholders[Number(idxStr)] ?? '');
  return result;
}

