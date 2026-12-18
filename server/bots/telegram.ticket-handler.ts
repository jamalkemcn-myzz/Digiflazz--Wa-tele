import { config } from '../config/env';
import { resolveOrCreateCustomer } from '../services/customer.service';
import {
  SUPPORT_TICKET_CATEGORIES,
  SUPPORT_TICKET_RETENTION_DAYS,
  appendSupportTicketMessage,
  attachForumTopicToTicket,
  closeSupportTicket,
  createSupportTicket,
  getSupportForumChatId,
  getSupportForumConfig,
  getSupportTicketByForumThread,
  getSupportTicketById,
  listCustomerSupportTickets,
  listSupportTicketMessages,
  recordTicketDmMessageId,
  resolveSupportCategoryMeta,
  setSupportForumChatId,
  type SupportTicketRow,
} from '../services/support-ticket.service';
import { checkAdminPermission, type ResolvedAdmin } from '../services/admin.service';
import { clearBotSession, getBotSession, setBotSession } from './bot-session';
import { formatBotTimestamp, resolveDisplayName } from './bot-messages';

export interface TicketInlineButton {
  text: string;
  callbackData?: string;
  url?: string;
}

export interface TicketTransport {
  reply(text: string, buttons?: TicketInlineButton[][]): Promise<number | void>;
  answerCbQuery?(text?: string, showAlert?: boolean): Promise<void>;
  sendToChat?(
    chatId: string | number,
    text: string,
    opts?: { messageThreadId?: number; buttons?: TicketInlineButton[][] }
  ): Promise<number | null>;
  sendPhoto?(
    chatId: string | number,
    photo: string,
    opts?: { caption?: string; messageThreadId?: number; buttons?: TicketInlineButton[][] }
  ): Promise<number | null>;
  createForumTopic?(
    chatId: string | number,
    name: string
  ): Promise<{ messageThreadId: number } | null>;
  closeForumTopic?(
    chatId: string | number,
    messageThreadId: number
  ): Promise<boolean>;
}

function buildTicketTopicTitle(ticket: SupportTicketRow, customerName: string): string {
  const safeName = customerName.replace(/[\r\n]+/g, ' ').trim() || ticket.telegram_user_id;
  const raw = `[${ticket.ticket_id}] ${ticket.category} — ${safeName}`;
  return raw.length > 120 ? `${raw.slice(0, 117).trimEnd()}...` : raw;
}

function formatTicketStatusLabel(status: 'OPEN' | 'CLOSED'): string {
  return status === 'OPEN' ? '🔹 Terbuka' : '🔒 Ditutup';
}

export async function sendTelegramTicketHub(
  transport: TicketTransport,
  params: { userId: string; dryRun?: boolean }
): Promise<void> {
  clearBotSession('TELEGRAM', params.userId, params.dryRun);
  const summary = listCustomerSupportTickets(params.userId, 1, 1);
  const openBadge = summary.openCount > 0 ? ` (${summary.openCount} aktif)` : '';

  await transport.reply(
    `💬 *Pusat Tiket Bantuan — ${config.shopName}*\n\n` +
      `Butuh bantuan terkait transaksi, pembayaran, saldo, atau layanan kami?\n` +
      `Buat tiket baru untuk terhubung langsung dengan tim dukungan melalui chat ini (mendukung pesan teks dan foto).\n\n` +
      `• Tiket Aktif: *${summary.openCount}* · Total Tersimpan: *${summary.pagination.total}*\n` +
      `• Retensi Otomatis: Tiket terhapus permanen setelah *${SUPPORT_TICKET_RETENTION_DAYS} hari* tanpa aktivitas atau setelah ditutup.`,
    [
      [
        { text: '💬 Buat Tiket Baru', callbackData: 'TICKET_CREATE' },
        { text: `🗂️ Tiket Saya${openBadge}`, callbackData: 'TICKET_LIST_1' },
      ],
      [{ text: '🏛️ Menu Utama', callbackData: 'MAIN_MENU' }],
    ]
  );
}

export async function sendTelegramTicketCategories(
  transport: TicketTransport,
  params: { userId: string; dryRun?: boolean }
): Promise<void> {
  clearBotSession('TELEGRAM', params.userId, params.dryRun);
  if (params.dryRun) {
    await transport.reply(
      `💬 *Buat Tiket Bantuan (Mode Demo)*\n\n` +
        `Pada mode aktif, Anda dapat memilih salah satu kategori di bawah lalu mengirim pesan teks atau foto yang akan diteruskan ke grup Forum Topics admin.`,
      [[{ text: '🏛️ Menu Utama', callbackData: 'MAIN_MENU' }]]
    );
    return;
  }

  const rows: TicketInlineButton[][] = [];
  for (let i = 0; i < SUPPORT_TICKET_CATEGORIES.length; i += 2) {
    rows.push(
      SUPPORT_TICKET_CATEGORIES.slice(i, i + 2).map((cat) => ({
        text: `${cat.emoji} ${cat.label}`,
        callbackData: `TICKET_CAT_${cat.code}`,
      }))
    );
  }
  rows.push([
    { text: '🗂️ Tiket Saya', callbackData: 'TICKET_LIST_1' },
    { text: '🏛️ Menu Utama', callbackData: 'MAIN_MENU' },
  ]);

  await transport.reply(
    `💬 *Buat Tiket Bantuan Baru*\n\n` +
      `Silakan pilih kategori kendala atau pertanyaan Anda di bawah ini:`,
    rows
  );
}

export async function promptTelegramTicketMessage(
  transport: TicketTransport,
  params: { userId: string; categoryCode: string; dryRun?: boolean }
): Promise<void> {
  if (params.dryRun) {
    await transport.reply(
      '[Mode Demo] Pembuatan tiket bantuan nyata dinonaktifkan pada pratinjau demo.',
      [[{ text: '🏛️ Menu Utama', callbackData: 'MAIN_MENU' }]]
    );
    return;
  }

  const meta = resolveSupportCategoryMeta(params.categoryCode);
  if (!meta) {
    await sendTelegramTicketCategories(transport, params);
    return;
  }

  const forumChatId = getSupportForumChatId();
  if (!forumChatId) {
    await transport.reply(
      `⚙️ *Layanan Tiket Belum Siap*\n\n` +
        `Maaf Kak, grup dukungan untuk tiket bantuan belum dikonfigurasi oleh pengelola toko.\n` +
        `Silakan coba beberapa saat lagi atau hubungi kontak resmi toko.`,
      [
        [{ text: '👤 Kontak Toko', callbackData: 'CONTACT_ADMIN' }],
        [{ text: '🏛️ Menu Utama', callbackData: 'MAIN_MENU' }],
      ]
    );
    return;
  }

  setBotSession(
    'TELEGRAM',
    params.userId,
    {
      mode: 'AWAITING_TICKET_MESSAGE',
      categoryCode: meta.code,
      categoryLabel: meta.label,
      updatedAt: Date.now(),
    },
    params.dryRun
  );

  await transport.reply(
    `${meta.emoji} *Tiket Bantuan — ${meta.label}*\n\n` +
      `Silakan kirimkan pesan keluhan atau pertanyaan Anda sekarang.\n` +
      `Anda dapat mengirim *teks* maupun *foto* (dengan atau tanpa keterangan).\n\n` +
      `🔹 Sertakan ID Transaksi (jika ada) agar penanganan lebih cepat.`,
    [[{ text: '✖️ Batal', callbackData: 'TICKET_NEW' }]]
  );
}

export async function handleTelegramTicketCustomerMessage(
  transport: TicketTransport,
  params: {
    userId: string;
    username?: string | null;
    displayName?: string | null;
    text?: string | null;
    mediaFileId?: string | null;
    messageId?: number | null;
    dryRun?: boolean;
  }
): Promise<boolean> {
  const session = getBotSession('TELEGRAM', params.userId, params.dryRun);
  if (
    !session ||
    (session.mode !== 'AWAITING_TICKET_MESSAGE' && session.mode !== 'ACTIVE_TICKET_CHAT')
  ) {
    return false;
  }

  if (params.dryRun) {
    clearBotSession('TELEGRAM', params.userId, params.dryRun);
    await transport.reply(
      '[Mode Demo] Simulasi tiket bantuan tidak diteruskan ke grup dukungan.',
      [[{ text: '🏛️ Menu Utama', callbackData: 'MAIN_MENU' }]]
    );
    return true;
  }

  const cleanText = (params.text || '').trim() || null;
  const mediaFileId = (params.mediaFileId || '').trim() || null;
  if (!cleanText && !mediaFileId) {
    await transport.reply(
      'Silakan kirim pesan teks atau foto untuk tiket bantuan Anda ya Kak.',
      [[{ text: '✖️ Batal', callbackData: 'TICKET_NEW' }]]
    );
    return true;
  }

  const resolved = resolveOrCreateCustomer({
    platform: 'TELEGRAM',
    platformUserId: params.userId,
    platformUsername: params.username ?? params.displayName ?? null,
  });
  const customerName = resolveDisplayName(params.displayName, params.username, params.userId);

  if (session.mode === 'AWAITING_TICKET_MESSAGE') {
    const forumChatId = getSupportForumChatId();
    if (!forumChatId) {
      clearBotSession('TELEGRAM', params.userId, params.dryRun);
      await transport.reply(
        `⚙️ Maaf Kak, grup dukungan tiket belum dikonfigurasi.`,
        [
          [{ text: '👤 Kontak Toko', callbackData: 'CONTACT_ADMIN' }],
          [{ text: '🏛️ Menu Utama', callbackData: 'MAIN_MENU' }],
        ]
      );
      return true;
    }

    const { ticket } = createSupportTicket({
      customerId: resolved.customer.id,
      telegramUserId: params.userId,
      customerDisplayName: customerName,
      category: session.categoryLabel,
      initialText: cleanText,
      mediaFileId,
      telegramMessageId: params.messageId ?? null,
    });

    const topicTitle = buildTicketTopicTitle(ticket, customerName);
    const topicResult = transport.createForumTopic
      ? await transport.createForumTopic(forumChatId, topicTitle).catch(() => null)
      : null;

    if (!topicResult || !Number.isFinite(topicResult.messageThreadId)) {
      closeSupportTicket({ ticketId: ticket.ticket_id, closedBy: 'SYSTEM:TOPIC_FAILED' });
      clearBotSession('TELEGRAM', params.userId, params.dryRun);
      await transport.reply(
        `⚙️ Maaf Kak, bot gagal membuat topik forum dukungan (pastikan grup tujuan mengaktifkan fitur *Topics* dan bot memiliki izin *Manage Topics*).`,
        [
          [{ text: '👤 Kontak Toko', callbackData: 'CONTACT_ADMIN' }],
          [{ text: '🏛️ Menu Utama', callbackData: 'MAIN_MENU' }],
        ]
      );
      return true;
    }

    attachForumTopicToTicket(ticket.ticket_id, {
      forumChatId,
      forumThreadId: topicResult.messageThreadId,
    });

    const userHandle = params.username
      ? params.username.startsWith('@')
        ? params.username
        : `@${params.username}`
      : '-';

    const adminCardText =
      `💬 *TIKET BANTUAN BARU*\n\n` +
      `• ID Tiket: ${ticket.ticket_id}\n` +
      `• Kategori: *${ticket.category}*\n` +
      `• Status: 🔹 Terbuka\n` +
      `• Pelanggan: ${customerName} (${userHandle})\n` +
      `• ID User: ${params.userId}\n` +
      `• Waktu: ${formatBotTimestamp(ticket.created_at, config.timezone)}\n\n` +
      (cleanText
        ? `🗒️ *Pesan Pelanggan:*\n${cleanText}`
        : `🖼️ *Pelanggan mengirim lampiran foto di bawah ini.*`) +
      `\n\n_Balas langsung di topik ini untuk mengirim jawaban ke chat pribadi pelanggan._`;

    const closeButtons: TicketInlineButton[][] = [
      [{ text: '🔒 Tutup Tiket Permanen', callbackData: `ADMIN_TKT_CLOSE_${ticket.ticket_id}` }],
    ];

    if (transport.sendToChat) {
      await transport
        .sendToChat(forumChatId, adminCardText, {
          messageThreadId: topicResult.messageThreadId,
          buttons: closeButtons,
        })
        .catch(() => null);
    }

    if (mediaFileId && transport.sendPhoto) {
      await transport
        .sendPhoto(forumChatId, mediaFileId, {
          caption: `📎 Lampiran Foto • ${ticket.ticket_id}${cleanText ? `\n${cleanText}` : ''}`,
          messageThreadId: topicResult.messageThreadId,
        })
        .catch(() => null);
    }

    setBotSession(
      'TELEGRAM',
      params.userId,
      {
        mode: 'ACTIVE_TICKET_CHAT',
        ticketId: ticket.ticket_id,
        updatedAt: Date.now(),
      },
      params.dryRun
    );

    const confirmMsgId = await transport.reply(
      `💠 *Tiket Bantuan Berhasil Dibuat*\n\n` +
        `• ID Tiket: ${ticket.ticket_id}\n` +
        `• Kategori: *${ticket.category}*\n` +
        `• Status: 🔹 Terbuka\n\n` +
        `Pesan Anda sudah diteruskan. Balasan dukungan akan langsung masuk ke chat ini.\n` +
        `Anda masih dapat mengirim teks atau foto lanjutan di sini, atau pilih *Menu Utama* jika selesai.`,
      [
        [
          { text: '🗒️ Detail Tiket', callbackData: `TICKET_VIEW_${ticket.ticket_id}` },
          { text: '🗂️ Tiket Saya', callbackData: 'TICKET_LIST_1' },
        ],
        [{ text: '🏛️ Menu Utama', callbackData: 'MAIN_MENU' }],
      ]
    );
    if (typeof confirmMsgId === 'number') {
      recordTicketDmMessageId(ticket.ticket_id, confirmMsgId);
    }
    return true;
  }

  // ACTIVE_TICKET_CHAT follow-up message
  const ticket = getSupportTicketById(session.ticketId);
  if (!ticket || ticket.telegram_user_id !== params.userId) {
    clearBotSession('TELEGRAM', params.userId, params.dryRun);
    await transport.reply(
      'Tiket bantuan tidak ditemukan atau telah melewati masa retensi 7 hari.',
      [[{ text: '🗂️ Tiket Saya', callbackData: 'TICKET_LIST_1' }, { text: '🏛️ Menu Utama', callbackData: 'MAIN_MENU' }]]
    );
    return true;
  }

  if (ticket.status === 'CLOSED') {
    clearBotSession('TELEGRAM', params.userId, params.dryRun);
    await transport.reply(
      `🔒 *Tiket Sudah Ditutup*\n\n` +
        `• ID Tiket: ${ticket.ticket_id}\n` +
        `Tiket ini telah ditutup secara permanen dan tidak dapat menerima pesan baru.\n` +
        `Silakan buat tiket baru jika masih membutuhkan bantuan.`,
      [
        [
          { text: '💬 Buat Tiket Baru', callbackData: 'TICKET_CREATE' },
          { text: '🗂️ Tiket Saya', callbackData: 'TICKET_LIST_1' },
        ],
        [{ text: '🏛️ Menu Utama', callbackData: 'MAIN_MENU' }],
      ]
    );
    return true;
  }

  const appended = appendSupportTicketMessage({
    ticketId: ticket.ticket_id,
    senderRole: 'CUSTOMER',
    senderId: params.userId,
    senderName: customerName,
    messageText: cleanText,
    mediaFileId,
    telegramMessageId: params.messageId ?? null,
  });

  if (!appended.ok) {
    clearBotSession('TELEGRAM', params.userId, params.dryRun);
    await transport.reply(appended.errorMessage, [
      [{ text: '💬 Buat Tiket Baru', callbackData: 'TICKET_CREATE' }, { text: '🏛️ Menu Utama', callbackData: 'MAIN_MENU' }],
    ]);
    return true;
  }

  if (ticket.forum_chat_id && ticket.forum_thread_id) {
    if (mediaFileId && transport.sendPhoto) {
      await transport
        .sendPhoto(ticket.forum_chat_id, mediaFileId, {
          caption: `👤 *${customerName}* (${ticket.ticket_id})${cleanText ? `\n${cleanText}` : ''}`,
          messageThreadId: ticket.forum_thread_id,
        })
        .catch(() => null);
    } else if (cleanText && transport.sendToChat) {
      await transport
        .sendToChat(
          ticket.forum_chat_id,
          `👤 *Balasan Pelanggan — ${customerName}*\n${cleanText}`,
          { messageThreadId: ticket.forum_thread_id }
        )
        .catch(() => null);
    }
  }

  // Refresh session timestamp for continued conversation
  setBotSession(
    'TELEGRAM',
    params.userId,
    { mode: 'ACTIVE_TICKET_CHAT', ticketId: ticket.ticket_id, updatedAt: Date.now() },
    params.dryRun
  );

  const sentAckId = await transport.reply(
    `📨 Pesan Anda diteruskan ke tiket ${ticket.ticket_id}.\n` +
      `Silakan lanjutkan mengirim teks/foto bila perlu, atau tap *Menu Utama* untuk keluar dari sesi tiket.`,
    [
      [
        { text: '🗒️ Detail Tiket', callbackData: `TICKET_VIEW_${ticket.ticket_id}` },
        { text: '🏛️ Menu Utama', callbackData: 'MAIN_MENU' },
      ],
    ]
  );
  if (typeof sentAckId === 'number') {
    recordTicketDmMessageId(ticket.ticket_id, sentAckId);
  }
  return true;
}

export async function sendTelegramCustomerTicketList(
  transport: TicketTransport,
  params: { userId: string; page?: number; dryRun?: boolean }
): Promise<void> {
  clearBotSession('TELEGRAM', params.userId, params.dryRun);
  const res = listCustomerSupportTickets(params.userId, params.page ?? 1, 5);

  if (res.items.length === 0) {
    await transport.reply(
      `🗂️ *Tiket Saya*\n\n` +
        `Belum ada tiket bantuan aktif atau tersimpan saat ini.\n` +
        `Jika ada kendala atau pertanyaan, silakan buat tiket baru di bawah ini.`,
      [
        [{ text: '💬 Buat Tiket Baru', callbackData: 'TICKET_CREATE' }],
        [{ text: '🏛️ Menu Utama', callbackData: 'MAIN_MENU' }],
      ]
    );
    return;
  }

  const startNum = (res.pagination.page - 1) * res.pagination.limit;
  const blocks = res.items.map((t, idx) => {
    const statusLabel = formatTicketStatusLabel(t.status);
    const timeStr = formatBotTimestamp(t.created_at, config.timezone);
    return (
      `*${startNum + idx + 1}.* ${statusLabel} • ${t.ticket_id}\n` +
      `   • Kategori: ${t.category}\n` +
      `   • Ringkasan: ${t.subject}\n` +
      `   • Dibuat: ${timeStr}`
    );
  });

  const buttons: TicketInlineButton[][] = res.items.map((t) => [
    {
      text: `${t.status === 'OPEN' ? '🔹' : '🔒'} ${t.ticket_id} · ${t.category}`,
      callbackData: `TICKET_VIEW_${t.ticket_id}`,
    },
  ]);

  if (res.pagination.totalPages > 1) {
    const navRow: TicketInlineButton[] = [];
    if (res.pagination.page > 1) {
      navRow.push({ text: '◀️ Prev', callbackData: `TICKET_LIST_${res.pagination.page - 1}` });
    }
    navRow.push({
      text: `🗒️ ${res.pagination.page}/${res.pagination.totalPages}`,
      callbackData: `TICKET_LIST_${res.pagination.page}`,
    });
    if (res.pagination.page < res.pagination.totalPages) {
      navRow.push({ text: 'Next ▶️', callbackData: `TICKET_LIST_${res.pagination.page + 1}` });
    }
    buttons.push(navRow);
  }

  buttons.push([
    { text: '💬 Buat Tiket Baru', callbackData: 'TICKET_CREATE' },
    { text: '🏛️ Menu Utama', callbackData: 'MAIN_MENU' },
  ]);

  await transport.reply(
    `🗂️ *Tiket Saya*\n\n` +
      `• Tiket Terbuka: *${res.openCount}* • Halaman *${res.pagination.page}/${res.pagination.totalPages}* (${res.pagination.total} tiket)\n\n` +
      `${blocks.join('\n\n')}\n\n` +
      `🔹 Tap salah satu tiket di bawah untuk melihat percakapan atau membalas.`,
    buttons
  );
}

export async function sendTelegramTicketDetail(
  transport: TicketTransport,
  params: { userId: string; ticketId: string; dryRun?: boolean }
): Promise<void> {
  const ticket = getSupportTicketById(params.ticketId);
  if (!ticket || ticket.telegram_user_id !== params.userId) {
    await transport.reply('Maaf Kak, tiket tersebut tidak ditemukan atau sudah terhapus otomatis.', [
      [
        { text: '🗂️ Tiket Saya', callbackData: 'TICKET_LIST_1' },
        { text: '🏛️ Menu Utama', callbackData: 'MAIN_MENU' },
      ],
    ]);
    return;
  }

  const messages = listSupportTicketMessages(ticket.ticket_id, 8);
  const msgLines = messages.map((m) => {
    const sender =
      m.sender_role === 'CUSTOMER'
        ? '👤 Anda'
        : m.sender_role === 'ADMIN'
          ? '🛡️ Dukungan'
          : '⚙️ Sistem';
    const mediaTag = m.message_type === 'PHOTO' ? '[Foto] ' : '';
    const content = m.message_text || (m.message_type === 'PHOTO' ? 'Lampiran foto' : '-');
    return `${sender}: ${mediaTag}${content}`;
  });

  const statusText =
    ticket.status === 'OPEN' ? '🔹 Terbuka' : '🔒 Ditutup Permanen';
  const closedInfo =
    ticket.status === 'CLOSED' && ticket.closed_at
      ? `\n• Ditutup Pada: ${formatBotTimestamp(ticket.closed_at, config.timezone)}`
      : '';

  const buttons: TicketInlineButton[][] = [];
  if (ticket.status === 'OPEN') {
    buttons.push([{ text: '💬 Balas Tiket Ini', callbackData: `TICKET_REPLY_${ticket.ticket_id}` }]);
  } else {
    buttons.push([{ text: '💬 Buat Tiket Baru', callbackData: 'TICKET_CREATE' }]);
  }
  buttons.push([
    { text: '🗂️ Tiket Saya', callbackData: 'TICKET_LIST_1' },
    { text: '🏛️ Menu Utama', callbackData: 'MAIN_MENU' },
  ]);

  await transport.reply(
    `🗒️ *Detail Tiket Bantuan*\n\n` +
      `• ID Tiket: ${ticket.ticket_id}\n` +
      `• Kategori: *${ticket.category}*\n` +
      `• Status: ${statusText}\n` +
      `• Dibuat: ${formatBotTimestamp(ticket.created_at, config.timezone)}` +
      closedInfo +
      `\n\n💬 *Riwayat Pesan Terakhir*\n` +
      (msgLines.length > 0 ? msgLines.join('\n') : '_Belum ada pesan._') +
      (ticket.status === 'CLOSED'
        ? `\n\n🔒 _Tiket ini sudah ditutup secara permanen dan akan terhapus otomatis dalam ${SUPPORT_TICKET_RETENTION_DAYS} hari._`
        : `\n\n🔹 _Tiket tanpa aktivitas selama ${SUPPORT_TICKET_RETENTION_DAYS} hari akan terhapus permanen otomatis._`),
    buttons
  );
}

export async function startTelegramTicketReply(
  transport: TicketTransport,
  params: { userId: string; ticketId: string; dryRun?: boolean }
): Promise<void> {
  if (params.dryRun) {
    await transport.reply(
      '[Mode Demo] Mode balas tiket dinonaktifkan pada pratinjau demo.',
      [[{ text: '🏛️ Menu Utama', callbackData: 'MAIN_MENU' }]]
    );
    return;
  }

  const ticket = getSupportTicketById(params.ticketId);
  if (!ticket || ticket.telegram_user_id !== params.userId) {
    await transport.reply('Tiket tidak ditemukan.', [
      [{ text: '🗂️ Tiket Saya', callbackData: 'TICKET_LIST_1' }, { text: '🏛️ Menu Utama', callbackData: 'MAIN_MENU' }],
    ]);
    return;
  }

  if (ticket.status === 'CLOSED') {
    clearBotSession('TELEGRAM', params.userId, params.dryRun);
    await transport.reply(
      `🔒 Tiket ${ticket.ticket_id} sudah ditutup secara permanen dan tidak dapat dibuka kembali.`,
      [
        [{ text: '💬 Buat Tiket Baru', callbackData: 'TICKET_CREATE' }],
        [{ text: '🗂️ Tiket Saya', callbackData: 'TICKET_LIST_1' }, { text: '🏛️ Menu Utama', callbackData: 'MAIN_MENU' }],
      ]
    );
    return;
  }

  setBotSession(
    'TELEGRAM',
    params.userId,
    { mode: 'ACTIVE_TICKET_CHAT', ticketId: ticket.ticket_id, updatedAt: Date.now() },
    params.dryRun
  );

  await transport.reply(
    `💬 *Mode Balas Tiket Aktif*\n\n` +
      `• ID Tiket: ${ticket.ticket_id}\n` +
      `• Kategori: *${ticket.category}*\n\n` +
      `Silakan ketik balasan atau kirim *foto* Anda sekarang untuk diteruskan ke tim dukungan.`,
    [[{ text: '◀️ Kembali ke Tiket', callbackData: `TICKET_VIEW_${ticket.ticket_id}` }]]
  );
}

async function performPermanentTicketClose(
  transport: TicketTransport,
  params: { ticket: SupportTicketRow; actorId: string; actorLabel: string }
): Promise<{ ok: boolean; alreadyClosed: boolean; errorMessage?: string }> {
  const closed = closeSupportTicket({
    ticketId: params.ticket.ticket_id,
    closedBy: params.actorId,
  });

  if (!closed.ok) {
    return {
      ok: false,
      alreadyClosed: closed.alreadyClosed,
      errorMessage: closed.errorMessage,
    };
  }

  const updated = closed.ticket;

  // Close the Telegram Forum Topic if attached
  if (updated.forum_chat_id && updated.forum_thread_id && transport.closeForumTopic) {
    await transport
      .closeForumTopic(updated.forum_chat_id, updated.forum_thread_id)
      .catch(() => false);
  }

  // Clear active customer chat session if it was locked to this closed ticket
  const custSession = getBotSession('TELEGRAM', updated.telegram_user_id, false);
  if (custSession?.mode === 'ACTIVE_TICKET_CHAT' && custSession.ticketId === updated.ticket_id) {
    clearBotSession('TELEGRAM', updated.telegram_user_id, false);
  }

  // Admin topic log may show actor, but customer notice NEVER reveals who closed the ticket
  const topicNotice =
    `🔒 *Tiket Ditutup Permanen*\n\n` +
    `• ID Tiket: ${updated.ticket_id}\n` +
    `• Ditutup Oleh: ${params.actorLabel}\n` +
    `• Status: 🔒 Ditutup (Otomatis dihapus permanen dalam ${SUPPORT_TICKET_RETENTION_DAYS} hari)`;

  if (updated.forum_chat_id && updated.forum_thread_id && transport.sendToChat) {
    await transport
      .sendToChat(updated.forum_chat_id, topicNotice, {
        messageThreadId: updated.forum_thread_id,
      })
      .catch(() => null);
  }

  if (transport.sendToChat) {
    const sentNoticeId = await transport
      .sendToChat(
        updated.telegram_user_id,
        `🔒 *Tiket Bantuan Ditutup*\n\n` +
          `• ID Tiket: ${updated.ticket_id}\n` +
          `• Kategori: *${updated.category}*\n\n` +
          `Tiket bantuan ini telah ditutup secara permanen dan tidak dapat dibuka kembali.\n` +
          `Apabila Kakak masih membutuhkan bantuan baru, silakan buat tiket baru melalui menu di bawah.`,
        {
          buttons: [
            [
              { text: '💬 Buat Tiket Baru', callbackData: 'TICKET_CREATE' },
              { text: '🏛️ Menu Utama', callbackData: 'MAIN_MENU' },
            ],
          ],
        }
      )
      .catch(() => null);
    if (sentNoticeId) {
      recordTicketDmMessageId(updated.ticket_id, sentNoticeId);
    }
  }

  return { ok: true, alreadyClosed: false };
}

export async function handleTelegramAdminCloseTicket(
  transport: TicketTransport,
  params: {
    ticketId: string;
    adminUserId: string;
    adminLabel: string;
    isAuthorized: boolean;
    dryRun?: boolean;
  }
): Promise<void> {
  if (!params.isAuthorized) {
    const msg = 'Akses ditolak: hanya admin yang dapat menutup tiket bantuan.';
    if (transport.answerCbQuery) await transport.answerCbQuery(msg, true);
    else await transport.reply(`✖️ ${msg}`);
    return;
  }

  if (params.dryRun) {
    if (transport.answerCbQuery) await transport.answerCbQuery('[Mode Demo] Tiket tidak diubah.', false);
    return;
  }

  const ticket = getSupportTicketById(params.ticketId);
  if (!ticket) {
    const msg = 'Tiket tidak ditemukan.';
    if (transport.answerCbQuery) await transport.answerCbQuery(msg, true);
    else await transport.reply(`✖️ ${msg}`);
    return;
  }

  if (ticket.status === 'CLOSED') {
    const msg = `Tiket ${ticket.ticket_id} sudah ditutup permanen dan tidak bisa dibuka kembali.`;
    if (transport.answerCbQuery) await transport.answerCbQuery(msg, true);
    return;
  }

  const res = await performPermanentTicketClose(transport, {
    ticket,
    actorId: `TG:${params.adminUserId}`,
    actorLabel: params.adminLabel,
  });

  if (!res.ok) {
    const errMsg = res.errorMessage || 'Gagal menutup tiket.';
    if (transport.answerCbQuery) await transport.answerCbQuery(errMsg, true);
    return;
  }

  if (transport.answerCbQuery) {
    await transport.answerCbQuery(`🔒 Tiket ${ticket.ticket_id} ditutup permanen.`, false);
  }
}

export async function handleTelegramSupportTopicMessage(
  transport: TicketTransport,
  params: {
    chatId: string;
    chatType?: string | null;
    messageThreadId?: number | null;
    userId: string;
    username?: string | null;
    displayName?: string | null;
    text?: string | null;
    mediaFileId?: string | null;
    messageId?: number | null;
    isBot?: boolean;
    isAuthorizedAdmin: boolean;
    dryRun?: boolean;
  }
): Promise<boolean> {
  const forumChatId = getSupportForumChatId();
  if (
    !forumChatId ||
    params.chatType === 'private' ||
    params.chatId !== forumChatId ||
    !params.messageThreadId
  ) {
    return false;
  }

  if (params.isBot) {
    return true;
  }

  const ticket = getSupportTicketByForumThread(params.chatId, params.messageThreadId);
  if (!ticket) {
    // Message inside General topic or an unrelated thread in the forum group
    return false;
  }

  if (!params.isAuthorizedAdmin) {
    return true;
  }

  const cleanText = (params.text || '').trim();
  const cmdHead = cleanText.split(/\s+/)[0]?.toLowerCase().replace(/^\//, '').split('@')[0] || '';
  const actorLabel = resolveDisplayName(params.displayName, params.username, `Admin ${params.userId}`);

  if (cleanText.startsWith('/') && (cmdHead === 'tutup' || cmdHead === 'close')) {
    if (ticket.status === 'CLOSED') {
      await transport.reply(
        `🔒 Tiket ${ticket.ticket_id} sudah ditutup secara permanen dan tidak dapat dibuka kembali.`
      );
      return true;
    }
    const closed = await performPermanentTicketClose(transport, {
      ticket,
      actorId: `TG:${params.userId}`,
      actorLabel,
    });
    if (!closed.ok) {
      await transport.reply(`⚙️ ${closed.errorMessage || 'Gagal menutup tiket.'}`);
    }
    return true;
  }

  if (cleanText.startsWith('/') && (cmdHead === 'buka' || cmdHead === 'reopen')) {
    await transport.reply(
      `⚙️ Tiket bantuan yang sudah ditutup bersifat *permanen* dan tidak dapat dibuka kembali.`
    );
    return true;
  }

  if (ticket.status === 'CLOSED') {
    await transport.reply(
      `🔒 Tiket ${ticket.ticket_id} sudah ditutup secara permanen. Balasan Anda tidak diteruskan kepada pelanggan.`
    );
    return true;
  }

  const mediaFileId = (params.mediaFileId || '').trim() || null;
  if (!cleanText && !mediaFileId) {
    return true;
  }

  const appended = appendSupportTicketMessage({
    ticketId: ticket.ticket_id,
    senderRole: 'ADMIN',
    senderId: params.userId,
    senderName: actorLabel,
    messageText: cleanText || null,
    mediaFileId,
    telegramMessageId: params.messageId ?? null,
  });

  if (!appended.ok) {
    await transport.reply(`⚙️ ${appended.errorMessage}`);
    return true;
  }

  const replyButtons: TicketInlineButton[][] = [
    [
      { text: '💬 Balas Tiket', callbackData: `TICKET_REPLY_${ticket.ticket_id}` },
      { text: '🗒️ Detail Tiket', callbackData: `TICKET_VIEW_${ticket.ticket_id}` },
    ],
  ];

  let sentDmId: number | null = null;
  if (mediaFileId && transport.sendPhoto) {
    const caption =
      `🛡️ *Balasan Tiket — ${ticket.ticket_id}*\n` +
      `• Kategori: *${ticket.category}*` +
      (cleanText ? `\n\n${cleanText}` : '');
    sentDmId = await transport
      .sendPhoto(ticket.telegram_user_id, mediaFileId, {
        caption,
        buttons: replyButtons,
      })
      .catch(() => null);
  } else if (cleanText && transport.sendToChat) {
    const dmText =
      `🛡️ *Balasan Tiket — ${ticket.ticket_id}*\n` +
      `• Kategori: *${ticket.category}*\n\n` +
      `${cleanText}`;
    sentDmId = await transport
      .sendToChat(ticket.telegram_user_id, dmText, { buttons: replyButtons })
      .catch(() => null);
  }

  if (sentDmId) {
    recordTicketDmMessageId(ticket.ticket_id, sentDmId);
  } else {
    await transport.reply(
      `⚙️ Balasan tercatat di tiket ${ticket.ticket_id}, namun gagal dikirim ke chat pribadi pelanggan (kemungkinan pelanggan memblokir bot).`
    );
  }

  return true;
}

export async function handleTelegramSetTicketGroupCommand(
  transport: TicketTransport,
  params: {
    args: string[];
    admin: ResolvedAdmin | null;
    chatId?: string | null;
    chatType?: string | null;
    dryRun?: boolean;
  }
): Promise<void> {
  const admin = params.admin;
  if (!admin || (!checkAdminPermission(admin, 'bots:manage') && !checkAdminPermission(admin, 'settings:write') && !checkAdminPermission(admin, 'settings:read'))) {
    await transport.reply('Maaf, akses ditolak.');
    return;
  }

  const sub = (params.args[0] || '').trim().toLowerCase();
  if (!sub) {
    const cfg = getSupportForumConfig();
    await transport.reply(
      `💬 *Konfigurasi Grup Forum Tiket Bantuan*\n\n` +
        `• Status: ${cfg.chatId ? `🔹 Aktif (\`${cfg.chatId}\`)` : '⚙️ Belum diatur'}\n` +
        `• Sumber: ${cfg.source}\n` +
        `• Retensi Otomatis: ${SUPPORT_TICKET_RETENTION_DAYS} hari\n\n` +
        `Cara mengatur:\n` +
        `1. Buat grup Telegram khusus & aktifkan fitur *Topics*.\n` +
        `2. Jadikan bot sebagai *Admin* grup dengan izin *Manage Topics*.\n` +
        `3. Ketik \`/set_tiket_grup pakaisini\` di dalam grup tersebut, atau \`/set_tiket_grup set -100xxxx\`.\n` +
        `4. Ketik \`/set_tiket_grup reset\` untuk menghapus pengaturan.`
    );
    return;
  }

  if (!checkAdminPermission(admin, 'bots:manage') && !checkAdminPermission(admin, 'settings:write')) {
    await transport.reply('Maaf, izin kelola bot/pengaturan diperlukan untuk mengubah grup tiket.');
    return;
  }

  if (params.dryRun) {
    await transport.reply('[Mode Demo] Konfigurasi grup tiket tidak diubah pada simulasi demo.');
    return;
  }

  if (sub === 'reset') {
    const res = setSupportForumChatId({ rawChatId: null, setBy: `TG:${admin.platformUserId}` });
    await transport.reply(
      `💠 Pengaturan grup tiket direset.${res.chatId ? ` Menggunakan nilai .env: \`${res.chatId}\`` : ' Grup tiket saat ini tidak terkonfigurasi.'}`
    );
    return;
  }

  let targetChatId = (params.args[1] || '').trim();
  if (sub === 'pakaisini' || sub === 'disini') {
    const isGroup = Boolean(params.chatId && params.chatType && params.chatType !== 'private');
    if (!isGroup || !params.chatId) {
      await transport.reply(
        '⚙️ Jalankan `/set_tiket_grup pakaisini` langsung di dalam grup Telegram Forum Topics tujuan, atau gunakan `/set_tiket_grup set <CHAT_ID>`.'
      );
      return;
    }
    targetChatId = params.chatId;
  } else if (sub !== 'set') {
    await transport.reply(
      'Gunakan `/set_tiket_grup pakaisini` di grup tujuan, `/set_tiket_grup set <CHAT_ID>`, atau `/set_tiket_grup reset`.'
    );
    return;
  }

  const saved = setSupportForumChatId({
    rawChatId: targetChatId,
    setBy: `TG:${admin.platformUserId}`,
  });
  if (!saved.ok) {
    await transport.reply(`✖️ ${saved.errorMessage || 'Gagal menyimpan grup forum tiket.'}`);
    return;
  }

  await transport.reply(
    `💠 *Grup Forum Tiket Bantuan Berhasil Disimpan!*\n\n` +
      `• Grup ID: \`${saved.chatId}\`\n\n` +
      `Setiap tiket baru dari pelanggan akan otomatis dibuatkan 1 topic baru di grup ini dan terhapus permanen setelah ${SUPPORT_TICKET_RETENTION_DAYS} hari.`
  );
}
