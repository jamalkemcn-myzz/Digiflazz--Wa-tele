import { getDb } from '../database/connection';
import { config } from '../config/env';
import { logger } from '../logging/logger';
import {
  maskBuyerForTestimony,
  maskDestination,
  maskTransactionId,
} from '../domain/masking';

export type NotificationSender = (params: {
  recipientId: string;
  messageType: string;
  payload: Record<string, unknown>;
}) => Promise<boolean>;

const senders: {
  WHATSAPP: NotificationSender | null;
  TELEGRAM: NotificationSender | null;
} = {
  WHATSAPP: null,
  TELEGRAM: null,
};

let runtimeTelegramBotUsername: string | null = null;

export function setTelegramBotUsernameForLogs(username: string | null): void {
  const cleaned = (username || '').trim().replace(/^@+/, '');
  runtimeTelegramBotUsername = cleaned || null;
}

export function getEffectiveTelegramBotUsername(): string | null {
  const tgUsername = runtimeTelegramBotUsername || config.telegram.botUsername;
  const cleaned = (tgUsername || '').trim().replace(/^@+/, '');
  return cleaned || null;
}

export function getEffectiveBotDisplayHandle(): string {
  const tgUsername = getEffectiveTelegramBotUsername();
  if (tgUsername) return `@${tgUsername}`;
  return config.shopName;
}

export function formatGroupLogTimestamp(isoDate?: string): string {
  const date = isoDate ? new Date(isoDate) : new Date();
  const safeDate = Number.isNaN(date.getTime()) ? new Date() : date;
  try {
    return new Intl.DateTimeFormat('id-ID', {
      timeZone: config.timezone || 'Asia/Jakarta',
      day: '2-digit',
      month: '2-digit',
      year: 'numeric',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      hour12: false,
    }).format(safeDate);
  } catch {
    return safeDate.toISOString();
  }
}

export function registerNotificationSender(
  platform: 'WHATSAPP' | 'TELEGRAM',
  sender: NotificationSender | null
): void {
  senders[platform] = sender;
}

export function enqueueNotification(params: {
  dedupeKey: string;
  transactionId?: string | null;
  platform: 'WHATSAPP' | 'TELEGRAM';
  recipientId: string;
  messageType: string;
  payload: Record<string, unknown>;
  urgent?: boolean;
}): void {
  if (!params.recipientId) return;
  const db = getDb();
  const now = new Date().toISOString();
  try {
    const info = db.prepare(
      `INSERT OR IGNORE INTO notification_jobs
       (dedupe_key, transaction_id, platform, recipient_id, message_type, payload_json, status, attempts, next_attempt_at, created_at)
       VALUES (?, ?, ?, ?, ?, ?, 'PENDING', 0, ?, ?)`
    ).run(
      params.dedupeKey,
      params.transactionId ?? null,
      params.platform,
      params.recipientId,
      params.messageType,
      JSON.stringify(params.payload),
      now,
      now
    );

    if (params.urgent && info.changes > 0 && senders[params.platform]) {
      setImmediate(() => {
        void processPendingNotifications().catch(() => undefined);
      });
    }
  } catch (err) {
    logger.warn('Failed to enqueue notification job', {
      service: 'notification',
      transactionId: params.transactionId ?? undefined,
      details: { error: err instanceof Error ? err.message : 'unknown' },
    });
  }
}

function resolveTransactionLogBadge(status: string): string {
  const s = (status || '').trim().toUpperCase();
  if (s === 'SUCCESS') return '✅';
  if (s === 'PAID_PROCESSING' || s === 'PAID') return '💳';
  if (s === 'SUPPLIER_PENDING' || s === 'SUPPLIER_PROCESSING' || s === 'PENDING_PAYMENT' || s === 'PAYMENT_PROCESSING') {
    return '⏳';
  }
  if (s === 'EXPIRED') return '⌛';
  if (s === 'CANCELLED') return '🚫';
  if (s === 'REFUNDED') return '↩️';
  if (s === 'FAILED') return '❌';
  if (s === 'UNKNOWN') return '⚠️';
  return '📌';
}

export function formatServiceLogMessage(params: {
  title: string;
  safeSummary: string;
  timestamp?: string;
}): string {
  const timestamp = formatGroupLogTimestamp(params.timestamp);
  const pipeParts = params.safeSummary
    .split(/\s*\|\s*/)
    .map((p) => p.trim())
    .filter(Boolean);

  const lines: string[] = [
    '🛠️ LOG LAYANAN SISTEM',
    '╭───────────────────────',
    '│ DETAIL EVENT',
    '├───────────────────────',
    `┣ Event  : ${params.title}`,
  ];

  if (pipeParts.length >= 2) {
    lines.push(`╰ Waktu  : ${timestamp}`);
    lines.push('');
    lines.push('📋 RINCIAN');
    lines.push('╭───────────────────────');
    for (const part of pipeParts) {
      lines.push(`│ • ${part}`);
    }
    lines.push('╰───────────────────────');
  } else {
    lines.push(`┣ Detail : ${params.safeSummary}`);
    lines.push(`╰ Waktu  : ${timestamp}`);
  }

  return lines.join('\n');
}

// 1. Log event layanan admin
export function emitServiceLogToGroups(eventKey: string, title: string, safeSummary: string): void {
  const text = formatServiceLogMessage({ title, safeSummary });

  if (config.whatsapp.enabled && config.whatsapp.serviceLogGroup) {
    enqueueNotification({
      dedupeKey: `svc-wa-${eventKey}`,
      platform: 'WHATSAPP',
      recipientId: config.whatsapp.serviceLogGroup,
      messageType: 'SERVICE_LOG',
      payload: { text },
    });
  }

  if (config.telegram.enabled && config.telegram.serviceLogChatId) {
    enqueueNotification({
      dedupeKey: `svc-tg-${eventKey}`,
      platform: 'TELEGRAM',
      recipientId: config.telegram.serviceLogChatId,
      messageType: 'SERVICE_LOG',
      payload: { text },
    });
  }
}

export function formatTransactionLogMessage(params: {
  transactionId: string;
  customerCode?: string;
  customerDisplayId?: string;
  productName: string;
  destination?: string;
  platform?: string;
  amount: number;
  status: string;
  note: string;
  sn?: string | null;
  timestamp?: string;
}): string {
  const timestamp = formatGroupLogTimestamp(params.timestamp);
  const customerLabel = params.customerDisplayId || params.customerCode || '-';
  const badge = resolveTransactionLogBadge(params.status);
  const snLines = params.sn ? formatSerialNumberLines(params.sn) : [];
  const hasInlineSimpleSn = snLines.length === 1 && snLines[0].length <= 60;
  const hasDetailSnBox = snLines.length >= 2 || (snLines.length === 1 && snLines[0].length > 60);

  const lines = [
    `${badge} LOG TRANSAKSI ADMIN`,
    '╭───────────────────────',
    '│ RINGKASAN ORDER',
    '├───────────────────────',
    `┣ Order ID  : ${params.transactionId}`,
    `┣ Pelanggan : ${customerLabel}${params.platform ? ` (${params.platform})` : ''}`,
    `┣ Produk    : ${params.productName}`,
    ...(params.destination ? [`┣ Tujuan    : ${params.destination}`] : []),
    `┣ Nominal   : Rp ${params.amount.toLocaleString('id-ID')}`,
    `┣ Status    : ${params.status}`,
    ...(hasInlineSimpleSn ? [`┣ SN/Token  : ${snLines[0]}`] : []),
    `┣ Catatan   : ${params.note}`,
    `╰ Waktu     : ${timestamp}`,
  ];

  if (hasDetailSnBox) {
    lines.push('');
    lines.push('📋 KETERANGAN / SN PRODUK');
    lines.push('╭───────────────────────');
    for (const snLine of snLines) {
      if (snLine.startsWith('  ')) {
        lines.push(`│ ${snLine}`);
      } else {
        lines.push(`│ • ${snLine}`);
      }
    }
    lines.push('╰───────────────────────');
  }

  return lines.join('\n');
}

// 2. Log all transaksi admin
export function emitTransactionLogToGroups(params: {
  eventKey: string;
  transactionId: string;
  customerCode?: string;
  customerDisplayId?: string;
  productName: string;
  destination?: string;
  platform?: string;
  amount: number;
  status: string;
  note: string;
  sn?: string | null;
}): void {
  const text = formatTransactionLogMessage(params);

  if (config.whatsapp.enabled && config.whatsapp.transactionLogGroup) {
    enqueueNotification({
      dedupeKey: `txlog-wa-${params.transactionId}-${params.eventKey}`,
      transactionId: params.transactionId,
      platform: 'WHATSAPP',
      recipientId: config.whatsapp.transactionLogGroup,
      messageType: 'TRANSACTION_LOG',
      payload: { text },
    });
  }

  if (config.telegram.enabled && config.telegram.transactionLogChatId) {
    enqueueNotification({
      dedupeKey: `txlog-tg-${params.transactionId}-${params.eventKey}`,
      transactionId: params.transactionId,
      platform: 'TELEGRAM',
      recipientId: config.telegram.transactionLogChatId,
      messageType: 'TRANSACTION_LOG',
      payload: { text },
    });
  }
}

export interface SuccessGroupLogParams {
  transactionId: string;
  platform: 'WHATSAPP' | 'TELEGRAM' | 'DASHBOARD';
  customerCode: string;
  customerDisplayId?: string | null;
  platformUserId?: string | null;
  platformUsername?: string | null;
  categoryName?: string | null;
  brand?: string | null;
  productSku: string;
  productName: string;
  destination: string;
  sn?: string | null;
  supplierPrice: number;
  margin: number;
  discount: number;
  paymentAmount: number;
  supplierReference?: string | null;
  gatewayReference?: string | null;
  completedAt?: string;
}

export function formatSuccessAdminLogMessage(params: SuccessGroupLogParams): string {
  const timestamp = formatGroupLogTimestamp(params.completedAt);
  const serviceLabel =
    params.categoryName && params.brand && params.categoryName.toLowerCase() !== params.brand.toLowerCase()
      ? `${params.categoryName} • ${params.brand}`
      : params.categoryName || params.brand || 'Produk PPOB';
  const buyerIdentityParts: string[] = [];
  if (params.customerDisplayId) {
    buyerIdentityParts.push(params.customerDisplayId);
  } else if (params.platformUserId) {
    buyerIdentityParts.push(params.platformUserId);
  } else if (params.customerCode) {
    buyerIdentityParts.push(params.customerCode);
  }
  if (params.platformUsername) {
    buyerIdentityParts.push(`@${params.platformUsername.replace(/^@+/, '')}`);
  }
  if (params.platformUserId && params.customerDisplayId && params.customerDisplayId !== params.platformUserId) {
    buyerIdentityParts.push(`ID:${params.platformUserId}`);
  }

  const snLines = params.sn ? formatSerialNumberLines(params.sn) : [];
  const hasInlineSimpleSn = snLines.length === 1 && snLines[0].length <= 60;
  const hasDetailSnBox = snLines.length >= 2 || (snLines.length === 1 && snLines[0].length > 60);

  const lines: string[] = [
    '✅ LOG TRANSAKSI SUKSES ADMIN',
    '╭───────────────────────',
    '│ DETAIL PESANAN',
    '├───────────────────────',
    `┣ Order ID  : ${params.transactionId}`,
    `┣ Platform  : ${params.platform}`,
    `┣ Pembeli   : ${buyerIdentityParts.join(' | ') || '-'}`,
    `┣ Layanan   : ${serviceLabel}`,
    `┣ Produk    : ${params.productName} (${params.productSku})`,
    `┣ Tujuan    : ${params.destination}`,
    ...(hasInlineSimpleSn
      ? [`┣ SN/Token  : ${snLines[0]}`]
      : !params.sn
        ? ['┣ SN/Token  : -']
        : []),
    `╰ Waktu     : ${timestamp}`,
  ];

  if (hasDetailSnBox) {
    lines.push('');
    lines.push('📋 KETERANGAN / SN PRODUK');
    lines.push('╭───────────────────────');
    for (const snLine of snLines) {
      if (snLine.startsWith('  ')) {
        lines.push(`│ ${snLine}`);
      } else {
        lines.push(`│ • ${snLine}`);
      }
    }
    lines.push('╰───────────────────────');
  }

  lines.push('');
  lines.push('💰 RINCIAN KEUANGAN & REF');
  lines.push('╭───────────────────────');
  lines.push(`┣ Modal     : Rp ${params.supplierPrice.toLocaleString('id-ID')}`);
  lines.push(`┣ Diskon    : Rp ${params.discount.toLocaleString('id-ID')}`);
  lines.push(`┣ Total     : Rp ${params.paymentAmount.toLocaleString('id-ID')}`);
  lines.push(`┣ Margin    : Rp ${params.margin.toLocaleString('id-ID')}`);
  lines.push(`┣ Ref Supp  : ${params.supplierReference || '-'}`);
  lines.push(`╰ Ref Pay   : ${params.gatewayReference || '-'}`);

  return lines.join('\n');
}

// 3. Log transaksi sukses admin (FULL TANPA SENSOR, khusus grup admin)
export function emitSuccessAdminLogToGroups(params: SuccessGroupLogParams): void {
  const text = formatSuccessAdminLogMessage(params);

  if (config.whatsapp.enabled && config.whatsapp.successLogGroup) {
    enqueueNotification({
      dedupeKey: `txok-wa-${params.transactionId}`,
      transactionId: params.transactionId,
      platform: 'WHATSAPP',
      recipientId: config.whatsapp.successLogGroup,
      messageType: 'SUCCESS_ADMIN_LOG',
      payload: { text },
      urgent: true,
    });
  }

  if (config.telegram.enabled && config.telegram.successLogChatId) {
    enqueueNotification({
      dedupeKey: `txok-tg-${params.transactionId}`,
      transactionId: params.transactionId,
      platform: 'TELEGRAM',
      recipientId: config.telegram.successLogChatId,
      messageType: 'SUCCESS_ADMIN_LOG',
      payload: { text },
      urgent: true,
    });
  }
}

export function formatFailedDigiflazzLogMessage(params: {
  transactionId: string;
  customerDisplayId: string;
  platform: string;
  productSku: string;
  productName: string;
  destination: string;
  paymentAmount: number;
  supplierReference?: string | null;
  supplierMessage?: string | null;
  refundStatusText: string;
  failedAt?: string;
}): string {
  const timestamp = formatGroupLogTimestamp(params.failedAt);
  const lines = [
    '❌ LOG TRANSAKSI DIGIFLAZZ GAGAL',
    '╭───────────────────────',
    '│ DETAIL KEGAGALAN',
    '├───────────────────────',
    `┣ Order ID  : ${params.transactionId}`,
    `┣ Pembeli   : ${params.customerDisplayId} (${params.platform})`,
    `┣ Produk    : ${params.productName} (${params.productSku})`,
    `┣ Tujuan    : ${params.destination}`,
    `┣ Nominal   : Rp ${params.paymentAmount.toLocaleString('id-ID')}`,
    `┣ Ref Supp  : ${params.supplierReference || '-'}`,
    `┣ Pesan     : ${params.supplierMessage || 'Gagal definitif'}`,
    `┣ Refund    : ${params.refundStatusText}`,
    `╰ Waktu     : ${timestamp}`,
  ];
  return lines.join('\n');
}

export function formatAdminTransactionSummaryReport(report: {
  page: number;
  totalPages: number;
  summary: {
    totalCount: number;
    successCount: number;
    pendingCount: number;
    failedCount: number;
    expiredCount: number;
    totalAmount: number;
  };
  items: Array<{
    transaction_id: string;
    product_name_snapshot: string;
    payment_amount: number;
    transaction_status: string;
  }>;
}): string {
  const lines: string[] = [
    `📊 RINGKASAN TRANSAKSI (Hal ${report.page}/${report.totalPages})`,
    '╭───────────────────────',
    '│ STATISTIK GLOBAL',
    '├───────────────────────',
    `┣ Total   : ${report.summary.totalCount} trx`,
    `┣ Sukses  : ${report.summary.successCount}  | Pending : ${report.summary.pendingCount}`,
    `┣ Gagal   : ${report.summary.failedCount}  | Expired : ${report.summary.expiredCount}`,
    `╰ Omzet   : Rp ${report.summary.totalAmount.toLocaleString('id-ID')}`,
    '',
    '🧾 DAFTAR TRANSAKSI',
    '╭───────────────────────',
  ];

  if (report.items.length === 0) {
    lines.push('│ Belum ada transaksi.');
  } else {
    for (const item of report.items) {
      const badge = resolveTransactionLogBadge(item.transaction_status);
      lines.push(`│ ${badge} ${item.transaction_id}`);
      lines.push(`│   ${item.product_name_snapshot} • Rp ${item.payment_amount.toLocaleString('id-ID')} (${item.transaction_status})`);
    }
  }
  lines.push('╰───────────────────────');

  return lines.join('\n');
}

export function formatAdminDailyTransactionReport(
  today: string,
  report: {
    summary: {
      totalCount: number;
      successCount: number;
      pendingCount: number;
      failedCount: number;
      expiredCount?: number;
      totalAmount: number;
    };
    items: Array<{
      transaction_id: string;
      product_name_snapshot?: string;
      payment_amount: number;
      transaction_status: string;
    }>;
  }
): string {
  const lines: string[] = [
    `📅 TRANSAKSI HARI INI (${today})`,
    '╭───────────────────────',
    '│ REKAP HARIAN',
    '├───────────────────────',
    `┣ Total   : ${report.summary.totalCount} trx`,
    `┣ Sukses  : ${report.summary.successCount} | Pending : ${report.summary.pendingCount}`,
    `┣ Gagal   : ${report.summary.failedCount} | Expired : ${report.summary.expiredCount ?? 0}`,
    `╰ Omzet   : Rp ${report.summary.totalAmount.toLocaleString('id-ID')}`,
    '',
    '🧾 TRANSAKSI TERBARU',
    '╭───────────────────────',
  ];

  if (report.items.length === 0) {
    lines.push('│ Belum ada transaksi hari ini.');
  } else {
    for (const item of report.items) {
      const badge = resolveTransactionLogBadge(item.transaction_status);
      lines.push(`│ ${badge} ${item.transaction_id}`);
      if (item.product_name_snapshot) {
        lines.push(`│   ${item.product_name_snapshot}`);
      }
      lines.push(`│   Rp ${item.payment_amount.toLocaleString('id-ID')} • ${item.transaction_status}`);
    }
  }
  lines.push('╰───────────────────────');

  return lines.join('\n');
}

export function formatAdminTransactionDetailReport(tx: {
  transaction_id: string;
  customer_display_id: string;
  product_name_snapshot: string;
  product_sku_snapshot: string;
  destination: string;
  payment_amount: number;
  transaction_status: string;
  payment_status: string;
  supplier_status: string;
  gateway_reference?: string | null;
  supplier_reference?: string | null;
  sn?: string | null;
}): string {
  const badge = resolveTransactionLogBadge(tx.transaction_status);
  const snLines = tx.sn ? formatSerialNumberLines(tx.sn) : [];
  const hasInlineSimpleSn = snLines.length === 1 && snLines[0].length <= 60;
  const hasDetailSnBox = snLines.length >= 2 || (snLines.length === 1 && snLines[0].length > 60);

  const lines: string[] = [
    `${badge} DETAIL TRANSAKSI ADMIN`,
    '╭───────────────────────',
    '│ INFORMASI ORDER',
    '├───────────────────────',
    `┣ Order ID   : ${tx.transaction_id}`,
    `┣ Pelanggan  : ${tx.customer_display_id}`,
    `┣ Produk     : ${tx.product_name_snapshot} (${tx.product_sku_snapshot})`,
    `┣ Tujuan     : ${tx.destination}`,
    `┣ Nominal    : Rp ${tx.payment_amount.toLocaleString('id-ID')}`,
    `┣ Status     : ${tx.transaction_status}`,
    `┣ Pembayaran : ${tx.payment_status} | Supplier: ${tx.supplier_status}`,
    ...(hasInlineSimpleSn ? [`┣ SN/Token   : ${snLines[0]}`] : []),
    `┣ Ref Pay    : ${tx.gateway_reference || '-'}`,
    `╰ Ref Supp   : ${tx.supplier_reference || '-'}`,
  ];

  if (hasDetailSnBox) {
    lines.push('');
    lines.push('📋 KETERANGAN / SN PRODUK');
    lines.push('╭───────────────────────');
    for (const snLine of snLines) {
      if (snLine.startsWith('  ')) {
        lines.push(`│ ${snLine}`);
      } else {
        lines.push(`│ • ${snLine}`);
      }
    }
    lines.push('╰───────────────────────');
  }

  return lines.join('\n');
}

export function formatAdminServiceStatusReport(params: {
  maintenanceMode: boolean;
  running: boolean;
  lastPaymentPollAt?: string | null;
  lastSupplierPollAt?: string | null;
  outboundIp?: string | null;
}): string {
  const payPoll = params.lastPaymentPollAt ? formatGroupLogTimestamp(params.lastPaymentPollAt) : '-';
  const supPoll = params.lastSupplierPollAt ? formatGroupLogTimestamp(params.lastSupplierPollAt) : '-';
  return [
    '🩺 STATUS LAYANAN PPOB',
    '╭───────────────────────',
    '│ KESEHATAN SISTEM',
    '├───────────────────────',
    `┣ Maintenance   : ${params.maintenanceMode ? '🟡 AKTIF' : '🟢 NONAKTIF'}`,
    `┣ Scheduler     : ${params.running ? '🟢 RUNNING' : '🔴 STOPPED'}`,
    `┣ Poll Bayar    : ${payPoll}`,
    ...(params.outboundIp ? [`┣ IP Keluar     : \`${params.outboundIp}\``] : []),
    `╰ Poll Supplier : ${supPoll}`,
  ].join('\n');
}

// 5. Log transaksi gagal Digiflazz (khusus grup failed admin + tombol Tembak Ulang & Penyesuaian Saldo di Telegram)
export function emitFailedDigiflazzLogToGroups(params: {
  eventKey: string;
  transactionId: string;
  customerDisplayId: string;
  platform: string;
  productSku: string;
  productName: string;
  destination: string;
  paymentAmount: number;
  supplierReference?: string | null;
  supplierMessage?: string | null;
  refundStatusText: string;
  failedAt?: string;
}): void {
  const text = formatFailedDigiflazzLogMessage(params);

  if (config.whatsapp.enabled && config.whatsapp.failedLogGroup) {
    enqueueNotification({
      dedupeKey: `txfail-wa-${params.transactionId}-${params.eventKey}`,
      transactionId: params.transactionId,
      platform: 'WHATSAPP',
      recipientId: config.whatsapp.failedLogGroup,
      messageType: 'FAILED_DIGIFLAZZ_LOG',
      payload: { text },
      urgent: true,
    });
  }

  if (config.telegram.enabled && config.telegram.failedLogChatId) {
    enqueueNotification({
      dedupeKey: `txfail-tg-${params.transactionId}-${params.eventKey}`,
      transactionId: params.transactionId,
      platform: 'TELEGRAM',
      recipientId: config.telegram.failedLogChatId,
      messageType: 'FAILED_DIGIFLAZZ_LOG',
      payload: {
        text,
        buttons: [
          [
            { text: '🔁 Tembak Ulang', callbackData: `GRP_RETRY_${params.transactionId}` },
            { text: '💳 Penyesuaian Saldo', callbackData: `GRP_ADJ_${params.transactionId}` },
          ],
        ],
      },
      urgent: true,
    });
  }
}

export function formatTestimonyMessage(params: SuccessGroupLogParams): string {
  const timestamp = formatGroupLogTimestamp(params.completedAt);
  const serviceLabel =
    params.categoryName && params.brand && params.categoryName.toLowerCase() !== params.brand.toLowerCase()
      ? `${params.categoryName} • ${params.brand}`
      : params.categoryName || params.brand || 'Layanan PPOB';
  const maskedDestination = maskDestination(params.destination);
  const maskedOrder = maskTransactionId(params.transactionId);
  const { buyerLabel, maskedId } = maskBuyerForTestimony({
    customerCode: params.customerCode,
    platformUsername: params.platformUsername,
    platformUserId: params.platformUserId,
  });
  const botHandle = getEffectiveBotDisplayHandle();

  const lines = [
    '✨ ORDER BERHASIL',
    '╭───────────────',
    '│ DETAIL TRANSAKSI',
    '├───────────────',
    `┣ Layanan : ${serviceLabel}`,
    `┣ Produk  : ${params.productName}`,
    `┣ Tujuan  : ${maskedDestination}`,
    `┣ Total   : Rp ${params.paymentAmount.toLocaleString('id-ID')}`,
    `┣ Pembeli : ${buyerLabel}`,
    `┣ ID      : ${maskedId}`,
    `┣ Order   : ${maskedOrder}`,
    `╰ Waktu   : ${timestamp}`,
    '',
    `🙏 Terima kasih sudah order di ${config.shopName}`,
    '',
    '💎 Keunggulan',
    '• Auto proses',
    '• Proses cepat',
    '• Harga bersahabat',
    '',
    `🤖 Bot: ${botHandle}`,
  ];

  return lines.join('\n');
}

// 4. Grup / channel testimoni member (DISENSOR, HANYA transaksi sukses)
export function emitTestimonyToGroups(params: SuccessGroupLogParams): void {
  const text = formatTestimonyMessage(params);

  if (config.whatsapp.enabled && config.whatsapp.testimonyGroup) {
    enqueueNotification({
      dedupeKey: `testi-wa-${params.transactionId}`,
      transactionId: params.transactionId,
      platform: 'WHATSAPP',
      recipientId: config.whatsapp.testimonyGroup,
      messageType: 'TESTIMONY_LOG',
      payload: { text },
      urgent: true,
    });
  }

  if (config.telegram.enabled && config.telegram.testimonyChatId) {
    enqueueNotification({
      dedupeKey: `testi-tg-${params.transactionId}`,
      transactionId: params.transactionId,
      platform: 'TELEGRAM',
      recipientId: config.telegram.testimonyChatId,
      messageType: 'TESTIMONY_LOG',
      payload: { text },
      urgent: true,
    });
  }
}


export function formatSerialNumberLines(sn: string): string[] {
  const raw = (sn || '').trim();
  if (!raw) return [];

  // Normalize multi-line SNs first
  if (/\r?\n/.test(raw)) {
    return raw
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(Boolean)
      .map((line) => line.replace(/^-\s*(?=[A-Za-z0-9#])/, '').replace(/\s*:\s*/, ': '));
  }

  // Parse Digiflazz inline "-Key : Value -Key2 : Value2" format
  // Matches "-" only when preceded by start/whitespace and immediately followed by a label ending in ":"
  const inlineParts = raw
    .split(/(?:^|\s+)-(?=[A-Za-z][A-Za-z0-9\s/().]{1,35}\s*:)/)
    .map((part) => part.trim())
    .filter(Boolean);

  if (inlineParts.length >= 2) {
    const formatted: string[] = [];
    for (const part of inlineParts) {
      const colonIdx = part.indexOf(':');
      if (colonIdx > 0) {
        const key = part.slice(0, colonIdx).trim();
        const val = part.slice(colonIdx + 1).trim();
        // If value contains numbered items (#1 ... #2 ...) or is very long starting with #1, indent cleanly
        if (/#\d+\s/.test(val) && (val.length > 36 || /#2\b/.test(val))) {
          formatted.push(`${key}:`);
          const subItems = val
            .split(/\s+(?=#\d+\b)/)
            .map((s) => s.trim())
            .filter(Boolean);
          for (const sub of subItems) {
            formatted.push(`  ${sub}`);
          }
        } else {
          formatted.push(`${key}: ${val}`);
        }
      } else {
        formatted.push(part);
      }
    }
    return formatted;
  }

  return [raw];
}

export function formatCustomerTransactionSuccessMessage(params: {
  transactionId: string;
  productName: string;
  destination: string;
  paymentAmount: number;
  sn?: string | null;
  completedAt?: string;
}): string {
  const timestamp = formatGroupLogTimestamp(params.completedAt);
  const snLines = params.sn ? formatSerialNumberLines(params.sn) : [];
  const hasInlineSimpleSn = snLines.length === 1 && snLines[0].length <= 60;
  const hasDetailSnBox = snLines.length >= 2 || (snLines.length === 1 && snLines[0].length > 60);

  const lines: string[] = [
    '✅ PESANAN BERHASIL DIPROSES',
    '╭───────────────────────',
    '│ DETAIL TRANSAKSI',
    '├───────────────────────',
    `┣ ID Order : ${params.transactionId}`,
    `┣ Produk   : ${params.productName}`,
    `┣ Tujuan   : ${params.destination}`,
    `┣ Total    : Rp ${params.paymentAmount.toLocaleString('id-ID')}`,
  ];

  if (hasInlineSimpleSn) {
    lines.push(`┣ SN/Token : ${snLines[0]}`);
  }

  lines.push(`╰ Waktu    : ${timestamp}`);

  if (hasDetailSnBox) {
    lines.push('');
    lines.push('📋 KETERANGAN / SN PRODUK');
    lines.push('╭───────────────────────');
    for (const snLine of snLines) {
      if (snLine.startsWith('  ')) {
        lines.push(`│ ${snLine}`);
      } else {
        lines.push(`│ • ${snLine}`);
      }
    }
    lines.push('╰───────────────────────');
  }

  lines.push('');
  lines.push(`🙏 Terima kasih telah bertransaksi di ${config.shopName}!`);

  return lines.join('\n');
}

export function notifyCustomerForTransaction(params: {
  transactionId: string;
  customerId: number;
  eventKey: string;
  messageType: string;
  text: string;
}): void {
  const db = getDb();
  const identities = db
    .prepare('SELECT platform, platform_user_id FROM customer_identities WHERE customer_id = ?')
    .all(params.customerId) as Array<{ platform: 'WHATSAPP' | 'TELEGRAM' | 'DASHBOARD'; platform_user_id: string }>;

  for (const id of identities) {
    if (id.platform === 'WHATSAPP' || id.platform === 'TELEGRAM') {
      enqueueNotification({
        dedupeKey: `cus-${id.platform}-${params.transactionId}-${params.eventKey}`,
        transactionId: params.transactionId,
        platform: id.platform,
        recipientId: id.platform_user_id,
        messageType: params.messageType,
        payload: { text: params.text },
        urgent: true,
      });
    }
  }
}

let activeNotificationDrain: Promise<{ sent: number; failed: number }> | null = null;
let rerunNotificationDrainRequested = false;

async function drainPendingNotificationsPass(): Promise<{ sent: number; failed: number; hasMoreDeliverable: boolean }> {
  const db = getDb();
  const now = new Date().toISOString();
  const maxAttempts = 5;

  const jobs = db
    .prepare(
      `SELECT * FROM notification_jobs
       WHERE status = 'PENDING' AND next_attempt_at <= ? AND attempts < ?
       ORDER BY
         CASE
           WHEN message_type IN (
             'TRANSACTION_SUCCESS',
             'PAYMENT_VERIFIED',
             'REFUND_PROCESSED',
             'INVOICE_EXPIRED',
             'BALANCE_TOPUP_CREDITED',
             'OWNER_BALANCE_APPROVAL_REQUEST',
             'OWNER_COUPON_APPROVAL_REQUEST',
             'FAILED_DIGIFLAZZ_LOG',
             'OUTBOUND_IP_ALERT'
           ) THEN 0
           ELSE 1
         END ASC,
         id ASC
       LIMIT 20`
    )
    .all(now, maxAttempts) as Array<{
    id: number;
    transaction_id: string | null;
    platform: 'WHATSAPP' | 'TELEGRAM';
    recipient_id: string;
    message_type: string;
    payload_json: string;
    attempts: number;
  }>;

  let sent = 0;
  let failed = 0;
  let deferredUnconnected = 0;

  for (const job of jobs) {
    // Re-check status inside loop to ensure atomic single delivery across processes/restarts
    const current = db
      .prepare('SELECT status FROM notification_jobs WHERE id = ?')
      .get(job.id) as { status: string } | undefined;
    if (!current || current.status !== 'PENDING') {
      continue;
    }

    const sender = senders[job.platform];
    if (!sender) {
      // Bot not connected yet; defer safely without burning all attempts rapidly
      const nextRetry = new Date(Date.now() + 30000).toISOString();
      db.prepare('UPDATE notification_jobs SET next_attempt_at = ? WHERE id = ?').run(nextRetry, job.id);
      deferredUnconnected++;
      continue;
    }

    try {
      const payload = JSON.parse(job.payload_json) as Record<string, unknown>;
      const ok = await sender({
        recipientId: job.recipient_id,
        messageType: job.message_type,
        payload,
      });

      if (ok) {
        db.prepare("UPDATE notification_jobs SET status = 'SENT', sent_at = ?, attempts = attempts + 1 WHERE id = ?").run(
          new Date().toISOString(),
          job.id
        );
        sent++;
      } else {
        throw new Error('Sender returned false');
      }
    } catch (err) {
      const errMsg = err instanceof Error ? err.message : 'Send failed';
      const retryAfterMatch = /retry[_ ]after[^\d]*(\d+)/i.exec(errMsg);
      const nextAttempt = job.attempts + 1;
      const isFinal = nextAttempt >= maxAttempts;
      const backoffMs = retryAfterMatch
        ? Math.min(300000, Math.max(2000, Number(retryAfterMatch[1]) * 1000 + 500))
        : Math.min(300000, 15000 * Math.pow(2, nextAttempt - 1));
      db.prepare(
        `UPDATE notification_jobs
         SET status = ?, attempts = ?, next_attempt_at = ?, last_error = ?
         WHERE id = ?`
      ).run(
        isFinal ? 'FAILED' : 'PENDING',
        nextAttempt,
        new Date(Date.now() + backoffMs).toISOString(),
        errMsg.slice(0, 200),
        job.id
      );
      failed++;
    }
  }

  const remainingDue =
    jobs.length === 20 &&
    deferredUnconnected < jobs.length &&
    Boolean(
      db
        .prepare(
          `SELECT 1 FROM notification_jobs
           WHERE status = 'PENDING' AND next_attempt_at <= ? AND attempts < ?
           LIMIT 1`
        )
        .get(new Date().toISOString(), maxAttempts)
    );

  return { sent, failed, hasMoreDeliverable: remainingDue };
}

export async function processPendingNotifications(): Promise<{ sent: number; failed: number }> {
  if (activeNotificationDrain) {
    rerunNotificationDrainRequested = true;
    return activeNotificationDrain;
  }

  activeNotificationDrain = (async () => {
    let totalSent = 0;
    let totalFailed = 0;
    let batches = 0;
    try {
      do {
        rerunNotificationDrainRequested = false;
        const pass = await drainPendingNotificationsPass();
        totalSent += pass.sent;
        totalFailed += pass.failed;
        batches++;
        if (pass.hasMoreDeliverable && batches < 10) {
          rerunNotificationDrainRequested = true;
        }
      } while (rerunNotificationDrainRequested && batches < 10);
      return { sent: totalSent, failed: totalFailed };
    } finally {
      activeNotificationDrain = null;
      rerunNotificationDrainRequested = false;
    }
  })();

  return activeNotificationDrain;
}

export async function flushPendingNotificationsForTransaction(
  transactionId: string
): Promise<{ sent: number; failed: number }> {
  const db = getDb();
  const now = new Date().toISOString();
  db.prepare(
    `UPDATE notification_jobs
     SET next_attempt_at = ?
     WHERE transaction_id = ? AND status = 'PENDING'`
  ).run(now, transactionId);
  return processPendingNotifications();
}

export function hasSentCustomerNotification(params: {
  transactionId: string;
  platform: 'WHATSAPP' | 'TELEGRAM';
  recipientId: string;
  messageTypes: string[];
}): boolean {
  if (params.messageTypes.length === 0) return false;
  const db = getDb();
  const placeholders = params.messageTypes.map(() => '?').join(', ');
  const row = db
    .prepare(
      `SELECT 1 as found
       FROM notification_jobs
       WHERE transaction_id = ?
         AND platform = ?
         AND recipient_id = ?
         AND status = 'SENT'
         AND message_type IN (${placeholders})
       LIMIT 1`
    )
    .get(params.transactionId, params.platform, params.recipientId, ...params.messageTypes) as
    | { found: number }
    | undefined;
  return Boolean(row?.found);
}

export function getNotificationQueueStats() {
  const db = getDb();
  return db
    .prepare(
      `SELECT
        SUM(CASE WHEN status = 'PENDING' THEN 1 ELSE 0 END) as pending,
        SUM(CASE WHEN status = 'SENT' THEN 1 ELSE 0 END) as sent,
        SUM(CASE WHEN status = 'FAILED' THEN 1 ELSE 0 END) as failed
       FROM notification_jobs`
    )
    .get() as { pending: number | null; sent: number | null; failed: number | null };
}
