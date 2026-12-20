import { config } from '../config/env';
import {
  DIGIFLAZZ_DEPOSIT_BANKS,
  DIGIFLAZZ_DEPOSIT_CHANNELS,
  DIGIFLAZZ_MAX_DEPOSIT_AMOUNT,
  DIGIFLAZZ_MIN_DEPOSIT_AMOUNT,
  getDepositChannelMeta,
  getSavedDepositOwnerName,
  normalizeDigiflazzDepositBank,
  requestDigiflazzDepositTicket,
  resolveEffectiveDepositOwnerName,
  saveDepositOwnerName,
} from '../integrations/digiflazz.deposit.service';
import { digiflazzService } from '../integrations/digiflazz.service';
import { checkAdminPermission, getAdminBotTransactionReport, type ResolvedAdmin } from '../services/admin.service';
import { recordAuditLog } from '../services/audit.service';
import { listCoupons, submitCouponCreationRequest } from '../services/coupon.service';
import {
  findCustomerByIdentifier,
  formatIdentitiesDisplayId,
  getCustomerProfileSummary,
  getCustomerRefundCreditTotal,
  getTotalBotUsersCount,
  listCustomersDetailed,
  resolveCustomerDisplayId,
} from '../services/customer.service';
import { setGlobalMargin } from '../services/margin.service';
import {
  formatAdminDailyTransactionReport,
  formatAdminServiceStatusReport,
  formatAdminTransactionDetailReport,
  formatAdminTransactionSummaryReport,
} from '../services/notification.service';
import { getGlobalMarginRule, getProductBySkuOrId, listActiveCatalogCategories, listProducts, updateProductDescription } from '../services/product.service';
import { submitBalanceAdjustment } from '../services/refund.service';
import { getConfirmationDescription, isMaintenanceMode, setConfirmationDescription, setMaintenanceMode } from '../services/settings.service';
import { getTransactionDetail } from '../services/transaction.service';
import { getOutboundIpMonitorState } from '../services/outbound-ip-monitor.service';
import { centralScheduler } from '../workers/scheduler';
import {
  clearTelegramAdminSession,
  setTelegramAdminSession,
  type TelegramAdminSessionState,
} from './bot-session';
import type { TelegramInlineButton, TelegramReplyTransport } from './telegram.command-handler';
import { whatsappService } from './whatsapp.service';

// Main /admin panel: strictly structured around 5 categories without clutter
export const TG_ADMIN_MENU_BUTTONS: TelegramInlineButton[][] = [
  [
    { text: '📊 Monitoring', callbackData: 'ADMIN_MON_MENU' },
    { text: '👥 Manajemen', callbackData: 'ADMIN_MGT_MENU' },
  ],
  [
    { text: '⚙️ Konfigurasi', callbackData: 'ADMIN_CONFIG_MENU' },
    { text: '📦 Supplier', callbackData: 'ADMIN_SUP_MENU' },
  ],
  [{ text: '🧭 Navigasi', callbackData: 'ADMIN_NAV_MENU' }],
];

// Category 1: Monitoring
export const TG_ADMIN_MONITORING_BUTTONS: TelegramInlineButton[][] = [
  [
    { text: '📊 Transaksi Terbaru', callbackData: 'ADMIN_TX_1' },
    { text: '📅 Transaksi Hari Ini', callbackData: 'ADMIN_TODAY' },
  ],
  [
    { text: '📈 Statistik Transaksi', callbackData: 'ADMIN_MON_STATS' },
    { text: '🩺 Status Layanan', callbackData: 'ADMIN_STATUS' },
  ],
  [{ text: '🔍 Cari Transaksi', callbackData: 'ADMIN_MON_SEARCH' }],
  [
    { text: '🔙 Kembali ke Admin', callbackData: 'ADMIN_PANEL' },
    { text: '🏠 Menu Pelanggan', callbackData: 'MAIN_MENU' },
  ],
];

// Category 2: Manajemen
export const TG_ADMIN_MANAGEMENT_BUTTONS: TelegramInlineButton[][] = [
  [
    { text: '👥 Manajemen Pengguna', callbackData: 'ADMIN_MGT_USERS' },
    { text: '💳 Pengaturan Saldo User', callbackData: 'ADMIN_CFG_BALANCE' },
  ],
  [
    { text: '📦 Manajemen Produk', callbackData: 'ADMIN_MGT_PRODUCTS' },
    { text: '🎟️ Voucher', callbackData: 'ADMIN_MGT_VOUCHERS' },
  ],
  [
    { text: '🔙 Kembali ke Admin', callbackData: 'ADMIN_PANEL' },
    { text: '🏠 Menu Pelanggan', callbackData: 'MAIN_MENU' },
  ],
];

// Category 3: Konfigurasi
export const TG_ADMIN_CONFIG_BUTTONS: TelegramInlineButton[][] = [
  [
    { text: '📝 Set Deskripsi', callbackData: 'ADMIN_CFG_DESC' },
    { text: '💹 Set Margin', callbackData: 'ADMIN_CFG_MARGIN' },
  ],
  [
    { text: '🔄 Refresh Harga', callbackData: 'ADMIN_CFG_SYNC' },
    { text: '🤖 Set Bot WhatsApp', callbackData: 'ADMIN_CFG_WABOT' },
  ],
  [{ text: '🛠️ Maintenance Mode', callbackData: 'ADMIN_CFG_MAINTENANCE' }],
  [
    { text: '🔙 Kembali ke Admin', callbackData: 'ADMIN_PANEL' },
    { text: '🏠 Menu Pelanggan', callbackData: 'MAIN_MENU' },
  ],
];

// Category 4: Navigasi
export const TG_ADMIN_NAVIGATION_BUTTONS: TelegramInlineButton[][] = [
  [{ text: '🔙 Kembali ke Menu Sebelumnya', callbackData: 'ADMIN_NAV_PREV' }],
  [
    { text: '🛠️ Kembali ke Admin', callbackData: 'ADMIN_PANEL' },
    { text: '🏠 Menu Pelanggan', callbackData: 'MAIN_MENU' },
  ],
];

// Category 5: Supplier
export const TG_ADMIN_SUPPLIER_BUTTONS: TelegramInlineButton[][] = [
  [
    { text: '💰 Cek Saldo Digiflazz', callbackData: 'ADMIN_DIGI_BALANCE' },
    { text: '➕ Top Up Digiflazz', callbackData: 'ADMIN_DIGI_TOPUP_MENU' },
  ],
  [
    { text: '✏️ Nama Pengirim Deposit', callbackData: 'ADMIN_DIGI_SET_OWNER' },
    { text: '🔄 Sync Produk Digiflazz', callbackData: 'ADMIN_CFG_SYNC' },
  ],
  [
    { text: '🔙 Kembali ke Admin', callbackData: 'ADMIN_PANEL' },
    { text: '🏠 Menu Pelanggan', callbackData: 'MAIN_MENU' },
  ],
];

const MAX_NAV_HISTORY_ENTRIES = 500;
const adminNavHistory = new Map<string, { current: string; previous: string; updatedAt: number }>();

function makeNavKey(userId: string, dryRun = false): string {
  return `${dryRun ? 'DEMO' : 'LIVE'}:${userId}`;
}

function trackAdminNavigation(userId: string, targetCallback: string, dryRun = false): void {
  const key = makeNavKey(userId, dryRun);
  const now = Date.now();
  if (adminNavHistory.size >= MAX_NAV_HISTORY_ENTRIES) {
    const oldestKey = adminNavHistory.keys().next().value;
    if (oldestKey) adminNavHistory.delete(oldestKey);
  }
  const existing = adminNavHistory.get(key);
  if (!existing) {
    adminNavHistory.set(key, {
      current: targetCallback,
      previous: 'ADMIN_PANEL',
      updatedAt: now,
    });
    return;
  }
  if (existing.current === targetCallback) {
    existing.updatedAt = now;
    return;
  }
  adminNavHistory.delete(key);
  adminNavHistory.set(key, {
    current: targetCallback,
    previous: existing.current || 'ADMIN_PANEL',
    updatedAt: now,
  });
}

function getPreviousAdminMenuCallback(userId: string, dryRun = false): string {
  const entry = adminNavHistory.get(makeNavKey(userId, dryRun));
  if (!entry) return 'ADMIN_PANEL';
  return entry.current || entry.previous || 'ADMIN_PANEL';
}

export function buildAdminSubmenuNavButtons(
  previousCallback: string,
  extraRows: TelegramInlineButton[][] = []
): TelegramInlineButton[][] {
  return [
    ...extraRows,
    [{ text: '🔙 Kembali ke Menu Sebelumnya', callbackData: previousCallback }],
    [
      { text: '🛠️ Kembali ke Admin', callbackData: 'ADMIN_PANEL' },
      { text: '🏠 Menu Pelanggan', callbackData: 'MAIN_MENU' },
    ],
  ];
}

function buildCancelPromptButtons(previousCallback: string): TelegramInlineButton[][] {
  return [
    [{ text: '❌ Batal / Kembali ke Menu Sebelumnya', callbackData: previousCallback }],
    [
      { text: '🛠️ Kembali ke Admin', callbackData: 'ADMIN_PANEL' },
      { text: '🏠 Menu Pelanggan', callbackData: 'MAIN_MENU' },
    ],
  ];
}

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

function getTodayIsoDate(): string {
  try {
    const parts = new Intl.DateTimeFormat('en-CA', {
      timeZone: config.timezone || 'Asia/Jakarta',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    }).formatToParts(new Date());
    const y = parts.find((p) => p.type === 'year')?.value;
    const m = parts.find((p) => p.type === 'month')?.value;
    const d = parts.find((p) => p.type === 'day')?.value;
    if (y && m && d) return `${y}-${m}-${d}`;
  } catch {
    // Fallback below
  }
  return new Date().toISOString().slice(0, 10);
}

// ============================================================================
// MAIN PANEL & 5 CATEGORY SUBMENUS
// ============================================================================

export async function sendTelegramAdminPanel(
  transport: TelegramReplyTransport,
  admin: ResolvedAdmin,
  userId: string,
  dryRun = false
): Promise<void> {
  clearTelegramAdminSession(userId, dryRun);
  trackAdminNavigation(userId, 'ADMIN_PANEL', dryRun);
  const maintenance = isMaintenanceMode();
  const waStatus = whatsappService.getStatus();

  await transport.reply(
    `🛠️ *Panel Admin Pulsa Sync (${admin.role})*\n\n` +
      `• Status Layanan: ${maintenance ? '🟡 Maintenance Aktif' : '🟢 Normal'}\n` +
      `• Bot WhatsApp: *${waStatus.state}*\n\n` +
      `Pilih salah satu kategori menu di bawah ini:\n` +
      `1. 📊 *Monitoring* — Transaksi, statistik & status layanan\n` +
      `2. 👥 *Manajemen* — Pengguna, saldo, produk & voucher\n` +
      `3. ⚙️ *Konfigurasi* — Deskripsi, margin, harga & Bot WA\n` +
      `4. 📦 *Supplier* — Saldo & deposit H2H Digiflazz\n` +
      `5. 🧭 *Navigasi* — Perpindahan antar-menu & pelanggan`,
    TG_ADMIN_MENU_BUTTONS
  );
}

export async function sendTelegramAdminMonitoringMenu(
  transport: TelegramReplyTransport,
  admin: ResolvedAdmin,
  userId: string,
  dryRun = false
): Promise<void> {
  clearTelegramAdminSession(userId, dryRun);
  trackAdminNavigation(userId, 'ADMIN_MON_MENU', dryRun);
  const today = getTodayIsoDate();
  const todayReport = getAdminBotTransactionReport({
    actorId: admin.platformUserId,
    actorRole: admin.role,
    date: today,
    page: 1,
    limit: 1,
  });
  const sched = centralScheduler.getStatus();
  const maintenance = isMaintenanceMode();

  await transport.reply(
    `📊 *Kategori Monitoring (${admin.role})*\n\n` +
      `• Transaksi Hari Ini: *${todayReport.summary.totalCount} trx* (${todayReport.summary.successCount} sukses)\n` +
      `• Omzet Hari Ini: *Rp${todayReport.summary.totalAmount.toLocaleString('id-ID')}*\n` +
      `• Layanan: ${maintenance ? '🟡 Maintenance' : '🟢 Normal'} · Scheduler: ${sched.running ? '🟢 Aktif' : '🔴 Berhenti'}\n\n` +
      `Pilih menu monitoring di bawah ini:`,
    TG_ADMIN_MONITORING_BUTTONS
  );
}

export async function sendTelegramAdminManagementMenu(
  transport: TelegramReplyTransport,
  admin: ResolvedAdmin,
  userId: string,
  dryRun = false
): Promise<void> {
  clearTelegramAdminSession(userId, dryRun);
  trackAdminNavigation(userId, 'ADMIN_MGT_MENU', dryRun);
  const totalUsers = getTotalBotUsersCount();
  const allProducts = listProducts({ page: 1, limit: 1 }).pagination.total;
  const activeProducts = listProducts({ onlyActive: true, page: 1, limit: 1 }).pagination.total;
  const activeCoupons = listCoupons().filter((c) => c.status === 'ACTIVE').length;

  await transport.reply(
    `👥 *Kategori Manajemen (${admin.role})*\n\n` +
      `• Pelanggan Terdaftar: *${totalUsers} user*\n` +
      `• Produk Aktif: *${activeProducts}/${allProducts} produk*\n` +
      `• Voucher Aktif: *${activeCoupons} voucher*\n\n` +
      `Pilih modul manajemen di bawah ini:`,
    TG_ADMIN_MANAGEMENT_BUTTONS
  );
}

export async function sendTelegramAdminConfigMenu(
  transport: TelegramReplyTransport,
  admin: ResolvedAdmin,
  userId: string,
  dryRun = false
): Promise<void> {
  clearTelegramAdminSession(userId, dryRun);
  trackAdminNavigation(userId, 'ADMIN_CONFIG_MENU', dryRun);
  const globalDesc = getConfirmationDescription();
  const waStatus = whatsappService.getStatus();
  const maintenance = isMaintenanceMode();
  const { getSupportForumConfig } = await import('../services/support-ticket.service');
  const ticketForum = getSupportForumConfig();

  await transport.reply(
    `⚙️ *Kategori Konfigurasi (${admin.role})*\n\n` +
      `• Deskripsi Global: ${globalDesc ? `"${globalDesc}"` : '_Tidak diatur_'}\n` +
      `• Margin Global: *${formatCurrentMarginLabel()}*\n` +
      `• Bot WhatsApp: *${waStatus.state}*${waStatus.enabled ? '' : ' (Nonaktif)'}\n` +
      `• Grup Tiket Forum: ${ticketForum.chatId ? `🟢 \`${ticketForum.chatId}\`` : '_Belum diatur (/set_tiket_grup)_'}\n` +
      `• Maintenance Mode: ${maintenance ? '🟡 AKTIF' : '🟢 NONAKTIF'}\n\n` +
      `Pilih pengaturan sistem di bawah ini:`,
    TG_ADMIN_CONFIG_BUTTONS
  );
}

export async function sendTelegramAdminNavigationMenu(
  transport: TelegramReplyTransport,
  admin: ResolvedAdmin,
  userId: string,
  dryRun = false
): Promise<void> {
  clearTelegramAdminSession(userId, dryRun);
  const prevMenu = getPreviousAdminMenuCallback(userId, dryRun);
  const prevLabelMap: Record<string, string> = {
    ADMIN_PANEL: 'Panel Utama Admin',
    ADMIN_MON_MENU: 'Monitoring',
    ADMIN_MGT_MENU: 'Manajemen',
    ADMIN_CONFIG_MENU: 'Konfigurasi',
    ADMIN_SUP_MENU: 'Supplier',
  };
  const prevLabel = prevLabelMap[prevMenu] || 'Menu Sebelumnya';

  await transport.reply(
    `🧭 *Kategori Navigasi (${admin.role})*\n\n` +
      `• Menu Sebelumnya: *${prevLabel}*\n\n` +
      `Pintasan perintah cepat:\n` +
      `• /admin · /transaksi · /riwayat_hari_ini · /cari <TRX>\n` +
      `• /status_bot · /cekip · /set_tiket_grup · /maintenance on|off\n` +
      `• /set_saldo · /buat_voucher · /saldo_digiflazz · /topup_digiflazz\n\n` +
      `Pilih tujuan perpindahan di bawah ini:`,
    TG_ADMIN_NAVIGATION_BUTTONS
  );
}

export async function sendTelegramAdminSupplierMenu(
  transport: TelegramReplyTransport,
  admin: ResolvedAdmin,
  userId: string,
  dryRun = false
): Promise<void> {
  clearTelegramAdminSession(userId, dryRun);
  trackAdminNavigation(userId, 'ADMIN_SUP_MENU', dryRun);
  const configured = digiflazzService.isConfigured();
  const ownerName = resolveEffectiveDepositOwnerName();

  await transport.reply(
    `📦 *Kategori Supplier Digiflazz (${admin.role})*\n\n` +
      `• Status Koneksi API: ${configured ? '🟢 Terkonfigurasi' : '⚠️ Belum dikonfigurasi (.env)'}\n` +
      `• Nama Pengirim Deposit: *${ownerName}*\n\n` +
      `Pilih layanan supplier di bawah ini:`,
    TG_ADMIN_SUPPLIER_BUTTONS
  );
}

// ============================================================================
// CATEGORY 1 HANDLERS: MONITORING
// ============================================================================

export async function sendMonitoringTransactionsPage(
  transport: TelegramReplyTransport,
  admin: ResolvedAdmin,
  userId: string,
  page = 1,
  dryRun = false
): Promise<void> {
  if (!checkAdminPermission(admin, 'transactions:read')) {
    await transport.reply('Maaf, izin transactions:read diperlukan untuk melihat transaksi.', TG_ADMIN_MONITORING_BUTTONS);
    return;
  }
  clearTelegramAdminSession(userId, dryRun);
  trackAdminNavigation(userId, 'ADMIN_MON_MENU', dryRun);
  const safePage = Math.max(1, page);
  const report = getAdminBotTransactionReport({
    actorId: admin.platformUserId,
    actorRole: admin.role,
    page: safePage,
    limit: 5,
  });

  const actionRows: TelegramInlineButton[][] = [];
  const paginationRow: TelegramInlineButton[] = [];
  if (report.page > 1) {
    paginationRow.push({ text: '⬅️ Sebelumnya', callbackData: `ADMIN_TX_${report.page - 1}` });
  }
  paginationRow.push({ text: '🔄 Refresh', callbackData: `ADMIN_TX_${report.page}` });
  if (report.page < report.totalPages) {
    paginationRow.push({ text: '➡️ Berikutnya', callbackData: `ADMIN_TX_${report.page + 1}` });
  }
  actionRows.push(paginationRow);
  actionRows.push([{ text: '🔍 Cari ID Transaksi', callbackData: 'ADMIN_MON_SEARCH' }]);

  await transport.reply(
    formatAdminTransactionSummaryReport(report),
    buildAdminSubmenuNavButtons('ADMIN_MON_MENU', actionRows)
  );
}

export async function sendMonitoringTodayReport(
  transport: TelegramReplyTransport,
  admin: ResolvedAdmin,
  userId: string,
  dryRun = false
): Promise<void> {
  if (!checkAdminPermission(admin, 'transactions:read')) {
    await transport.reply('Maaf, izin transactions:read diperlukan untuk melihat transaksi hari ini.', TG_ADMIN_MONITORING_BUTTONS);
    return;
  }
  clearTelegramAdminSession(userId, dryRun);
  trackAdminNavigation(userId, 'ADMIN_MON_MENU', dryRun);
  const today = getTodayIsoDate();
  const report = getAdminBotTransactionReport({
    actorId: admin.platformUserId,
    actorRole: admin.role,
    date: today,
    page: 1,
    limit: 8,
  });

  await transport.reply(
    formatAdminDailyTransactionReport(today, report),
    buildAdminSubmenuNavButtons('ADMIN_MON_MENU', [
      [
        { text: '🔄 Refresh Hari Ini', callbackData: 'ADMIN_TODAY' },
        { text: '📈 Statistik', callbackData: 'ADMIN_MON_STATS' },
      ],
    ])
  );
}

export async function sendMonitoringStatistics(
  transport: TelegramReplyTransport,
  admin: ResolvedAdmin,
  userId: string,
  dryRun = false
): Promise<void> {
  if (!checkAdminPermission(admin, 'transactions:read')) {
    await transport.reply('Maaf, izin transactions:read diperlukan untuk melihat statistik transaksi.', TG_ADMIN_MONITORING_BUTTONS);
    return;
  }
  clearTelegramAdminSession(userId, dryRun);
  trackAdminNavigation(userId, 'ADMIN_MON_MENU', dryRun);
  const today = getTodayIsoDate();
  const globalReport = getAdminBotTransactionReport({
    actorId: admin.platformUserId,
    actorRole: admin.role,
    page: 1,
    limit: 1,
  });
  const todayReport = getAdminBotTransactionReport({
    actorId: admin.platformUserId,
    actorRole: admin.role,
    date: today,
    page: 1,
    limit: 1,
  });
  const totalUsers = getTotalBotUsersCount();

  const g = globalReport.summary;
  const d = todayReport.summary;
  const gRate = g.totalCount > 0 ? Math.round((g.successCount / g.totalCount) * 100) : 0;
  const dRate = d.totalCount > 0 ? Math.round((d.successCount / d.totalCount) * 100) : 0;

  await transport.reply(
    `📈 *Statistik Transaksi Pulsa Sync*\n\n` +
      `*Ringkasan Hari Ini (${today})*\n` +
      `• Total: *${d.totalCount} trx* · Sukses: *${d.successCount}* (${dRate}%)\n` +
      `• Pending: ${d.pendingCount} · Gagal/Refund: ${d.failedCount} · Expired: ${d.expiredCount}\n` +
      `• Omzet Hari Ini: *Rp${d.totalAmount.toLocaleString('id-ID')}*\n\n` +
      `*Ringkasan Global*\n` +
      `• Total: *${g.totalCount} trx* · Sukses: *${g.successCount}* (${gRate}%)\n` +
      `• Pending: ${g.pendingCount} · Gagal/Refund: ${g.failedCount} · Expired: ${g.expiredCount}\n` +
      `• Omzet Global: *Rp${g.totalAmount.toLocaleString('id-ID')}*\n` +
      `• Total Pelanggan Bot: *${totalUsers} user*`,
    buildAdminSubmenuNavButtons('ADMIN_MON_MENU', [
      [
        { text: '🔄 Refresh Statistik', callbackData: 'ADMIN_MON_STATS' },
        { text: '📊 Transaksi Terbaru', callbackData: 'ADMIN_TX_1' },
      ],
    ])
  );
}

export async function sendMonitoringServiceStatus(
  transport: TelegramReplyTransport,
  admin: ResolvedAdmin,
  userId: string,
  dryRun = false
): Promise<void> {
  if (!checkAdminPermission(admin, 'bots:read')) {
    await transport.reply('Maaf, izin bots:read diperlukan untuk melihat status layanan.', TG_ADMIN_MONITORING_BUTTONS);
    return;
  }
  clearTelegramAdminSession(userId, dryRun);
  trackAdminNavigation(userId, 'ADMIN_MON_MENU', dryRun);
  const sched = centralScheduler.getStatus();
  const waStatus = whatsappService.getStatus();
  const ipState = getOutboundIpMonitorState();
  const reportText =
    formatAdminServiceStatusReport({
      maintenanceMode: isMaintenanceMode(),
      running: sched.running,
      lastPaymentPollAt: sched.lastPaymentPollAt,
      lastSupplierPollAt: sched.lastSupplierPollAt,
      outboundIp: ipState.currentIp,
    }) +
    `\n🤖 Bot WhatsApp : *${waStatus.state}*` +
    `\n📦 Digiflazz API: ${digiflazzService.isConfigured() ? '🟢 Terkonfigurasi' : '⚠️ Belum dikonfigurasi'}` +
    (ipState.knownIps.length > 1 ? `\n🌐 Riwayat IP   : ${ipState.knownIps.length} IP tercatat (/cekip)` : '');

  await transport.reply(
    reportText,
    buildAdminSubmenuNavButtons('ADMIN_MON_MENU', [
      [
        { text: '🔄 Refresh Status', callbackData: 'ADMIN_STATUS' },
        { text: '🛠️ Maintenance Mode', callbackData: 'ADMIN_CFG_MAINTENANCE' },
      ],
    ])
  );
}

async function promptTransactionSearch(
  transport: TelegramReplyTransport,
  admin: ResolvedAdmin,
  userId: string,
  dryRun: boolean
): Promise<void> {
  if (!checkAdminPermission(admin, 'transactions:read')) {
    await transport.reply('Maaf, izin transactions:read diperlukan untuk mencari transaksi.', TG_ADMIN_MONITORING_BUTTONS);
    return;
  }
  setTelegramAdminSession(userId, { mode: 'AWAITING_TRX_SEARCH', updatedAt: Date.now() }, dryRun);
  await transport.reply(
    `🔍 *Cari Detail Transaksi*\n\n` +
      `Kirim *ID Transaksi* yang ingin diperiksa (contoh: \`TRX-20261213-ABCD1234\`):`,
    buildCancelPromptButtons('ADMIN_MON_MENU')
  );
}

async function applyTransactionSearchInput(
  transport: TelegramReplyTransport,
  admin: ResolvedAdmin,
  rawTxId: string,
  userId: string,
  dryRun: boolean
): Promise<void> {
  if (!checkAdminPermission(admin, 'transactions:read')) {
    await transport.reply('Maaf, izin transactions:read diperlukan.', TG_ADMIN_MONITORING_BUTTONS);
    return;
  }
  clearTelegramAdminSession(userId, dryRun);
  const txId = rawTxId.trim();
  const detail = txId ? getTransactionDetail(txId) : null;
  if (!detail) {
    await transport.reply(
      `❌ Transaksi \`${txId || '-'}\` tidak ditemukan.`,
      buildAdminSubmenuNavButtons('ADMIN_MON_MENU', [
        [{ text: '🔍 Cari ID Lain', callbackData: 'ADMIN_MON_SEARCH' }],
      ])
    );
    return;
  }
  await transport.reply(
    formatAdminTransactionDetailReport(detail.transaction),
    buildAdminSubmenuNavButtons('ADMIN_MON_MENU', [
      [{ text: '🔍 Cari Transaksi Lain', callbackData: 'ADMIN_MON_SEARCH' }],
    ])
  );
}

// ============================================================================
// CATEGORY 2 HANDLERS: MANAJEMEN
// ============================================================================

async function sendUserManagementMenu(
  transport: TelegramReplyTransport,
  admin: ResolvedAdmin,
  userId: string,
  dryRun: boolean
): Promise<void> {
  if (!checkAdminPermission(admin, 'overview:read') && !checkAdminPermission(admin, 'refunds:read')) {
    await transport.reply('Maaf, izin overview:read diperlukan untuk melihat manajemen pengguna.', TG_ADMIN_MANAGEMENT_BUTTONS);
    return;
  }
  clearTelegramAdminSession(userId, dryRun);
  trackAdminNavigation(userId, 'ADMIN_MGT_MENU', dryRun);
  const totalUsers = getTotalBotUsersCount();
  const recent = listCustomersDetailed({ page: 1, limit: 5 });

  const lines: string[] = [
    `👥 *Manajemen Pengguna (${admin.role})*`,
    `• Total User Terdaftar: *${totalUsers} akun*`,
    '',
    '*5 Pengguna Terbaru:*',
  ];

  if (recent.items.length === 0) {
    lines.push('• Belum ada pelanggan terdaftar.');
  } else {
    for (const u of recent.items) {
      lines.push(
        `• \`${u.display_user_id}\` — ${u.total_transactions} trx · Saldo Rp${u.refund_balance.toLocaleString('id-ID')}`
      );
    }
  }

  await transport.reply(
    lines.join('\n'),
    buildAdminSubmenuNavButtons('ADMIN_MGT_MENU', [
      [
        { text: '🔍 Cari Detail User', callbackData: 'ADMIN_MGT_USER_SEARCH' },
        { text: '💳 Pengaturan Saldo User', callbackData: 'ADMIN_CFG_BALANCE' },
      ],
    ])
  );
}

async function promptUserSearch(
  transport: TelegramReplyTransport,
  admin: ResolvedAdmin,
  userId: string,
  dryRun: boolean
): Promise<void> {
  if (!checkAdminPermission(admin, 'overview:read') && !checkAdminPermission(admin, 'refunds:read')) {
    await transport.reply('Maaf, izin overview:read diperlukan.', TG_ADMIN_MANAGEMENT_BUTTONS);
    return;
  }
  setTelegramAdminSession(userId, { mode: 'AWAITING_USER_SEARCH', updatedAt: Date.now() }, dryRun);
  await transport.reply(
    `🔍 *Cari Detail Pengguna*\n\n` +
      `Kirim *Nomor WhatsApp* (contoh: \`6281234567890\`), *ID Telegram*, atau *username* user:`,
    buildCancelPromptButtons('ADMIN_MGT_USERS')
  );
}

async function applyUserSearchInput(
  transport: TelegramReplyTransport,
  admin: ResolvedAdmin,
  rawQuery: string,
  userId: string,
  dryRun: boolean
): Promise<void> {
  if (!checkAdminPermission(admin, 'overview:read') && !checkAdminPermission(admin, 'refunds:read')) {
    await transport.reply('Maaf, izin overview:read diperlukan.', TG_ADMIN_MANAGEMENT_BUTTONS);
    return;
  }
  clearTelegramAdminSession(userId, dryRun);
  const query = rawQuery.trim();
  const direct = query ? findCustomerByIdentifier(query) : null;

  if (direct) {
    const displayId = formatIdentitiesDisplayId(direct.identities, null, direct.customer.id);
    const bal = getCustomerRefundCreditTotal(direct.customer.id);
    const tgId = direct.identities.find((i) => i.platform === 'TELEGRAM');
    const waId = direct.identities.find((i) => i.platform === 'WHATSAPP');
    const profile = tgId
      ? getCustomerProfileSummary({ platform: 'TELEGRAM', platformUserId: tgId.platform_user_id, dryRun: true })
      : waId
        ? getCustomerProfileSummary({ platform: 'WHATSAPP', platformUserId: waId.platform_user_id, dryRun: true })
        : null;

    await transport.reply(
      `👤 *Detail Pengguna*\n\n` +
        `• ID Pengguna: \`${displayId}\`\n` +
        `• Status Akun: *${direct.customer.status}*\n` +
        `• Terhubung: ${direct.identities.map((i) => `${i.platform} (\`${i.platform_user_id}\`)`).join(', ') || '-'}\n` +
        `• Kredit Refund Internal: *Rp${bal.toLocaleString('id-ID')}*\n` +
        (profile
          ? `• Transaksi Sukses: *${profile.successCount}* (Total: Rp${profile.totalSpent.toLocaleString('id-ID')})\n` +
            `• Tier: *${profile.tier}* (${profile.loyaltyPoints.toLocaleString('id-ID')} poin)\n`
          : ''),
      buildAdminSubmenuNavButtons('ADMIN_MGT_USERS', [
        [
          { text: '💳 Atur Saldo User Ini', callbackData: 'ADMIN_CFG_BALANCE' },
          { text: '🔍 Cari User Lain', callbackData: 'ADMIN_MGT_USER_SEARCH' },
        ],
      ])
    );
    return;
  }

  const listMatch = query ? listCustomersDetailed({ search: query, page: 1, limit: 5 }) : null;
  if (!listMatch || listMatch.items.length === 0) {
    await transport.reply(
      `❌ Pengguna "${query || '-'}" tidak ditemukan.`,
      buildAdminSubmenuNavButtons('ADMIN_MGT_USERS', [
        [{ text: '🔍 Coba Cari Lagi', callbackData: 'ADMIN_MGT_USER_SEARCH' }],
      ])
    );
    return;
  }

  const lines = [
    `🔍 *Hasil Pencarian User "${query}"* (${listMatch.pagination.total} ditemukan):`,
    '',
    ...listMatch.items.map(
      (u) =>
        `• \`${u.display_user_id}\` — ${u.total_transactions} trx (Sukses ${u.success_transactions}) · Saldo Rp${u.refund_balance.toLocaleString('id-ID')}`
    ),
  ];
  await transport.reply(
    lines.join('\n'),
    buildAdminSubmenuNavButtons('ADMIN_MGT_USERS', [
      [
        { text: '💳 Pengaturan Saldo User', callbackData: 'ADMIN_CFG_BALANCE' },
        { text: '🔍 Cari Lagi', callbackData: 'ADMIN_MGT_USER_SEARCH' },
      ],
    ])
  );
}

async function sendProductManagementMenu(
  transport: TelegramReplyTransport,
  admin: ResolvedAdmin,
  userId: string,
  dryRun: boolean
): Promise<void> {
  if (!checkAdminPermission(admin, 'products:read')) {
    await transport.reply('Maaf, izin products:read diperlukan untuk melihat manajemen produk.', TG_ADMIN_MANAGEMENT_BUTTONS);
    return;
  }
  clearTelegramAdminSession(userId, dryRun);
  trackAdminNavigation(userId, 'ADMIN_MGT_MENU', dryRun);
  const categories = listActiveCatalogCategories().length;
  const totalProducts = listProducts({ page: 1, limit: 1 }).pagination.total;
  const activeProducts = listProducts({ onlyActive: true, page: 1, limit: 1 }).pagination.total;

  await transport.reply(
    `📦 *Manajemen Produk (${admin.role})*\n\n` +
      `• Kategori Aktif: *${categories}*\n` +
      `• Produk Aktif & Tersedia: *${activeProducts}/${totalProducts}*\n` +
      `• Margin Global Aktif: *${formatCurrentMarginLabel()}*\n\n` +
      `Pilih aksi manajemen produk di bawah ini:`,
    buildAdminSubmenuNavButtons('ADMIN_MGT_MENU', [
      [
        { text: '🔍 Cek Produk (SKU)', callbackData: 'ADMIN_MGT_PROD_CHECK' },
        { text: '📦 Set Deskripsi SKU', callbackData: 'ADMIN_CFG_DESC_PRODUCT' },
      ],
      [
        { text: '🔄 Refresh Produk', callbackData: 'ADMIN_CFG_SYNC' },
        { text: '💹 Set Margin Global', callbackData: 'ADMIN_CFG_MARGIN' },
      ],
    ])
  );
}

async function promptProductLookup(
  transport: TelegramReplyTransport,
  admin: ResolvedAdmin,
  userId: string,
  dryRun: boolean
): Promise<void> {
  if (!checkAdminPermission(admin, 'products:read')) {
    await transport.reply('Maaf, izin products:read diperlukan.', TG_ADMIN_MANAGEMENT_BUTTONS);
    return;
  }
  setTelegramAdminSession(userId, { mode: 'AWAITING_PRODUCT_LOOKUP', updatedAt: Date.now() }, dryRun);
  await transport.reply(
    `🔍 *Cek Detail Produk (SKU / Nama)*\n\n` +
      `Kirimkan *SKU* atau *kata kunci nama produk* (contoh: \`TSEL10\` atau \`dana\`):`,
    buildCancelPromptButtons('ADMIN_MGT_PRODUCTS')
  );
}

async function applyProductLookupInput(
  transport: TelegramReplyTransport,
  admin: ResolvedAdmin,
  rawQuery: string,
  userId: string,
  dryRun: boolean
): Promise<void> {
  if (!checkAdminPermission(admin, 'products:read')) {
    await transport.reply('Maaf, izin products:read diperlukan.', TG_ADMIN_MANAGEMENT_BUTTONS);
    return;
  }
  clearTelegramAdminSession(userId, dryRun);
  const query = rawQuery.trim();
  const exact = query ? getProductBySkuOrId(query) : null;
  if (exact) {
    await transport.reply(
      `📦 *Detail Produk*\n\n` +
        `• SKU: \`${exact.sku}\`\n` +
        `• Nama: *${exact.name}*\n` +
        `• Brand: ${exact.brand || '-'} · Kategori: ${exact.category_name || '-'}\n` +
        `• Harga Modal: Rp${exact.supplier_price.toLocaleString('id-ID')}\n` +
        `• Harga Jual: *Rp${exact.selling_price.toLocaleString('id-ID')}*\n` +
        `• Status: ${exact.status === 'ACTIVE' && exact.is_available === 1 ? '🟢 Aktif & Tersedia' : '🔴 Nonaktif / Gangguan'}\n` +
        `• Deskripsi: ${exact.description || '_Tidak ada_'}`,
      buildAdminSubmenuNavButtons('ADMIN_MGT_PRODUCTS', [
        [
          { text: '📦 Ubah Deskripsi SKU', callbackData: 'ADMIN_CFG_DESC_PRODUCT' },
          { text: '🔍 Cek SKU Lain', callbackData: 'ADMIN_MGT_PROD_CHECK' },
        ],
      ])
    );
    return;
  }

  const found = query ? listProducts({ search: query, page: 1, limit: 6 }) : null;
  if (!found || found.items.length === 0) {
    await transport.reply(
      `❌ Produk "${query || '-'}" tidak ditemukan.`,
      buildAdminSubmenuNavButtons('ADMIN_MGT_PRODUCTS', [
        [{ text: '🔍 Cari Produk Lain', callbackData: 'ADMIN_MGT_PROD_CHECK' }],
      ])
    );
    return;
  }

  const lines = [
    `🔍 *Hasil Pencarian Produk "${query}"* (${found.pagination.total} cocok):`,
    '',
    ...found.items.map(
      (p) =>
        `• \`${p.sku}\` — ${p.name} · *Rp${p.selling_price.toLocaleString('id-ID')}* (${p.status === 'ACTIVE' && p.is_available === 1 ? 'Aktif' : 'Nonaktif'})`
    ),
  ];
  await transport.reply(
    lines.join('\n'),
    buildAdminSubmenuNavButtons('ADMIN_MGT_PRODUCTS', [
      [
        { text: '📦 Ubah Deskripsi SKU', callbackData: 'ADMIN_CFG_DESC_PRODUCT' },
        { text: '🔍 Cari Lagi', callbackData: 'ADMIN_MGT_PROD_CHECK' },
      ],
    ])
  );
}

async function sendVoucherManagementMenu(
  transport: TelegramReplyTransport,
  admin: ResolvedAdmin,
  userId: string,
  dryRun: boolean
): Promise<void> {
  if (!checkAdminPermission(admin, 'coupons:read')) {
    await transport.reply('Maaf, izin coupons:read diperlukan untuk melihat daftar voucher.', TG_ADMIN_MANAGEMENT_BUTTONS);
    return;
  }
  clearTelegramAdminSession(userId, dryRun);
  trackAdminNavigation(userId, 'ADMIN_MGT_MENU', dryRun);
  const allCoupons = listCoupons();
  const activeCoupons = allCoupons.filter((c) => c.status === 'ACTIVE');

  const lines: string[] = [
    `🎟️ *Manajemen Voucher (${admin.role})*`,
    `• Voucher Aktif: *${activeCoupons.length}* · Total Terdaftar: *${allCoupons.length}*`,
    '',
    '*Daftar Voucher Terbaru:*',
  ];

  if (allCoupons.length === 0) {
    lines.push('• Belum ada voucher promo.');
  } else {
    for (const c of allCoupons.slice(0, 6)) {
      const discLabel =
        c.discount_type === 'PERCENT'
          ? `${c.discount_value}%${c.max_discount ? ` (maks Rp${c.max_discount.toLocaleString('id-ID')})` : ''}`
          : `Rp${c.discount_value.toLocaleString('id-ID')}`;
      const quota = c.claim_limit ? `${c.claimed_count}/${c.claim_limit}` : `${c.claimed_count}/∞`;
      lines.push(`• \`${c.code}\` — ${discLabel} · Terpakai ${quota} [${c.status}]`);
    }
  }

  await transport.reply(
    lines.join('\n'),
    buildAdminSubmenuNavButtons('ADMIN_MGT_MENU', [
      [{ text: '➕ Buat Voucher Baru', callbackData: 'ADMIN_CFG_VOUCHER' }],
    ])
  );
}

// ============================================================================
// CATEGORY 3 HANDLERS: KONFIGURASI
// ============================================================================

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
  trackAdminNavigation(userId, 'ADMIN_CONFIG_MENU', dryRun);
  const globalDesc = getConfirmationDescription();
  await transport.reply(
    `📝 *Set Deskripsi Konfirmasi Pembayaran*\n\n` +
      `Keterangan ini opsional: jika diisi akan tampil di menu *Konfirmasi Pesanan* pelanggan, jika kosong tidak ditampilkan.\n\n` +
      `• Keterangan Global Saat Ini:\n${globalDesc ? `"${globalDesc}"` : '_(Kosong / tidak aktif)_'}\n\n` +
      `Pilih jenis deskripsi yang ingin diubah:`,
    buildAdminSubmenuNavButtons('ADMIN_CONFIG_MENU', [
      [
        { text: '🌐 Deskripsi Global', callbackData: 'ADMIN_CFG_DESC_GLOBAL' },
        { text: '📦 Deskripsi Produk (SKU)', callbackData: 'ADMIN_CFG_DESC_PRODUCT' },
      ],
      ...(globalDesc ? [[{ text: '🗑️ Hapus Deskripsi Global', callbackData: 'ADMIN_CFG_DESC_CLEAR' }]] : []),
    ])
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
      buildAdminSubmenuNavButtons('ADMIN_CONFIG_MENU')
    );
    return;
  }
  if (!digiflazzService.isConfigured()) {
    await transport.reply(
      '⚠️ Kredensial Digiflazz belum dikonfigurasi pada server (.env).',
      buildAdminSubmenuNavButtons('ADMIN_CONFIG_MENU')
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
      buildAdminSubmenuNavButtons('ADMIN_CONFIG_MENU')
    );
    return;
  }

  await transport.reply(
    `✅ *Refresh Harga Selesai!*\n\n` +
      `• Produk diperbarui: *${result.successCount}*\n` +
      `• Produk tidak tersedia dihapus: *${result.deletedCount}*\n` +
      `• Gagal diproses: *${result.failureCount}*`,
    buildAdminSubmenuNavButtons('ADMIN_CONFIG_MENU')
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
  trackAdminNavigation(userId, 'ADMIN_CONFIG_MENU', dryRun);
  await transport.reply(
    `💹 *Set Margin Global*\n\n` +
      `Margin global saat ini: *${formatCurrentMarginLabel()}*\n` +
      `Perubahan margin akan menghitung ulang harga jual produk untuk transaksi baru.\n\n` +
      `Pilih tipe margin yang ingin digunakan:`,
    buildAdminSubmenuNavButtons('ADMIN_CONFIG_MENU', [
      [
        { text: '💵 Nominal Tetap (Rp)', callbackData: 'ADMIN_CFG_MARGIN_FIXED' },
        { text: '📈 Persentase (%)', callbackData: 'ADMIN_CFG_MARGIN_PERCENT' },
      ],
    ])
  );
}

async function sendMaintenanceMenu(
  transport: TelegramReplyTransport,
  admin: ResolvedAdmin,
  userId: string,
  dryRun: boolean
): Promise<void> {
  if (!checkAdminPermission(admin, 'maintenance:toggle') && !checkAdminPermission(admin, 'bots:read')) {
    await transport.reply('Maaf, izin bots:read / maintenance:toggle diperlukan.', TG_ADMIN_CONFIG_BUTTONS);
    return;
  }
  clearTelegramAdminSession(userId, dryRun);
  trackAdminNavigation(userId, 'ADMIN_CONFIG_MENU', dryRun);
  const current = isMaintenanceMode();

  await transport.reply(
    `🛠️ *Pengaturan Maintenance Mode (${admin.role})*\n\n` +
      `• Status Saat Ini: ${current ? '🟡 AKTIF (Order pelanggan dijeda)' : '🟢 NONAKTIF (Layanan normal)'}\n\n` +
      `Pilih aksi di bawah ini (atau gunakan \`/maintenance on|off\`):`,
    buildAdminSubmenuNavButtons('ADMIN_CONFIG_MENU', [
      [
        { text: '🟡 Aktifkan Maintenance', callbackData: 'ADMIN_CFG_MAINT_ON' },
        { text: '🟢 Nonaktifkan Maintenance', callbackData: 'ADMIN_CFG_MAINT_OFF' },
      ],
    ])
  );
}

async function executeMaintenanceToggle(
  transport: TelegramReplyTransport,
  admin: ResolvedAdmin,
  nextValue: boolean,
  dryRun: boolean
): Promise<void> {
  if (!checkAdminPermission(admin, 'maintenance:toggle')) {
    await transport.reply(
      'Maaf, izin maintenance:toggle diperlukan untuk mengubah Maintenance Mode.',
      buildAdminSubmenuNavButtons('ADMIN_CONFIG_MENU')
    );
    return;
  }
  if (dryRun) {
    await transport.reply(
      `🛠️ *[Mode Demo] Maintenance Mode*\nStatus maintenance akan diubah menjadi *${nextValue ? 'AKTIF' : 'NONAKTIF'}* (mode demo tidak mengubah status live).`,
      buildAdminSubmenuNavButtons('ADMIN_CONFIG_MENU')
    );
    return;
  }
  setMaintenanceMode(nextValue, adminActor(admin), 'Menu Konfigurasi Telegram Admin');
  await transport.reply(
    `✅ Maintenance Mode berhasil diubah menjadi: ${nextValue ? '🟡 *AKTIF*' : '🟢 *NONAKTIF*'}.`,
    buildAdminSubmenuNavButtons('ADMIN_CONFIG_MENU', [
      [
        {
          text: nextValue ? '🟢 Nonaktifkan Sekarang' : '🟡 Aktifkan Sekarang',
          callbackData: nextValue ? 'ADMIN_CFG_MAINT_OFF' : 'ADMIN_CFG_MAINT_ON',
        },
      ],
    ])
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
      TG_ADMIN_MANAGEMENT_BUTTONS
    );
    return;
  }
  setTelegramAdminSession(userId, { mode: 'AWAITING_BALANCE_ADJUSTMENT', updatedAt: Date.now() }, dryRun);
  const approvalNote =
    admin.role === 'OWNER'
      ? 'Anda login sebagai *OWNER* di Telegram — penyesuaian akan langsung disetujui otomatis.'
      : 'Permintaan Anda akan otomatis dikirim ke *Telegram Owner* untuk persetujuan (ACC) terlebih dahulu.';
  await transport.reply(
    `💳 *Pengaturan Saldo User (Kredit Refund Internal)*\n\n` +
      `${approvalNote}\n\n` +
      `Kirim pesan dengan format:\n` +
      `<NO_WA / TG_ID / USERNAME> <+NOMINAL|-NOMINAL> <alasan min 5 huruf>\n\n` +
      `Contoh:\n` +
      `• 6281234567890 +25000 Kompensasi gangguan produk\n` +
      `• 8686345389 -10000 Koreksi saldo manual`,
    buildCancelPromptButtons('ADMIN_MGT_MENU')
  );
}

// ============================================================================
// CATEGORY 5 HANDLERS: SUPPLIER (DIGIFLAZZ)
// ============================================================================

export async function sendDigiflazzBalancePanel(
  transport: TelegramReplyTransport,
  admin: ResolvedAdmin,
  dryRun = false
): Promise<void> {
  if (!checkAdminPermission(admin, 'overview:read')) {
    await transport.reply('Maaf, izin overview:read diperlukan untuk melihat saldo Digiflazz.', TG_ADMIN_SUPPLIER_BUTTONS);
    return;
  }
  if (dryRun) {
    await transport.reply(
      `💰 *[Mode Demo] Cek Saldo Digiflazz*\n\n` +
        `• Status API: Siap (Demo)\n` +
        `• Estimasi Saldo: *Rp 1.250.000*\n\n` +
        `_[Mode Demo: tidak menghubungi server Digiflazz live]_`,
      buildAdminSubmenuNavButtons('ADMIN_SUP_MENU', [
        [
          { text: '🔄 Cek Saldo Lagi', callbackData: 'ADMIN_DIGI_BALANCE' },
          { text: '➕ Top Up Digiflazz', callbackData: 'ADMIN_DIGI_TOPUP_MENU' },
        ],
      ])
    );
    return;
  }
  if (!digiflazzService.isConfigured()) {
    await transport.reply(
      '⚠️ Kredensial Digiflazz belum dikonfigurasi pada server (.env).',
      buildAdminSubmenuNavButtons('ADMIN_SUP_MENU')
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
      buildAdminSubmenuNavButtons('ADMIN_SUP_MENU', [
        [{ text: '🔄 Coba Cek Ulang', callbackData: 'ADMIN_DIGI_BALANCE' }],
      ])
    );
    return;
  }

  await transport.reply(
    `💰 *Saldo Akun Digiflazz*\n\n` +
      `• Saldo Tersedia: *Rp ${(res.balance ?? 0).toLocaleString('id-ID')}*\n` +
      `• Dicek Oleh: ${admin.name} (${admin.role})\n` +
      `• Waktu: ${new Date().toLocaleString('id-ID', { timeZone: config.timezone || 'Asia/Jakarta' })}`,
    buildAdminSubmenuNavButtons('ADMIN_SUP_MENU', [
      [
        { text: '🔄 Refresh Saldo Digiflazz', callbackData: 'ADMIN_DIGI_BALANCE' },
        { text: '➕ Top Up Digiflazz', callbackData: 'ADMIN_DIGI_TOPUP_MENU' },
      ],
    ])
  );
}

const DIGI_DEPOSIT_PRESET_AMOUNTS = [100_000, 200_000, 300_000, 500_000, 1_000_000, 2_000_000];

function parseDigiflazzDepositAmount(raw: string): number {
  const cleaned = raw.trim().replace(/^[+Rp\s]+/i, '').replace(/[.,](?=\d{3}(?:\D|$))/g, '');
  const val = Number(cleaned);
  return Number.isFinite(val) ? Math.round(val) : NaN;
}

function formatChannelButtonLabel(ch: (typeof DIGIFLAZZ_DEPOSIT_CHANNELS)[number]): string {
  return ch.category === 'PERUSAHAAN' ? `🏦 ${ch.label} (Perusahaan)` : `💸 ${ch.label} (Perorangan)`;
}

async function sendDigiflazzTopUpMenu(
  transport: TelegramReplyTransport,
  admin: ResolvedAdmin,
  userId: string,
  dryRun: boolean
): Promise<void> {
  if (!checkAdminPermission(admin, 'digiflazz:deposit')) {
    await transport.reply(
      'Maaf, izin digiflazz:deposit (OWNER/ADMIN) diperlukan untuk top up saldo H2H Digiflazz.',
      TG_ADMIN_SUPPLIER_BUTTONS
    );
    return;
  }
  clearTelegramAdminSession(userId, dryRun);
  trackAdminNavigation(userId, 'ADMIN_SUP_MENU', dryRun);

  if (!dryRun && !digiflazzService.isConfigured()) {
    await transport.reply(
      '⚠️ Kredensial Digiflazz belum dikonfigurasi pada server (.env), sehingga tiket deposit H2H belum dapat dibuat.',
      buildAdminSubmenuNavButtons('ADMIN_SUP_MENU')
    );
    return;
  }

  let balanceNote = '';
  if (!dryRun && digiflazzService.isConfigured()) {
    const bal = await digiflazzService.checkBalance().catch(() => null);
    if (bal?.ok && typeof bal.balance === 'number') {
      balanceNote = `• Saldo Digiflazz Saat Ini: *Rp${bal.balance.toLocaleString('id-ID')}*\n`;
    }
  } else if (dryRun) {
    balanceNote = `• Saldo Digiflazz (Demo): *Rp1.250.000*\n`;
  }

  const effectiveOwner = resolveEffectiveDepositOwnerName();
  const bankRows: TelegramInlineButton[][] = [];
  for (let i = 0; i < DIGIFLAZZ_DEPOSIT_CHANNELS.length; i += 2) {
    bankRows.push(
      DIGIFLAZZ_DEPOSIT_CHANNELS.slice(i, i + 2).map((ch) => ({
        text: formatChannelButtonLabel(ch),
        callbackData: `ADMIN_DIGI_BANK_${ch.code}`,
      }))
    );
  }
  bankRows.push([
    { text: '💰 Cek Saldo Digiflazz', callbackData: 'ADMIN_DIGI_BALANCE' },
    { text: '✏️ Ubah Nama Pengirim', callbackData: 'ADMIN_DIGI_SET_OWNER' },
  ]);

  await transport.reply(
    `➕ *Top Up Saldo H2H Digiflazz*\n\n` +
      balanceNote +
      `• Nama Pengirim (owner_name): *${effectiveOwner}*\n\n` +
      `Pilih Bank tujuan sesuai API Digiflazz (Perusahaan: BCA/MANDIRI/BRI/BNI · Perorangan: Flip/ShopeePay), atau kirim perintah cepat:\n` +
      `\`/topup_digiflazz <BANK> <NOMINAL>\`\n` +
      `Contoh: \`/topup_digiflazz Flip 250000\` atau \`/topup_digiflazz BCA 500000\``,
    buildAdminSubmenuNavButtons('ADMIN_SUP_MENU', bankRows)
  );
}

async function promptDigiflazzDepositAmount(
  transport: TelegramReplyTransport,
  admin: ResolvedAdmin,
  bank: string,
  userId: string,
  dryRun: boolean
): Promise<void> {
  if (!checkAdminPermission(admin, 'digiflazz:deposit')) {
    await transport.reply('Maaf, izin digiflazz:deposit diperlukan.', TG_ADMIN_SUPPLIER_BUTTONS);
    return;
  }
  const normalizedBank = normalizeDigiflazzDepositBank(bank);
  if (!normalizedBank) {
    await transport.reply(
      `⚠️ Metode tidak dikenali. Pilih dari: ${DIGIFLAZZ_DEPOSIT_BANKS.join(', ')}.`,
      TG_ADMIN_SUPPLIER_BUTTONS
    );
    return;
  }

  const meta = getDepositChannelMeta(normalizedBank);
  setTelegramAdminSession(
    userId,
    { mode: 'AWAITING_DIGI_TOPUP_AMOUNT', bank: normalizedBank, updatedAt: Date.now() },
    dryRun
  );

  const presetRows: TelegramInlineButton[][] = [];
  for (let i = 0; i < DIGI_DEPOSIT_PRESET_AMOUNTS.length; i += 2) {
    presetRows.push(
      DIGI_DEPOSIT_PRESET_AMOUNTS.slice(i, i + 2).map((amt) => ({
        text: `💵 Rp${amt.toLocaleString('id-ID')}`,
        callbackData: `ADMIN_DIGI_AMT_${normalizedBank}_${amt}`,
      }))
    );
  }
  presetRows.push([{ text: '🔄 Ganti Metode', callbackData: 'ADMIN_DIGI_TOPUP_MENU' }]);

  await transport.reply(
    `🏦 *Pilih Nominal Deposit Digiflazz*\n\n` +
      `• Bank Tujuan: *${meta.fullLabel}*\n` +
      `• Pengirim (owner_name): *${resolveEffectiveDepositOwnerName()}*\n\n` +
      `Tap tombol nominal di bawah untuk langsung membuat tiket, atau ketik nominal manual (contoh: \`250000\`):`,
    buildAdminSubmenuNavButtons('ADMIN_DIGI_TOPUP_MENU', presetRows)
  );
}

async function promptDigiflazzDefaultOwnerEdit(
  transport: TelegramReplyTransport,
  admin: ResolvedAdmin,
  userId: string,
  dryRun: boolean
): Promise<void> {
  if (!checkAdminPermission(admin, 'digiflazz:deposit')) {
    await transport.reply('Maaf, izin digiflazz:deposit diperlukan.', TG_ADMIN_SUPPLIER_BUTTONS);
    return;
  }
  const current = getSavedDepositOwnerName() || resolveEffectiveDepositOwnerName();
  setTelegramAdminSession(userId, { mode: 'AWAITING_DIGI_TOPUP_OWNER_DEFAULT', updatedAt: Date.now() }, dryRun);
  await transport.reply(
    `✏️ *Ubah Nama Pengirim Default (Opsional)*\n\n` +
      `• Saat ini: *${current}*\n\n` +
      `Kirim nama pemilik rekening baru (dipakai otomatis untuk API Digiflazz tanpa perlu ketik ulang setiap top up):`,
    buildCancelPromptButtons('ADMIN_SUP_MENU')
  );
}

async function executeDigiflazzDeposit(
  transport: TelegramReplyTransport,
  admin: ResolvedAdmin,
  params: {
    bank: string;
    amount: number;
    ownerName?: string | null;
  },
  userId: string,
  dryRun: boolean
): Promise<void> {
  if (!checkAdminPermission(admin, 'digiflazz:deposit')) {
    clearTelegramAdminSession(userId, dryRun);
    await transport.reply('Maaf, izin digiflazz:deposit diperlukan untuk membuat tiket top up Digiflazz.', TG_ADMIN_SUPPLIER_BUTTONS);
    return;
  }

  clearTelegramAdminSession(userId, dryRun);
  const normalizedBank = normalizeDigiflazzDepositBank(params.bank);
  if (!normalizedBank) {
    await transport.reply(
      `⚠️ Metode tidak didukung. Pilihan: ${DIGIFLAZZ_DEPOSIT_BANKS.join(', ')}.`,
      TG_ADMIN_SUPPLIER_BUTTONS
    );
    return;
  }
  const cleanAmount = Math.round(params.amount);
  if (
    !Number.isFinite(cleanAmount) ||
    cleanAmount < DIGIFLAZZ_MIN_DEPOSIT_AMOUNT ||
    cleanAmount > DIGIFLAZZ_MAX_DEPOSIT_AMOUNT
  ) {
    await transport.reply(
      `⚠️ Nominal top up Digiflazz harus antara Rp${DIGIFLAZZ_MIN_DEPOSIT_AMOUNT.toLocaleString('id-ID')} hingga Rp${DIGIFLAZZ_MAX_DEPOSIT_AMOUNT.toLocaleString('id-ID')}.`,
      buildAdminSubmenuNavButtons('ADMIN_DIGI_TOPUP_MENU', [
        [{ text: '🔄 Ulangi Nominal', callbackData: `ADMIN_DIGI_BANK_${normalizedBank}` }],
      ])
    );
    return;
  }

  const meta = getDepositChannelMeta(normalizedBank);
  const effectiveOwner = resolveEffectiveDepositOwnerName(params.ownerName);

  if (dryRun) {
    const demoUnique = 321;
    const demoTotal = cleanAmount + demoUnique;
    await transport.reply(
      `🎫 *[Mode Demo] Tiket Deposit H2H Digiflazz*\n\n` +
        `• Metode: *${meta.fullLabel}*\n` +
        `• No. Tujuan / VA: \`880012345678\`\n` +
        `• Nominal Transfer Tepat: *Rp${demoTotal.toLocaleString('id-ID')}*\n` +
        `• Berita Transfer Wajib: \`DFD-DEMO-991\`\n` +
        `• Nama Pengirim Default: *${effectiveOwner}*\n\n` +
        `⚠️ _Transfer WAJIB sesuai nominal tepat sampai digit terakhir agar saldo H2H masuk otomatis._\n\n` +
        `_[Mode Demo: tidak memanggil API live /v1/deposit Digiflazz]_`,
      buildAdminSubmenuNavButtons('ADMIN_SUP_MENU', [
        [
          { text: '💰 Cek Saldo Digiflazz', callbackData: 'ADMIN_DIGI_BALANCE' },
          { text: '➕ Top Up Lagi', callbackData: 'ADMIN_DIGI_TOPUP_MENU' },
        ],
      ])
    );
    return;
  }

  const outcome = await requestDigiflazzDepositTicket(
    {
      bank: normalizedBank,
      amount: cleanAmount,
      ownerName: params.ownerName || null,
    },
    {
      id: adminActor(admin).id,
      role: admin.role,
      platform: 'TELEGRAM',
    }
  );

  if (!outcome.ok) {
    await transport.reply(
      `❌ *Gagal Membuat Tiket Deposit Digiflazz*\n${outcome.errorMessage}`,
      buildAdminSubmenuNavButtons('ADMIN_SUP_MENU', [
        [{ text: '🔄 Coba Metode Lain', callbackData: 'ADMIN_DIGI_TOPUP_MENU' }],
      ])
    );
    return;
  }

  const t = outcome.ticket;
  await transport.reply(
    `✅ *Tiket Deposit H2H Digiflazz Berhasil Dibuat!*\n\n` +
      `• ID Tiket Internal: *${t.ticket_id}*\n` +
      `• Bank / Metode: *${meta.fullLabel}* (${t.payment_method || 'Bank Transfer'})\n` +
      `• No. Rekening Tujuan: \`${t.account_no || '-'}\`\n` +
      `• Nominal Request: Rp${t.requested_amount.toLocaleString('id-ID')}\n` +
      `• *NOMINAL TRANSFER TEPAT*: *Rp${t.transfer_amount.toLocaleString('id-ID')}*\n` +
      `• *BERITA TRANSFER WAJIB*: \`${t.notes || '-'}\`\n\n` +
      `⚠️ *Penting:* Transfer persis sebesar *Rp${t.transfer_amount.toLocaleString('id-ID')}*` +
      (t.notes ? ` dengan berita \`${t.notes}\`` : '') +
      ` agar saldo H2H otomatis masuk.`,
    buildAdminSubmenuNavButtons('ADMIN_SUP_MENU', [
      [
        { text: '💰 Cek Saldo Digiflazz', callbackData: 'ADMIN_DIGI_BALANCE' },
        { text: '➕ Top Up Lagi', callbackData: 'ADMIN_DIGI_TOPUP_MENU' },
      ],
    ])
  );
}

async function applyDigiflazzDepositSlashArgs(
  transport: TelegramReplyTransport,
  admin: ResolvedAdmin,
  args: string[],
  userId: string,
  dryRun: boolean
): Promise<void> {
  if (!checkAdminPermission(admin, 'digiflazz:deposit')) {
    await transport.reply(
      'Maaf, izin digiflazz:deposit (OWNER/ADMIN) diperlukan untuk top up saldo H2H Digiflazz.',
      TG_ADMIN_SUPPLIER_BUTTONS
    );
    return;
  }

  if (args.length === 0) {
    await sendDigiflazzTopUpMenu(transport, admin, userId, dryRun);
    return;
  }

  const bank = normalizeDigiflazzDepositBank(args[0]);
  if (!bank) {
    await transport.reply(
      `⚠️ Metode "${args[0]}" tidak valid.\nFormat: \`/topup_digiflazz <METODE> <NOMINAL> [NAMA_OPSIONAL]\`\nPilihan: ${DIGIFLAZZ_DEPOSIT_BANKS.join(', ')}`,
      TG_ADMIN_SUPPLIER_BUTTONS
    );
    return;
  }

  if (args.length === 1) {
    await promptDigiflazzDepositAmount(transport, admin, bank, userId, dryRun);
    return;
  }

  const amount = parseDigiflazzDepositAmount(args[1]);
  if (
    !Number.isFinite(amount) ||
    amount < DIGIFLAZZ_MIN_DEPOSIT_AMOUNT ||
    amount > DIGIFLAZZ_MAX_DEPOSIT_AMOUNT
  ) {
    await transport.reply(
      `⚠️ Nominal top up Digiflazz harus antara Rp${DIGIFLAZZ_MIN_DEPOSIT_AMOUNT.toLocaleString('id-ID')} hingga Rp${DIGIFLAZZ_MAX_DEPOSIT_AMOUNT.toLocaleString('id-ID')}.`,
      TG_ADMIN_SUPPLIER_BUTTONS
    );
    return;
  }

  const inlineOwner = args.slice(2).join(' ').trim() || null;
  await executeDigiflazzDeposit(
    transport,
    admin,
    { bank, amount, ownerName: inlineOwner },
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
    await transport.reply('Maaf, izin coupons:write diperlukan untuk membuat voucher.', TG_ADMIN_MANAGEMENT_BUTTONS);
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
    buildCancelPromptButtons('ADMIN_MGT_VOUCHERS')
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
  trackAdminNavigation(userId, 'ADMIN_CONFIG_MENU', dryRun);
  const status = whatsappService.getStatus();
  await transport.reply(
    `🤖 *Pengaturan Bot WhatsApp*\n\n` +
      `• Status: *${status.state}*\n` +
      `• Aktif (.env): ${status.enabled ? 'Ya' : 'Tidak'}\n` +
      `• Sesi Tersimpan: ${status.hasSavedSession ? 'Ada' : 'Belum ada'}\n` +
      `• Percobaan Reconnect: ${status.reconnectAttempts}\n` +
      (status.lastError ? `• Error Terakhir: ${status.lastError}\n` : '') +
      `\nPilih aksi Bot WhatsApp:`,
    buildAdminSubmenuNavButtons('ADMIN_CONFIG_MENU', [
      [
        { text: '🔄 Reconnect WA', callbackData: 'ADMIN_WA_RECONNECT' },
        { text: '🧹 Reset Sesi WA', callbackData: 'ADMIN_WA_RESET' },
      ],
      [{ text: '🔑 Minta Pairing Code', callbackData: 'ADMIN_WA_PAIRING' }],
    ])
  );
}

// ============================================================================
// INPUT APPLY HANDLERS
// ============================================================================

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
      buildAdminSubmenuNavButtons('ADMIN_CONFIG_MENU')
    );
    return;
  }
  try {
    const saved = setConfirmationDescription(isClear ? null : clean, adminActor(admin));
    await transport.reply(
      saved
        ? `✅ Deskripsi konfirmasi global berhasil disimpan:\n"${saved}"`
        : '✅ Deskripsi konfirmasi global berhasil dikosongkan.',
      buildAdminSubmenuNavButtons('ADMIN_CONFIG_MENU')
    );
  } catch (err) {
    await transport.reply(
      `❌ Gagal menyimpan deskripsi global: ${err instanceof Error ? err.message : 'kesalahan tidak diketahui'}`,
      buildAdminSubmenuNavButtons('ADMIN_CONFIG_MENU')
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
      buildAdminSubmenuNavButtons('ADMIN_CONFIG_MENU')
    );
    return;
  }

  const product = getProductBySkuOrId(sku);
  if (!product) {
    await transport.reply(
      `❌ Produk dengan SKU "${sku}" tidak ditemukan.`,
      buildAdminSubmenuNavButtons('ADMIN_CONFIG_MENU')
    );
    return;
  }

  const isClear = desc === '-';
  if (dryRun) {
    await transport.reply(
      `📦 *[Mode Demo] Deskripsi Produk ${product.sku}*\n` +
        (isClear
          ? `Deskripsi produk *${product.name}* akan dihapus (mode demo tidak mengubah database).`
          : `Deskripsi produk *${product.name}* akan diatur menjadi: "${desc}" (mode demo tidak mengubah database).`),
      buildAdminSubmenuNavButtons('ADMIN_CONFIG_MENU')
    );
    return;
  }

  try {
    const updated = updateProductDescription(product.sku, isClear ? null : desc, adminActor(admin));
    await transport.reply(
      updated.description
        ? `✅ Deskripsi produk *${updated.name}* (${updated.sku}) disimpan:\n"${updated.description}"`
        : `✅ Deskripsi produk *${updated.name}* (${updated.sku}) berhasil dihapus.`,
      buildAdminSubmenuNavButtons('ADMIN_CONFIG_MENU')
    );
  } catch (err) {
    await transport.reply(
      `❌ Gagal mengubah deskripsi produk: ${err instanceof Error ? err.message : 'kesalahan tidak diketahui'}`,
      buildAdminSubmenuNavButtons('ADMIN_CONFIG_MENU')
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
      buildAdminSubmenuNavButtons('ADMIN_CONFIG_MENU')
    );
    return;
  }
  if (maxVal !== null && (!Number.isFinite(maxVal) || maxVal < 0)) {
    await transport.reply('⚠️ Nilai maksimal margin (Rp) tidak valid.', buildAdminSubmenuNavButtons('ADMIN_CONFIG_MENU'));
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
      buildAdminSubmenuNavButtons('ADMIN_CONFIG_MENU')
    );
    return;
  }

  try {
    const res = setGlobalMargin(marginType, val, adminActor(admin), appliedMax);
    await transport.reply(
      `✅ *Margin Global Berhasil Diperbarui!*\n\n` +
        `• Margin Baru: *${formatCurrentMarginLabel()}*\n` +
        `• Produk Dihitung Ulang: *${res.updatedProducts}* produk`,
      buildAdminSubmenuNavButtons('ADMIN_CONFIG_MENU')
    );
  } catch (err) {
    await transport.reply(
      `❌ Gagal menyimpan margin: ${err instanceof Error ? err.message : 'kesalahan tidak diketahui'}`,
      buildAdminSubmenuNavButtons('ADMIN_CONFIG_MENU')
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
    await transport.reply('Maaf, izin refunds:request / refunds:adjust diperlukan.', TG_ADMIN_MANAGEMENT_BUTTONS);
    return;
  }
  clearTelegramAdminSession(userId, dryRun);
  const tokens = rawText.trim().split(/\s+/);
  if (tokens.length < 3) {
    await transport.reply(
      '⚠️ Format salah. Gunakan: `<NO_WA/TG_ID/USERNAME> <+NOMINAL|-NOMINAL> <alasan min 5 huruf>`',
      buildAdminSubmenuNavButtons('ADMIN_MGT_MENU')
    );
    return;
  }
  const [identifier, nominalToken, ...reasonParts] = tokens;
  const isDebit = nominalToken.startsWith('-');
  const parsedAmount = Number(nominalToken.replace(/^[+-]/, ''));
  const reason = reasonParts.join(' ').trim();

  if (!Number.isFinite(parsedAmount) || parsedAmount <= 0) {
    await transport.reply(
      '⚠️ Nominal harus angka positif (diawali + atau -, misal +25000 / -10000).',
      buildAdminSubmenuNavButtons('ADMIN_MGT_MENU')
    );
    return;
  }
  if (reason.length < 5) {
    await transport.reply(
      '⚠️ Alasan penyesuaian wajib diisi minimal 5 karakter.',
      buildAdminSubmenuNavButtons('ADMIN_MGT_MENU')
    );
    return;
  }

  const found = findCustomerByIdentifier(identifier);
  if (!found) {
    await transport.reply(
      `❌ User "${identifier}" tidak ditemukan. Masukkan Nomor WA (628...) atau ID Telegram user.`,
      buildAdminSubmenuNavButtons('ADMIN_MGT_MENU')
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
      buildAdminSubmenuNavButtons('ADMIN_MGT_MENU')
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
      buildAdminSubmenuNavButtons('ADMIN_MGT_MENU')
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
        buildAdminSubmenuNavButtons('ADMIN_MGT_MENU')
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
      buildAdminSubmenuNavButtons('ADMIN_MGT_MENU')
    );
  } catch (err) {
    await transport.reply(
      `❌ Gagal memproses penyesuaian saldo user: ${err instanceof Error ? err.message : 'kesalahan tidak diketahui'}`,
      buildAdminSubmenuNavButtons('ADMIN_MGT_MENU')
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
    await transport.reply('Maaf, izin coupons:write diperlukan.', TG_ADMIN_MANAGEMENT_BUTTONS);
    return;
  }
  clearTelegramAdminSession(userId, dryRun);
  const tokens = rawText.trim().split(/\s+/);
  if (tokens.length < 4) {
    await transport.reply(
      '⚠️ Format salah. Gunakan: `<KODE> <FIXED|PERCENT> <NILAI> <HARI_AKTIF> [MIN_BELANJA] [MAKS_DISKON] [NAMA_VOUCHER]`',
      buildAdminSubmenuNavButtons('ADMIN_MGT_VOUCHERS')
    );
    return;
  }

  const code = tokens[0].toUpperCase();
  const typeRaw = tokens[1].toUpperCase();
  if (typeRaw !== 'FIXED' && typeRaw !== 'PERCENT') {
    await transport.reply('⚠️ Jenis diskon wajib FIXED atau PERCENT.', buildAdminSubmenuNavButtons('ADMIN_MGT_VOUCHERS'));
    return;
  }
  const discountType = typeRaw;
  const discountValue = Number(tokens[2]);
  const activeDays = Number(tokens[3]);
  const minPurchase = tokens[4] ? Number(tokens[4]) : 0;
  const maxDiscount = tokens[5] && Number(tokens[5]) > 0 ? Number(tokens[5]) : null;
  const name = tokens.slice(6).join(' ').trim() || `Promo ${code}`;

  if (!Number.isFinite(discountValue) || discountValue <= 0) {
    await transport.reply('⚠️ Nilai diskon harus angka lebih dari 0.', buildAdminSubmenuNavButtons('ADMIN_MGT_VOUCHERS'));
    return;
  }
  if (!Number.isFinite(activeDays) || activeDays < 1 || activeDays > 3650) {
    await transport.reply('⚠️ Durasi hari aktif wajib antara 1 hingga 3650 hari.', buildAdminSubmenuNavButtons('ADMIN_MGT_VOUCHERS'));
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
      buildAdminSubmenuNavButtons('ADMIN_MGT_VOUCHERS')
    );
    return;
  }

  try {
    const outcome = submitCouponCreationRequest(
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
      {
        ...adminActor(admin),
        platform: 'TELEGRAM',
        telegramUserId: admin.platformUserId,
      }
    );
    if (outcome.status === 'APPROVED' && outcome.coupon) {
      const created = outcome.coupon;
      await transport.reply(
        `✅ *Voucher Berhasil Dibuat! (Auto-ACC Owner)*\n\n` +
          `• Kode: *${created.code}*\n` +
          `• Nama: ${created.name}\n` +
          `• Potongan: ${created.discount_type === 'PERCENT' ? `${created.discount_value}%${created.max_discount ? ` (maks. Rp${created.max_discount.toLocaleString('id-ID')})` : ''}` : `Rp${created.discount_value.toLocaleString('id-ID')}`}\n` +
          `• Min. Belanja: Rp${created.min_purchase.toLocaleString('id-ID')}\n` +
          `• Aktif selama: ${Math.round(activeDays)} hari (${config.timezone})`,
        buildAdminSubmenuNavButtons('ADMIN_MGT_VOUCHERS')
      );
    } else {
      await transport.reply(
        `⏳ *Permintaan Voucher Dikirim ke Owner*\n\n` +
          `• ID Request: *${outcome.requestId}*\n` +
          `• Kode: *${outcome.couponCode}*\n` +
          `Menunggu persetujuan (ACC) Owner melalui akun Telegram Owner.`,
        buildAdminSubmenuNavButtons('ADMIN_MGT_VOUCHERS')
      );
    }
  } catch (err) {
    await transport.reply(
      `❌ Gagal membuat voucher: ${err instanceof Error ? err.message : 'kesalahan tidak diketahui'}`,
      buildAdminSubmenuNavButtons('ADMIN_MGT_VOUCHERS')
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
    await transport.reply(
      '⚠️ Nomor WhatsApp tidak valid. Gunakan format internasional, contoh: 6281234567890.',
      buildAdminSubmenuNavButtons('ADMIN_CFG_WABOT')
    );
    return;
  }
  if (dryRun) {
    await transport.reply(
      `🔑 *[Mode Demo] Pairing Code WhatsApp*\nTarget: ${digits}\nKode Demo: *DEMO-PAIR*\n\n_[Mode Demo: tidak memanggil koneksi WhatsApp live]_`,
      buildAdminSubmenuNavButtons('ADMIN_CFG_WABOT')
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
      buildAdminSubmenuNavButtons('ADMIN_CFG_WABOT')
    );
  } catch (err) {
    await transport.reply(
      `❌ Gagal meminta Pairing Code WhatsApp: ${err instanceof Error ? err.message : 'pastikan bot WA dalam kondisi waiting/connecting'}`,
      buildAdminSubmenuNavButtons('ADMIN_CFG_WABOT')
    );
  }
}

// ============================================================================
// CALLBACK ROUTER
// ============================================================================

export async function handleTelegramAdminConfigCallback(params: {
  data: string;
  transport: TelegramReplyTransport;
  admin: ResolvedAdmin;
  userId: string;
  dryRun: boolean;
}): Promise<boolean> {
  const { data, transport, admin, userId, dryRun } = params;

  // Main Panel & Category Submenus
  if (data === 'ADMIN_PANEL') {
    await sendTelegramAdminPanel(transport, admin, userId, dryRun);
    return true;
  }
  if (data === 'ADMIN_MON_MENU') {
    await sendTelegramAdminMonitoringMenu(transport, admin, userId, dryRun);
    return true;
  }
  if (data === 'ADMIN_MGT_MENU') {
    await sendTelegramAdminManagementMenu(transport, admin, userId, dryRun);
    return true;
  }
  if (data === 'ADMIN_CONFIG_MENU') {
    await sendTelegramAdminConfigMenu(transport, admin, userId, dryRun);
    return true;
  }
  if (data === 'ADMIN_NAV_MENU') {
    await sendTelegramAdminNavigationMenu(transport, admin, userId, dryRun);
    return true;
  }
  if (data === 'ADMIN_NAV_PREV') {
    const prev = getPreviousAdminMenuCallback(userId, dryRun);
    if (prev === 'ADMIN_MON_MENU') {
      await sendTelegramAdminMonitoringMenu(transport, admin, userId, dryRun);
    } else if (prev === 'ADMIN_MGT_MENU') {
      await sendTelegramAdminManagementMenu(transport, admin, userId, dryRun);
    } else if (prev === 'ADMIN_CONFIG_MENU') {
      await sendTelegramAdminConfigMenu(transport, admin, userId, dryRun);
    } else if (prev === 'ADMIN_SUP_MENU') {
      await sendTelegramAdminSupplierMenu(transport, admin, userId, dryRun);
    } else {
      await sendTelegramAdminPanel(transport, admin, userId, dryRun);
    }
    return true;
  }
  if (data === 'ADMIN_SUP_MENU') {
    await sendTelegramAdminSupplierMenu(transport, admin, userId, dryRun);
    return true;
  }

  // Monitoring Actions
  if (data.startsWith('ADMIN_TX_')) {
    const page = Number(data.replace('ADMIN_TX_', '')) || 1;
    await sendMonitoringTransactionsPage(transport, admin, userId, page, dryRun);
    return true;
  }
  if (data === 'ADMIN_TODAY') {
    await sendMonitoringTodayReport(transport, admin, userId, dryRun);
    return true;
  }
  if (data === 'ADMIN_MON_STATS') {
    await sendMonitoringStatistics(transport, admin, userId, dryRun);
    return true;
  }
  if (data === 'ADMIN_STATUS') {
    await sendMonitoringServiceStatus(transport, admin, userId, dryRun);
    return true;
  }
  if (data === 'ADMIN_MON_SEARCH') {
    await promptTransactionSearch(transport, admin, userId, dryRun);
    return true;
  }

  // Manajemen Actions
  if (data === 'ADMIN_MGT_USERS') {
    await sendUserManagementMenu(transport, admin, userId, dryRun);
    return true;
  }
  if (data === 'ADMIN_MGT_USER_SEARCH') {
    await promptUserSearch(transport, admin, userId, dryRun);
    return true;
  }
  if (data === 'ADMIN_CFG_BALANCE') {
    await sendBalancePrompt(transport, admin, userId, dryRun);
    return true;
  }
  if (data === 'ADMIN_MGT_PRODUCTS') {
    await sendProductManagementMenu(transport, admin, userId, dryRun);
    return true;
  }
  if (data === 'ADMIN_MGT_PROD_CHECK') {
    await promptProductLookup(transport, admin, userId, dryRun);
    return true;
  }
  if (data === 'ADMIN_MGT_VOUCHERS') {
    await sendVoucherManagementMenu(transport, admin, userId, dryRun);
    return true;
  }
  if (data === 'ADMIN_CFG_VOUCHER') {
    await sendVoucherPrompt(transport, admin, userId, dryRun);
    return true;
  }

  // Konfigurasi Actions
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
      buildCancelPromptButtons('ADMIN_CFG_DESC')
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
      buildCancelPromptButtons('ADMIN_CFG_DESC')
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
      buildCancelPromptButtons('ADMIN_CFG_MARGIN')
    );
    return true;
  }
  if (data === 'ADMIN_CFG_MAINTENANCE') {
    await sendMaintenanceMenu(transport, admin, userId, dryRun);
    return true;
  }
  if (data === 'ADMIN_CFG_MAINT_ON') {
    await executeMaintenanceToggle(transport, admin, true, dryRun);
    return true;
  }
  if (data === 'ADMIN_CFG_MAINT_OFF') {
    await executeMaintenanceToggle(transport, admin, false, dryRun);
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
        buildAdminSubmenuNavButtons('ADMIN_CFG_WABOT')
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
        buildAdminSubmenuNavButtons('ADMIN_CFG_WABOT')
      );
    } catch (err) {
      await transport.reply(
        `❌ Gagal reconnect Bot WhatsApp: ${err instanceof Error ? err.message : 'kesalahan tidak diketahui'}`,
        buildAdminSubmenuNavButtons('ADMIN_CFG_WABOT')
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
      buildCancelPromptButtons('ADMIN_CFG_WABOT')
    );
    return true;
  }

  // Supplier (Digiflazz) Actions
  if (data === 'ADMIN_DIGI_TOPUP_MENU') {
    await sendDigiflazzTopUpMenu(transport, admin, userId, dryRun);
    return true;
  }
  if (data === 'ADMIN_DIGI_SET_OWNER') {
    await promptDigiflazzDefaultOwnerEdit(transport, admin, userId, dryRun);
    return true;
  }
  if (data.startsWith('ADMIN_DIGI_BANK_')) {
    const bank = data.slice('ADMIN_DIGI_BANK_'.length);
    await promptDigiflazzDepositAmount(transport, admin, bank, userId, dryRun);
    return true;
  }
  if (data.startsWith('ADMIN_DIGI_AMT_')) {
    const rest = data.slice('ADMIN_DIGI_AMT_'.length);
    const sep = rest.lastIndexOf('_');
    const bank = sep > 0 ? rest.slice(0, sep) : '';
    const amount = sep > 0 ? Number(rest.slice(sep + 1)) : NaN;
    await executeDigiflazzDeposit(transport, admin, { bank, amount }, userId, dryRun);
    return true;
  }
  if (data === 'ADMIN_DIGI_BALANCE') {
    await sendDigiflazzBalancePanel(transport, admin, dryRun);
    return true;
  }

  return false;
}

// ============================================================================
// PENDING SESSION TEXT INPUT HANDLER
// ============================================================================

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
    if (session.mode === 'AWAITING_DIGI_TOPUP_AMOUNT' || session.mode === 'AWAITING_DIGI_TOPUP_OWNER_DEFAULT') {
      await sendTelegramAdminSupplierMenu(transport, admin, userId, dryRun);
    } else if (session.mode === 'AWAITING_TRX_SEARCH') {
      await sendTelegramAdminMonitoringMenu(transport, admin, userId, dryRun);
    } else if (
      session.mode === 'AWAITING_BALANCE_ADJUSTMENT' ||
      session.mode === 'AWAITING_VOUCHER_CREATE' ||
      session.mode === 'AWAITING_USER_SEARCH' ||
      session.mode === 'AWAITING_PRODUCT_LOOKUP'
    ) {
      await sendTelegramAdminManagementMenu(transport, admin, userId, dryRun);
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
  if (session.mode === 'AWAITING_DIGI_TOPUP_AMOUNT') {
    const amount = parseDigiflazzDepositAmount(text);
    await executeDigiflazzDeposit(transport, admin, { bank: session.bank, amount }, userId, dryRun);
    return true;
  }
  if (session.mode === 'AWAITING_DIGI_TOPUP_OWNER_DEFAULT') {
    if (!checkAdminPermission(admin, 'digiflazz:deposit')) {
      clearTelegramAdminSession(userId, dryRun);
      await transport.reply('Maaf, izin digiflazz:deposit diperlukan.', TG_ADMIN_SUPPLIER_BUTTONS);
      return true;
    }
    clearTelegramAdminSession(userId, dryRun);
    if (dryRun) {
      await transport.reply(
        `✅ *[Mode Demo]* Nama pengirim default akan disimpan sebagai: *${text.trim()}*`,
        buildAdminSubmenuNavButtons('ADMIN_SUP_MENU', [
          [{ text: '➕ Top Up Digiflazz', callbackData: 'ADMIN_DIGI_TOPUP_MENU' }],
        ])
      );
      return true;
    }
    try {
      const saved = saveDepositOwnerName(text);
      await transport.reply(
        `✅ Nama pengirim default berhasil disimpan: *${saved}*`,
        buildAdminSubmenuNavButtons('ADMIN_SUP_MENU', [
          [{ text: '➕ Lanjut Top Up Digiflazz', callbackData: 'ADMIN_DIGI_TOPUP_MENU' }],
        ])
      );
    } catch (err) {
      await transport.reply(
        `⚠️ ${err instanceof Error ? err.message : 'Gagal menyimpan nama pengirim default.'}`,
        buildAdminSubmenuNavButtons('ADMIN_SUP_MENU', [
          [{ text: '🔄 Ulangi', callbackData: 'ADMIN_DIGI_SET_OWNER' }],
        ])
      );
    }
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
  if (session.mode === 'AWAITING_TRX_SEARCH') {
    await applyTransactionSearchInput(transport, admin, text, userId, dryRun);
    return true;
  }
  if (session.mode === 'AWAITING_USER_SEARCH') {
    await applyUserSearchInput(transport, admin, text, userId, dryRun);
    return true;
  }
  if (session.mode === 'AWAITING_PRODUCT_LOOKUP') {
    await applyProductLookupInput(transport, admin, text, userId, dryRun);
    return true;
  }
  return false;
}

// ============================================================================
// SLASH COMMAND HANDLERS (ALL EXISTING COMMANDS PRESERVED)
// ============================================================================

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
    'topup_digiflazz',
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
  if (cmd === 'topup' || cmd === 'topup_digiflazz') {
    await applyDigiflazzDepositSlashArgs(transport, admin, args, userId, dryRun);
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
