import crypto from 'node:crypto';
import { getDb, withTransaction } from '../database/connection';
import {
  evaluateCoupon,
  type CouponDiscountType,
  type CouponRecord,
  type CouponScopeType,
} from '../domain/coupon';
import { recordAuditLog } from './audit.service';
import { emitCouponReleasedToInfoChannel } from './customer-channel.service';
import { getCustomerDisplayMap } from './customer.service';
import { emitServiceLogToGroups, enqueueNotification } from './notification.service';
import { resolveOwnerTelegramTargets } from './refund.service';

interface CouponDbRow {
  id: number;
  code: string;
  name: string;
  description: string | null;
  discount_type: CouponDiscountType;
  discount_value: number;
  min_purchase: number;
  max_discount: number | null;
  claim_limit: number | null;
  claimed_count: number;
  per_customer_limit: number;
  scope_type: CouponScopeType;
  scope_id: number | null;
  starts_at: string;
  expires_at: string;
  status: 'ACTIVE' | 'INACTIVE';
  created_at: string;
  updated_at: string;
}

function toDomainCoupon(row: CouponDbRow): CouponRecord {
  return {
    id: row.id,
    code: row.code,
    discountType: row.discount_type,
    discountValue: row.discount_value,
    minPurchase: row.min_purchase,
    maxDiscount: row.max_discount,
    claimLimit: row.claim_limit,
    claimedCount: row.claimed_count,
    perCustomerLimit: row.per_customer_limit,
    scopeType: row.scope_type,
    scopeId: row.scope_id,
    startsAt: row.starts_at,
    expiresAt: row.expires_at,
    status: row.status,
  };
}

export function listCoupons() {
  const db = getDb();
  return db.prepare('SELECT * FROM coupons ORDER BY id DESC').all() as CouponDbRow[];
}

export function listCouponUsages(couponId?: number, limit = 50) {
  const db = getDb();
  const rows = (
    couponId
      ? db
          .prepare(
            `SELECT cu.*, c.code, cus.customer_code
             FROM coupon_usages cu
             JOIN coupons c ON c.id = cu.coupon_id
             JOIN customers cus ON cus.id = cu.customer_id
             WHERE cu.coupon_id = ?
             ORDER BY cu.id DESC LIMIT ?`
          )
          .all(couponId, limit)
      : db
          .prepare(
            `SELECT cu.*, c.code, cus.customer_code
             FROM coupon_usages cu
             JOIN coupons c ON c.id = cu.coupon_id
             JOIN customers cus ON cus.id = cu.customer_id
             ORDER BY cu.id DESC LIMIT ?`
          )
          .all(limit)
  ) as Array<{ customer_id: number; [key: string]: unknown }>;

  const displayMap = getCustomerDisplayMap(rows.map((r) => r.customer_id));
  return rows.map((r) => ({
    ...r,
    customer_display_id: displayMap.get(r.customer_id) || `User#${r.customer_id}`,
  }));
}

export interface CreateCouponInput {
  code: string;
  name: string;
  description?: string | null;
  discountType: CouponDiscountType;
  discountValue: number;
  minPurchase?: number;
  maxDiscount?: number | null;
  claimLimit?: number | null;
  perCustomerLimit?: number;
  scopeType?: CouponScopeType;
  scopeId?: number | null;
  startsAt: string;
  expiresAt: string;
}

function normalizeAndValidateCouponInput(input: CreateCouponInput): CreateCouponInput {
  const code = String(input.code || '').trim().toUpperCase();
  if (!code || !/^[A-Z0-9_-]{3,32}$/.test(code)) {
    throw new Error('Kode kupon harus 3–32 karakter alfanumerik');
  }
  const name = String(input.name || '').trim();
  if (!name) throw new Error('Nama kupon wajib diisi');
  const discountValue = Number(input.discountValue);
  if (!Number.isFinite(discountValue) || discountValue <= 0) {
    throw new Error('Nilai diskon harus lebih dari 0');
  }
  if (input.discountType !== 'FIXED' && input.discountType !== 'PERCENT') {
    throw new Error('Jenis diskon wajib FIXED atau PERCENT');
  }
  if (input.discountType === 'PERCENT' && discountValue > 100) {
    throw new Error('Diskon persentase maksimal 100%');
  }
  const startsMs = new Date(input.startsAt).getTime();
  const expiresMs = new Date(input.expiresAt).getTime();
  if (!Number.isFinite(startsMs) || !Number.isFinite(expiresMs) || expiresMs <= startsMs) {
    throw new Error('Waktu berakhir kupon harus lebih besar dari waktu mulai');
  }
  return {
    code,
    name,
    description: input.description?.trim() || null,
    discountType: input.discountType,
    discountValue: Math.round(discountValue),
    minPurchase: Math.max(0, Math.round(Number(input.minPurchase ?? 0) || 0)),
    maxDiscount:
      input.maxDiscount !== null && input.maxDiscount !== undefined && Number(input.maxDiscount) > 0
        ? Math.round(Number(input.maxDiscount))
        : null,
    claimLimit:
      input.claimLimit !== null && input.claimLimit !== undefined && Number(input.claimLimit) > 0
        ? Math.round(Number(input.claimLimit))
        : null,
    perCustomerLimit: 1,
    scopeType: input.scopeType ?? 'ALL',
    scopeId: input.scopeId ?? null,
    startsAt: new Date(startsMs).toISOString(),
    expiresAt: new Date(expiresMs).toISOString(),
  };
}

export function createCoupon(
  input: CreateCouponInput,
  actor: { id: string; role: string }
): CouponDbRow {
  const clean = normalizeAndValidateCouponInput(input);

  const now = new Date().toISOString();
  const created = withTransaction((txDb) => {
    const res = txDb
      .prepare(
        `INSERT INTO coupons (
          code, name, description, discount_type, discount_value, min_purchase, max_discount,
          claim_limit, claimed_count, per_customer_limit, scope_type, scope_id, starts_at, expires_at,
          status, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?, ?, ?, 'ACTIVE', ?, ?)`
      )
      .run(
        clean.code,
        clean.name,
        clean.description ?? null,
        clean.discountType,
        clean.discountValue,
        clean.minPurchase ?? 0,
        clean.maxDiscount ?? null,
        clean.claimLimit ?? null,
        1,
        clean.scopeType ?? 'ALL',
        clean.scopeId ?? null,
        clean.startsAt,
        clean.expiresAt,
        now,
        now
      );
    return txDb.prepare('SELECT * FROM coupons WHERE id = ?').get(Number(res.lastInsertRowid)) as CouponDbRow;
  });

  recordAuditLog({
    actorId: actor.id,
    actorRole: actor.role,
    action: 'COUPON_CREATED',
    targetType: 'COUPON',
    targetId: created.code,
    details: { discountType: created.discount_type, discountValue: created.discount_value },
  });

  try {
    emitCouponReleasedToInfoChannel(
      {
        id: created.id,
        code: created.code,
        name: created.name,
        description: created.description,
        discountType: created.discount_type,
        discountValue: created.discount_value,
        minPurchase: created.min_purchase,
        maxDiscount: created.max_discount,
        claimLimit: created.claim_limit,
        scopeType: created.scope_type,
        scopeId: created.scope_id,
        startsAt: created.starts_at,
        expiresAt: created.expires_at,
        status: created.status,
      },
      `create-${created.id}`
    );
  } catch {
    // Do not fail coupon creation if channel notification enqueue fails
  }

  return created;
}

export interface CouponRequestRow {
  id: number;
  request_id: string;
  coupon_code: string;
  payload_json: string;
  requested_by_actor: string;
  requested_by_role: string;
  requested_platform: 'DASHBOARD' | 'TELEGRAM' | 'WHATSAPP' | 'SYSTEM';
  status: 'PENDING' | 'APPROVED' | 'REJECTED';
  approved_by: string | null;
  decision_note: string | null;
  created_coupon_id: number | null;
  created_at: string;
  decided_at: string | null;
}

export interface CouponSubmitResult {
  status: 'APPROVED' | 'PENDING';
  autoApproved: boolean;
  requestId: string;
  couponCode: string;
  coupon?: CouponDbRow;
  ownerTargetsCount?: number;
}

export function submitCouponCreationRequest(
  input: CreateCouponInput,
  actor: {
    id: string;
    role: string;
    platform: 'DASHBOARD' | 'TELEGRAM' | 'WHATSAPP';
    telegramUserId?: string;
  }
): CouponSubmitResult {
  const clean = normalizeAndValidateCouponInput(input);
  const db = getDb();

  const existing = db
    .prepare('SELECT id, code FROM coupons WHERE UPPER(code) = UPPER(?)')
    .get(clean.code) as { id: number; code: string } | undefined;
  if (existing) {
    throw new Error(`Kode kupon "${clean.code}" sudah terdaftar`);
  }

  const requestId = `CPN-${crypto.randomBytes(5).toString('hex').toUpperCase()}`;
  const now = new Date().toISOString();
  const payloadJson = JSON.stringify(clean);

  // Direct auto-approval ONLY when submitted directly by OWNER via Telegram
  if (actor.role === 'OWNER' && actor.platform === 'TELEGRAM') {
    const created = createCoupon(clean, { id: actor.id, role: actor.role });
    db.prepare(
      `INSERT INTO coupon_requests
       (request_id, coupon_code, payload_json, requested_by_actor, requested_by_role, requested_platform, status, approved_by, decision_note, created_coupon_id, created_at, decided_at)
       VALUES (?, ?, ?, ?, ?, 'TELEGRAM', 'APPROVED', ?, ?, ?, ?, ?)`
    ).run(
      requestId,
      clean.code,
      payloadJson,
      actor.id,
      actor.role,
      actor.id,
      'Auto-disetujui langsung (Owner via Telegram)',
      created.id,
      now,
      now
    );

    return {
      status: 'APPROVED',
      autoApproved: true,
      requestId,
      couponCode: created.code,
      coupon: created,
    };
  }

  // All Dashboard or non-Owner requests require explicit Owner ACC via Telegram
  const pendingDup = db
    .prepare("SELECT request_id FROM coupon_requests WHERE UPPER(coupon_code) = UPPER(?) AND status = 'PENDING'")
    .get(clean.code) as { request_id: string } | undefined;
  if (pendingDup) {
    throw new Error(`Pengajuan kupon "${clean.code}" (${pendingDup.request_id}) sudah ada dan masih menunggu ACC Owner`);
  }

  const ownerTgIds = resolveOwnerTelegramTargets();
  if (ownerTgIds.length === 0) {
    throw new Error(
      'ID Telegram Owner belum terdaftar (OWNER_TELEGRAM_ID / admin_identities), sehingga persetujuan Owner via Telegram tidak dapat dikirim.'
    );
  }

  db.prepare(
    `INSERT INTO coupon_requests
     (request_id, coupon_code, payload_json, requested_by_actor, requested_by_role, requested_platform, status, created_at)
     VALUES (?, ?, ?, ?, ?, ?, 'PENDING', ?)`
  ).run(
    requestId,
    clean.code,
    payloadJson,
    actor.id,
    actor.role,
    actor.platform,
    now
  );

  const discountLabel =
    clean.discountType === 'PERCENT'
      ? `${clean.discountValue}%${clean.maxDiscount ? ` (maks. Rp${clean.maxDiscount.toLocaleString('id-ID')})` : ''}`
      : `Rp${clean.discountValue.toLocaleString('id-ID')}`;

  const approvalText =
    `🔐 PERMINTAAN PERSETUJUAN KUPON BARU\n\n` +
    `ID Request: ${requestId}\n` +
    `Kode Kupon: ${clean.code}\n` +
    `Nama Promo: ${clean.name}\n` +
    `Diskon: ${discountLabel}\n` +
    `Min. Pembelian: Rp${(clean.minPurchase ?? 0).toLocaleString('id-ID')}\n` +
    `Batas Klaim: ${clean.claimLimit ?? 'Tanpa batas'}\n` +
    `Berakhir Pada: ${new Date(clean.expiresAt).toLocaleString('id-ID')}\n` +
    `Diajukan Oleh: ${actor.id} (${actor.role} · ${actor.platform})\n\n` +
    `Silakan klik tombol di bawah untuk ACC atau Tolak pembuatan kupon ini:`;

  for (const ownerTgId of ownerTgIds) {
    enqueueNotification({
      dedupeKey: `cpnreq-tg-${requestId}-${ownerTgId}`,
      platform: 'TELEGRAM',
      recipientId: ownerTgId,
      messageType: 'OWNER_COUPON_APPROVAL_REQUEST',
      payload: {
        text: approvalText,
        buttons: [
          [
            { text: '✅ Setujui (ACC)', callbackData: `CPN_ACC_${requestId}` },
            { text: '❌ Tolak', callbackData: `CPN_REJ_${requestId}` },
          ],
        ],
      },
      urgent: true,
    });
  }

  recordAuditLog({
    actorId: actor.id,
    actorRole: actor.role,
    action: 'COUPON_CREATION_REQUESTED',
    targetType: 'COUPON_REQUEST',
    targetId: requestId,
    details: {
      couponCode: clean.code,
      discountType: clean.discountType,
      discountValue: clean.discountValue,
      platform: actor.platform,
    },
  });

  return {
    status: 'PENDING',
    autoApproved: false,
    requestId,
    couponCode: clean.code,
    ownerTargetsCount: ownerTgIds.length,
  };
}

export function decideCouponRequest(params: {
  requestId: string;
  decision: 'APPROVED' | 'REJECTED';
  ownerActor: { id: string; role: string; telegramUserId: string };
  note?: string;
}): {
  alreadyDecided: boolean;
  status: 'APPROVED' | 'REJECTED' | 'PENDING';
  request: CouponRequestRow;
  coupon?: CouponDbRow;
} {
  if (params.ownerActor.role !== 'OWNER') {
    throw new Error('Hanya Owner melalui akun Telegram yang dapat menyetujui atau menolak pembuatan kupon');
  }

  const now = new Date().toISOString();
  const cleanNote = (params.note || '').trim();

  const txOutcome = withTransaction((txDb) => {
    const reqRow = txDb
      .prepare('SELECT * FROM coupon_requests WHERE request_id = ?')
      .get(params.requestId) as CouponRequestRow | undefined;

    if (!reqRow) {
      throw new Error(`Request pembuatan kupon ${params.requestId} tidak ditemukan`);
    }

    if (reqRow.status !== 'PENDING') {
      const existingCoupon = reqRow.created_coupon_id
        ? (txDb.prepare('SELECT * FROM coupons WHERE id = ?').get(reqRow.created_coupon_id) as CouponDbRow | undefined)
        : undefined;
      return {
        alreadyDecided: true as const,
        status: reqRow.status,
        request: reqRow,
        coupon: existingCoupon,
      };
    }

    if (params.decision === 'REJECTED') {
      const upd = txDb
        .prepare(
          `UPDATE coupon_requests
           SET status = 'REJECTED', approved_by = ?, decision_note = ?, decided_at = ?
           WHERE request_id = ? AND status = 'PENDING'`
        )
        .run(
          params.ownerActor.id,
          cleanNote || 'Ditolak oleh Owner via Telegram',
          now,
          params.requestId
        );
      if (upd.changes !== 1) {
        const latest = txDb
          .prepare('SELECT * FROM coupon_requests WHERE request_id = ?')
          .get(params.requestId) as CouponRequestRow;
        return { alreadyDecided: true as const, status: latest.status, request: latest };
      }
      const updated = txDb
        .prepare('SELECT * FROM coupon_requests WHERE request_id = ?')
        .get(params.requestId) as CouponRequestRow;
      return {
        alreadyDecided: false as const,
        status: 'REJECTED' as const,
        request: updated,
      };
    }

    // APPROVED: parse payload, guard duplicate coupon code, insert coupon & approve atomically
    const parsed = normalizeAndValidateCouponInput(JSON.parse(reqRow.payload_json) as CreateCouponInput);
    const dup = txDb
      .prepare('SELECT id FROM coupons WHERE UPPER(code) = UPPER(?)')
      .get(parsed.code) as { id: number } | undefined;
    if (dup) {
      throw new Error(`Kode kupon "${parsed.code}" sudah ada di database`);
    }

    const insertRes = txDb
      .prepare(
        `INSERT INTO coupons (
          code, name, description, discount_type, discount_value, min_purchase, max_discount,
          claim_limit, claimed_count, per_customer_limit, scope_type, scope_id, starts_at, expires_at,
          status, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?, ?, ?, 'ACTIVE', ?, ?)`
      )
      .run(
        parsed.code,
        parsed.name,
        parsed.description ?? null,
        parsed.discountType,
        parsed.discountValue,
        parsed.minPurchase ?? 0,
        parsed.maxDiscount ?? null,
        parsed.claimLimit ?? null,
        1,
        parsed.scopeType ?? 'ALL',
        parsed.scopeId ?? null,
        parsed.startsAt,
        parsed.expiresAt,
        now,
        now
      );
    const couponId = Number(insertRes.lastInsertRowid);
    const createdCoupon = txDb.prepare('SELECT * FROM coupons WHERE id = ?').get(couponId) as CouponDbRow;

    const upd = txDb
      .prepare(
        `UPDATE coupon_requests
         SET status = 'APPROVED', approved_by = ?, decision_note = ?, created_coupon_id = ?, decided_at = ?
         WHERE request_id = ? AND status = 'PENDING'`
      )
      .run(
        params.ownerActor.id,
        cleanNote || 'Disetujui (ACC) oleh Owner via Telegram',
        couponId,
        now,
        params.requestId
      );
    if (upd.changes !== 1) {
      throw new Error('Gagal mengupdate status request kupon secara atomik');
    }

    const updated = txDb
      .prepare('SELECT * FROM coupon_requests WHERE request_id = ?')
      .get(params.requestId) as CouponRequestRow;

    return {
      alreadyDecided: false as const,
      status: 'APPROVED' as const,
      request: updated,
      coupon: createdCoupon,
    };
  });

  if (!txOutcome.alreadyDecided) {
    recordAuditLog({
      actorId: params.ownerActor.id,
      actorRole: params.ownerActor.role,
      action: txOutcome.status === 'APPROVED' ? 'COUPON_REQUEST_APPROVED' : 'COUPON_REQUEST_REJECTED',
      targetType: 'COUPON_REQUEST',
      targetId: params.requestId,
      details: {
        couponCode: txOutcome.request.coupon_code,
        createdCouponId: txOutcome.coupon?.id ?? null,
        requestedBy: txOutcome.request.requested_by_actor,
      },
    });

    emitServiceLogToGroups(
      `cpnreq-${txOutcome.status.toLowerCase()}-${params.requestId}`,
      txOutcome.status === 'APPROVED'
        ? 'Pembuatan Kupon Disetujui (ACC Owner)'
        : 'Pembuatan Kupon Ditolak Owner',
      `Req ${params.requestId} | Kode: ${txOutcome.request.coupon_code} | Oleh: ${txOutcome.request.requested_by_actor}`
    );

    if (txOutcome.status === 'APPROVED' && txOutcome.coupon) {
      try {
        emitCouponReleasedToInfoChannel(
          {
            id: txOutcome.coupon.id,
            code: txOutcome.coupon.code,
            name: txOutcome.coupon.name,
            description: txOutcome.coupon.description,
            discountType: txOutcome.coupon.discount_type,
            discountValue: txOutcome.coupon.discount_value,
            minPurchase: txOutcome.coupon.min_purchase,
            maxDiscount: txOutcome.coupon.max_discount,
            claimLimit: txOutcome.coupon.claim_limit,
            scopeType: txOutcome.coupon.scope_type,
            scopeId: txOutcome.coupon.scope_id,
            startsAt: txOutcome.coupon.starts_at,
            expiresAt: txOutcome.coupon.expires_at,
            status: txOutcome.coupon.status,
          },
          `acc-${params.requestId}`
        );
      } catch {
        // Do not fail Owner approval if channel notification enqueue fails
      }
    }

    if (
      txOutcome.request.requested_platform === 'TELEGRAM' &&
      txOutcome.request.requested_by_actor.startsWith('TG:')
    ) {
      const requesterTgId = txOutcome.request.requested_by_actor.slice(3).trim();
      if (requesterTgId && requesterTgId !== params.ownerActor.telegramUserId) {
        enqueueNotification({
          dedupeKey: `cpnreq-res-tg-${params.requestId}`,
          platform: 'TELEGRAM',
          recipientId: requesterTgId,
          messageType: 'COUPON_REQUEST_DECISION',
          payload: {
            text:
              txOutcome.status === 'APPROVED'
                ? `✅ Pengajuan Kupon ${params.requestId} DISETUJUI (ACC) oleh Owner.\nKode Kupon: ${txOutcome.request.coupon_code}`
                : `❌ Pengajuan Kupon ${params.requestId} DITOLAK oleh Owner.\nKode Kupon: ${txOutcome.request.coupon_code}`,
          },
          urgent: true,
        });
      }
    }
  }

  return txOutcome;
}

export function listCouponRequests(page = 1, limit = 25) {
  const db = getDb();
  const safePage = Math.max(1, page);
  const safeLimit = Math.min(100, Math.max(1, limit));
  const offset = (safePage - 1) * safeLimit;

  const total = (db.prepare('SELECT COUNT(*) as cnt FROM coupon_requests').get() as { cnt: number }).cnt;
  const rows = db
    .prepare('SELECT * FROM coupon_requests ORDER BY id DESC LIMIT ? OFFSET ?')
    .all(safeLimit, offset) as CouponRequestRow[];

  const items = rows.map((r) => {
    let parsedPayload: Partial<CreateCouponInput> = {};
    try {
      parsedPayload = JSON.parse(r.payload_json) as Partial<CreateCouponInput>;
    } catch {
      parsedPayload = {};
    }
    return {
      ...r,
      payload: parsedPayload,
    };
  });

  return {
    items,
    pagination: {
      page: safePage,
      limit: safeLimit,
      total,
      totalPages: Math.max(1, Math.ceil(total / safeLimit)),
    },
  };
}

export function updateCoupon(
  id: number,
  input: {
    name?: string;
    description?: string | null;
    discountType?: CouponDiscountType;
    discountValue?: number;
    minPurchase?: number;
    maxDiscount?: number | null;
    claimLimit?: number | null;
    perCustomerLimit?: number;
    startsAt?: string;
    expiresAt?: string;
    status?: 'ACTIVE' | 'INACTIVE';
  },
  actor: { id: string; role: string }
): CouponDbRow {
  const now = new Date().toISOString();
  const updated = withTransaction((txDb) => {
    const existing = txDb.prepare('SELECT * FROM coupons WHERE id = ?').get(id) as CouponDbRow | undefined;
    if (!existing) throw new Error('Kupon tidak ditemukan');

    const nextName = input.name !== undefined ? String(input.name).trim() : existing.name;
    if (!nextName) {
      throw new Error('Nama kupon wajib diisi');
    }

    const nextDiscountType = input.discountType ?? existing.discount_type;
    if (nextDiscountType !== 'FIXED' && nextDiscountType !== 'PERCENT') {
      throw new Error('Jenis diskon wajib FIXED atau PERCENT');
    }

    const nextDiscountValueRaw =
      input.discountValue !== undefined ? Number(input.discountValue) : existing.discount_value;
    if (!Number.isFinite(nextDiscountValueRaw) || nextDiscountValueRaw <= 0) {
      throw new Error('Nilai diskon harus lebih dari 0');
    }
    if (nextDiscountType === 'PERCENT' && nextDiscountValueRaw > 100) {
      throw new Error('Diskon persentase maksimal 100%');
    }
    const nextDiscountValue = Math.round(nextDiscountValueRaw);

    const nextMinPurchaseRaw =
      input.minPurchase !== undefined ? Number(input.minPurchase) : existing.min_purchase;
    if (!Number.isFinite(nextMinPurchaseRaw) || nextMinPurchaseRaw < 0) {
      throw new Error('Minimal pembelian tidak boleh negatif');
    }
    const nextMinPurchase = Math.round(nextMinPurchaseRaw);

    let nextMaxDiscount: number | null = existing.max_discount;
    if (input.maxDiscount !== undefined) {
      if (input.maxDiscount === null || Number(input.maxDiscount) === 0) {
        nextMaxDiscount = null;
      } else {
        const parsedMax = Number(input.maxDiscount);
        if (!Number.isFinite(parsedMax) || parsedMax < 0) {
          throw new Error('Maksimal diskon tidak boleh negatif');
        }
        nextMaxDiscount = Math.round(parsedMax);
      }
    }

    let nextClaimLimit: number | null = existing.claim_limit;
    if (input.claimLimit !== undefined) {
      if (input.claimLimit === null || Number(input.claimLimit) === 0) {
        nextClaimLimit = null;
      } else {
        const parsedLimit = Number(input.claimLimit);
        if (!Number.isFinite(parsedLimit) || parsedLimit < 1) {
          throw new Error('Batas klaim minimal 1');
        }
        nextClaimLimit = Math.round(parsedLimit);
      }
    }

    const nextStatus = input.status ?? existing.status;
    if (nextStatus !== 'ACTIVE' && nextStatus !== 'INACTIVE') {
      throw new Error('Status kupon wajib ACTIVE atau INACTIVE');
    }

    const startsAtRaw = input.startsAt ?? existing.starts_at;
    const expiresAtRaw = input.expiresAt ?? existing.expires_at;
    const startsMs = new Date(startsAtRaw).getTime();
    const expiresMs = new Date(expiresAtRaw).getTime();
    if (!Number.isFinite(startsMs) || !Number.isFinite(expiresMs) || expiresMs <= startsMs) {
      throw new Error('Waktu berakhir kupon harus lebih besar dari waktu mulai');
    }

    txDb
      .prepare(
        `UPDATE coupons
         SET name = ?, description = ?, discount_type = ?, discount_value = ?, min_purchase = ?,
             max_discount = ?, claim_limit = ?, per_customer_limit = 1, starts_at = ?, expires_at = ?,
             status = ?, updated_at = ?
         WHERE id = ?`
      )
      .run(
        nextName,
        input.description !== undefined ? input.description : existing.description,
        nextDiscountType,
        nextDiscountValue,
        nextMinPurchase,
        nextMaxDiscount,
        nextClaimLimit,
        new Date(startsMs).toISOString(),
        new Date(expiresMs).toISOString(),
        nextStatus,
        now,
        id
      );
    return txDb.prepare('SELECT * FROM coupons WHERE id = ?').get(id) as CouponDbRow;
  });

  recordAuditLog({
    actorId: actor.id,
    actorRole: actor.role,
    action: 'COUPON_UPDATED',
    targetType: 'COUPON',
    targetId: updated.code,
    details: { status: updated.status },
  });

  return updated;
}

export function deleteCouponSafely(id: number, actor: { id: string; role: string }): void {
  const db = getDb();
  const existing = db.prepare('SELECT * FROM coupons WHERE id = ?').get(id) as CouponDbRow | undefined;
  if (!existing) throw new Error('Kupon tidak ditemukan');

  const usages = (
    db.prepare('SELECT COUNT(*) as cnt FROM coupon_usages WHERE coupon_id = ?').get(id) as { cnt: number }
  ).cnt;

  if (usages > 0) {
    throw new Error('Kupon sudah memiliki riwayat penggunaan. Nonaktifkan kupon alih-alih menghapusnya.');
  }

  withTransaction((txDb) => {
    txDb.prepare('DELETE FROM coupons WHERE id = ?').run(id);
  });

  recordAuditLog({
    actorId: actor.id,
    actorRole: actor.role,
    action: 'COUPON_DELETED',
    targetType: 'COUPON',
    targetId: existing.code,
  });
}

/**
 * Validates and atomically reserves a coupon inside an existing database transaction.
 * Prevents race conditions when multiple customers claim the last remaining slot simultaneously.
 */
export function validateAndClaimCouponInTx(
  txDb: import('better-sqlite3').Database,
  params: {
    code: string;
    customerId: number;
    transactionId: string;
    sellingPrice: number;
    productId: number;
    categoryId: number | null;
  }
): { couponId: number; couponCode: string; discountAmount: number } {
  const row = txDb
    .prepare('SELECT * FROM coupons WHERE UPPER(code) = UPPER(?)')
    .get(params.code.trim()) as CouponDbRow | undefined;

  if (!row) {
    throw new Error('Kode kupon tidak ditemukan');
  }

  const usageCount = (
    txDb
      .prepare('SELECT COUNT(*) as cnt FROM coupon_usages WHERE coupon_id = ? AND customer_id = ?')
      .get(row.id, params.customerId) as { cnt: number }
  ).cnt;

  const evalResult = evaluateCoupon({
    coupon: toDomainCoupon(row),
    sellingPrice: params.sellingPrice,
    productId: params.productId,
    categoryId: params.categoryId,
    customerUsageCount: usageCount,
  });

  if (!evalResult.valid) {
    throw new Error(evalResult.reason || 'Kupon tidak memenuhi syarat');
  }

  // Atomic conditional increment guarding claim_limit against concurrent claims
  const updateRes = txDb
    .prepare(
      `UPDATE coupons
       SET claimed_count = claimed_count + 1, updated_at = ?
       WHERE id = ? AND (claim_limit IS NULL OR claimed_count < claim_limit)`
    )
    .run(new Date().toISOString(), row.id);

  if (updateRes.changes === 0) {
    throw new Error('Kuota klaim kupon sudah habis');
  }

  txDb
    .prepare(
      `INSERT INTO coupon_usages (coupon_id, customer_id, transaction_id, discount_amount, created_at)
       VALUES (?, ?, ?, ?, ?)`
    )
    .run(row.id, params.customerId, params.transactionId, evalResult.discountAmount, new Date().toISOString());

  return {
    couponId: row.id,
    couponCode: row.code,
    discountAmount: evalResult.discountAmount,
  };
}

/**
 * Releases any reserved coupon usage for a cancelled/expired/failed/refunded transaction.
 * Idempotent: safe to call multiple times for the same transactionId.
 */
export function releaseCouponUsageForTransactionInTx(
  txDb: import('better-sqlite3').Database,
  transactionId: string
): number {
  const usages = txDb
    .prepare('SELECT id, coupon_id FROM coupon_usages WHERE transaction_id = ?')
    .all(transactionId) as Array<{ id: number; coupon_id: number }>;

  if (usages.length === 0) return 0;

  const deleteUsage = txDb.prepare('DELETE FROM coupon_usages WHERE id = ?');
  const decrementClaimed = txDb.prepare(
    `UPDATE coupons
     SET claimed_count = CASE WHEN claimed_count > 0 THEN claimed_count - 1 ELSE 0 END,
         updated_at = ?
     WHERE id = ?`
  );
  const now = new Date().toISOString();
  let released = 0;

  for (const usage of usages) {
    const delRes = deleteUsage.run(usage.id);
    if (delRes.changes > 0) {
      decrementClaimed.run(now, usage.coupon_id);
      released++;
    }
  }

  return released;
}

export function previewCouponReadOnly(params: {
  code: string;
  customerId?: number | null;
  sellingPrice: number;
  productId: number;
  categoryId: number | null;
}): { couponCode: string; discountAmount: number } {
  const db = getDb();
  const row = db
    .prepare('SELECT * FROM coupons WHERE UPPER(code) = UPPER(?)')
    .get(params.code.trim()) as CouponDbRow | undefined;

  if (!row) {
    throw new Error('Kode kupon tidak ditemukan');
  }

  const usageCount = params.customerId
    ? (
        db
          .prepare('SELECT COUNT(*) as cnt FROM coupon_usages WHERE coupon_id = ? AND customer_id = ?')
          .get(row.id, params.customerId) as { cnt: number }
      ).cnt
    : 0;

  const evalResult = evaluateCoupon({
    coupon: toDomainCoupon(row),
    sellingPrice: params.sellingPrice,
    productId: params.productId,
    categoryId: params.categoryId,
    customerUsageCount: usageCount,
  });

  if (!evalResult.valid) {
    throw new Error(evalResult.reason || 'Kupon tidak memenuhi syarat');
  }

  return {
    couponCode: row.code,
    discountAmount: evalResult.discountAmount,
  };
}

export function previewVoucherRedeem(params: {
  code: string;
  customerId?: number | null;
}): {
  ok: boolean;
  coupon?: {
    code: string;
    name: string;
    discountType: CouponDiscountType;
    discountValue: number;
    minPurchase: number;
    maxDiscount: number | null;
    expiresAt: string;
  };
  errorMessage?: string;
} {
  const cleaned = params.code.trim();
  if (!cleaned) {
    return { ok: false, errorMessage: 'Kode voucher tidak boleh kosong.' };
  }

  const db = getDb();
  const row = db
    .prepare('SELECT * FROM coupons WHERE UPPER(code) = UPPER(?)')
    .get(cleaned) as CouponDbRow | undefined;

  if (!row) {
    return { ok: false, errorMessage: `Kode voucher "${cleaned.toUpperCase()}" tidak ditemukan.` };
  }
  if (row.status !== 'ACTIVE') {
    return { ok: false, errorMessage: `Voucher "${row.code}" sedang tidak aktif.` };
  }

  const nowMs = Date.now();
  if (nowMs < new Date(row.starts_at).getTime()) {
    return { ok: false, errorMessage: `Voucher "${row.code}" belum masuk masa berlaku.` };
  }
  if (nowMs > new Date(row.expires_at).getTime()) {
    return { ok: false, errorMessage: `Voucher "${row.code}" sudah kedaluwarsa.` };
  }
  if (row.claim_limit !== null && row.claimed_count >= row.claim_limit) {
    return { ok: false, errorMessage: `Kuota klaim voucher "${row.code}" sudah habis.` };
  }

  if (params.customerId) {
    const usageCount = (
      db
        .prepare('SELECT COUNT(*) as cnt FROM coupon_usages WHERE coupon_id = ? AND customer_id = ?')
        .get(row.id, params.customerId) as { cnt: number }
    ).cnt;
    if (usageCount >= 1) {
      return {
        ok: false,
        errorMessage: `Voucher "${row.code}" hanya dapat digunakan 1× per akun dan sudah pernah Anda pakai.`,
      };
    }
  }

  return {
    ok: true,
    coupon: {
      code: row.code,
      name: row.name,
      discountType: row.discount_type,
      discountValue: row.discount_value,
      minPurchase: row.min_purchase,
      maxDiscount: row.max_discount,
      expiresAt: row.expires_at,
    },
  };
}


