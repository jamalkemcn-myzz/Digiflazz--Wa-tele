import crypto from 'node:crypto';
import { config } from '../config/env';
import { getDb, withTransaction } from '../database/connection';
import { recordAuditLog } from '../services/audit.service';
import { emitServiceLogToGroups } from '../services/notification.service';
import { getSetting } from '../services/settings.service';
import { digiflazzService } from './digiflazz.service';

export interface DigiflazzDepositChannel {
  code: 'BCA' | 'MANDIRI' | 'BNI' | 'BRI' | 'CIMB' | 'Flip' | 'ShopeePay' | 'GoPay';
  label: string;
  fullLabel: string;
  category: 'VA' | 'TRANSFER';
  fee: number;
}

export const DIGIFLAZZ_DEPOSIT_CHANNELS: readonly DigiflazzDepositChannel[] = [
  { code: 'BCA', label: 'VA BCA', fullLabel: 'Virtual Account - BCA', category: 'VA', fee: 3330 },
  { code: 'MANDIRI', label: 'VA MANDIRI', fullLabel: 'Virtual Account - MANDIRI', category: 'VA', fee: 1332 },
  { code: 'BNI', label: 'VA BNI', fullLabel: 'Virtual Account - BNI', category: 'VA', fee: 1332 },
  { code: 'BRI', label: 'VA BRI', fullLabel: 'Virtual Account - BRI', category: 'VA', fee: 1332 },
  { code: 'CIMB', label: 'VA CIMB Niaga', fullLabel: 'Virtual Account - CIMB Niaga', category: 'VA', fee: 1332 },
  { code: 'Flip', label: 'Flip', fullLabel: 'Bank Transfer - Flip', category: 'TRANSFER', fee: 0 },
  { code: 'ShopeePay', label: 'ShopeePay', fullLabel: 'Bank Transfer - ShopeePay', category: 'TRANSFER', fee: 0 },
  { code: 'GoPay', label: 'GoPay', fullLabel: 'Bank Transfer - GoPay', category: 'TRANSFER', fee: 0 },
] as const;

export type DigiflazzDepositBank = DigiflazzDepositChannel['code'];
export const DIGIFLAZZ_DEPOSIT_BANKS: readonly DigiflazzDepositBank[] = DIGIFLAZZ_DEPOSIT_CHANNELS.map((c) => c.code);

export const DIGIFLAZZ_MIN_DEPOSIT_AMOUNT = 10_000;
export const DIGIFLAZZ_MAX_DEPOSIT_AMOUNT = 1_000_000_000;
const DEPOSIT_OWNER_SETTING_KEY = 'digiflazz_deposit_owner_name';

export interface DigiflazzDepositRow {
  id: number;
  ticket_id: string;
  requested_amount: number;
  transfer_amount: number;
  bank: string;
  payment_method: string | null;
  account_no: string | null;
  notes: string | null;
  owner_name: string;
  rc: string | null;
  actor_id: string;
  actor_role: string;
  source_platform: 'DASHBOARD' | 'TELEGRAM';
  created_at: string;
}

export function normalizeDigiflazzDepositBank(raw: string): DigiflazzDepositBank | null {
  const clean = raw.trim().toLowerCase().replace(/^virtual account\s*-\s*/i, '').replace(/^bank transfer\s*-\s*/i, '').replace(/^va[\s_-]+/i, '');
  if (!clean) return null;
  if (clean === 'cimb niaga' || clean === 'cimbniaga') return 'CIMB';
  for (const ch of DIGIFLAZZ_DEPOSIT_CHANNELS) {
    if (ch.code.toLowerCase() === clean) return ch.code;
  }
  return null;
}

export function getDepositChannelMeta(code: DigiflazzDepositBank): DigiflazzDepositChannel {
  return DIGIFLAZZ_DEPOSIT_CHANNELS.find((c) => c.code === code) || DIGIFLAZZ_DEPOSIT_CHANNELS[0];
}

export function getSavedDepositOwnerName(): string | null {
  const raw = getSetting(DEPOSIT_OWNER_SETTING_KEY);
  const clean = (raw || '').trim();
  return clean || null;
}

export function resolveEffectiveDepositOwnerName(explicitOwnerName?: string | null): string {
  const cleanExplicit = (explicitOwnerName || '').replace(/[\r\n\t]+/g, ' ').trim();
  if (cleanExplicit.length >= 2) {
    return cleanExplicit.slice(0, 80);
  }
  const saved = getSavedDepositOwnerName();
  if (saved && saved.length >= 2) {
    return saved.slice(0, 80);
  }
  const shopFallback = (config.shopName || 'Admin PPOB')
    .replace(/[^a-zA-Z0-9 .'-]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 80);
  return shopFallback.length >= 2 ? shopFallback : 'Admin PPOB';
}

export function saveDepositOwnerName(ownerName: string): string {
  const clean = ownerName.replace(/[\r\n\t]+/g, ' ').trim();
  if (clean.length < 2 || clean.length > 80) {
    throw new Error('Nama pemilik rekening pengirim harus 2-80 karakter.');
  }
  const now = new Date().toISOString();
  withTransaction((txDb) => {
    txDb
      .prepare(
        `INSERT INTO settings (setting_key, setting_value, updated_at)
         VALUES (?, ?, ?)
         ON CONFLICT(setting_key) DO UPDATE SET setting_value = excluded.setting_value, updated_at = excluded.updated_at`
      )
      .run(DEPOSIT_OWNER_SETTING_KEY, clean, now);
  });
  return clean;
}

export function listDigiflazzDepositTickets(limit = 20): DigiflazzDepositRow[] {
  const db = getDb();
  const safeLimit = Math.min(100, Math.max(1, limit));
  return db
    .prepare(
      `SELECT id, ticket_id, requested_amount, transfer_amount, bank, payment_method, account_no, notes, owner_name, rc, actor_id, actor_role, source_platform, created_at
       FROM digiflazz_deposits
       ORDER BY id DESC
       LIMIT ?`
    )
    .all(safeLimit) as DigiflazzDepositRow[];
}

export async function requestDigiflazzDepositTicket(
  input: {
    amount: number;
    bank: string;
    ownerName?: string | null;
  },
  actor: {
    id: string;
    role: string;
    platform: 'DASHBOARD' | 'TELEGRAM';
  },
  service = digiflazzService
): Promise<{ ok: true; ticket: DigiflazzDepositRow } | { ok: false; errorMessage: string }> {
  if (!service.isConfigured()) {
    return {
      ok: false,
      errorMessage: 'Kredensial Digiflazz (DIGIFLAZZ_USERNAME / DIGIFLAZZ_API_KEY) belum dikonfigurasi pada server.',
    };
  }

  const bank = normalizeDigiflazzDepositBank(input.bank);
  if (!bank) {
    return {
      ok: false,
      errorMessage: `Metode deposit tidak didukung. Pilih salah satu: ${DIGIFLAZZ_DEPOSIT_BANKS.join(', ')}.`,
    };
  }

  const rawAmount = Number(input.amount);
  if (
    !Number.isFinite(rawAmount) ||
    rawAmount < DIGIFLAZZ_MIN_DEPOSIT_AMOUNT ||
    rawAmount > DIGIFLAZZ_MAX_DEPOSIT_AMOUNT
  ) {
    return {
      ok: false,
      errorMessage: `Nominal top up Digiflazz harus antara Rp${DIGIFLAZZ_MIN_DEPOSIT_AMOUNT.toLocaleString('id-ID')} hingga Rp${DIGIFLAZZ_MAX_DEPOSIT_AMOUNT.toLocaleString('id-ID')}.`,
    };
  }
  const requestedAmount = Math.round(rawAmount);

  const rawExplicitOwner = (input.ownerName || '').replace(/[\r\n\t]+/g, ' ').trim();
  if (rawExplicitOwner.length > 0 && (rawExplicitOwner.length < 2 || rawExplicitOwner.length > 80)) {
    return {
      ok: false,
      errorMessage: 'Nama pemilik rekening pengirim jika diisi harus 2-80 karakter.',
    };
  }
  const ownerName = resolveEffectiveDepositOwnerName(rawExplicitOwner || null);

  const apiRes = await service.createDeposit({
    amount: requestedAmount,
    bank,
    ownerName,
  });

  if (!apiRes.ok || !apiRes.amount) {
    recordAuditLog({
      actorId: actor.id,
      actorRole: actor.role,
      action: 'DIGIFLAZZ_DEPOSIT_REQUEST_FAILED',
      targetType: 'DIGIFLAZZ_DEPOSIT',
      details: {
        bank,
        requestedAmount,
        platform: actor.platform,
        rc: apiRes.rc || null,
        error: apiRes.errorMessage || 'Unknown error',
      },
    });
    return {
      ok: false,
      errorMessage: apiRes.errorMessage || 'Gagal membuat tiket deposit ke Digiflazz.',
    };
  }

  const ticketId = `DFD-${crypto.randomBytes(5).toString('hex').toUpperCase()}`;
  const now = new Date().toISOString();
  const transferAmount = Math.round(apiRes.amount);
  const resolvedBank = apiRes.bank || bank;
  const paymentMethod = apiRes.paymentMethod || 'Bank Transfer';
  const accountNo = apiRes.accountNo || null;
  const notes = apiRes.notes || null;
  const rc = apiRes.rc || '00';

  const db = getDb();
  const insertRes = db
    .prepare(
      `INSERT INTO digiflazz_deposits
       (ticket_id, requested_amount, transfer_amount, bank, payment_method, account_no, notes, owner_name, rc, actor_id, actor_role, source_platform, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    )
    .run(
      ticketId,
      requestedAmount,
      transferAmount,
      resolvedBank,
      paymentMethod,
      accountNo,
      notes,
      ownerName,
      rc,
      actor.id,
      actor.role,
      actor.platform,
      now
    );

  if (rawExplicitOwner.length >= 2) {
    saveDepositOwnerName(ownerName);
  }

  const ticket = db
    .prepare('SELECT * FROM digiflazz_deposits WHERE id = ?')
    .get(Number(insertRes.lastInsertRowid)) as DigiflazzDepositRow;

  recordAuditLog({
    actorId: actor.id,
    actorRole: actor.role,
    action: 'DIGIFLAZZ_DEPOSIT_TICKET_CREATED',
    targetType: 'DIGIFLAZZ_DEPOSIT',
    targetId: ticketId,
    details: {
      bank: resolvedBank,
      requestedAmount,
      transferAmount,
      hasNotes: Boolean(notes),
      platform: actor.platform,
    },
  });

  emitServiceLogToGroups(
    `digi-depo-${ticketId}`,
    'Tiket Top Up Saldo H2H Digiflazz Dibuat',
    `Tiket ${ticketId} | Bank: ${resolvedBank} | Nominal Transfer: Rp${transferAmount.toLocaleString('id-ID')} | Oleh: ${actor.id} (${actor.platform})`
  );

  return { ok: true, ticket };
}
