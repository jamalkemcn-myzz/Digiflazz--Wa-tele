import crypto from 'node:crypto';
import { config } from '../config/env';
import { getDb, withTransaction } from '../database/connection';
import { recordAuditLog } from './audit.service';

export type SupportTicketCategoryCode =
  | 'TRANSACTION'
  | 'PAYMENT'
  | 'BALANCE'
  | 'PRODUCT'
  | 'GENERAL'
  | 'OTHER';

export interface SupportTicketCategoryMeta {
  code: SupportTicketCategoryCode;
  label: string;
  emoji: string;
}

export const SUPPORT_TICKET_CATEGORIES: SupportTicketCategoryMeta[] = [
  { code: 'TRANSACTION', label: 'Kendala Transaksi', emoji: '🗒️' },
  { code: 'PAYMENT', label: 'Pembayaran', emoji: '💳' },
  { code: 'BALANCE', label: 'Saldo', emoji: '🏦' },
  { code: 'PRODUCT', label: 'Produk', emoji: '💠' },
  { code: 'GENERAL', label: 'Pertanyaan Umum', emoji: '💬' },
  { code: 'OTHER', label: 'Lainnya', emoji: '⚙️' },
];

export function resolveSupportCategoryMeta(codeOrLabel?: string | null): SupportTicketCategoryMeta | null {
  const clean = (codeOrLabel || '').trim();
  if (!clean) return null;
  const upper = clean.toUpperCase();
  return (
    SUPPORT_TICKET_CATEGORIES.find(
      (c) => c.code === upper || c.label.toUpperCase() === upper
    ) ?? null
  );
}

const SUPPORT_FORUM_SETTING_KEY = 'telegram_support_forum_chat_id';

export interface SupportForumConfig {
  chatId: string | null;
  source: 'SETTING' | 'ENV' | 'UNCONFIGURED';
  updatedAt: string | null;
  setBy: string | null;
}

export function getSupportForumConfig(): SupportForumConfig {
  const db = getDb();
  const row = db
    .prepare('SELECT setting_value, updated_at FROM settings WHERE setting_key = ?')
    .get(SUPPORT_FORUM_SETTING_KEY) as { setting_value: string; updated_at: string } | undefined;

  if (row && row.setting_value.trim()) {
    try {
      const parsed = JSON.parse(row.setting_value) as { chatId?: string; setBy?: string | null };
      const cleanId = (parsed.chatId || '').trim();
      if (cleanId) {
        return {
          chatId: cleanId,
          source: 'SETTING',
          updatedAt: row.updated_at || null,
          setBy: parsed.setBy || null,
        };
      }
    } catch {
      const plain = row.setting_value.trim();
      if (plain) {
        return {
          chatId: plain,
          source: 'SETTING',
          updatedAt: row.updated_at || null,
          setBy: null,
        };
      }
    }
  }

  const envId = (config.telegram.supportForumChatId || '').trim();
  if (envId) {
    return {
      chatId: envId,
      source: 'ENV',
      updatedAt: null,
      setBy: null,
    };
  }

  return {
    chatId: null,
    source: 'UNCONFIGURED',
    updatedAt: null,
    setBy: null,
  };
}

export function getSupportForumChatId(): string | null {
  return getSupportForumConfig().chatId;
}

export function setSupportForumChatId(params: {
  rawChatId: string | null;
  setBy: string;
}): { ok: boolean; chatId?: string | null; errorMessage?: string } {
  const now = new Date().toISOString();
  if (!params.rawChatId || !params.rawChatId.trim()) {
    withTransaction((txDb) => {
      txDb.prepare('DELETE FROM settings WHERE setting_key = ?').run(SUPPORT_FORUM_SETTING_KEY);
    });
    recordAuditLog({
      actorId: params.setBy,
      actorRole: 'ADMIN',
      action: 'SUPPORT_FORUM_GROUP_RESET',
      targetType: 'SYSTEM_SETTINGS',
      targetId: SUPPORT_FORUM_SETTING_KEY,
    });
    return { ok: true, chatId: getSupportForumChatId() };
  }

  const clean = params.rawChatId.trim();
  if (!/^-100\d{5,20}$/.test(clean) && !/^-\d{5,20}$/.test(clean)) {
    return {
      ok: false,
      errorMessage: 'Format ID grup forum Telegram harus berupa angka grup/supergroup negatif (contoh: -1001234567890).',
    };
  }

  withTransaction((txDb) => {
    txDb
      .prepare(
        `INSERT INTO settings (setting_key, setting_value, updated_at)
         VALUES (?, ?, ?)
         ON CONFLICT(setting_key) DO UPDATE SET setting_value = excluded.setting_value, updated_at = excluded.updated_at`
      )
      .run(
        SUPPORT_FORUM_SETTING_KEY,
        JSON.stringify({ chatId: clean, setBy: params.setBy }),
        now
      );
  });

  recordAuditLog({
    actorId: params.setBy,
    actorRole: 'ADMIN',
    action: 'SUPPORT_FORUM_GROUP_UPDATED',
    targetType: 'SYSTEM_SETTINGS',
    targetId: SUPPORT_FORUM_SETTING_KEY,
    details: { chatId: clean },
  });

  return { ok: true, chatId: clean };
}

export type SupportTicketStatus = 'OPEN' | 'CLOSED';

export const SUPPORT_TICKET_RETENTION_DAYS = 7;

export interface SupportTicketRow {
  id: number;
  ticket_id: string;
  customer_id: number;
  telegram_user_id: string;
  customer_display_name: string | null;
  category: string;
  subject: string;
  status: SupportTicketStatus;
  forum_chat_id: string | null;
  forum_thread_id: number | null;
  closed_by: string | null;
  closed_at: string | null;
  dm_message_ids_json?: string | null;
  last_message_at: string;
  created_at: string;
  updated_at: string;
}

export type SupportTicketTelegramPurger = (
  ticket: SupportTicketRow,
  dmMessageIds: number[]
) => Promise<void>;

let registeredTicketPurger: SupportTicketTelegramPurger | null = null;

export function registerSupportTicketTelegramPurger(purger: SupportTicketTelegramPurger | null): void {
  registeredTicketPurger = purger;
}

export type SupportTicketSessionCleaner = (telegramUserId: string, ticketId: string) => void;

let registeredTicketSessionCleaner: SupportTicketSessionCleaner | null = null;

export function registerSupportTicketSessionCleaner(cleaner: SupportTicketSessionCleaner | null): void {
  registeredTicketSessionCleaner = cleaner;
}

function parseDmMessageIds(rawJson?: string | null): number[] {
  if (!rawJson) return [];
  try {
    const parsed = JSON.parse(rawJson);
    if (!Array.isArray(parsed)) return [];
    return Array.from(
      new Set(
        parsed
          .map((n) => Number(n))
          .filter((n) => Number.isFinite(n) && n > 0)
      )
    );
  } catch {
    return [];
  }
}

export function recordTicketDmMessageId(ticketId: string, messageId?: number | null): void {
  const numId = Number(messageId);
  if (!Number.isFinite(numId) || numId <= 0) return;
  try {
    withTransaction((txDb) => {
      const row = txDb
        .prepare('SELECT dm_message_ids_json FROM support_tickets WHERE ticket_id = ?')
        .get(ticketId.trim()) as { dm_message_ids_json?: string | null } | undefined;
      if (!row) return;
      const existing = parseDmMessageIds(row.dm_message_ids_json);
      if (existing.includes(numId)) return;
      existing.push(numId);
      txDb
        .prepare('UPDATE support_tickets SET dm_message_ids_json = ? WHERE ticket_id = ?')
        .run(JSON.stringify(existing.slice(-100)), ticketId.trim());
    });
  } catch {
    // Non-fatal: ignore if column unavailable
  }
}

export interface SupportTicketMessageRow {
  id: number;
  ticket_id: string;
  sender_role: 'CUSTOMER' | 'ADMIN' | 'SYSTEM';
  sender_id: string;
  sender_name: string | null;
  message_type: 'TEXT' | 'PHOTO';
  message_text: string | null;
  media_file_id: string | null;
  telegram_message_id: number | null;
  created_at: string;
}

function summarizeTicketSubject(text?: string | null, hasPhoto?: boolean): string {
  const clean = (text || '').replace(/\s+/g, ' ').trim();
  if (!clean) {
    return hasPhoto ? 'Lampiran Foto' : 'Keluhan Pelanggan';
  }
  return clean.length > 55 ? `${clean.slice(0, 52).trimEnd()}...` : clean;
}

export function createSupportTicket(params: {
  customerId: number;
  telegramUserId: string;
  customerDisplayName?: string | null;
  category: string;
  initialText?: string | null;
  mediaFileId?: string | null;
  telegramMessageId?: number | null;
}): { ticket: SupportTicketRow; initialMessage: SupportTicketMessageRow } {
  const ticketId = `TKT-${crypto.randomBytes(4).toString('hex').toUpperCase()}`;
  const now = new Date().toISOString();
  const messageType: 'TEXT' | 'PHOTO' = params.mediaFileId ? 'PHOTO' : 'TEXT';
  const subject = summarizeTicketSubject(params.initialText, Boolean(params.mediaFileId));
  const displayName = (params.customerDisplayName || '').trim() || null;
  const msgText = (params.initialText || '').trim() || null;

  return withTransaction((txDb) => {
    txDb
      .prepare(
        `INSERT INTO support_tickets (
           ticket_id, customer_id, telegram_user_id, customer_display_name,
           category, subject, status, last_message_at, created_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, 'OPEN', ?, ?, ?)`
      )
      .run(
        ticketId,
        params.customerId,
        params.telegramUserId.trim(),
        displayName,
        params.category,
        subject,
        now,
        now,
        now
      );

    const msgRes = txDb
      .prepare(
        `INSERT INTO support_ticket_messages (
           ticket_id, sender_role, sender_id, sender_name, message_type,
           message_text, media_file_id, telegram_message_id, created_at
         ) VALUES (?, 'CUSTOMER', ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        ticketId,
        params.telegramUserId.trim(),
        displayName,
        messageType,
        msgText,
        params.mediaFileId ?? null,
        params.telegramMessageId ?? null,
        now
      );

    const ticket = txDb
      .prepare('SELECT * FROM support_tickets WHERE ticket_id = ?')
      .get(ticketId) as SupportTicketRow;
    const initialMessage = txDb
      .prepare('SELECT * FROM support_ticket_messages WHERE id = ?')
      .get(Number(msgRes.lastInsertRowid)) as SupportTicketMessageRow;

    return { ticket, initialMessage };
  });
}

export function attachForumTopicToTicket(
  ticketId: string,
  params: { forumChatId: string; forumThreadId: number }
): SupportTicketRow | null {
  const now = new Date().toISOString();
  return withTransaction((txDb) => {
    txDb
      .prepare(
        `UPDATE support_tickets
         SET forum_chat_id = ?, forum_thread_id = ?, updated_at = ?
         WHERE ticket_id = ?`
      )
      .run(params.forumChatId, params.forumThreadId, now, ticketId);
    return (
      (txDb.prepare('SELECT * FROM support_tickets WHERE ticket_id = ?').get(ticketId) as
        | SupportTicketRow
        | undefined) ?? null
    );
  });
}

export function getSupportTicketById(ticketId: string): SupportTicketRow | null {
  const db = getDb();
  const row = db
    .prepare('SELECT * FROM support_tickets WHERE ticket_id = ?')
    .get(ticketId.trim()) as SupportTicketRow | undefined;
  return row ?? null;
}

export function getSupportTicketByForumThread(
  forumChatId: string,
  forumThreadId: number
): SupportTicketRow | null {
  const db = getDb();
  const row = db
    .prepare(
      `SELECT * FROM support_tickets
       WHERE forum_chat_id = ? AND forum_thread_id = ?
       ORDER BY id DESC LIMIT 1`
    )
    .get(forumChatId.trim(), forumThreadId) as SupportTicketRow | undefined;
  return row ?? null;
}

export function listCustomerSupportTickets(
  telegramUserId: string,
  page = 1,
  limit = 5
): {
  items: SupportTicketRow[];
  pagination: {
    page: number;
    limit: number;
    total: number;
    totalPages: number;
  };
  openCount: number;
} {
  const db = getDb();
  const cleanUserId = telegramUserId.trim();
  const safeLimit = Math.max(1, Math.min(20, Math.floor(limit)));
  const totalRow = db
    .prepare('SELECT COUNT(*) as cnt FROM support_tickets WHERE telegram_user_id = ?')
    .get(cleanUserId) as { cnt: number };
  const openRow = db
    .prepare(`SELECT COUNT(*) as cnt FROM support_tickets WHERE telegram_user_id = ? AND status = 'OPEN'`)
    .get(cleanUserId) as { cnt: number };

  const total = Number(totalRow?.cnt || 0);
  const openCount = Number(openRow?.cnt || 0);
  const totalPages = Math.max(1, Math.ceil(total / safeLimit));
  const safePage = Math.max(1, Math.min(totalPages, Math.floor(page)));
  const offset = (safePage - 1) * safeLimit;

  const items = db
    .prepare(
      `SELECT * FROM support_tickets
       WHERE telegram_user_id = ?
       ORDER BY CASE WHEN status = 'OPEN' THEN 0 ELSE 1 END ASC, id DESC
       LIMIT ? OFFSET ?`
    )
    .all(cleanUserId, safeLimit, offset) as SupportTicketRow[];

  return {
    items,
    pagination: {
      page: safePage,
      limit: safeLimit,
      total,
      totalPages,
    },
    openCount,
  };
}

export function listSupportTicketMessages(ticketId: string, limit = 15): SupportTicketMessageRow[] {
  const db = getDb();
  const rows = db
    .prepare(
      `SELECT * FROM (
         SELECT * FROM support_ticket_messages
         WHERE ticket_id = ?
         ORDER BY id DESC
         LIMIT ?
       ) sub
       ORDER BY id ASC`
    )
    .all(ticketId.trim(), limit) as SupportTicketMessageRow[];
  return rows;
}

export function appendSupportTicketMessage(params: {
  ticketId: string;
  senderRole: 'CUSTOMER' | 'ADMIN';
  senderId: string;
  senderName?: string | null;
  messageText?: string | null;
  mediaFileId?: string | null;
  telegramMessageId?: number | null;
}):
  | { ok: true; ticket: SupportTicketRow; message: SupportTicketMessageRow }
  | { ok: false; reason: 'NOT_FOUND' | 'CLOSED'; errorMessage: string; ticket?: SupportTicketRow } {
  const now = new Date().toISOString();
  const messageType: 'TEXT' | 'PHOTO' = params.mediaFileId ? 'PHOTO' : 'TEXT';
  const cleanText = (params.messageText || '').trim() || null;
  const cleanName = (params.senderName || '').trim() || null;

  return withTransaction((txDb) => {
    const ticket = txDb
      .prepare('SELECT * FROM support_tickets WHERE ticket_id = ?')
      .get(params.ticketId.trim()) as SupportTicketRow | undefined;

    if (!ticket) {
      return {
        ok: false as const,
        reason: 'NOT_FOUND' as const,
        errorMessage: 'Tiket tidak ditemukan.',
      };
    }

    if (ticket.status === 'CLOSED') {
      return {
        ok: false as const,
        reason: 'CLOSED' as const,
        errorMessage: 'Tiket ini sudah ditutup oleh admin dan tidak dapat dibuka atau dibalas kembali.',
        ticket,
      };
    }

    const res = txDb
      .prepare(
        `INSERT INTO support_ticket_messages (
           ticket_id, sender_role, sender_id, sender_name, message_type,
           message_text, media_file_id, telegram_message_id, created_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        ticket.ticket_id,
        params.senderRole,
        params.senderId.trim(),
        cleanName,
        messageType,
        cleanText,
        params.mediaFileId ?? null,
        params.telegramMessageId ?? null,
        now
      );

    txDb
      .prepare('UPDATE support_tickets SET last_message_at = ?, updated_at = ? WHERE ticket_id = ?')
      .run(now, now, ticket.ticket_id);

    const updatedTicket = txDb
      .prepare('SELECT * FROM support_tickets WHERE ticket_id = ?')
      .get(ticket.ticket_id) as SupportTicketRow;
    const message = txDb
      .prepare('SELECT * FROM support_ticket_messages WHERE id = ?')
      .get(Number(res.lastInsertRowid)) as SupportTicketMessageRow;

    return { ok: true as const, ticket: updatedTicket, message };
  });
}

/**
 * Permanently closes a support ticket. Once CLOSED, a ticket can never be reopened.
 */
export function closeSupportTicket(params: {
  ticketId: string;
  closedBy: string;
}):
  | { ok: true; ticket: SupportTicketRow }
  | { ok: false; alreadyClosed: boolean; errorMessage: string; ticket?: SupportTicketRow } {
  const now = new Date().toISOString();
  const outcome = withTransaction((txDb) => {
    const existing = txDb
      .prepare('SELECT * FROM support_tickets WHERE ticket_id = ?')
      .get(params.ticketId.trim()) as SupportTicketRow | undefined;

    if (!existing) {
      return {
        ok: false as const,
        alreadyClosed: false,
        errorMessage: 'Tiket bantuan tidak ditemukan.',
      };
    }

    if (existing.status === 'CLOSED') {
      return {
        ok: false as const,
        alreadyClosed: true,
        errorMessage: 'Tiket ini sudah ditutup secara permanen dan tidak dapat dibuka kembali.',
        ticket: existing,
      };
    }

    const upd = txDb
      .prepare(
        `UPDATE support_tickets
         SET status = 'CLOSED', closed_by = ?, closed_at = ?, updated_at = ?
         WHERE ticket_id = ? AND status = 'OPEN'`
      )
      .run(params.closedBy.trim(), now, now, existing.ticket_id);

    if (upd.changes !== 1) {
      const latest = txDb
        .prepare('SELECT * FROM support_tickets WHERE ticket_id = ?')
        .get(existing.ticket_id) as SupportTicketRow;
      return {
        ok: false as const,
        alreadyClosed: latest.status === 'CLOSED',
        errorMessage: 'Tiket sudah ditutup sebelumnya.',
        ticket: latest,
      };
    }

    txDb
      .prepare(
        `INSERT INTO support_ticket_messages (
           ticket_id, sender_role, sender_id, sender_name, message_type, message_text, created_at
         ) VALUES (?, 'SYSTEM', 'SYSTEM', 'Sistem', 'TEXT', ?, ?)`
      )
      .run(
        existing.ticket_id,
        'Tiket ditutup secara permanen.',
        now
      );

    const updated = txDb
      .prepare('SELECT * FROM support_tickets WHERE ticket_id = ?')
      .get(existing.ticket_id) as SupportTicketRow;

    return { ok: true as const, ticket: updated };
  });

  return outcome;
}

export function listExpiredSupportTickets(
  nowMs = Date.now(),
  retentionDays = SUPPORT_TICKET_RETENTION_DAYS
): SupportTicketRow[] {
  const db = getDb();
  const cutoffIso = new Date(nowMs - retentionDays * 24 * 60 * 60 * 1000).toISOString();
  return db
    .prepare(
      `SELECT * FROM support_tickets
       WHERE (status = 'OPEN' AND last_message_at < ?)
          OR (status = 'CLOSED' AND COALESCE(closed_at, updated_at, last_message_at) < ?)
       ORDER BY id ASC`
    )
    .all(cutoffIso, cutoffIso) as SupportTicketRow[];
}

export async function purgeExpiredSupportTickets(
  nowMs = Date.now(),
  overridePurger?: SupportTicketTelegramPurger
): Promise<{ purgedCount: number; ticketIds: string[] }> {
  const expired = listExpiredSupportTickets(nowMs);
  if (expired.length === 0) {
    return { purgedCount: 0, ticketIds: [] };
  }

  const purger = overridePurger ?? registeredTicketPurger;
  const db = getDb();
  const purgedIds: string[] = [];

  for (const ticket of expired) {
    const custMsgRows = db
      .prepare(
        `SELECT telegram_message_id FROM support_ticket_messages
         WHERE ticket_id = ? AND sender_role = 'CUSTOMER' AND telegram_message_id IS NOT NULL`
      )
      .all(ticket.ticket_id) as Array<{ telegram_message_id: number }>;

    const dmMessageIds = Array.from(
      new Set([
        ...parseDmMessageIds(ticket.dm_message_ids_json),
        ...custMsgRows.map((r) => Number(r.telegram_message_id)).filter((n) => Number.isFinite(n) && n > 0),
      ])
    );

    if (purger) {
      try {
        await purger(ticket, dmMessageIds);
      } catch {
        // Best-effort cleanup on Telegram side; still hard-delete from DB
      }
    }

    if (registeredTicketSessionCleaner) {
      try {
        registeredTicketSessionCleaner(ticket.telegram_user_id, ticket.ticket_id);
      } catch {
        // Ignore session clear errors
      }
    }

    withTransaction((txDb) => {
      txDb.prepare('DELETE FROM support_ticket_messages WHERE ticket_id = ?').run(ticket.ticket_id);
      txDb.prepare('DELETE FROM support_tickets WHERE ticket_id = ?').run(ticket.ticket_id);
    }, db);

    purgedIds.push(ticket.ticket_id);
  }

  return {
    purgedCount: purgedIds.length,
    ticketIds: purgedIds,
  };
}
