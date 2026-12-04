import { config } from '../config/env';
import { digiflazzService } from '../integrations/digiflazz.service';
import { checkAdminPermission, type ResolvedAdmin } from '../services/admin.service';
import { recordAuditLog } from '../services/audit.service';
import { createCoupon } from '../services/coupon.service';
import { findCustomerByIdentifier, getCustomerRefundCreditTotal, resolveCustomerDisplayId } from '../services/customer.service';
import { setGlobalMargin } from '../services/margin.service';
import { getGlobalMarginRule, getProductBySkuOrId, updateProductDescription } from '../services/product.service';
import { submitBalanceAdjustment } from '../services/refund.service';
import { getConfirmationDescription, setConfirmationDescription } from '../services/settings.service';
import {
  clearTelegramAdminSession,
  getTelegramAdminSession,
  setTelegramAdminSession,
  type TelegramAdminSessionState,
} from './bot-session';
import type { TelegramInlineButton, TelegramReplyTransport } from './telegram.command-handler';
import { whatsappService } from './whatsapp.service';

export const TG_ADMIN_MENU_BUTTONS: TelegramInlineButton[][] = [
  [
    { text: '📊 Transaksi Terbaru', callbackData: 'ADMIN_TX_1' },
    { text: '📅 Hari Ini', callbackData: 'ADMIN_TODAY' },
  ],
  [
    { text: '💰 Saldo Digiflazz', callbackData: 'ADMIN_DIGI_BALANCE' },
    { text: '🩺 Status Layanan', callbackData: 'ADMIN_STATUS' },
  ],
  [
    { text: '➕ Top Up Saldo', callbackData: 'ADMIN_TOPUP_MENU' },
    { text: '⚙️ Konfigurasi Bot', callbackData: 'ADMIN_CONFIG_MENU' },
  ],
  [{ text: '🏠 Menu Pelanggan', callbackData: 'MAIN_MENU' }],
];

export const TG_ADMIN_CONFIG_BUTTONS: TelegramInlineButton[][] = [
  [
    { text: '📝 Set Deskripsi', callbackData: 'ADMIN_CFG_DESC' },
    { text: '🔄 Refresh Harga', callbackData: 'ADMIN_CFG_SYNC' },
  ],
  [
    { text: '💹 Set Margin', callbackData: 'ADMIN_CFG_MARGIN' },
    { text: '💳 Set Saldo User', callbackData: 'ADMIN_CFG_BALANCE' },
  ],
  [
    { text: '🎟️ Buat Voucher', callbackData: 'ADMIN_CFG_VOUCHER' },
    { text: '🤖 Set Bot WA', callbackData: 'ADMIN_CFG_WABOT' },
  ],
  [{ text: '🔙 Kembali ke Admin', callbackData: 'ADMIN_PANEL' }],
];

const CANCEL_TO_CONFIG_BUTTONS: TelegramInlineButton[][] = [
  [{ text: '❌ Batal / Menu Konfigurasi', callbackData: 'ADMIN_CONFIG_MENU' }],
];

const CANCEL_TO_ADMIN_BUTTONS: TelegramInlineButton[][] = [
  [{ text: '❌ Batal / Panel Admin', callbackData: 'ADMIN_PANEL' }],
];

function adminActor(admin: ResolvedAdmin): { id: string; role: string } {
  return {
    id: `TG:${admin.platformUserId}`,
    role: admin.role,
  };
}

function formatCurrentMarginLabel(): string {
  const gm = getGlobalMarginRule();
  if (gm.type === 'PERCENT') {
    const cap =
      gm.maxMargin !== null && gm.maxMargin !== undefined
        ? ` (maks. Rp${gm.maxMargin.toLocaleString('id-ID')})`
        : '';
    return `${gm.value}%${cap}`;
  }
  return `Rp${gm.value.toLocaleString('id-ID')}`;
}

export async function sendTelegramAdminPanel(
  transport: TelegramReplyTransport,
  admin: ResolvedAdmin,
  userId: string,
  dryRun = false
): Promise<void> {
  clearTelegramAdminSession(userId, dryRun);
  await transport.reply(
    `🛠️ *Panel Admin Telegram (${admin.role})*\n` +
      `Halo Admin, pilih menu cepat di bawah atau gunakan perintah:\n\n` +
      `• /topup — Top up saldo user\n` +
      `• /saldo_digiflazz — Cek saldo akun Digiflazz\n` +
      `• /konfigurasi — Menu pengaturan toko & bot\n` +
      `• /set_saldo — Penyesuaian saldo (+/-) user\n` +
      `• /transaksi [hal] — Ringkasan transaksi\n` +
      `• /riwayat_hari_ini — Transaksi hari ini\n` +
      `• /cari <TRX_ID> — Detail transaksi\n` +
      `• /status_bot — Status layanan & scheduler\n` +
      `• /maintenance on|off — Ubah maintenance mode`,
    TG_ADMIN_MENU_BUTTONS
  );
}

export async function sendDigiflazzBalancePanel(
  transport: TelegramReplyTransport,
  admin: ResolvedAdmin,
  dryRun = false
): Promise<void> {
  if (!checkAdminPermission(admin, 'overview:read')) {
    await transport.reply('Maaf, izin overview:read diperlukan untuk melihat saldo Digiflazz.', TG_ADMIN_MENU_BUTTONS);
    return;
  }
  if (dryRun) {
    await transport.reply(
      `💰 *[Mode Demo] Cek Saldo Digiflazz*\n\n` +
        `• Status API: Siap (Demo)\n` +
        `• Estimasi Saldo: *Rp 1.250.000*\n\n` +
        `_[Mode Demo: tidak menghubungi server Digiflazz live]_`,
      [
        [{ text: '🔄 Cek Saldo Lagi', callbackData: 'ADMIN_DIGI_BALANCE' }],
        [{ text: '🔙 Kembali ke Admin', callbackData: 'ADMIN_PANEL' }],
      ]
    );
    return;
  }
  if (!digiflazzService.isConfigured()) {
    await transport.reply(
      '⚠️ Kredensial Digiflazz belum dikonfigurasi pada server (.env).',
      TG_ADMIN_MENU_BUTTONS
    );
    return;
  }

  const res = await digiflazzService.checkBalance();
  recordAuditLog({
    actorId: adminActor(admin).id,
    actorRole: admin.role,
    action: 'TG_ADMIN_DIGIFLAZZ_BALANCE',
    targetType: 'DIGIFLAZZ',
    details: { ok: res.ok },
  });

  if (!res.ok) {
    await transport.reply(
      `❌ Gagal mengecek saldo Digiflazz:\n${res.errorMessage || 'Kesalahan saat menghubungi Digiflazz.'}`,
      [
        [{ text: '🔄 Coba Cek Ulang', callbackData: 'ADMIN_DIGI_BALANCE' }],
        [{ text: '🔙 Kembali ke Admin', callbackData: 'ADMIN_PANEL' }],
      ]
    );
    return;
  }

  await transport.reply(
    `💰 *Saldo Akun Digiflazz*\n\n` +
      `• Saldo Tersedia: *Rp ${(res.balance ?? 0).toLocaleString('id-ID')}*\n` +
      `• Dicek Oleh: ${admin.name} (${admin.role})\n` +
      `• Waktu: ${new Date().toLocaleString('id-ID', { timeZone: config.timezone || 'Asia/Jakarta' })}`,
    [
      [{ text: '🔄 Refresh Saldo Digiflazz', callbackData: 'ADMIN_DIGI_BALANCE' }],
      [{ text: '🔙 Kembali ke Admin', callbackData: 'ADMIN_PANEL' }],
    ]
  );
}

export async function sendTelegramAdminConfigMenu(
  transport: TelegramReplyTransport,
  admin: ResolvedAdmin,
  userId: string,
  dryRun = false
): Promise<void> {
  clearTelegramAdminSession(userId, dryRun);
  const globalDesc = getConfirmationDescription();
  const waStatus = whatsappService.getStatus();
  await transport.reply(
    `⚙️ *Menu Konfigurasi Admin (${admin.role})*\n\n` +
      `• Keterangan Konfirmasi: ${globalDesc ? `"${globalDesc}"` : '_Tidak diatur (lewati)_'}\n` +
      `• Margin Global Aktif: *${formatCurrentMarginLabel()}*\n` +
      `• Bot WhatsApp: *${waStatus.state}*${waStatus.enabled ? '' : ' (Nonaktif di .env)'}\n\n` +
      `Pilih menu konfigurasi di bawah ini:`,
    TG_ADMIN_CONFIG_BUTTONS
  );
}

async function sendDescriptionMenu(
  transport: TelegramReplyTransport,
  admin: ResolvedAdmin,
  userId: string,
  dryRun: boolean
): Promise<void> {
  if (!checkAdminPermission(admin, 'settings:write') && !checkAdminPermission(admin, 'products:write')) {
    await transport.reply('Maaf, Anda tidak memiliki izin untuk mengatur deskripsi.', TG_ADMIN_CONFIG_BUTTONS);
    return;
  }
  clearTelegramAdminSession(userId, dryRun);
  const globalDesc = getConfirmationDescription();
  await transport.reply(
    `📝 *Set Deskripsi Konfirmasi Pembayaran*\n\n` +
      `Keterangan ini opsional: jika diisi akan tampil di menu *Konfirmasi Pesanan* pelanggan, jika kosong tidak ditampilkan.\n\n` +
      `• Keterangan Global Saat Ini:\n${globalDesc ? `"${globalDesc}"` : '_(Kosong / tidak aktif)_'}\n\n` +
      `Pilih jenis deskripsi yang ingin diubah:`,
    [
      [
        { text: '🌐 Deskripsi Global', callbackData: 'ADMIN_CFG_DESC_GLOBAL' },
        { text: '📦 Deskripsi Produk (SKU)', callbackData: 'ADMIN_CFG_DESC_PRODUCT' },
      ],
      ...(globalDesc ? [[{ text: '🗑️ Hapus Deskripsi Global', callbackData: 'ADMIN_CFG_DESC_CLEAR' }]] : []),
      [{ text: '🔙 Menu Konfigurasi', callbackData: 'ADMIN_CONFIG_MENU' }],
    ]
  );
}

async function executeRefreshPrices(
  transport: TelegramReplyTransport,
  admin: ResolvedAdmin,
  dryRun: boolean
): Promise<void> {
  if (!checkAdminPermission(admin, 'products:write')) {
    await transport.reply('Maaf, izin products:write diperlukan untuk refresh harga.', TG_ADMIN_CONFIG_BUTTONS);
    return;
  }
  if (dryRun) {
    await transport.reply(
      `🔄 *[Mode Demo] Refresh Harga Digiflazz*\n` +
        `Simulasi sinkronisasi harga produk Digiflazz berhasil dijalankan (tidak mengubah produk nyata).\n` +
        `Pada mode live, harga jual dihitung ulang otomatis mengikuti aturan margin aktif.`,
      TG_ADMIN_CONFIG_BUTTONS
    );
    return;
  }
  if (!digiflazzService.isConfigured()) {
    await transport.reply(
      '⚠️ Kredensial Digiflazz belum dikonfigurasi pada server (.env).',
      TG_ADMIN_CONFIG_BUTTONS
    );
    return;
  }

  await transport.reply('🔄 Sedang mengambil daftar harga terbaru dari Digiflazz, mohon tunggu sebentar...');
  const result = await digiflazzService.syncPrices('MANUAL');
  recordAuditLog({
    actorId: adminActor(admin).id,
    actorRole: admin.role,
    action: 'TG_ADMIN_DIGIFLAZZ_SYNC',
    targetType: 'PRODUCTS',
    details: { ok: result.ok, successCount: result.successCount, deletedCount: result.deletedCount },
  });

  if (!result.ok) {
    await transport.reply(
      `❌ Refresh harga gagal: ${result.errorMessage || 'Terjadi kesalahan saat menghubungi Digiflazz.'}`,
      TG_ADMIN_CONFIG_BUTTONS
    );
    return;
  }

  await transport.reply(
    `✅ *Refresh Harga Selesai!*\n\n` +
      `• Produk diperbarui: *${result.successCount}*\n` +
      `• Produk tidak tersedia dihapus: *${result.deletedCount}*\n` +
      `• Gagal diproses: *${result.failureCount}*`,
    TG_ADMIN_CONFIG_BUTTONS
  );
}

async function sendMarginMenu(
  transport: TelegramReplyTransport,
  admin: ResolvedAdmin,
  userId: string,
  dryRun: boolean
): Promise<void> {
  if (!checkAdminPermission(admin, 'margins:write')) {
    await transport.reply('Maaf, izin margins:write diperlukan untuk mengatur margin.', TG_ADMIN_CONFIG_BUTTONS);
    return;
  }
  clearTelegramAdminSession(userId, dryRun);
  await transport.reply(
    `💹 *Set Margin Global*\n\n` +
      `Margin global saat ini: *${formatCurrentMarginLabel()}*\n` +
      `Perubahan margin akan menghitung ulang harga jual produk untuk transaksi baru.\n\n` +
      `Pilih tipe margin yang ingin digunakan:`,
    [
      [
        { text: '💵 Nominal Tetap (Rp)', callbackData: 'ADMIN_CFG_MARGIN_FIXED' },
        { text: '📈 Persentase (%)', callbackData: 'ADMIN_CFG_MARGIN_PERCENT' },
      ],
      [{ text: '🔙 Menu Konfigurasi', callbackData: 'ADMIN_CONFIG_MENU' }],
    ]
  );
}

async function sendBalancePrompt(
  transport: TelegramReplyTransport,
  admin: ResolvedAdmin,
  userId: string,
  dryRun: boolean
): Promise<void> {
  const canBalance =
    checkAdminPermission(admin, 'refunds:adjust') || checkAdminPermission(admin, 'refunds:request');
  if (!canBalance) {
    await transport.reply(
      'Maaf, izin refunds:request / refunds:adjust diperlukan untuk mengatur Kredit Refund Internal user.',
      TG_ADMIN_CONFIG_BUTTONS
    );
    return;
  }
  setTelegramAdminSession(userId, { mode: 'AWAITING_BALANCE_ADJUSTMENT', updatedAt: Date.now() }, dryRun);
  const approvalNote =
    admin.role === 'OWNER'
      ? 'Anda login sebagai *OWNER* di Telegram — penyesuaian akan langsung disetujui otomatis.'
      : 'Permintaan Anda akan otomatis dikirim ke *Telegram Owner* untuk persetujuan (ACC) terlebih dahulu.';
  await transport.reply(
    `💳 *Set Saldo User (Kredit Refund Internal)*\n\n` +
      `${approvalNote}\n\n` +
      `Kirim pesan dengan format:\n` +
      `<NO_WA / TG_ID / USERNAME> <+NOMINAL|-NOMINAL> <alasan min 5 huruf>\n\n` +
      `Contoh:\n` +
      `• 6281234567890 +25000 Kompensasi gangguan produk\n` +
      `• 8686345389 -10000 Koreksi saldo manual`,
    CANCEL_TO_CONFIG_BUTTONS
  );
}

const TOPUP_PRESET_AMOUNTS = [10_000, 25_000, 50_000, 100_000, 250_000, 500_000];

function parseTopUpAmountToken(raw: string): number {
  const cleaned = raw.trim().replace(/^[+Rp\s]+/i, '').replace(/[.,](?=\d{3}(?:\D|$))/g, '');
  const val = Number(cleaned);
  return Number.isFinite(val) ? Math.round(val) : NaN;
}

async function executeAdminTopUp(
  transport: TelegramReplyTransport,
  admin: ResolvedAdmin,
  params: {
    customerId: number;
    amount: number;
    reason?: string;
  },
  userId: string,
  dryRun: boolean
): Promise<void> {
  const canTopUp =
    checkAdminPermission(admin, 'refunds:adjust') || checkAdminPermission(admin, 'refunds:request');
  if (!canTopUp) {
    await transport.reply('Maaf, izin refunds:request / refunds:adjust diperlukan untuk top up saldo user.', TG_ADMIN_MENU_BUTTONS);
    return;
  }

  clearTelegramAdminSession(userId, dryRun);

  if (!Number.isFinite(params.amount) || params.amount < 1 || params.amount > 100_000_000) {
    await transport.reply('⚠️ Nominal top up harus antara Rp1 hingga Rp100.000.000.', TG_ADMIN_MENU_BUTTONS);
    return;
  }

  const amount = Math.round(params.amount);
  const rawReason = (params.reason || '').trim();
  if (rawReason.length > 0 && rawReason.length < 5) {
    await transport.reply('⚠️ Catatan top up minimal 5 karakter (atau kosongkan untuk otomatis).', TG_ADMIN_MENU_BUTTONS);
    return;
  }
  const reason = rawReason || `Top up saldo oleh Admin (${admin.name})`;
  const currentBal = getCustomerRefundCreditTotal(params.customerId);
  const displayId = resolveCustomerDisplayId(params.customerId);

  if (dryRun) {
    await transport.reply(
      `➕ *[Mode Demo] Top Up Saldo User*\n\n` +
        `• User: *${displayId}*\n` +
        `• Nominal Top Up: *+Rp${amount.toLocaleString('id-ID')}*\n` +
        `• Estimasi Saldo: Rp${currentBal.toLocaleString('id-ID')} -> *Rp${(currentBal + amount).toLocaleString('id-ID')}*\n` +
        `• Catatan: ${reason}\n` +
        `• Status Demo: ${admin.role === 'OWNER' ? 'Auto-ACC Owner Telegram' : 'Menunggu ACC Owner via Telegram'}\n\n_[Mode Demo: tidak menulis ke database]_`,
      TG_ADMIN_MENU_BUTTONS
    );
    return;
  }

  try {
    const res = submitBalanceAdjustment(
      {
        customerId: params.customerId,
        entryType: 'MANUAL_ADJUSTMENT_CREDIT',
        amount,
        reason,
        kind: 'TOPUP',
      },
      {
        id: adminActor(admin).id,
        role: admin.role,
        platform: 'TELEGRAM',
        telegramUserId: admin.platformUserId,
      }
    );

    if (res.autoApproved) {
      await transport.reply(
        `✅ *Top Up Saldo User Berhasil (Auto-ACC Owner)!*\n\n` +
          `• User: *${res.customerDisplayId}*\n` +
          `• Nominal Top Up: *+Rp${amount.toLocaleString('id-ID')}*\n` +
          `• Saldo Sebelumnya: Rp${(res.balanceBefore ?? 0).toLocaleString('id-ID')}\n` +
          `• Saldo Terbaru: *Rp${(res.balanceAfter ?? 0).toLocaleString('id-ID')}*\n` +
          `• ID Request: ${res.requestId}\n` +
          `• ID Ledger: ${res.ledgerId}\n` +
          `• Catatan: ${reason}`,
        TG_ADMIN_MENU_BUTTONS
      );
      return;
    }

    await transport.reply(
      `⏳ *Permintaan Top Up Saldo Dikirim ke Owner!*\n\n` +
        `• ID Request: *${res.requestId}*\n` +
        `• User: *${res.customerDisplayId}*\n` +
        `• Nominal Top Up: *+Rp${amount.toLocaleString('id-ID')}*\n` +
        `• Catatan: ${reason}\n\n` +
        `Menunggu persetujuan (ACC) Owner melalui akun Telegram Owner.`,
      TG_ADMIN_MENU_BUTTONS
    );
  } catch (err) {
    await transport.reply(
      `❌ Gagal memproses top up saldo user: ${err instanceof Error ? err.message : 'kesalahan tidak diketahui'}`,
      TG_ADMIN_MENU_BUTTONS
    );
  }
}

async function sendTopUpUserPrompt(
  transport: TelegramReplyTransport,
  admin: ResolvedAdmin,
  userId: string,
  dryRun: boolean
): Promise<void> {
  const canTopUp =
    checkAdminPermission(admin, 'refunds:adjust') || checkAdminPermission(admin, 'refunds:request');
  if (!canTopUp) {
    await transport.reply(
      'Maaf, izin refunds:request / refunds:adjust diperlukan untuk top up saldo user.',
      TG_ADMIN_MENU_BUTTONS
    );
    return;
  }
  setTelegramAdminSession(userId, { mode: 'AWAITING_TOPUP_USER', updatedAt: Date.now() }, dryRun);
  const approvalNote =
    admin.role === 'OWNER'
      ? 'Anda login sebagai *OWNER* di Telegram — top up akan langsung masuk (Auto-ACC).'
      : 'Permintaan top up akan otomatis dikirim ke *Telegram Owner* untuk persetujuan (ACC).';
  await transport.reply(
    `➕ *Top Up Saldo User*\n\n` +
      `${approvalNote}\n\n` +
      `Kirim *No WA / ID Telegram / Username* user tujuan:\n` +
      `• Contoh 1 (pilih nominal): \`6281234567890\` atau \`8686345389\`\n` +
      `• Contoh 2 (langsung proses): \`6281234567890 50000 Transfer BCA\``,
    CANCEL_TO_ADMIN_BUTTONS
  );
}

async function promptTopUpAmountSelection(
  transport: TelegramReplyTransport,
  admin: ResolvedAdmin,
  customerId: number,
  userId: string,
  dryRun: boolean
): Promise<void> {
  const currentBal = getCustomerRefundCreditTotal(customerId);
  const displayId = resolveCustomerDisplayId(customerId);
  setTelegramAdminSession(
    userId,
    {
      mode: 'AWAITING_TOPUP_AMOUNT',
      targetCustomerId: customerId,
      targetDisplayId: displayId,
      currentBalance: currentBal,
      updatedAt: Date.now(),
    },
    dryRun
  );

  const presetRows: TelegramInlineButton[][] = [];
  for (let i = 0; i < TOPUP_PRESET_AMOUNTS.length; i += 2) {
    presetRows.push(
      TOPUP_PRESET_AMOUNTS.slice(i, i + 2).map((amt) => ({
        text: `➕ Rp${amt.toLocaleString('id-ID')}`,
        callbackData: `ADMIN_TOPUP_EXEC_${customerId}_${amt}`,
      }))
    );
  }
  presetRows.push([{ text: '🔄 Ganti User Tujuan', callbackData: 'ADMIN_TOPUP_MENU' }]);
  presetRows.push([{ text: '❌ Batal / Panel Admin', callbackData: 'ADMIN_PANEL' }]);

  await transport.reply(
    `💳 *Pilih Nominal Top Up Saldo*\n\n` +
      `• User Tujuan: *${displayId}*\n` +
      `• Saldo Saat Ini: *Rp${currentBal.toLocaleString('id-ID')}*\n` +
      `• Approval: ${admin.role === 'OWNER' ? 'Auto-ACC Owner' : 'Butuh ACC Telegram Owner'}\n\n` +
      `Tap tombol nominal di bawah, atau ketik nominal manual (contoh: \`75000\` atau \`75000 Transfer Mandiri\`):`,
    presetRows
  );
}

async function applyTopUpUserInput(
  transport: TelegramReplyTransport,
  admin: ResolvedAdmin,
  rawText: string,
  userId: string,
  dryRun: boolean
): Promise<void> {
  const canTopUp =
    checkAdminPermission(admin, 'refunds:adjust') || checkAdminPermission(admin, 'refunds:request');
  if (!canTopUp) {
    clearTelegramAdminSession(userId, dryRun);
    await transport.reply('Maaf, izin refunds:request / refunds:adjust diperlukan.', TG_ADMIN_MENU_BUTTONS);
    return;
  }

  const tokens = rawText.trim().split(/\s+/);
  const identifier = tokens[0] || '';
  const found = findCustomerByIdentifier(identifier);
  if (!found) {
    clearTelegramAdminSession(userId, dryRun);
    await transport.reply(
      `❌ User "${identifier}" tidak ditemukan.\nPastikan user sudah pernah chat bot atau masukkan Nomor WA / ID Telegram yang benar.`,
      [
        [{ text: '🔄 Coba Lagi Top Up', callbackData: 'ADMIN_TOPUP_MENU' }],
        [{ text: '🔙 Kembali ke Admin', callbackData: 'ADMIN_PANEL' }],
      ]
    );
    return;
  }

  if (tokens.length === 1) {
    await promptTopUpAmountSelection(transport, admin, found.customer.id, userId, dryRun);
    return;
  }

  const amount = parseTopUpAmountToken(tokens[1]);
  if (!Number.isFinite(amount) || amount <= 0) {
    clearTelegramAdminSession(userId, dryRun);
    await transport.reply(
      '⚠️ Nominal tidak valid. Contoh: `/topup 6281234567890 50000 Transfer BCA`',
      [
        [{ text: '🔄 Coba Lagi Top Up', callbackData: 'ADMIN_TOPUP_MENU' }],
        [{ text: '🔙 Kembali ke Admin', callbackData: 'ADMIN_PANEL' }],
      ]
    );
    return;
  }

  const reason = tokens.slice(2).join(' ').trim() || undefined;
  await executeAdminTopUp(
    transport,
    admin,
    { customerId: found.customer.id, amount, reason },
    userId,
    dryRun
  );
}

async function applyTopUpAmountInput(
  transport: TelegramReplyTransport,
  admin: ResolvedAdmin,
  targetCustomerId: number,
  rawText: string,
  userId: string,
  dryRun: boolean
): Promise<void> {
  const tokens = rawText.trim().split(/\s+/);
  const amount = parseTopUpAmountToken(tokens[0] || '');
  if (!Number.isFinite(amount) || amount <= 0) {
    clearTelegramAdminSession(userId, dryRun);
    await transport.reply(
      '⚠️ Nominal top up tidak valid. Masukkan angka positif (contoh: `50000` atau `50000 Transfer BCA`).',
      [
        [{ text: '🔄 Ulangi Top Up', callbackData: 'ADMIN_TOPUP_MENU' }],
        [{ text: '🔙 Kembali ke Admin', callbackData: 'ADMIN_PANEL' }],
      ]
    );
    return;
  }
  const reason = tokens.slice(1).join(' ').trim() || undefined;
  await executeAdminTopUp(
    transport,
    admin,
    { customerId: targetCustomerId, amount, reason },
    userId,
    dryRun
  );
}

async function sendVoucherPrompt(
  transport: TelegramReplyTransport,
  admin: ResolvedAdmin,
  userId: string,
  dryRun: boolean
): Promise<void> {
  if (!checkAdminPermission(admin, 'coupons:write')) {
    await transport.reply('Maaf, izin coupons:write diperlukan untuk membuat voucher.', TG_ADMIN_CONFIG_BUTTONS);
    return;
  }
  setTelegramAdminSession(userId, { mode: 'AWAITING_VOUCHER_CREATE', updatedAt: Date.now() }, dryRun);
  await transport.reply(
    `🎟️ *Buat Voucher Promo Baru*\n\n` +
      `Kirim pesan dengan format:\n` +
      `<KODE> <FIXED|PERCENT> <NILAI> <HARI_AKTIF> [MIN_BELANJA] [MAKS_DISKON] [NAMA_VOUCHER]\n\n` +
      `Contoh:\n` +
      `• HEMAT5K FIXED 5000 30\n` +
      `• DISKON10 PERCENT 10 7 25000 5000 Promo Akhir Pekan`,
    CANCEL_TO_CONFIG_BUTTONS
  );
}

async function sendWaBotMenu(
  transport: TelegramReplyTransport,
  admin: ResolvedAdmin,
  userId: string,
  dryRun: boolean
): Promise<void> {
  if (!checkAdminPermission(admin, 'bots:read')) {
    await transport.reply('Maaf, izin bots:read diperlukan untuk melihat status Bot WhatsApp.', TG_ADMIN_CONFIG_BUTTONS);
    return;
  }
  clearTelegramAdminSession(userId, dryRun);
  const status = whatsappService.getStatus();
  await transport.reply(
    `🤖 *Pengaturan Bot WhatsApp*\n\n` +
      `• Status: *${status.state}*\n` +
      `• Aktif (.env): ${status.enabled ? 'Ya' : 'Tidak'}\n` +
      `• Sesi Tersimpan: ${status.hasSavedSession ? 'Ada' : 'Belum ada'}\n` +
      `• Percobaan Reconnect: ${status.reconnectAttempts}\n` +
      (status.lastError ? `• Error Terakhir: ${status.lastError}\n` : '') +
      `\nPilih aksi Bot WhatsApp:`,
    [
      [
        { text: '🔄 Reconnect WA', callbackData: 'ADMIN_WA_RECONNECT' },
        { text: '🧹 Reset Sesi WA', callbackData: 'ADMIN_WA_RESET' },
      ],
      [{ text: '🔑 Minta Pairing Code', callbackData: 'ADMIN_WA_PAIRING' }],
      [{ text: '🔙 Menu Konfigurasi', callbackData: 'ADMIN_CONFIG_MENU' }],
    ]
  );
}

async function applyGlobalDescriptionInput(
  transport: TelegramReplyTransport,
  admin: ResolvedAdmin,
  text: string,
  userId: string,
  dryRun: boolean
): Promise<void> {
  if (!checkAdminPermission(admin, 'settings:write')) {
    await transport.reply('Maaf, izin settings:write diperlukan.', TG_ADMIN_CONFIG_BUTTONS);
    return;
  }
  clearTelegramAdminSession(userId, dryRun);
  const clean = text.trim();
  const isClear = !clean || clean === '-';
  if (dryRun) {
    await transport.reply(
      `🌐 *[Mode Demo] Deskripsi Konfirmasi Global*\n` +
        (isClear
          ? 'Deskripsi global akan dikosongkan (mode demo tidak mengubah database).'
          : `Deskripsi global akan diatur menjadi: "${clean}" (mode demo tidak mengubah database).`),
      TG_ADMIN_CONFIG_BUTTONS
    );
    return;
  }
  try {
    const saved = setConfirmationDescription(isClear ? null : clean, adminActor(admin));
    await transport.reply(
      saved
        ? `✅ Deskripsi konfirmasi global berhasil disimpan:\n"${saved}"`
        : '✅ Deskripsi konfirmasi global berhasil dikosongkan.',
      TG_ADMIN_CONFIG_BUTTONS
    );
  } catch (err) {
    await transport.reply(
      `❌ Gagal menyimpan deskripsi global: ${err instanceof Error ? err.message : 'kesalahan tidak diketahui'}`,
      TG_ADMIN_CONFIG_BUTTONS
    );
  }
}

async function applyProductDescriptionInput(
  transport: TelegramReplyTransport,
  admin: ResolvedAdmin,
  rawText: string,
  userId: string,
  dryRun: boolean
): Promise<void> {
  if (!checkAdminPermission(admin, 'products:write')) {
    await transport.reply('Maaf, izin products:write diperlukan.', TG_ADMIN_CONFIG_BUTTONS);
    return;
  }
  clearTelegramAdminSession(userId, dryRun);
  let sku = '';
  let desc = '';
  const pipeIdx = rawText.indexOf('|');
  if (pipeIdx !== -1) {
    sku = rawText.slice(0, pipeIdx).trim();
    desc = rawText.slice(pipeIdx + 1).trim();
  } else {
    const tokens = rawText.trim().split(/\s+/);
    sku = tokens[0] || '';
    desc = tokens.slice(1).join(' ').trim();
  }

  if (!sku || !desc) {
    await transport.reply(
      '⚠️ Format salah. Gunakan: `<SKU> | <deskripsi baru>` (contoh: `TSEL10 | Proses 1-5 menit`) atau `<SKU> | -` untuk menghapus.',
      TG_ADMIN_CONFIG_BUTTONS
    );
    return;
  }

  const product = getProductBySkuOrId(sku);
  if (!product) {
    await transport.reply(`❌ Produk dengan SKU "${sku}" tidak ditemukan.`, TG_ADMIN_CONFIG_BUTTONS);
    return;
  }

  const isClear = desc === '-';
  if (dryRun) {
    await transport.reply(
      `📦 *[Mode Demo] Deskripsi Produk ${product.sku}*\n` +
        (isClear
          ? `Deskripsi produk *${product.name}* akan dihapus (mode demo tidak mengubah database).`
          : `Deskripsi produk *${product.name}* akan diatur menjadi: "${desc}" (mode demo tidak mengubah database).`),
      TG_ADMIN_CONFIG_BUTTONS
    );
    return;
  }

  try {
    const updated = updateProductDescription(product.sku, isClear ? null : desc, adminActor(admin));
    await transport.reply(
      updated.description
        ? `✅ Deskripsi produk *${updated.name}* (${updated.sku}) disimpan:\n"${updated.description}"`
        : `✅ Deskripsi produk *${updated.name}* (${updated.sku}) berhasil dihapus.`,
      TG_ADMIN_CONFIG_BUTTONS
    );
  } catch (err) {
    await transport.reply(
      `❌ Gagal mengubah deskripsi produk: ${err instanceof Error ? err.message : 'kesalahan tidak diketahui'}`,
      TG_ADMIN_CONFIG_BUTTONS
    );
  }
}

async function applyMarginInput(
  transport: TelegramReplyTransport,
  admin: ResolvedAdmin,
  marginType: 'FIXED' | 'PERCENT',
  rawText: string,
  userId: string,
  dryRun: boolean
): Promise<void> {
  if (!checkAdminPermission(admin, 'margins:write')) {
    await transport.reply('Maaf, izin margins:write diperlukan.', TG_ADMIN_CONFIG_BUTTONS);
    return;
  }
  clearTelegramAdminSession(userId, dryRun);
  const tokens = rawText.trim().split(/\s+/);
  const val = Number(tokens[0]?.replace(',', '.'));
  const maxVal = tokens[1] ? Number(tokens[1]) : null;
  if (!Number.isFinite(val) || val < 0) {
    await transport.reply(
      `⚠️ Nilai margin tidak valid. Contoh: ${marginType === 'FIXED' ? '1500' : '5 atau 5 3000'}`,
      TG_ADMIN_CONFIG_BUTTONS
    );
    return;
  }
  if (maxVal !== null && (!Number.isFinite(maxVal) || maxVal < 0)) {
    await transport.reply('⚠️ Nilai maksimal margin (Rp) tidak valid.', TG_ADMIN_CONFIG_BUTTONS);
    return;
  }
  const appliedMax = marginType === 'PERCENT' ? maxVal : null;
  if (dryRun) {
    const label =
      marginType === 'PERCENT'
        ? `${val}%${appliedMax !== null ? ` (maks. Rp${Math.round(appliedMax).toLocaleString('id-ID')})` : ''}`
        : `Rp${Math.round(val).toLocaleString('id-ID')}`;
    await transport.reply(
      `💹 *[Mode Demo] Set Margin Global*\nMargin global akan diubah ke *${label}* (mode demo tidak mengubah database).`,
      TG_ADMIN_CONFIG_BUTTONS
    );
    return;
  }

  try {
    const res = setGlobalMargin(marginType, val, adminActor(admin), appliedMax);
    await transport.reply(
      `✅ *Margin Global Berhasil Diperbarui!*\n\n` +
        `• Margin Baru: *${formatCurrentMarginLabel()}*\n` +
        `• Produk Dihitung Ulang: *${res.updatedProducts}* produk`,
      TG_ADMIN_CONFIG_BUTTONS
    );
  } catch (err) {
    await transport.reply(
      `❌ Gagal menyimpan margin: ${err instanceof Error ? err.message : 'kesalahan tidak diketahui'}`,
      TG_ADMIN_CONFIG_BUTTONS
    );
  }
}

async function applyBalanceInput(
  transport: TelegramReplyTransport,
  admin: ResolvedAdmin,
  rawText: string,
  userId: string,
  dryRun: boolean
): Promise<void> {
  const canBalance =
    checkAdminPermission(admin, 'refunds:adjust') || checkAdminPermission(admin, 'refunds:request');
  if (!canBalance) {
    await transport.reply('Maaf, izin refunds:request / refunds:adjust diperlukan.', TG_ADMIN_CONFIG_BUTTONS);
    return;
  }
  clearTelegramAdminSession(userId, dryRun);
  const tokens = rawText.trim().split(/\s+/);
  if (tokens.length < 3) {
    await transport.reply(
      '⚠️ Format salah. Gunakan: `<NO_WA/TG_ID/USERNAME> <+NOMINAL|-NOMINAL> <alasan min 5 huruf>`',
      TG_ADMIN_CONFIG_BUTTONS
    );
    return;
  }
  const [identifier, nominalToken, ...reasonParts] = tokens;
  const isDebit = nominalToken.startsWith('-');
  const parsedAmount = Number(nominalToken.replace(/^[+-]/, ''));
  const reason = reasonParts.join(' ').trim();

  if (!Number.isFinite(parsedAmount) || parsedAmount <= 0) {
    await transport.reply('⚠️ Nominal harus angka positif (diawali + atau -, misal +25000 / -10000).', TG_ADMIN_CONFIG_BUTTONS);
    return;
  }
  if (reason.length < 5) {
    await transport.reply('⚠️ Alasan penyesuaian wajib diisi minimal 5 karakter.', TG_ADMIN_CONFIG_BUTTONS);
    return;
  }

  const found = findCustomerByIdentifier(identifier);
  if (!found) {
    await transport.reply(
      `❌ User "${identifier}" tidak ditemukan. Masukkan Nomor WA (628...) atau ID Telegram user.`,
      TG_ADMIN_CONFIG_BUTTONS
    );
    return;
  }

  const amount = Math.round(parsedAmount);
  const currentBal = getCustomerRefundCreditTotal(found.customer.id);
  const displayId = resolveCustomerDisplayId(found.customer.id);
  const entryType = isDebit ? 'MANUAL_ADJUSTMENT_DEBIT' : 'MANUAL_ADJUSTMENT_CREDIT';
  const nextBal = isDebit ? currentBal - amount : currentBal + amount;
  if (nextBal < 0) {
    await transport.reply(
      `⚠️ Penyesuaian ditolak: saldo user ${displayId} saat ini Rp${currentBal.toLocaleString('id-ID')} dan tidak boleh menjadi negatif.`,
      TG_ADMIN_CONFIG_BUTTONS
    );
    return;
  }

  if (dryRun) {
    await transport.reply(
      `💳 *[Mode Demo] Set Saldo Kredit Refund Internal*\n` +
        `• Akun: *${displayId}*\n` +
        `• Aksi: ${isDebit ? `Kurangi -Rp${amount.toLocaleString('id-ID')}` : `Tambah +Rp${amount.toLocaleString('id-ID')}`}\n` +
        `• Estimasi Saldo: Rp${currentBal.toLocaleString('id-ID')} -> Rp${nextBal.toLocaleString('id-ID')}\n` +
        `• Alasan: ${reason}\n` +
        `• Status Demo: ${admin.role === 'OWNER' ? 'Auto-ACC Owner Telegram' : 'Menunggu ACC Owner via Telegram'}\n\n_[Mode Demo: tidak menulis ke refund_ledger]_`,
      TG_ADMIN_CONFIG_BUTTONS
    );
    return;
  }

  try {
    const res = submitBalanceAdjustment(
      {
        customerId: found.customer.id,
        entryType,
        amount,
        reason,
      },
      {
        id: adminActor(admin).id,
        role: admin.role,
        platform: 'TELEGRAM',
        telegramUserId: admin.platformUserId,
      }
    );

    if (res.autoApproved) {
      await transport.reply(
        `✅ *Saldo Kredit Refund Internal Diperbarui (Auto-ACC Owner)!*\n\n` +
          `• Akun: *${res.customerDisplayId}*\n` +
          `• ID Request: ${res.requestId}\n` +
          `• ID Ledger: ${res.ledgerId}\n` +
          `• Saldo Sebelumnya: Rp${(res.balanceBefore ?? 0).toLocaleString('id-ID')}\n` +
          `• Saldo Terbaru: *Rp${(res.balanceAfter ?? 0).toLocaleString('id-ID')}*\n` +
          `• Alasan: ${reason}`,
        TG_ADMIN_CONFIG_BUTTONS
      );
      return;
    }

    await transport.reply(
      `⏳ *Permintaan Penyesuaian Saldo Dikirim ke Owner!*\n\n` +
        `• ID Request: *${res.requestId}*\n` +
        `• Akun User: *${res.customerDisplayId}*\n` +
        `• Nominal: ${isDebit ? `-Rp${amount.toLocaleString('id-ID')}` : `+Rp${amount.toLocaleString('id-ID')}`}\n` +
        `• Alasan: ${reason}\n\n` +
        `Menunggu persetujuan (ACC) Owner melalui akun Telegram Owner.`,
      TG_ADMIN_CONFIG_BUTTONS
    );
  } catch (err) {
    await transport.reply(
      `❌ Gagal memproses penyesuaian saldo user: ${err instanceof Error ? err.message : 'kesalahan tidak diketahui'}`,
      TG_ADMIN_CONFIG_BUTTONS
    );
  }
}

async function applyVoucherInput(
  transport: TelegramReplyTransport,
  admin: ResolvedAdmin,
  rawText: string,
  userId: string,
  dryRun: boolean
): Promise<void> {
  if (!checkAdminPermission(admin, 'coupons:write')) {
    await transport.reply('Maaf, izin coupons:write diperlukan.', TG_ADMIN_CONFIG_BUTTONS);
    return;
  }
  clearTelegramAdminSession(userId, dryRun);
  const tokens = rawText.trim().split(/\s+/);
  if (tokens.length < 4) {
    await transport.reply(
      '⚠️ Format salah. Gunakan: `<KODE> <FIXED|PERCENT> <NILAI> <HARI_AKTIF> [MIN_BELANJA] [MAKS_DISKON] [NAMA_VOUCHER]`',
      TG_ADMIN_CONFIG_BUTTONS
    );
    return;
  }

  const code = tokens[0].toUpperCase();
  const typeRaw = tokens[1].toUpperCase();
  if (typeRaw !== 'FIXED' && typeRaw !== 'PERCENT') {
    await transport.reply('⚠️ Jenis diskon wajib FIXED atau PERCENT.', TG_ADMIN_CONFIG_BUTTONS);
    return;
  }
  const discountType = typeRaw;
  const discountValue = Number(tokens[2]);
  const activeDays = Number(tokens[3]);
  const minPurchase = tokens[4] ? Number(tokens[4]) : 0;
  const maxDiscount = tokens[5] && Number(tokens[5]) > 0 ? Number(tokens[5]) : null;
  const name = tokens.slice(6).join(' ').trim() || `Promo ${code}`;

  if (!Number.isFinite(discountValue) || discountValue <= 0) {
    await transport.reply('⚠️ Nilai diskon harus angka lebih dari 0.', TG_ADMIN_CONFIG_BUTTONS);
    return;
  }
  if (!Number.isFinite(activeDays) || activeDays < 1 || activeDays > 3650) {
    await transport.reply('⚠️ Durasi hari aktif wajib antara 1 hingga 3650 hari.', TG_ADMIN_CONFIG_BUTTONS);
    return;
  }

  const now = new Date();
  const startsAt = now.toISOString();
  const expiresAt = new Date(now.getTime() + Math.round(activeDays) * 86_400_000).toISOString();

  if (dryRun) {
    await transport.reply(
      `🎟️ *[Mode Demo] Buat Voucher Baru*\n` +
        `• Kode: *${code}*\n` +
        `• Nama: ${name}\n` +
        `• Diskon: ${discountType === 'PERCENT' ? `${discountValue}%` : `Rp${discountValue.toLocaleString('id-ID')}`}\n` +
        `• Masa Berlaku: ${Math.round(activeDays)} hari\n\n_[Mode Demo: tidak disimpan ke database]_`,
      TG_ADMIN_CONFIG_BUTTONS
    );
    return;
  }

  try {
    const created = createCoupon(
      {
        code,
        name,
        discountType,
        discountValue,
        minPurchase: Number.isFinite(minPurchase) && minPurchase >= 0 ? minPurchase : 0,
        maxDiscount: discountType === 'PERCENT' ? maxDiscount : null,
        startsAt,
        expiresAt,
      },
      adminActor(admin)
    );
    await transport.reply(
      `✅ *Voucher Berhasil Dibuat!*\n\n` +
        `• Kode: *${created.code}*\n` +
        `• Nama: ${created.name}\n` +
        `• Potongan: ${created.discount_type === 'PERCENT' ? `${created.discount_value}%${created.max_discount ? ` (maks. Rp${created.max_discount.toLocaleString('id-ID')})` : ''}` : `Rp${created.discount_value.toLocaleString('id-ID')}`}\n` +
        `• Min. Belanja: Rp${created.min_purchase.toLocaleString('id-ID')}\n` +
        `• Aktif selama: ${Math.round(activeDays)} hari (${config.timezone})`,
      TG_ADMIN_CONFIG_BUTTONS
    );
  } catch (err) {
    await transport.reply(
      `❌ Gagal membuat voucher: ${err instanceof Error ? err.message : 'kesalahan tidak diketahui'}`,
      TG_ADMIN_CONFIG_BUTTONS
    );
  }
}

async function applyWaPairingInput(
  transport: TelegramReplyTransport,
  admin: ResolvedAdmin,
  rawPhone: string,
  userId: string,
  dryRun: boolean
): Promise<void> {
  if (!checkAdminPermission(admin, 'bots:pairing')) {
    await transport.reply('Maaf, izin bots:pairing diperlukan.', TG_ADMIN_CONFIG_BUTTONS);
    return;
  }
  clearTelegramAdminSession(userId, dryRun);
  const digits = rawPhone.replace(/\D/g, '');
  if (digits.length < 10 || digits.length > 16) {
    await transport.reply('⚠️ Nomor WhatsApp tidak valid. Gunakan format internasional, contoh: 6281234567890.', TG_ADMIN_CONFIG_BUTTONS);
    return;
  }
  if (dryRun) {
    await transport.reply(
      `🔑 *[Mode Demo] Pairing Code WhatsApp*\nTarget: ${digits}\nKode Demo: *DEMO-PAIR*\n\n_[Mode Demo: tidak memanggil koneksi WhatsApp live]_`,
      TG_ADMIN_CONFIG_BUTTONS
    );
    return;
  }
  try {
    const code = await whatsappService.requestPairingCode(digits);
    recordAuditLog({
      actorId: adminActor(admin).id,
      actorRole: admin.role,
      action: 'TG_ADMIN_WA_PAIRING_CODE',
      targetType: 'BOT_WHATSAPP',
      details: { targetLength: digits.length },
    });
    await transport.reply(
      `✅ *Pairing Code WhatsApp Berhasil Dibuat!*\n\n` +
        `Nomor: ${digits}\n` +
        `Kode Pairing: *${code}*\n\n` +
        `Masukkan kode di WhatsApp → Perangkat Tertaut → Tautkan dengan Nomor Telepon.`,
      TG_ADMIN_CONFIG_BUTTONS
    );
  } catch (err) {
    await transport.reply(
      `❌ Gagal meminta Pairing Code WhatsApp: ${err instanceof Error ? err.message : 'pastikan bot WA dalam kondisi waiting/connecting'}`,
      TG_ADMIN_CONFIG_BUTTONS
    );
  }
}

export async function handleTelegramAdminConfigCallback(params: {
  data: string;
  transport: TelegramReplyTransport;
  admin: ResolvedAdmin;
  userId: string;
  dryRun: boolean;
}): Promise<boolean> {
  const { data, transport, admin, userId, dryRun } = params;

  if (data === 'ADMIN_PANEL') {
    await sendTelegramAdminPanel(transport, admin, userId, dryRun);
    return true;
  }
  if (data === 'ADMIN_TOPUP_MENU') {
    await sendTopUpUserPrompt(transport, admin, userId, dryRun);
    return true;
  }
  if (data.startsWith('ADMIN_TOPUP_EXEC_')) {
    const rest = data.slice('ADMIN_TOPUP_EXEC_'.length);
    const parts = rest.split('_');
    const customerId = Number(parts[0]);
    const amount = Number(parts[1]);
    if (!Number.isInteger(customerId) || customerId <= 0 || !Number.isFinite(amount) || amount <= 0) {
      await transport.reply('⚠️ Parameter top up tidak valid.', TG_ADMIN_MENU_BUTTONS);
      return true;
    }
    await executeAdminTopUp(
      transport,
      admin,
      { customerId, amount, reason: `Top up saldo oleh Admin (${admin.name})` },
      userId,
      dryRun
    );
    return true;
  }
  if (data === 'ADMIN_DIGI_BALANCE') {
    await sendDigiflazzBalancePanel(transport, admin, dryRun);
    return true;
  }
  if (data === 'ADMIN_CONFIG_MENU') {
    await sendTelegramAdminConfigMenu(transport, admin, userId, dryRun);
    return true;
  }
  if (data === 'ADMIN_CFG_DESC') {
    await sendDescriptionMenu(transport, admin, userId, dryRun);
    return true;
  }
  if (data === 'ADMIN_CFG_DESC_GLOBAL') {
    if (!checkAdminPermission(admin, 'settings:write')) {
      await transport.reply('Maaf, izin settings:write diperlukan.', TG_ADMIN_CONFIG_BUTTONS);
      return true;
    }
    setTelegramAdminSession(userId, { mode: 'AWAITING_GLOBAL_DESC', updatedAt: Date.now() }, dryRun);
    await transport.reply(
      `🌐 *Ubah Deskripsi Global Konfirmasi*\n\n` +
        `Kirimkan teks keterangan yang ingin ditampilkan pada menu *Konfirmasi Pesanan* semua produk.\n` +
        `Atau kirim *-* untuk mengosongkan.`,
      CANCEL_TO_CONFIG_BUTTONS
    );
    return true;
  }
  if (data === 'ADMIN_CFG_DESC_CLEAR') {
    await applyGlobalDescriptionInput(transport, admin, '-', userId, dryRun);
    return true;
  }
  if (data === 'ADMIN_CFG_DESC_PRODUCT') {
    if (!checkAdminPermission(admin, 'products:write')) {
      await transport.reply('Maaf, izin products:write diperlukan.', TG_ADMIN_CONFIG_BUTTONS);
      return true;
    }
    setTelegramAdminSession(userId, { mode: 'AWAITING_PRODUCT_DESC', updatedAt: Date.now() }, dryRun);
    await transport.reply(
      `📦 *Ubah Deskripsi Produk per SKU*\n\n` +
        `Kirimkan dengan format:\n` +
        `<SKU> | <deskripsi baru>\n\n` +
        `Contoh:\n` +
        `• TSEL10 | Proses otomatis 1-3 menit\n` +
        `• TSEL10 | -  (untuk menghapus deskripsi produk ini)`,
      CANCEL_TO_CONFIG_BUTTONS
    );
    return true;
  }
  if (data === 'ADMIN_CFG_SYNC') {
    await executeRefreshPrices(transport, admin, dryRun);
    return true;
  }
  if (data === 'ADMIN_CFG_MARGIN') {
    await sendMarginMenu(transport, admin, userId, dryRun);
    return true;
  }
  if (data === 'ADMIN_CFG_MARGIN_FIXED' || data === 'ADMIN_CFG_MARGIN_PERCENT') {
    if (!checkAdminPermission(admin, 'margins:write')) {
      await transport.reply('Maaf, izin margins:write diperlukan.', TG_ADMIN_CONFIG_BUTTONS);
      return true;
    }
    const marginType = data === 'ADMIN_CFG_MARGIN_PERCENT' ? 'PERCENT' : 'FIXED';
    setTelegramAdminSession(userId, { mode: 'AWAITING_MARGIN_INPUT', marginType, updatedAt: Date.now() }, dryRun);
    await transport.reply(
      marginType === 'PERCENT'
        ? `📈 *Input Margin Persentase (%)*\n\nKirimkan angka persentase (dan opsional batas maksimal Rp dipisah spasi).\nContoh: *5* atau *5 3000*`
        : `💵 *Input Margin Nominal Tetap (Rp)*\n\nKirimkan angka nominal rupiah.\nContoh: *1500*`,
      CANCEL_TO_CONFIG_BUTTONS
    );
    return true;
  }
  if (data === 'ADMIN_CFG_BALANCE') {
    await sendBalancePrompt(transport, admin, userId, dryRun);
    return true;
  }
  if (data === 'ADMIN_CFG_VOUCHER') {
    await sendVoucherPrompt(transport, admin, userId, dryRun);
    return true;
  }
  if (data === 'ADMIN_CFG_WABOT') {
    await sendWaBotMenu(transport, admin, userId, dryRun);
    return true;
  }
  if (data === 'ADMIN_WA_RECONNECT' || data === 'ADMIN_WA_RESET') {
    if (!checkAdminPermission(admin, 'bots:manage')) {
      await transport.reply('Maaf, izin bots:manage diperlukan.', TG_ADMIN_CONFIG_BUTTONS);
      return true;
    }
    const resetSession = data === 'ADMIN_WA_RESET';
    if (dryRun) {
      await transport.reply(
        `🤖 *[Mode Demo] ${resetSession ? 'Reset Sesi & Reconnect' : 'Reconnect'} Bot WhatsApp*\n` +
          `Simulasi berhasil (mode demo tidak memutus sesi WhatsApp live).`,
        TG_ADMIN_CONFIG_BUTTONS
      );
      return true;
    }
    try {
      await whatsappService.reconnect(resetSession);
      recordAuditLog({
        actorId: adminActor(admin).id,
        actorRole: admin.role,
        action: resetSession ? 'TG_ADMIN_WA_RESET_SESSION' : 'TG_ADMIN_WA_RECONNECT',
        targetType: 'BOT_WHATSAPP',
        details: { resetSession },
      });
      const st = whatsappService.getStatus();
      await transport.reply(
        `✅ ${resetSession ? 'Sesi WhatsApp direset & ' : ''}Bot WhatsApp mulai menyambung ulang.\nStatus saat ini: *${st.state}*`,
        TG_ADMIN_CONFIG_BUTTONS
      );
    } catch (err) {
      await transport.reply(
        `❌ Gagal reconnect Bot WhatsApp: ${err instanceof Error ? err.message : 'kesalahan tidak diketahui'}`,
        TG_ADMIN_CONFIG_BUTTONS
      );
    }
    return true;
  }
  if (data === 'ADMIN_WA_PAIRING') {
    if (!checkAdminPermission(admin, 'bots:pairing')) {
      await transport.reply('Maaf, izin bots:pairing diperlukan.', TG_ADMIN_CONFIG_BUTTONS);
      return true;
    }
    setTelegramAdminSession(userId, { mode: 'AWAITING_WA_PAIRING_PHONE', updatedAt: Date.now() }, dryRun);
    await transport.reply(
      `🔑 *Minta Pairing Code WhatsApp*\n\nKirim nomor WhatsApp bot (awalan 62, contoh: *6281234567890*):`,
      CANCEL_TO_CONFIG_BUTTONS
    );
    return true;
  }

  return false;
}

export async function handleTelegramAdminPendingSessionInput(params: {
  session: TelegramAdminSessionState;
  transport: TelegramReplyTransport;
  admin: ResolvedAdmin | null;
  userId: string;
  text: string;
  dryRun: boolean;
}): Promise<boolean> {
  const { session, transport, admin, userId, text, dryRun } = params;
  if (!admin) {
    clearTelegramAdminSession(userId, dryRun);
    return false;
  }

  const lower = text.trim().toLowerCase();
  if (lower === 'batal' || lower === 'cancel') {
    if (session.mode === 'AWAITING_TOPUP_USER' || session.mode === 'AWAITING_TOPUP_AMOUNT') {
      await sendTelegramAdminPanel(transport, admin, userId, dryRun);
    } else {
      await sendTelegramAdminConfigMenu(transport, admin, userId, dryRun);
    }
    return true;
  }

  if (session.mode === 'AWAITING_GLOBAL_DESC') {
    await applyGlobalDescriptionInput(transport, admin, text, userId, dryRun);
    return true;
  }
  if (session.mode === 'AWAITING_PRODUCT_DESC') {
    await applyProductDescriptionInput(transport, admin, text, userId, dryRun);
    return true;
  }
  if (session.mode === 'AWAITING_MARGIN_INPUT') {
    await applyMarginInput(transport, admin, session.marginType, text, userId, dryRun);
    return true;
  }
  if (session.mode === 'AWAITING_BALANCE_ADJUSTMENT') {
    await applyBalanceInput(transport, admin, text, userId, dryRun);
    return true;
  }
  if (session.mode === 'AWAITING_TOPUP_USER') {
    await applyTopUpUserInput(transport, admin, text, userId, dryRun);
    return true;
  }
  if (session.mode === 'AWAITING_TOPUP_AMOUNT') {
    await applyTopUpAmountInput(transport, admin, session.targetCustomerId, text, userId, dryRun);
    return true;
  }
  if (session.mode === 'AWAITING_VOUCHER_CREATE') {
    await applyVoucherInput(transport, admin, text, userId, dryRun);
    return true;
  }
  if (session.mode === 'AWAITING_WA_PAIRING_PHONE') {
    await applyWaPairingInput(transport, admin, text, userId, dryRun);
    return true;
  }
  return false;
}

export async function handleTelegramAdminConfigSlashCommand(params: {
  cmd: string;
  args: string[];
  transport: TelegramReplyTransport;
  resolveAdmin: () => ResolvedAdmin | null;
  userId: string;
  dryRun: boolean;
}): Promise<boolean> {
  const { cmd, args, transport, resolveAdmin, userId, dryRun } = params;
  const configCmds = new Set([
    'konfigurasi',
    'topup',
    'topup_saldo',
    'saldo_digiflazz',
    'cek_saldo_digiflazz',
    'set_deskripsi',
    'refresh_harga',
    'set_margin',
    'set_saldo',
    'buat_voucher',
    'set_bot_wa',
  ]);
  if (!configCmds.has(cmd)) return false;

  const admin = resolveAdmin();
  if (!admin) {
    await transport.reply(
      'Maaf, akses ditolak karena akun Anda tidak terdaftar sebagai admin.',
      [[{ text: '🏠 Buka Menu Pelanggan', callbackData: 'MAIN_MENU' }]]
    );
    return true;
  }

  if (cmd === 'konfigurasi') {
    await sendTelegramAdminConfigMenu(transport, admin, userId, dryRun);
    return true;
  }
  if (cmd === 'topup' || cmd === 'topup_saldo') {
    if (args.length === 0) {
      await sendTopUpUserPrompt(transport, admin, userId, dryRun);
      return true;
    }
    await applyTopUpUserInput(transport, admin, args.join(' '), userId, dryRun);
    return true;
  }
  if (cmd === 'saldo_digiflazz' || cmd === 'cek_saldo_digiflazz') {
    await sendDigiflazzBalancePanel(transport, admin, dryRun);
    return true;
  }
  if (cmd === 'set_deskripsi') {
    if (args.length === 0) {
      await sendDescriptionMenu(transport, admin, userId, dryRun);
      return true;
    }
    if (args[0].toLowerCase() === 'global') {
      await applyGlobalDescriptionInput(transport, admin, args.slice(1).join(' '), userId, dryRun);
      return true;
    }
    await applyProductDescriptionInput(transport, admin, args.join(' '), userId, dryRun);
    return true;
  }
  if (cmd === 'refresh_harga') {
    await executeRefreshPrices(transport, admin, dryRun);
    return true;
  }
  if (cmd === 'set_margin') {
    if (args.length < 2) {
      await sendMarginMenu(transport, admin, userId, dryRun);
      return true;
    }
    const typeArg = args[0].toUpperCase();
    if (typeArg !== 'FIXED' && typeArg !== 'PERCENT') {
      await transport.reply('⚠️ Gunakan: /set_margin <FIXED|PERCENT> <NILAI> [MAKS_RP]', TG_ADMIN_CONFIG_BUTTONS);
      return true;
    }
    await applyMarginInput(transport, admin, typeArg, args.slice(1).join(' '), userId, dryRun);
    return true;
  }
  if (cmd === 'set_saldo') {
    if (args.length < 3) {
      await sendBalancePrompt(transport, admin, userId, dryRun);
      return true;
    }
    await applyBalanceInput(transport, admin, args.join(' '), userId, dryRun);
    return true;
  }
  if (cmd === 'buat_voucher') {
    if (args.length < 4) {
      await sendVoucherPrompt(transport, admin, userId, dryRun);
      return true;
    }
    await applyVoucherInput(transport, admin, args.join(' '), userId, dryRun);
    return true;
  }
  if (cmd === 'set_bot_wa') {
    const sub = args[0]?.toLowerCase();
    if (!sub) {
      await sendWaBotMenu(transport, admin, userId, dryRun);
      return true;
    }
    if (sub === 'reconnect') {
      await handleTelegramAdminConfigCallback({ data: 'ADMIN_WA_RECONNECT', transport, admin, userId, dryRun });
      return true;
    }
    if (sub === 'reset') {
      await handleTelegramAdminConfigCallback({ data: 'ADMIN_WA_RESET', transport, admin, userId, dryRun });
      return true;
    }
    if (sub === 'pairing' && args[1]) {
      await applyWaPairingInput(transport, admin, args[1], userId, dryRun);
      return true;
    }
    await sendWaBotMenu(transport, admin, userId, dryRun);
    return true;
  }
  return false;
}
