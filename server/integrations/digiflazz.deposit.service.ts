import crypto from 'node:crypto';
import { getDb, withTransaction } from '../database/connection';
import { recordAuditLog } from '../services/audit.service';
import { emitServiceLogToGroups } from '../services/notification.service';
import { getSetting } from '../services/settings.service';
import { digiflazzService } from './digiflazz.service';

export const DIGIFLAZZ_DEPOSIT_BANKS = ['BCA', 'MANDIRI', 'BRI', 'BNI', 'Flip', 'ShopeePay'] as const;
export type DigiflazzDepositBank = (typeof DIGIFLAZZ_DEPOSIT_BANKS)[number];

export const DIGIFLAZZ_MIN_DEPOSIT_AMOUNT = 10_000;
export const DIGIFLAZZ_MAX_DEPOSIT_AMOUNT = 500_000_000;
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
  const clean = raw.trim().toLowerCase();
  if (!clean) return null;
  for (const bank of DIGIFLAZZ_DEPOSIT_BANKS) {
    if (bank.toLowerCase() === clean) return bank;
  }
  return null;
}

export function getSavedDepositOwnerName(): string | null {
  const raw = getSetting(DEPOSIT_OWNER_SETTING_KEY);
  const clean = (raw || '').trim();
  return clean || null;
}

function saveDepositOwnerName(ownerName: string): void {
  const now = new Date().toISOString();
  withTransaction((txDb) => {
    txDb
      .prepare(
        `INSERT INTO settings (setting_key, setting_value, updated_at)
         VALUES (?, ?, ?)
         ON CONFLICT(setting_key) DO UPDATE SET setting_value = excluded.setting_value, updated_at = excluded.updated_at`
      )
      .run(DEPOSIT_OWNER_SETTING_KEY, ownerName, now);
  });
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
    ownerName: string;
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
      errorMessage: `Bank tujuan tidak didukung. Pilih salah satu: ${DIGIFLAZZ_DEPOSIT_BANKS.join(', ')}.`,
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

  const ownerName = input.ownerName.replace(/[\r\n\t]+/g, ' ').trim();
  if (ownerName.length < 2 || ownerName.length > 80) {
    return {
      ok: false,
      errorMessage: 'Nama pemilik rekening pengirim wajib diisi (2-80 karakter).',
    };
  }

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

  saveDepositOwnerName(ownerName);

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
