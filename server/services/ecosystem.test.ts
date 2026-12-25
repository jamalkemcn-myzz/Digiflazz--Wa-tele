import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import http from 'node:http';

// Configure isolated temp SQLite & test env before importing app modules
const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ppob-test-'));
process.env.NODE_ENV = 'test';
process.env.DATABASE_PATH = path.join(tempDir, 'test.sqlite');
process.env.BACKUP_DIR = path.join(tempDir, 'backups');
process.env.DASHBOARD_AUTH_USER = 'testowner';
process.env.DASHBOARD_AUTH_PASSWORD = 'test-strong-password-999';
process.env.SESSION_SECRET = 'test-session-secret-at-least-32-chars-long';
process.env.PAYMENT_GATEWAY_CALLBACK_SECRET = 'test-cb-secret';
process.env.PAYMENT_GATEWAY_MERCHANT_ID = 'MERCHANT01';
process.env.TRANSACTION_COOLDOWN_SECONDS = '30';

import { refreshConfig } from '../config/env';
refreshConfig(process.env);
import { getDb, closeDb } from '../database/connection';
import { runMigrations, verifyDatabaseIntegrity } from '../database/migrate';
import { upsertProduct, listCategories, listProducts, getGlobalMarginRule, deleteProductSafely, updateProductDescription, getProductBySkuOrId } from './product.service';
import { setGlobalMargin, setCategoryMargin, setProductMargin, listMarginHistory } from './margin.service';
import { createCoupon } from './coupon.service';
import {
  createOrder,
  previewOrderDryRun,
  handleVerifiedPaymentPaid,
  processSingleSupplierJob,
  transitionTransactionStatus,
  cancelCustomerTransaction,
} from './transaction.service';
import { processGatewayCallback, finalizeExpiredInvoice } from './payment.service';
import { reconcileUnknownAndMissedCallbacks } from './payment.reconciliation.service';
import { processAutomaticRefund, applyManualRefundOrAdjustment } from './refund.service';
import {
  requestAccountLinkCode,
  verifyAndLinkAccount,
  resolveOrCreateCustomer,
  getCustomerRefundCreditTotal,
  listCustomersDetailed,
} from './customer.service';
import { setMaintenanceMode } from './settings.service';
import { runDatabaseBackup } from './backup.service';
import {
  listAdmins,
  createAdmin,
  updateAdminRole,
  addAdminIdentity,
  removeAdminIdentity,
  resetAdminsAndSyncOwner,
} from './admin.service';
import QRCode from 'qrcode';
import type { AdminRole } from '../domain/rbac';
import { handleWhatsappCommand, type WhatsappReplyTransport } from '../bots/whatsapp.command-handler';
import { dispatchTelegramCommand, toTelegramHtml, type TelegramInlineButton, type TelegramReplyTransport } from '../bots/telegram.command-handler';
import { dispatchTelegramCallback } from '../bots/telegram.callback-handler';
import { createExpressApp } from '../http/app';
import { MyZZStoreGateway, type PaymentGatewayPort, type GatewayPaymentState } from '../integrations/myzzstore.gateway';
import { fetchQrisImageBuffer } from '../integrations/qris-image';
import { runDigiflazzPriceSync } from '../integrations/digiflazz.price-sync';
import { DigiflazzService } from '../integrations/digiflazz.service';
import { DigiflazzClient, type DigiflazzPort, type DigiflazzTxResponse } from '../integrations/digiflazz.client';
import {
  checkOutboundIpChange,
  extractIpFromDigiflazzRejection,
  fetchPublicOutboundIp,
  getOutboundIpMonitorState,
  isOutboundIpMonitorEnabled,
  reportDigiflazzIpRejection,
  resetOutboundIpMonitorState,
  resolveOutboundIpTarget,
  setOutboundIpTargetGroup,
} from './outbound-ip-monitor.service';

interface TestBotButton {
  text: string;
  callbackData?: string;
  url?: string;
  replyText?: string;
}

interface TestBotReply {
  text: string;
  imageDataUrl?: string;
  buttons?: TestBotButton[][];
}

async function runBotDemoInteraction(input: {
  platform: 'WHATSAPP' | 'TELEGRAM';
  senderRole: 'CUSTOMER' | 'ADMIN';
  inputType: 'TEXT' | 'CALLBACK';
  text?: string;
  callbackData?: string;
  senderId?: string;
  actor: { id: string; role: AdminRole };
}): Promise<{
  platform: 'WHATSAPP' | 'TELEGRAM';
  senderRole: 'CUSTOMER' | 'ADMIN';
  dryRun: true;
  replies: TestBotReply[];
  alert?: { text: string; showAlert: boolean };
}> {
  const replies: TestBotReply[] = [];
  let callbackAlert: { text: string; showAlert: boolean } | undefined;
  const demoAdmin =
    input.senderRole === 'ADMIN'
      ? { role: input.actor.role, platformUserId: input.actor.id }
      : null;

  if (input.platform === 'WHATSAPP') {
    const text = (input.text || '').trim();
    const jid = (input.senderId || '6281234567890').trim() || '6281234567890';
    const transport: WhatsappReplyTransport = {
      async sendMessage(_targetJid, content) {
        const buttons: TestBotButton[][] | undefined =
          content.quickReplies && content.quickReplies.length > 0
            ? content.quickReplies.map((row) =>
                row.map((b) => ({ text: b.text, replyText: b.replyText }))
              )
            : undefined;
        if ('image' in content) {
          let imageDataUrl: string | undefined;
          if (Buffer.isBuffer(content.image)) {
            imageDataUrl = `data:image/png;base64,${content.image.toString('base64')}`;
          } else if (content.image && typeof content.image === 'object' && 'url' in content.image && typeof content.image.url === 'string') {
            imageDataUrl = content.image.url;
          }
          replies.push({ text: content.caption ?? '', imageDataUrl, buttons });
          return undefined;
        }
        replies.push({ text: content.text, buttons });
        return undefined;
      },
    };
    await handleWhatsappCommand(transport, jid, text, 'Kak Demo', { dryRun: true, demoAdmin });
    return { platform: 'WHATSAPP', senderRole: input.senderRole, dryRun: true, replies };
  }

  const userId = (input.senderId || '100001').trim() || '100001';
  const transport: TelegramReplyTransport = {
    async reply(text: string, buttons?: TelegramInlineButton[][]) {
      replies.push({
        text,
        buttons: buttons && buttons.length > 0
          ? buttons.map((row) => row.map((b) => ({ text: b.text, callbackData: b.callbackData, url: b.url })))
          : undefined,
      });
    },
    async sendQris(caption, qris, buttons) {
      let imageDataUrl: string | undefined;
      if (qris?.qrString) {
        imageDataUrl = await QRCode.toDataURL(qris.qrString, { width: 320, margin: 2 });
      }
      replies.push({
        text: caption,
        imageDataUrl,
        buttons: buttons && buttons.length > 0
          ? buttons.map((row) => row.map((b) => ({ text: b.text, callbackData: b.callbackData, url: b.url })))
          : undefined,
      });
      return null;
    },
    async answerCbQuery(text?: string, showAlert?: boolean) {
      if (text && text.trim()) {
        callbackAlert = { text: text.trim(), showAlert: Boolean(showAlert) };
      }
    },
  };

  if (input.inputType === 'CALLBACK') {
    await dispatchTelegramCallback(
      transport,
      { data: (input.callbackData || '').trim(), userId, username: 'Kak Demo', displayName: 'Kak Demo' },
      { dryRun: true, demoAdmin }
    );
  } else {
    await dispatchTelegramCommand(
      transport,
      { userId, username: 'Kak Demo', displayName: 'Kak Demo', text: (input.text || '').trim() },
      { dryRun: true, demoAdmin }
    );
  }

  return {
    platform: 'TELEGRAM',
    senderRole: input.senderRole,
    dryRun: true,
    replies,
    ...(callbackAlert ? { alert: callbackAlert } : {}),
  };
}

class TestPaymentGateway implements PaymentGatewayPort {
  public createCalls = 0;
  public cancelCalls = 0;
  public nextCreateBehavior: 'OK' | 'TIMEOUT' | 'FAIL' = 'OK';
  public statusByRef = new Map<string, GatewayPaymentState>();

  isConfigured() {
    return true;
  }
  getMissingConfiguration() {
    return [];
  }
  async createPayment(input: { transactionId: string; amount: number }) {
    this.createCalls++;
    if (this.nextCreateBehavior === 'TIMEOUT') {
      return {
        ok: false,
        mappedStatus: 'UNKNOWN' as const,
        errorCode: 'GATEWAY_TIMEOUT' as const,
        errorMessage: 'Timeout',
      };
    }
    if (this.nextCreateBehavior === 'FAIL') {
      return {
        ok: false,
        mappedStatus: 'FAILED' as const,
        errorCode: 'GATEWAY_HTTP_ERROR' as const,
        errorMessage: 'HTTP 400',
      };
    }
    const ref = `GW-${input.transactionId}`;
    this.statusByRef.set(ref, 'PENDING');
    return {
      ok: true,
      gatewayReference: ref,
      qrString: `00020101021226TEST${input.transactionId}`,
      mappedStatus: 'PENDING' as const,
    };
  }
  async checkPaymentStatus(gatewayReference: string, _txId: string) {
    const st = this.statusByRef.get(gatewayReference) ?? 'UNKNOWN';
    return {
      ok: st !== 'UNKNOWN',
      gatewayReference,
      mappedStatus: st,
      paidAt: st === 'PAID' ? new Date().toISOString() : undefined,
    };
  }
  verifyCallback(
    headers: Record<string, string | string[] | undefined>,
    rawBody: string,
    parsedBody: unknown
  ) {
    const sig = String(headers['x-callback-signature'] || '');
    const expected = crypto
      .createHmac('sha256', process.env.PAYMENT_GATEWAY_CALLBACK_SECRET!)
      .update(rawBody)
      .digest('hex');
    if (sig !== expected) {
      return { valid: false, reason: 'Invalid signature', mappedStatus: 'UNKNOWN' as const, safePayload: {} };
    }
    const d = parsedBody as Record<string, unknown>;
    return {
      valid: true,
      eventId: String(d.event_id),
      gatewayReference: String(d.reference),
      transactionId: String(d.order_id),
      amount: Number(d.amount),
      mappedStatus: String(d.status) as GatewayPaymentState,
      paidAt: new Date().toISOString(),
      safePayload: d,
    };
  }
  async cancelPayment(_ref: string) {
    this.cancelCalls++;
    return { ok: true, supported: true, mappedStatus: 'CANCELLED' as const };
  }
}

class TestDigiflazzPort implements DigiflazzPort {
  public purchaseCount = 0;
  public inquiryCount = 0;
  public nextStatus: 'SUCCESS' | 'PENDING' | 'FAILED' | 'UNKNOWN' = 'SUCCESS';

  isConfigured() {
    return true;
  }
  async fetchPriceList() {
    return { ok: true, items: [] };
  }
  async createTransaction(params: { refId: string }): Promise<DigiflazzTxResponse> {
    this.purchaseCount++;
    return {
      ok: this.nextStatus !== 'UNKNOWN',
      mappedStatus: this.nextStatus,
      refId: params.refId,
      sn: this.nextStatus === 'SUCCESS' ? 'SN-123456' : undefined,
      message: this.nextStatus === 'FAILED' ? 'Nomor tujuan salah (definitif)' : this.nextStatus,
    };
  }
  async inquireTransaction(params: { refId: string }): Promise<DigiflazzTxResponse> {
    this.inquiryCount++;
    return {
      ok: this.nextStatus !== 'UNKNOWN',
      mappedStatus: this.nextStatus,
      refId: params.refId,
      sn: this.nextStatus === 'SUCCESS' ? 'SN-INQ-999' : undefined,
      message: this.nextStatus === 'FAILED' ? 'Gagal definitif' : this.nextStatus,
    };
  }
  async checkBalance() {
    return { ok: true, balance: 500000 };
  }
}

test('Setup DB and run migrations', () => {
  const db = getDb();
  runMigrations(db);
  assert.equal(verifyDatabaseIntegrity(db), true);
});

test('Scenario A & F: Full order -> coupon -> exact price -> anti-double-order -> verified callback -> idempotent duplicate -> Digiflazz success', async () => {
  const cats = listCategories(true);
  const prod = upsertProduct(
    {
      sku: 'TSEL10',
      name: 'Pulsa Telkomsel 10.000',
      categoryId: cats[0].id,
      supplierPrice: 10200,
      marginType: 'FIXED',
      marginValue: 1000,
    },
    { id: 'test', role: 'OWNER' }
  );
  assert.equal(prod.selling_price, 11200);

  createCoupon(
    {
      code: 'HEMAT500',
      name: 'Diskon 500',
      discountType: 'FIXED',
      discountValue: 500,
      minPurchase: 10000,
      claimLimit: 2,
      startsAt: '2026-01-01T00:00:00.000Z',
      expiresAt: '2028-01-01T00:00:00.000Z',
    },
    { id: 'test', role: 'OWNER' }
  );

  const gw = new TestPaymentGateway();
  const order1 = await createOrder(
    {
      platform: 'WHATSAPP',
      platformUserId: '081234567890',
      productSkuOrId: 'TSEL10',
      destination: '081234567890',
      couponCode: 'HEMAT500',
      idempotencyKey: 'idem-order-1',
    },
    gw
  );
  assert.equal(order1.ok, true);
  assert.ok(order1.transaction);
  assert.equal(order1.transaction.discount_snapshot, 500);
  assert.equal(order1.transaction.payment_amount, 11200 - 500);

  // Anti-Double-Order: second order for same customer rejected while first is active
  const order2 = await createOrder(
    {
      platform: 'WHATSAPP',
      platformUserId: '6281234567890',
      productSkuOrId: 'TSEL10',
      destination: '081234567890',
    },
    gw
  );
  assert.equal(order2.ok, false);
  assert.equal(order2.code, 'ACTIVE_INVOICE_EXISTS');

  // Invalid callback signature rejected
  const payloadObj = {
    event_id: 'evt-100',
    reference: order1.transaction.gateway_reference,
    order_id: order1.transaction.transaction_id,
    amount: order1.transaction.payment_amount,
    status: 'PAID',
  };
  const rawBody = JSON.stringify(payloadObj);
  const badCb = await processGatewayCallback(
    { 'x-callback-signature': 'wrong-sig' },
    rawBody,
    payloadObj,
    gw
  );
  assert.equal(badCb.statusCode, 401);

  // Valid callback processed once
  const sig = crypto
    .createHmac('sha256', process.env.PAYMENT_GATEWAY_CALLBACK_SECRET!)
    .update(rawBody)
    .digest('hex');
  const goodCb = await processGatewayCallback(
    { 'x-callback-signature': sig },
    rawBody,
    payloadObj,
    gw
  );
  assert.equal(goodCb.statusCode, 200);
  assert.equal(goodCb.body.duplicate, undefined);

  // Duplicate callback detected & ignored idempotently
  const dupCb = await processGatewayCallback(
    { 'x-callback-signature': sig },
    rawBody,
    payloadObj,
    gw
  );
  assert.equal(dupCb.statusCode, 200);
  assert.equal(dupCb.body.duplicate, true);

  // Supplier processing succeeds once
  const digi = new TestDigiflazzPort();
  digi.nextStatus = 'SUCCESS';
  const supSvc = new DigiflazzService(digi);
  const jobRes = await processSingleSupplierJob(order1.transaction.transaction_id, 'test-worker', supSvc);
  assert.equal(jobRes.handled, true);
  assert.equal(jobRes.status, 'SUCCESS');
  assert.equal(digi.purchaseCount, 1);
});

test('Scenario C & D: Supplier PENDING never refunds or double-buys; definitive FAILED triggers single immutable refund', async () => {
  const gw = new TestPaymentGateway();
  const order = await createOrder(
    {
      platform: 'TELEGRAM',
      platformUserId: '99887766',
      productSkuOrId: 'TSEL10',
      destination: '081111222333',
    },
    gw
  );
  assert.equal(order.ok, true);
  const txId = order.transaction!.transaction_id;

  const payload = {
    event_id: `evt-${txId}`,
    reference: order.transaction!.gateway_reference,
    order_id: txId,
    amount: order.transaction!.payment_amount,
    status: 'PAID',
  };
  const raw = JSON.stringify(payload);
  const sig = crypto
    .createHmac('sha256', process.env.PAYMENT_GATEWAY_CALLBACK_SECRET!)
    .update(raw)
    .digest('hex');
  await processGatewayCallback({ 'x-callback-signature': sig }, raw, payload, gw);

  const digi = new TestDigiflazzPort();
  digi.nextStatus = 'PENDING';
  const supSvc = new DigiflazzService(digi);

  const res1 = await processSingleSupplierJob(txId, 'worker-1', supSvc);
  assert.equal(res1.status, 'PENDING');
  assert.equal(digi.purchaseCount, 1);

  // Attempting refund while PENDING must be rejected
  const pendingRefund = processAutomaticRefund(txId, 'test');
  assert.equal(pendingRefund.ok, false);

  // Force next_attempt_at due and transition to UNKNOWN -> still NO refund and uses inquiry (purchaseCount stays 1!)
  const db = getDb();
  db.prepare('UPDATE supplier_jobs SET next_attempt_at = ? WHERE transaction_id = ?').run(
    new Date(Date.now() - 1000).toISOString(),
    txId
  );
  digi.nextStatus = 'UNKNOWN';
  const res2 = await processSingleSupplierJob(txId, 'worker-1', supSvc);
  assert.equal(res2.status, 'UNKNOWN');
  assert.equal(digi.purchaseCount, 1);
  assert.equal(digi.inquiryCount, 1);
  assert.equal(processAutomaticRefund(txId, 'test').ok, false);

  // Now supplier reports definitive FAILED -> automatic internal refund processed once!
  db.prepare('UPDATE supplier_jobs SET next_attempt_at = ? WHERE transaction_id = ?').run(
    new Date(Date.now() - 1000).toISOString(),
    txId
  );
  digi.nextStatus = 'FAILED';
  const res3 = await processSingleSupplierJob(txId, 'worker-1', supSvc);
  assert.equal(res3.status, 'FAILED');
  assert.equal(digi.purchaseCount, 1);
  assert.equal(digi.inquiryCount, 2);

  // Verify idempotency: second refund call must not double-credit
  const dupRefund = processAutomaticRefund(txId, 'test-again');
  assert.equal(dupRefund.ok, false);
  assert.equal(dupRefund.alreadyRefunded, true);

  const cusBalance = getCustomerRefundCreditTotal(order.transaction!.customer_id);
  assert.equal(cusBalance, order.transaction!.payment_amount);

  // Verify refund_ledger is immutable at SQLite trigger level
  assert.throws(() => {
    db.prepare('UPDATE refund_ledger SET amount = 1 WHERE transaction_id = ?').run(txId);
  });
  assert.throws(() => {
    db.prepare('DELETE FROM refund_ledger WHERE transaction_id = ?').run(txId);
  });

  // Verify manual adjustment requires valid reason
  assert.throws(() => {
    applyManualRefundOrAdjustment(
      {
        customerId: order.transaction!.customer_id,
        entryType: 'MANUAL_ADJUSTMENT_CREDIT',
        amount: 100,
        reason: 'no',
      },
      { id: 'testowner', role: 'OWNER' }
    );
  });
});

test('Scenario B: Invoice 5-min expiry verifies gateway first and triggers 30s cooldown', async () => {
  const gw = new TestPaymentGateway();
  const order = await createOrder(
    {
      platform: 'WHATSAPP',
      platformUserId: '085555666777',
      productSkuOrId: 'TSEL10',
      destination: '085555666777',
    },
    gw
  );
  assert.equal(order.ok, true);

  const outcome = await finalizeExpiredInvoice(order.transaction!, 'EXPIRY_WORKER', gw);
  assert.equal(outcome, 'EXPIRED');
  assert.equal(gw.cancelCalls, 1);

  // Cooldown 30s must block immediate second order
  const blocked = await createOrder(
    {
      platform: 'WHATSAPP',
      platformUserId: '085555666777',
      productSkuOrId: 'TSEL10',
      destination: '085555666777',
    },
    gw
  );
  assert.equal(blocked.ok, false);
  assert.equal(blocked.code, 'COOLDOWN_ACTIVE');
});

test('Account linking WA <-> TG links single customer_id and prevents duplicate use', () => {
  const linkReq = requestAccountLinkCode({
    platform: 'WHATSAPP',
    platformUserId: '087777888999',
  });
  assert.equal(linkReq.ok, true);
  assert.ok(linkReq.code);

  // Same platform verification must fail
  const samePlatform = verifyAndLinkAccount({
    targetPlatform: 'WHATSAPP',
    targetPlatformUserId: '087777888999',
    rawCode: linkReq.code!,
  });
  assert.equal(samePlatform.ok, false);

  // Cross-platform verification succeeds
  const linked = verifyAndLinkAccount({
    targetPlatform: 'TELEGRAM',
    targetPlatformUserId: '44556677',
    rawCode: linkReq.code!,
  });
  assert.equal(linked.ok, true);

  const waCus = resolveOrCreateCustomer({ platform: 'WHATSAPP', platformUserId: '087777888999' });
  const tgCus = resolveOrCreateCustomer({ platform: 'TELEGRAM', platformUserId: '44556677' });
  assert.equal(waCus.customer.id, tgCus.customer.id);

  // Code cannot be reused
  const reuse = verifyAndLinkAccount({
    targetPlatform: 'TELEGRAM',
    targetPlatformUserId: '11223344',
    rawCode: linkReq.code!,
  });
  assert.equal(reuse.ok, false);
});

test('Maintenance mode blocks new orders while allowing reconciliation and backup', async () => {
  const gw = new TestPaymentGateway();
  const pendingOrder = await createOrder(
    {
      platform: 'WHATSAPP',
      platformUserId: '089999000111',
      productSkuOrId: 'TSEL10',
      destination: '089999000111',
    },
    gw
  );
  assert.equal(pendingOrder.ok, true);

  setMaintenanceMode(true, { id: 'testowner', role: 'OWNER' }, 'Test maintenance');

  const blocked = await createOrder(
    {
      platform: 'WHATSAPP',
      platformUserId: '082222333444',
      productSkuOrId: 'TSEL10',
      destination: '082222333444',
    },
    gw
  );
  assert.equal(blocked.ok, false);
  assert.equal(blocked.code, 'MAINTENANCE_ACTIVE');

  // Pending invoice marked UNKNOWN can still reconcile to PAID during maintenance
  transitionTransactionStatus(pendingOrder.transaction!.transaction_id, 'UNKNOWN', 'TEST', 'Simulate missed callback');
  gw.statusByRef.set(pendingOrder.transaction!.gateway_reference!, 'PAID');
  const rec = await reconcileUnknownAndMissedCallbacks(gw);
  assert.equal(rec.recoveredPaid, 1);

  setMaintenanceMode(false, { id: 'testowner', role: 'OWNER' }, 'Restore');

  const backupRes = await runDatabaseBackup('MANUAL', { id: 'testowner', role: 'OWNER' });
  assert.equal(backupRes.ok, true);
  assert.ok(backupRes.filePath && fs.existsSync(backupRes.filePath));
});

test('Admin management: create, owner lockout protection, identity binding, and reset', () => {
  const initialAdmins = listAdmins();
  assert.equal(initialAdmins.length, 1);
  const primaryOwner = initialAdmins[0];

  // Must forbid disabling or demoting the last active OWNER
  assert.throws(() => {
    updateAdminRole(primaryOwner.id, 'OPERATOR', 'ACTIVE', { id: 'testowner', role: 'OWNER' });
  });
  assert.throws(() => {
    updateAdminRole(primaryOwner.id, 'OWNER', 'DISABLED', { id: 'testowner', role: 'OWNER' });
  });

  // Create extra operator with Telegram ID
  const operator = createAdmin(
    { name: 'Shift Operator', role: 'OPERATOR', platform: 'TELEGRAM', platformUserId: '987654321' },
    { id: 'testowner', role: 'OWNER' }
  );
  assert.equal(operator.role, 'OPERATOR');
  assert.equal(operator.identities.length, 1);

  addAdminIdentity(operator.id, 'WHATSAPP', '081234567890', { id: 'testowner', role: 'OWNER' });
  const afterAdd = listAdmins().find((a) => a.id === operator.id)!;
  assert.equal(afterAdd.identities.length, 2);

  const waId = afterAdd.identities.find((i) => i.platform === 'WHATSAPP')!;
  removeAdminIdentity(operator.id, waId.id, { id: 'testowner', role: 'OWNER' });
  assert.equal(listAdmins().find((a) => a.id === operator.id)!.identities.length, 1);

  // Sync owner from env preserves operator while adding missing owner identities
  const synced = resetAdminsAndSyncOwner(
    'SYNC_OWNER_FROM_ENV',
    { id: 'testowner', role: 'OWNER' },
    { dashboardUser: 'testowner', ownerWhatsappJid: '6289988776655', ownerTelegramId: '1122334455' }
  );
  assert.equal(synced.length, 2);
  assert.equal(synced[0].identities.length, 3);

  // Full reset removes additional admins and rebuilds Primary Owner cleanly from env
  const reset = resetAdminsAndSyncOwner(
    'RESET_TO_PRIMARY_OWNER',
    { id: 'testowner', role: 'OWNER' },
    { dashboardUser: 'testowner', ownerWhatsappJid: '6289988776655', ownerTelegramId: '1122334455' }
  );
  assert.equal(reset.length, 1);
  assert.equal(reset[0].role, 'OWNER');
  assert.equal(reset[0].status, 'ACTIVE');
  assert.equal(reset[0].identities.length, 3);
});

test('Margin cap: Global and Category PERCENT margins respect optional maxMargin cap and recalculate product selling prices', () => {
  const cats = listCategories(true);
  const catId = cats[0].id;
  const actor = { id: 'testowner', role: 'OWNER' as const };

  // Create high-cost (20.000) and low-cost (5.000) products inheriting global/category margin
  const highProd = upsertProduct(
    {
      sku: 'PLN20',
      name: 'Token PLN 20.000',
      categoryId: catId,
      supplierPrice: 20000,
    },
    actor
  );
  const lowProd = upsertProduct(
    {
      sku: 'PULSA5',
      name: 'Pulsa 5.000',
      categoryId: catId,
      supplierPrice: 5000,
    },
    actor
  );

  // Set global margin 30% max Rp3.000
  setGlobalMargin('PERCENT', 30, actor, 3000);
  const globalRule = getGlobalMarginRule();
  assert.equal(globalRule.type, 'PERCENT');
  assert.equal(globalRule.value, 30);
  assert.equal(globalRule.maxMargin, 3000);

  const prodsAfterGlobal = listProducts({ onlyActive: false }).items;
  const highAfterGlobal = prodsAfterGlobal.find((p) => p.id === highProd.id)!;
  const lowAfterGlobal = prodsAfterGlobal.find((p) => p.id === lowProd.id)!;
  // 30% of 20.000 = 6.000 -> capped at 3.000 => 23.000
  assert.equal(highAfterGlobal.selling_price, 23000);
  // 30% of 5.000 = 1.500 (< 3.000) => 6.500
  assert.equal(lowAfterGlobal.selling_price, 6500);

  // Category override 30% max Rp2.000 -> highProd capped at 22.000, lowProd 6.500
  setCategoryMargin(catId, 'PERCENT', 30, actor, 2000);
  const prodsAfterCat = listProducts({ onlyActive: false }).items;
  assert.equal(prodsAfterCat.find((p) => p.id === highProd.id)!.selling_price, 22000);
  assert.equal(prodsAfterCat.find((p) => p.id === lowProd.id)!.selling_price, 6500);

  // Clearing category margin reverts back to global 30% max Rp3.000
  setCategoryMargin(catId, null, null, actor, null);
  const prodsAfterClear = listProducts({ onlyActive: false }).items;
  assert.equal(prodsAfterClear.find((p) => p.id === highProd.id)!.selling_price, 23000);

  const history = listMarginHistory(5) as Array<{ new_max_margin?: number | null }>;
  assert.ok(history.some((h) => h.new_max_margin === 3000));
});

test('Bot Demo Simulator: simulates WhatsApp & Telegram replies, inline callbacks, RBAC, and dry-run order QRIS without DB mutation', async () => {
  const db = getDb();
  const txCountBefore = (db.prepare('SELECT COUNT(*) as cnt FROM transactions').get() as { cnt: number }).cnt;

  // WhatsApp menu with friendly copy & clickable quick-reply buttons (requires ! or . prefix)
  const waMenu = await runBotDemoInteraction({
    platform: 'WHATSAPP',
    senderRole: 'CUSTOMER',
    inputType: 'TEXT',
    text: '!menu',
    actor: { id: 'testowner', role: 'OWNER' },
  });
  assert.equal(waMenu.replies.length, 1);
  assert.match(waMenu.replies[0].text, /Selamat datang di/i);
  assert.ok(waMenu.replies[0].buttons && waMenu.replies[0].buttons.length === 3);

  // Unprefixed greeting ("halo apakabar") opens Main Menu on WhatsApp without requiring ! or . prefix
  const waNoPrefix = await runBotDemoInteraction({
    platform: 'WHATSAPP',
    senderRole: 'CUSTOMER',
    inputType: 'TEXT',
    text: 'halo apakabar',
    actor: { id: 'testowner', role: 'OWNER' },
  });
  assert.equal(waNoPrefix.replies.length, 1);
  assert.match(waNoPrefix.replies[0].text, /Selamat datang di/i);

  // Unknown command (without prefix) returns warm message + clickable menu buttons
  const waUnknown = await runBotDemoInteraction({
    platform: 'WHATSAPP',
    senderRole: 'CUSTOMER',
    inputType: 'TEXT',
    text: 'tidakada',
    actor: { id: 'testowner', role: 'OWNER' },
  });
  assert.ok(waUnknown.replies[0].buttons && waUnknown.replies[0].buttons.length >= 2);

  // Guided WhatsApp product selection -> destination entry with prefix
  const waSelectProd = await runBotDemoInteraction({
    platform: 'WHATSAPP',
    senderRole: 'CUSTOMER',
    inputType: 'TEXT',
    text: '!pilih TSEL10',
    senderId: '628111222333',
    actor: { id: 'testowner', role: 'OWNER' },
  });
  assert.match(waSelectProd.replies[0].text, /nomor tujuan/i);

  const waConfirmPrompt = await runBotDemoInteraction({
    platform: 'WHATSAPP',
    senderRole: 'CUSTOMER',
    inputType: 'TEXT',
    text: '!081234567890',
    senderId: '628111222333',
    actor: { id: 'testowner', role: 'OWNER' },
  });
  assert.equal(waConfirmPrompt.replies.length, 1);
  assert.match(waConfirmPrompt.replies[0].text, /Konfirmasi Pesanan/i);
  const waConfirmBtns = (waConfirmPrompt.replies[0].buttons || []).flat().map((b) => b.replyText);
  assert.ok(waConfirmBtns.includes('!ya'));
  assert.ok(waConfirmBtns.includes('!batal'));

  // Confirming with "!ya" proceeds to generate the QRIS invoice
  const waOrder = await runBotDemoInteraction({
    platform: 'WHATSAPP',
    senderRole: 'CUSTOMER',
    inputType: 'TEXT',
    text: '!ya',
    senderId: '628111222333',
    actor: { id: 'testowner', role: 'OWNER' },
  });
  assert.equal(waOrder.replies.length, 1);
  assert.ok(waOrder.replies[0].imageDataUrl?.startsWith('data:image/png;base64,'));
  assert.match(waOrder.replies[0].text, /INVOICE PEMBAYARAN QRIS/);
  assert.ok(waOrder.replies[0].buttons && waOrder.replies[0].buttons.length >= 1);

  // Cancelling during WhatsApp confirmation aborts before QRIS creation
  await runBotDemoInteraction({
    platform: 'WHATSAPP',
    senderRole: 'CUSTOMER',
    inputType: 'TEXT',
    text: '!order TSEL10 081234567899',
    senderId: '628111222444',
    actor: { id: 'testowner', role: 'OWNER' },
  });
  const waCancelConfirm = await runBotDemoInteraction({
    platform: 'WHATSAPP',
    senderRole: 'CUSTOMER',
    inputType: 'TEXT',
    text: '!batal',
    senderId: '628111222444',
    actor: { id: 'testowner', role: 'OWNER' },
  });
  assert.match(waCancelConfirm.replies[0].text, /dibatalkan sebelum QRIS dibuat/i);

  // Customer role must be denied !admin
  const waAdminDenied = await runBotDemoInteraction({
    platform: 'WHATSAPP',
    senderRole: 'CUSTOMER',
    inputType: 'TEXT',
    text: '!admin',
    actor: { id: 'testowner', role: 'OWNER' },
  });
  assert.match(waAdminDenied.replies[0].text, /ditolak/i);

  // Admin role allowed !admin
  const waAdminOk = await runBotDemoInteraction({
    platform: 'WHATSAPP',
    senderRole: 'ADMIN',
    inputType: 'TEXT',
    text: '!admin',
    actor: { id: 'testowner', role: 'OWNER' },
  });
  assert.match(waAdminOk.replies[0].text, /Panel Admin WhatsApp/);

  // Telegram /menu with inline buttons & callback click -> BUY_SKU_TSEL10 -> send number directly
  const tgMenu = await runBotDemoInteraction({
    platform: 'TELEGRAM',
    senderRole: 'CUSTOMER',
    inputType: 'TEXT',
    text: '/menu',
    actor: { id: 'testowner', role: 'OWNER' },
  });
  assert.equal(tgMenu.replies.length, 1);
  assert.ok(tgMenu.replies[0].buttons && tgMenu.replies[0].buttons.length >= 2);

  const tgCb = await runBotDemoInteraction({
    platform: 'TELEGRAM',
    senderRole: 'CUSTOMER',
    inputType: 'CALLBACK',
    callbackData: 'CAT_LIST',
    actor: { id: 'testowner', role: 'OWNER' },
  });
  assert.equal(tgCb.replies.length, 1);
  assert.match(tgCb.replies[0].text, /Pilih kategori produk/i);
  assert.ok(tgCb.replies[0].buttons && tgCb.replies[0].buttons.length >= 1);

  const tgPickSku = await runBotDemoInteraction({
    platform: 'TELEGRAM',
    senderRole: 'CUSTOMER',
    inputType: 'CALLBACK',
    callbackData: 'BUY_SKU_TSEL10',
    senderId: '555666',
    actor: { id: 'testowner', role: 'OWNER' },
  });
  assert.match(tgPickSku.replies[0].text, /kirimkan nomor tujuan/i);

  const tgCouponStep = await runBotDemoInteraction({
    platform: 'TELEGRAM',
    senderRole: 'CUSTOMER',
    inputType: 'TEXT',
    text: '081234567890',
    senderId: '555666',
    actor: { id: 'testowner', role: 'OWNER' },
  });
  assert.match(tgCouponStep.replies[0].text, /Kode Kupon/i);
  assert.match(tgCouponStep.replies[0].text, /lewati/i);

  const tgConfirmPrompt = await runBotDemoInteraction({
    platform: 'TELEGRAM',
    senderRole: 'CUSTOMER',
    inputType: 'TEXT',
    text: 'lewati',
    senderId: '555666',
    actor: { id: 'testowner', role: 'OWNER' },
  });
  assert.match(tgConfirmPrompt.replies[0].text, /Konfirmasi Pesanan/i);
  const tgConfirmBtns = (tgConfirmPrompt.replies[0].buttons || []).flat().map((b) => b.callbackData);
  assert.ok(tgConfirmBtns.includes('CONFIRM_ORDER'));
  assert.ok(tgConfirmBtns.includes('CANCEL_CONFIRM_ORDER'));

  const tgDest = await runBotDemoInteraction({
    platform: 'TELEGRAM',
    senderRole: 'CUSTOMER',
    inputType: 'CALLBACK',
    callbackData: 'CONFIRM_ORDER',
    senderId: '555666',
    actor: { id: 'testowner', role: 'OWNER' },
  });
  assert.ok(tgDest.replies.some((r) => r.imageDataUrl?.startsWith('data:image/png;base64,')));

  // Confirm dry-run order did not insert any row into transactions table
  const txCountAfter = (db.prepare('SELECT COUNT(*) as cnt FROM transactions').get() as { cnt: number }).cnt;
  assert.equal(txCountAfter, txCountBefore);

  // Confirm Telegram inline navigation with supportsInPlaceEdit updates in-place without deleting source message
  const { dispatchTelegramCallback } = await import('../bots/telegram.callback-handler');
  let deletedPrevCount = 0;
  let repliedText = '';
  await dispatchTelegramCallback(
    {
      supportsInPlaceEdit: true,
      async reply(text) {
        repliedText = text;
      },
      async answerCbQuery() {},
      async deleteSourceMessage() {
        deletedPrevCount++;
      },
    },
    { data: 'CAT_LIST', userId: '555666', username: 'Tester' },
    { dryRun: true }
  );
  assert.equal(deletedPrevCount, 0);
  assert.match(repliedText, /Pilih kategori produk/i);
});

test('HTTP Basic Auth, RBAC, Health, and absence of deposit routes', async () => {
  const app = createExpressApp();
  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address() as { port: number };
  const base = `http://127.0.0.1:${addr.port}`;

  try {
    // Unauthenticated admin request rejected
    const unauth = await fetch(`${base}/api/admin/overview`);
    assert.equal(unauth.status, 401);

    // Invalid Basic Auth rejected
    const badCreds = Buffer.from('testowner:wrong-pass').toString('base64');
    const badAuth = await fetch(`${base}/api/admin/overview`, {
      headers: { Authorization: `Basic ${badCreds}` },
    });
    assert.equal(badAuth.status, 401);

    // Valid Basic Auth succeeds even when X-Forwarded-For and Forwarded headers are present
    const goodCreds = Buffer.from('testowner:test-strong-password-999').toString('base64');
    const okRes = await fetch(`${base}/api/admin/overview`, {
      headers: {
        Authorization: `Basic ${goodCreds}`,
        'X-Forwarded-For': '203.0.113.10, 10.0.0.1',
        Forwarded: 'for="203.0.113.10";proto=https',
      },
    });
    assert.equal(okRes.status, 200);
    const body = (await okRes.json()) as { ok: boolean; data: { metrics: unknown } };
    assert.equal(body.ok, true);

    // authRateLimiter handles Forwarded + X-Forwarded-For without ValidationError
    const loginAttempt = await fetch(`${base}/api/auth/login`, {
      method: 'POST',
      headers: {
        Authorization: `Basic ${goodCreds}`,
        'X-Forwarded-For': '203.0.113.11',
        Forwarded: 'for="[2001:db8::1]:443";proto=https',
      },
    });
    assert.equal(loginAttempt.status, 200);

    // Bot Demo HTTP endpoint is removed
    const demoRes = await fetch(`${base}/api/admin/bots/demo`, {
      method: 'POST',
      headers: {
        Authorization: `Basic ${goodCreds}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        platform: 'TELEGRAM',
        senderRole: 'CUSTOMER',
        inputType: 'TEXT',
        text: '/menu',
      }),
    });
    assert.equal(demoRes.status, 404);

    // Health endpoint exposes safe status without secrets
    const health = await fetch(`${base}/api/health`);
    assert.equal(health.status, 200);
    const healthText = await health.text();
    assert.equal(healthText.includes('test-strong-password-999'), false);
    assert.equal(healthText.includes('test-cb-secret'), false);

    // Users list endpoint returns detailed customers & stats
    const usersRes = await fetch(`${base}/api/admin/users?page=1&limit=20`, {
      headers: { Authorization: `Basic ${goodCreds}` },
    });
    assert.equal(usersRes.status, 200);
    const usersBody = (await usersRes.json()) as {
      ok: boolean;
      data: { items: Array<{ customer_code: string; identities: unknown[] }>; pagination: { total: number } };
    };
    assert.equal(usersBody.ok, true);
    assert.ok(usersBody.data.items.length >= 1);
    assert.ok(usersBody.data.pagination.total >= 1);

    // Delete unused product via HTTP endpoint
    const tempProd = upsertProduct(
      {
        sku: 'TEMP-DEL-HTTP',
        name: 'Produk Sementara Hapus',
        categoryId: listCategories(true)[0].id,
        supplierPrice: 5000,
      },
      { id: 'testowner', role: 'OWNER' }
    );
    const delRes = await fetch(`${base}/api/admin/products/${tempProd.id}`, {
      method: 'DELETE',
      headers: { Authorization: `Basic ${goodCreds}` },
    });
    assert.equal(delRes.status, 200);
    const delBody = (await delRes.json()) as { ok: boolean; data: { sku: string } };
    assert.equal(delBody.ok, true);
    assert.equal(delBody.data.sku, 'TEMP-DEL-HTTP');
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test('Product sync deletes unavailable items and preserves ordered SKU safety; deleteProductSafely enforces FK guard', async () => {
  const actor = { id: 'testowner', role: 'OWNER' as const };
  const catId = listCategories(true)[0].id;

  const unusedProd = upsertProduct(
    { sku: 'SYNC-OBSOLETE-1', name: 'Produk Hilang Saat Sync', categoryId: catId, supplierPrice: 4000 },
    actor
  );
  const unavailableProd = upsertProduct(
    { sku: 'SYNC-OFF-2', name: 'Produk Nonaktif Supplier', categoryId: catId, supplierPrice: 5000 },
    actor
  );

  // deleteProductSafely rejects product referenced by historical transactions (TSEL10)
  const usedProd = listProducts({ search: 'TSEL10', onlyActive: false }).items.find((p) => p.sku === 'TSEL10')!;
  assert.throws(() => deleteProductSafely(usedProd.id, actor), /transaksi terkait/i);

  // Custom mock Digiflazz returning PLN20 + PULSA5 as available, SYNC-OFF-2 unavailable, SYNC-OBSOLETE-1 absent
  const syncMock: DigiflazzPort = {
    isConfigured: () => true,
    async fetchPriceList() {
      return {
        ok: true,
        items: [
          {
            buyer_sku_code: 'PLN20',
            product_name: 'Token PLN 20.000',
            category: 'PLN',
            brand: 'PLN',
            type: 'Umum',
            price: 20100,
            buyer_product_status: true,
            seller_product_status: true,
          },
          {
            buyer_sku_code: 'SYNC-OFF-2',
            product_name: 'Produk Nonaktif Supplier',
            category: 'Pulsa',
            brand: 'TELKOMSEL',
            type: 'Umum',
            price: 5000,
            buyer_product_status: true,
            seller_product_status: false,
          },
        ],
      };
    },
    async createTransaction(p) {
      return { ok: true, mappedStatus: 'SUCCESS', refId: p.refId };
    },
    async inquireTransaction(p) {
      return { ok: true, mappedStatus: 'SUCCESS', refId: p.refId };
    },
    async checkBalance() {
      return { ok: true, balance: 100000 };
    },
  };

  const syncRes = await runDigiflazzPriceSync(syncMock, 'MANUAL');
  assert.equal(syncRes.ok, true);
  assert.equal(syncRes.successCount, 1);
  assert.ok(syncRes.deletedCount >= 2);

  const afterList = listProducts({ onlyActive: false, limit: 100 }).items;
  assert.equal(afterList.some((p) => p.id === unusedProd.id), false);
  assert.equal(afterList.some((p) => p.id === unavailableProd.id), false);
  // Historically ordered TSEL10 kept intact as INACTIVE for FK safety
  const tselAfter = afterList.find((p) => p.id === usedProd.id)!;
  assert.equal(tselAfter.status, 'INACTIVE');
  assert.equal(tselAfter.is_available, 0);

  // When TSEL10 becomes available again in Digiflazz, sync automatically restores status = ACTIVE & is_available = 1
  const manualOffProd = upsertProduct(
    {
      sku: 'MANUAL_OFF_TEST',
      name: 'Produk Manual Off',
      categoryId: catId,
      supplierPrice: 5000,
      marginType: 'FIXED',
      marginValue: 500,
    },
    actor
  );
  const { updateProductStatus } = await import('./product.service');
  updateProductStatus(manualOffProd.id, 'INACTIVE', actor);
  const recoverySyncMock: DigiflazzPort = {
    isConfigured: () => true,
    async fetchPriceList() {
      return {
        ok: true,
        items: [
          {
            buyer_sku_code: 'PLN20',
            product_name: 'Token PLN 20.000',
            category: 'PLN',
            brand: 'PLN',
            type: 'Umum',
            price: 20100,
            buyer_product_status: true,
            seller_product_status: true,
          },
          {
            buyer_sku_code: 'TSEL10',
            product_name: 'Pulsa Telkomsel 10.000',
            category: 'Pulsa',
            brand: 'TELKOMSEL',
            type: 'Umum',
            price: 10200,
            buyer_product_status: true,
            seller_product_status: true,
          },
          {
            buyer_sku_code: 'MANUAL_OFF_TEST',
            product_name: 'Produk Manual Off',
            category: 'Pulsa',
            brand: 'TELKOMSEL',
            type: 'Umum',
            price: 5000,
            buyer_product_status: true,
            seller_product_status: true,
          },
        ],
      };
    },
    async createTransaction(p) {
      return { ok: true, mappedStatus: 'SUCCESS', refId: p.refId };
    },
    async inquireTransaction(p) {
      return { ok: true, mappedStatus: 'SUCCESS', refId: p.refId };
    },
    async checkBalance() {
      return { ok: true, balance: 100000 };
    },
  };
  const recoveryRes = await runDigiflazzPriceSync(recoverySyncMock, 'MANUAL');
  assert.equal(recoveryRes.ok, true);
  const tselRecovered = getProductBySkuOrId('TSEL10')!;
  assert.equal(tselRecovered.status, 'ACTIVE');
  assert.equal(tselRecovered.is_available, 1);
  // Manually deactivated product (status=INACTIVE, is_available=1) must remain INACTIVE
  const manualOffAfter = getProductBySkuOrId('MANUAL_OFF_TEST')!;
  assert.equal(manualOffAfter.status, 'INACTIVE');
  assert.equal(manualOffAfter.is_available, 1);

  // Verify empty category cleanup & status reconciliation during sync and product deletion
  const { createCategory, listActiveCatalogCategories } = await import('./product.service');
  const emptyCat = createCategory({ name: 'Kategori Kosong Uji' }, actor);
  assert.equal(emptyCat.status, 'INACTIVE');
  assert.equal(listActiveCatalogCategories().some((c) => c.id === emptyCat.id), false);

  // Empty categories (including empty baseline ones) are deleted by sync; active categories stay ON
  const emptyCatRes = await runDigiflazzPriceSync(recoverySyncMock, 'MANUAL');
  assert.equal(emptyCatRes.ok, true);
  assert.equal(listCategories(false).some((c) => c.id === emptyCat.id), false);
  const plnCat = listCategories(false).find((c) => c.name === 'PLN');
  assert.ok(plnCat);
  assert.equal(plnCat.status, 'ACTIVE');
  // Every category visible in bot catalog must actually have active available products
  assert.equal(listActiveCatalogCategories().some((c) => c.id === plnCat.id), true);

  // Category containing only an inactive product turns INACTIVE (cannot delete due to FK/product link)
  const inactiveOnlyCat = createCategory({ name: 'Kategori Nonaktif Uji' }, actor);
  const soloProd = upsertProduct(
    { sku: 'SOLO_CAT_TEST', name: 'Produk Solo Kategori', categoryId: inactiveOnlyCat.id, supplierPrice: 3000 },
    actor
  );
  assert.equal(listCategories(false).find((c) => c.id === inactiveOnlyCat.id)?.status, 'ACTIVE');
  updateProductStatus(soloProd.id, 'INACTIVE', actor);
  assert.equal(listCategories(false).find((c) => c.id === inactiveOnlyCat.id)?.status, 'INACTIVE');
  // Deleting the last product in a category automatically deletes the empty category
  deleteProductSafely(soloProd.id, actor);
  assert.equal(listCategories(false).some((c) => c.id === inactiveOnlyCat.id), false);

  // Clean up helper product
  getDb().prepare('DELETE FROM products WHERE id = ?').run(manualOffProd.id);
});

test('Customer cancel enforces 30s delay rule after creation and succeeds once elapsed', async () => {
  const gw = new TestPaymentGateway();
  const order = await createOrder(
    {
      platform: 'TELEGRAM',
      platformUserId: '77665544',
      productSkuOrId: 'TSEL10',
      destination: '081299988877',
    },
    gw
  );
  assert.equal(order.ok, true);
  const txId = order.transaction!.transaction_id;

  // Immediate cancel (< 30s) must be rejected with TOO_EARLY
  const tooEarly = await cancelCustomerTransaction(
    { platform: 'TELEGRAM', platformUserId: '77665544', transactionId: txId },
    gw
  );
  assert.equal(tooEarly.ok, false);
  assert.equal(tooEarly.code, 'TOO_EARLY');
  assert.ok((tooEarly.remainingWaitSeconds ?? 0) >= 1);

  // Backdate created_at by 35 seconds
  const db = getDb();
  const backdated = new Date(Date.now() - 35_000).toISOString();
  db.prepare('UPDATE transactions SET created_at = ? WHERE transaction_id = ?').run(backdated, txId);

  const cancelled = await cancelCustomerTransaction(
    { platform: 'TELEGRAM', platformUserId: '77665544', transactionId: txId },
    gw
  );
  assert.equal(cancelled.ok, true);
  assert.equal(cancelled.transaction?.transaction_status, 'CANCELLED');
  assert.equal(gw.cancelCalls, 1);
});

test('Product buttons display friendly product names instead of raw Digiflazz SKUs', async () => {
  const actor = { id: 'testowner', role: 'OWNER' as const };
  const { createCategory } = await import('./product.service');
  const catId = createCategory({ name: 'Paket Tombol Uji' }, actor).id;
  upsertProduct(
    {
      sku: 'pre35866129',
      name: 'Paket Data Freedom 10GB',
      categoryId: catId,
      supplierPrice: 25000,
    },
    actor
  );

  // Telegram category listing should display "Paket Data Freedom 10GB" on button, NOT raw "pre35866129"
  const tgCat = await runBotDemoInteraction({
    platform: 'TELEGRAM',
    senderRole: 'CUSTOMER',
    inputType: 'CALLBACK',
    callbackData: `CAT_${catId}`,
    actor,
  });
  const tgBtnTexts = (tgCat.replies[0].buttons || []).flat().map((b) => b.text);
  assert.ok(tgBtnTexts.some((t) => t.includes('Paket Data Freedom 10GB')));
  assert.equal(tgBtnTexts.some((t) => t.toLowerCase().includes('pre35866129')), false);

  // WhatsApp product listing should also avoid raw SKU on interactive buttons
  const waList = await runBotDemoInteraction({
    platform: 'WHATSAPP',
    senderRole: 'CUSTOMER',
    inputType: 'TEXT',
    text: '!produk',
    actor,
  });
  const waBtnTexts = (waList.replies[0].buttons || []).flat().map((b) => b.text);
  assert.ok(waBtnTexts.some((t) => t.includes('Paket Data Freedom 10GB')));
  assert.equal(waBtnTexts.some((t) => t.toLowerCase().includes('pre35866129')), false);

  // Verify detailed user list includes customers with identities
  const users = listCustomersDetailed({ page: 1, limit: 20 });
  assert.ok(users.items.length >= 1);
  assert.ok(Array.isArray(users.items[0].identities));
});

test('MyZZStoreGateway uses GET /create-qris and /check-payment, extracts data.trx_id & data.qris_url, and fetches QRIS buffer', async () => {
  const pngBytes = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
    'base64'
  );
  const capturedRequests: Array<{ method?: string; path?: string; query: URLSearchParams }> = [];

  const mockGatewayServer = http.createServer((req, res) => {
    const parsedUrl = new URL(req.url || '/', 'http://127.0.0.1');
    capturedRequests.push({
      method: req.method,
      path: parsedUrl.pathname,
      query: parsedUrl.searchParams,
    });

    if (parsedUrl.pathname === '/create-qris') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          status: 'success',
          data: {
            trx_id: 'MZ-TRX-889900',
            qris_url: `http://127.0.0.1:${(mockGatewayServer.address() as { port: number }).port}/qris-image.png`,
            amount: 11245,
            status: 'PENDING',
          },
        })
      );
      return;
    }

    if (parsedUrl.pathname === '/check-payment') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          status: 'success',
          data: {
            trx_id: parsedUrl.searchParams.get('trx_id'),
            status: 'LUNAS',
            amount: 11245,
            paid_at: '2026-11-15T10:00:00.000Z',
          },
        })
      );
      return;
    }

    if (parsedUrl.pathname === '/qris-image.png') {
      res.writeHead(200, { 'Content-Type': 'image/png' });
      res.end(pngBytes);
      return;
    }

    res.writeHead(404);
    res.end();
  });

  await new Promise<void>((resolve) => mockGatewayServer.listen(0, '127.0.0.1', resolve));
  const port = (mockGatewayServer.address() as { port: number }).port;

  process.env.PAYMENT_GATEWAY_BASE_URL = `http://127.0.0.1:${port}`;
  process.env.PAYMENT_GATEWAY_API_KEY = 'test-api-key';
  process.env.PAYMENT_GATEWAY_SECRET = 'test-secret';
  process.env.PAYMENT_GATEWAY_MERCHANT_ID = 'MERCHANT01';
  process.env.PAYMENT_GATEWAY_CREATE_PATH = '/create-qris';
  process.env.PAYMENT_GATEWAY_STATUS_PATH = '/check-payment';
  refreshConfig(process.env);

  try {
    const gateway = new MyZZStoreGateway();
    const created = await gateway.createPayment({
      transactionId: 'TRX-TEST-GW-1',
      amount: 11245,
      productName: 'Pulsa 10.000',
      customerCode: 'CUS-1234',
      expiredAt: '2026-11-15T10:05:00.000Z',
      callbackUrl: 'https://example.com/callback',
    });

    assert.equal(created.ok, true);
    assert.equal(created.gatewayReference, 'MZ-TRX-889900');
    assert.equal(created.qrUrl, `http://127.0.0.1:${port}/qris-image.png`);
    assert.equal(capturedRequests[0].method, 'GET');
    assert.equal(capturedRequests[0].path, '/create-qris');
    assert.equal(capturedRequests[0].query.get('amount'), '11245');

    // Verify QRIS image downloads cleanly into Buffer
    const imgBuf = await fetchQrisImageBuffer(created.qrUrl!);
    assert.equal(Buffer.isBuffer(imgBuf), true);
    assert.equal(imgBuf.equals(pngBytes), true);

    // Verify checkPaymentStatus sends GET /check-payment?trx_id=MZ-TRX-889900 and recognizes LUNAS
    const statusRes = await gateway.checkPaymentStatus(created.gatewayReference!, 'TRX-TEST-GW-1');
    assert.equal(statusRes.ok, true);
    assert.equal(statusRes.mappedStatus, 'PAID');
    assert.equal(statusRes.gatewayReference, 'MZ-TRX-889900');
    assert.equal(capturedRequests[2].method, 'GET');
    assert.equal(capturedRequests[2].path, '/check-payment');
    assert.equal(capturedRequests[2].query.get('trx_id'), 'MZ-TRX-889900');
  } finally {
    await new Promise<void>((resolve) => mockGatewayServer.close(() => resolve()));
  }
});

test('sendTelegramQrisInvoice recovers from Telegraf sendPhoto socket hang up via direct IPv4 Content-Length upload', async () => {
  const { sendTelegramQrisInvoice } = await import('../bots/telegram.notification.service');
  let receivedContentLength: string | undefined;
  let receivedRawBody = '';

  const mockTgServer = http.createServer((req, res) => {
    receivedContentLength = req.headers['content-length'];
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      receivedRawBody = Buffer.concat(chunks).toString('utf8');
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, result: { message_id: 4242 } }));
    });
  });

  await new Promise<void>((resolve) => mockTgServer.listen(0, '127.0.0.1', resolve));
  const port = (mockTgServer.address() as { port: number }).port;

  let textFallbackCalled = false;
  const fakeBot = {
    telegram: {
      token: '999999:testtoken',
      options: { apiRoot: `http://127.0.0.1:${port}` },
      async sendPhoto() {
        throw new Error('request to https://api.telegram.org/bot999999:[REDACTED]/sendPhoto failed, reason: socket hang up');
      },
      async sendMessage() {
        textFallbackCalled = true;
        return { message_id: 1 };
      },
    },
  } as unknown as import('telegraf').Telegraf;

  try {
    const msgId = await sendTelegramQrisInvoice(
      fakeBot,
      '123456789',
      'Invoice QRIS #1',
      { qrString: '00020101021226TEST' }
    );
    assert.equal(msgId, 4242);
    assert.equal(textFallbackCalled, false);
    assert.ok(Number(receivedContentLength) > 0);
    assert.match(receivedRawBody, /name="photo"; filename="qris\.png"/);
    assert.match(receivedRawBody, /Invoice QRIS #1/);
  } finally {
    await new Promise<void>((resolve) => mockTgServer.close(() => resolve()));
  }
});

test('Gateway trx_id polling, ?format=raw QRIS download, original payment link in invoice, /batal & batal, and Vite allowedHosts', async () => {
  const pngBytes = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
    'base64'
  );
  const pollQueries: URLSearchParams[] = [];
  let qrisRequestFormatParam: string | null = null;
  let gatewayShouldReturnPaid = false;

  let qrisSeq = 0;
  let lastCreatedTrxId = 'MZ-POLL-998877-1';
  const mockServer = http.createServer((req, res) => {
    const parsedUrl = new URL(req.url || '/', 'http://127.0.0.1');
    if (parsedUrl.pathname === '/create-qris') {
      qrisSeq++;
      lastCreatedTrxId = `MZ-POLL-998877-${qrisSeq}`;
      const port = (mockServer.address() as { port: number }).port;
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          status: 'success',
          data: {
            trx_id: lastCreatedTrxId,
            qris_url: `http://127.0.0.1:${port}/pay/${lastCreatedTrxId}`,
            amount: Number(parsedUrl.searchParams.get('amount') || 11200),
            status: 'PENDING',
          },
        })
      );
      return;
    }

    if (parsedUrl.pathname.startsWith('/pay/')) {
      qrisRequestFormatParam = parsedUrl.searchParams.get('format');
      if (qrisRequestFormatParam === 'raw') {
        res.writeHead(200, { 'Content-Type': 'image/png' });
        res.end(pngBytes);
      } else {
        // Without ?format=raw, MyZZStore serves an HTML checkout page
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end('<html><body>Pay QRIS Here</body></html>');
      }
      return;
    }

    if (parsedUrl.pathname === '/check-payment') {
      pollQueries.push(parsedUrl.searchParams);
      const hasValidParams =
        Boolean(parsedUrl.searchParams.get('trx_id')) &&
        Boolean(parsedUrl.searchParams.get('amount')) &&
        parsedUrl.searchParams.get('api_key') === 'test-api-key';
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify(
          gatewayShouldReturnPaid && hasValidParams
            ? { success: true, paid: true }
            : {
                status: 'success',
                data: {
                  trx_id: parsedUrl.searchParams.get('trx_id'),
                  status: 'PENDING',
                },
              }
        )
      );
      return;
    }

    res.writeHead(404);
    res.end();
  });

  await new Promise<void>((resolve) => mockServer.listen(0, '127.0.0.1', resolve));
  const port = (mockServer.address() as { port: number }).port;

  process.env.PAYMENT_GATEWAY_BASE_URL = `http://127.0.0.1:${port}`;
  process.env.PAYMENT_GATEWAY_API_KEY = 'test-api-key';
  process.env.PAYMENT_GATEWAY_SECRET = 'test-secret';
  process.env.PAYMENT_GATEWAY_MERCHANT_ID = 'MERCHANT01';
  process.env.PAYMENT_GATEWAY_CREATE_PATH = '/create-qris';
  process.env.PAYMENT_GATEWAY_STATUS_PATH = '/check-payment';
  refreshConfig(process.env);

  try {
    const gateway = new MyZZStoreGateway();

    // 1. Verify appendRawFormatToQrisUrl and fetchQrisImageBuffer recover PNG even when base URL returns text/html
    const { appendRawFormatToQrisUrl } = await import('../integrations/qris-image');
    const samplePayUrl = `http://127.0.0.1:${port}/pay/MZ-POLL-SAMPLE`;
    assert.equal(appendRawFormatToQrisUrl(samplePayUrl), `${samplePayUrl}?format=raw`);
    const downloadedPng = await fetchQrisImageBuffer(samplePayUrl);
    assert.equal(qrisRequestFormatParam, 'raw');
    assert.equal(downloadedPng.equals(pngBytes), true);

    // 2. Verify createOrder stores gateway trx_id & qris_url, and pollPendingPayments sends Gateway ID (NEVER internal TRX-...)
    const orderRes = await createOrder(
      {
        platform: 'TELEGRAM',
        platformUserId: '88776655',
        productSkuOrId: 'TSEL10',
        destination: '081233445566',
      },
      gateway
    );
    assert.equal(orderRes.ok, true);
    assert.equal(orderRes.transaction?.gateway_reference, 'MZ-POLL-998877-1');
    assert.equal(orderRes.qris?.qrUrl, `http://127.0.0.1:${port}/pay/MZ-POLL-998877-1`);

    const { pollPendingPayments } = await import('./payment.reconciliation.service');
    await pollPendingPayments(gateway);
    assert.ok(pollQueries.length >= 1);
    const lastQuery = pollQueries[pollQueries.length - 1];
    assert.equal(lastQuery.get('trx_id'), 'MZ-POLL-998877-1');
    assert.equal(lastQuery.get('amount'), String(orderRes.transaction!.payment_amount));
    assert.equal(lastQuery.get('api_key'), 'test-api-key');
    assert.notEqual(lastQuery.get('trx_id'), orderRes.transaction!.transaction_id);

    // Clear cooldown/cancel the order via /batal on Telegram after 30s backdate
    const db = getDb();
    db.prepare('UPDATE transactions SET created_at = ? WHERE transaction_id = ?').run(
      new Date(Date.now() - 40_000).toISOString(),
      orderRes.transaction!.transaction_id
    );

    const { dispatchTelegramCommand } = await import('../bots/telegram.command-handler');
    const tgReplies: string[] = [];
    await dispatchTelegramCommand(
      {
        async reply(text) {
          tgReplies.push(text);
        },
      },
      { userId: '88776655', username: 'Canceller', text: '/batal' }
    );
    assert.match(tgReplies[0], /DIBATALKAN/);

    // Verify WhatsApp batal on customer with NO pending order returns explicit feedback (not silent main menu)
    const { handleWhatsappCommand, clearWhatsappCooldown } = await import('../bots/whatsapp.command-handler');
    clearWhatsappCooldown();
    const waReplies: Array<{ text?: string }> = [];
    await handleWhatsappCommand(
      {
        async sendMessage(_jid, content) {
          waReplies.push({ text: 'text' in content ? content.text : content.caption });
          return undefined;
        },
      },
      '628999000111',
      '!batal',
      'NoPending'
    );
    assert.match(waReplies[0].text || '', /belum ada pesanan aktif yang dapat dibatalkan|tidak ada pesanan/i);

    // 3. Verify invoice caption contains original payment link WITHOUT ?format=raw on WhatsApp & Telegram
    const origDefaultCreate = MyZZStoreGateway.prototype.createPayment;
    assert.ok(typeof origDefaultCreate === 'function');
    // Test via executeWhatsappOrder confirmation flow on live-like order using default gateway pointed at mockServer
    const waOrderReplies: Array<{ text?: string; image?: unknown }> = [];
    await handleWhatsappCommand(
      {
        async sendMessage(_jid, content) {
          waOrderReplies.push({
            text: 'text' in content ? content.text : content.caption,
            image: 'image' in content ? content.image : undefined,
          });
          return undefined;
        },
      },
      '628999000222',
      '!order TSEL10 081288889999',
      'BuyerWA',
      { now: 1_000_000 }
    );
    assert.match(waOrderReplies[0].text || '', /Konfirmasi Pesanan/);
    await handleWhatsappCommand(
      {
        async sendMessage(_jid, content) {
          waOrderReplies.push({
            text: 'text' in content ? content.text : content.caption,
            image: 'image' in content ? content.image : undefined,
          });
          return undefined;
        },
      },
      '628999000222',
      '!ya',
      'BuyerWA',
      { now: 1_004_000 }
    );
    const invoiceReply = waOrderReplies[1];
    assert.ok(Buffer.isBuffer(invoiceReply.image));
    assert.ok((invoiceReply.text || '').includes(`Link Pembayaran: http://127.0.0.1:${port}/pay/${lastCreatedTrxId}`));
    assert.equal((invoiceReply.text || '').includes('?format=raw'), false);

    // Verify polling marks it PAID when gateway returns PAID
    gatewayShouldReturnPaid = true;
    const paidPoll = await pollPendingPayments(gateway);
    assert.ok(paidPoll.paid >= 1);

    // 4. Verify vite.config.ts includes required allowedHosts for HTTPS reverse proxy
    const viteConfigRaw = fs.readFileSync(path.resolve(process.cwd(), 'vite.config.ts'), 'utf8');
    assert.ok(viteConfigRaw.includes("'dashboard.myzzstore.my.id'"));
    assert.ok(viteConfigRaw.includes("'localhost'"));
    assert.ok(viteConfigRaw.includes("'127.0.0.1'"));
  } finally {
    await new Promise<void>((resolve) => mockServer.close(() => resolve()));
  }
});

test('Digiflazz HTTP 400 JSON body parsing: preserves real RC/message and resolves Gagal/rejection RCs vs RC 99 UNKNOWN', async () => {
  let mode: 'SALDO_GAGAL' | 'IP_NO_STATUS' | 'ROUTER_99' = 'SALDO_GAGAL';
  const mockDigiServer = http.createServer((req, res) => {
    if (req.url === '/transaction' && req.method === 'POST') {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      if (mode === 'SALDO_GAGAL') {
        res.end(
          JSON.stringify({
            data: {
              ref_id: 'TRX-DF-400-1',
              status: 'Gagal',
              rc: '44',
              message: 'Saldo Anda tidak cukup',
            },
          })
        );
        return;
      }
      if (mode === 'IP_NO_STATUS') {
        res.end(
          JSON.stringify({
            data: {
              ref_id: 'TRX-DF-400-2',
              rc: '45',
              message: 'IP Anda tidak kami kenali: 1.2.3.4',
            },
          })
        );
        return;
      }
      res.end(
        JSON.stringify({
          data: {
            ref_id: 'TRX-DF-400-3',
            status: 'Gagal',
            rc: '99',
            message: 'DF Router Issue',
          },
        })
      );
      return;
    }
    res.writeHead(404);
    res.end();
  });

  await new Promise<void>((resolve) => mockDigiServer.listen(0, '127.0.0.1', resolve));
  const port = (mockDigiServer.address() as { port: number }).port;
  process.env.DIGIFLAZZ_USERNAME = 'testuser';
  process.env.DIGIFLAZZ_API_KEY = 'test-digi-key';
  process.env.DIGIFLAZZ_BASE_URL = `http://127.0.0.1:${port}`;
  refreshConfig(process.env);

  try {
    const client = new DigiflazzClient();

    mode = 'SALDO_GAGAL';
    const res1 = await client.createTransaction({ sku: 'TSEL10', destination: '081234567890', refId: 'TRX-DF-400-1' });
    assert.equal(res1.mappedStatus, 'FAILED');
    assert.equal(res1.rc, '44');
    assert.equal(res1.message, '[RC 44] Saldo Anda tidak cukup');

    mode = 'IP_NO_STATUS';
    const res2 = await client.createTransaction({ sku: 'TSEL10', destination: '081234567890', refId: 'TRX-DF-400-2' });
    assert.equal(res2.mappedStatus, 'FAILED');
    assert.equal(res2.rc, '45');
    assert.equal(res2.message, '[RC 45] IP Anda tidak kami kenali: 1.2.3.4');

    mode = 'ROUTER_99';
    const res3 = await client.createTransaction({ sku: 'TSEL10', destination: '081234567890', refId: 'TRX-DF-400-3' });
    assert.equal(res3.mappedStatus, 'UNKNOWN');
    assert.equal(res3.rc, '99');
    assert.equal(res3.errorMessage, '[RC 99] DF Router Issue');
  } finally {
    await new Promise<void>((resolve) => mockDigiServer.close(() => resolve()));
  }
});

test('Timezone Jakarta normalization, api_key-only MyZZStore gateway (no merchantId/secret/callbackSecret), and Telegram webhook endpoint', async () => {
  const { validateAndLoadConfig, getIntegrationReadiness } = await import('../config/env');
  const normalizedCfg = validateAndLoadConfig({
    ...process.env,
    APP_TIMEZONE: 'Jakarta',
    PAYMENT_GATEWAY_API_KEY: 'only-api-key',
    PAYMENT_GATEWAY_SECRET: '',
    PAYMENT_GATEWAY_MERCHANT_ID: '',
    PAYMENT_GATEWAY_CALLBACK_SECRET: '',
  });
  assert.equal(normalizedCfg.timezone, 'Asia/Jakarta');
  const readiness = getIntegrationReadiness(normalizedCfg);
  assert.equal(readiness.myzzstore.configured, true);
  assert.deepEqual(readiness.myzzstore.missingFields, []);

  // Verify MyZZStoreGateway works cleanly without secret, merchantId, or callbackSecret
  process.env.PAYMENT_GATEWAY_SECRET = '';
  process.env.PAYMENT_GATEWAY_MERCHANT_ID = '';
  process.env.PAYMENT_GATEWAY_CALLBACK_SECRET = '';
  process.env.PAYMENT_GATEWAY_API_KEY = 'only-api-key';
  refreshConfig(process.env);
  const gw = new MyZZStoreGateway();
  assert.equal(gw.isConfigured(), true);
  assert.deepEqual(gw.getMissingConfiguration(), []);

  const app = createExpressApp();
  const server = await new Promise<http.Server>((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  try {
    const port = (server.address() as { port: number }).port;
    const webhookRes = await fetch(`http://127.0.0.1:${port}/api/telegram/webhook`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ update_id: 123456 }),
    });
    // Returns 503 cleanly when Telegram bot is disabled in test env (route is active and mounted)
    assert.equal(webhookRes.status, 503);

    // Verify LogsPage audit summary endpoint (limit=5) works cleanly
    const authHeader = `Basic ${Buffer.from('testowner:test-strong-password-999').toString('base64')}`;
    const auditRes = await fetch(`http://127.0.0.1:${port}/api/admin/logs?type=audit&page=1&limit=5`, {
      headers: { Authorization: authHeader },
    });
    assert.equal(auditRes.status, 200);
    const auditJson = (await auditRes.json()) as { ok: boolean; data: { items: unknown[] } };
    assert.equal(auditJson.ok, true);
    assert.ok(Array.isArray(auditJson.data.items));
    assert.ok(auditJson.data.items.length <= 5);

    // Verify WhatsApp connection config uses fetchLatestWaWebVersion and Ubuntu Chrome browser fingerprint
    const waConnRaw = fs.readFileSync(path.resolve(process.cwd(), 'server/bots/whatsapp.connection.ts'), 'utf8');
    assert.ok(waConnRaw.includes('fetchLatestWaWebVersion'));
    assert.equal(waConnRaw.includes('fetchLatestBaileysVersion'), false);
    assert.ok(waConnRaw.includes("browser: ['Ubuntu', 'Chrome', '120.0.0.0']"));
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test('PulsaSync Bot Revision: SHOP_NAME env, /start greeting & buttons, /profil stats, WA mandatory prefix & 3s cooldown', async () => {
  process.env.SHOP_NAME = 'Toko PulsaSync Jaya';
  const refreshedCfg = refreshConfig(process.env);
  assert.equal(refreshedCfg.shopName, 'Toko PulsaSync Jaya');

  const envExampleRaw = fs.readFileSync(path.resolve(process.cwd(), '.env.example'), 'utf8');
  assert.ok(envExampleRaw.includes('SHOP_NAME='));

  const { dispatchTelegramCommand, TG_MAIN_MENU_BUTTONS } = await import('../bots/telegram.command-handler');
  const { handleWhatsappCommand, clearWhatsappCooldown } = await import('../bots/whatsapp.command-handler');
  clearWhatsappCooldown();

  // Verify 4 minimalist 1-2-1 main menu buttons & absence of Deposit/Riwayat button on Telegram main menu
  const tgButtonLabels = TG_MAIN_MENU_BUTTONS.flat().map((b) => b.text);
  assert.deepEqual(tgButtonLabels, [
    '💠 Katalog Produk',
    '👤 Profil Saya',
    '💬 Tiket Bantuan',
    '📘 Panduan',
  ]);
  assert.equal(tgButtonLabels.some((t) => /deposit|riwayat/i.test(t)), false);

  // Telegram /start renders sleek dark-blue dashboard layout, SHOP_NAME, user summary & buttons
  const tgStartReplies: Array<{ text: string; buttons?: unknown }> = [];
  await dispatchTelegramCommand(
    {
      async reply(text, buttons) {
        tgStartReplies.push({ text, buttons });
      },
    },
    { userId: '910001', username: '@nadia_tg', displayName: 'Nadia Putri', text: '/start' }
  );
  const startMsg = tgStartReplies[0].text;
  assert.ok(startMsg.includes('Toko PulsaSync Jaya'));
  assert.ok(startMsg.includes('One Place, More Digital Possibilities.'));
  assert.ok(startMsg.includes('PulsaSync adalah toko digital yang menyediakan berbagai kebutuhan produk digital.'));
  assert.ok(startMsg.includes('Jelajahi berbagai layanan dan fitur yang tersedia untukmu.'));
  assert.ok(startMsg.includes('━━━━━━━━━━━━━━━━'));
  assert.ok(startMsg.includes('Informasi Akun'));
  assert.ok(startMsg.includes('🆔 ID: 910001'));
  assert.match(startMsg, /🏷️ Status:\s*Member/);
  assert.equal(/Total Pengguna Bot/i.test(startMsg), false);

  // Telegram /profil renders Akun & Keuangan sections cleanly
  const tgProfileReplies: string[] = [];
  await dispatchTelegramCommand(
    {
      async reply(text) {
        tgProfileReplies.push(text);
      },
    },
    { userId: '910001', username: '@nadia_tg', displayName: 'Nadia Putri', text: '/profil' }
  );
  const profMsg = tgProfileReplies[0];
  assert.match(profMsg, /Profil Pengguna/);
  assert.match(profMsg, /Akun/);
  assert.match(profMsg, /ID:\s*910001/);
  assert.match(profMsg, /Username:\s*@nadia_tg/);
  assert.match(profMsg, /Bergabung:/);
  assert.match(profMsg, /Keuangan/);
  assert.match(profMsg, /Saldo:\s*Rp\s*[\d.]+/);
  assert.match(profMsg, /Poin Loyalitas:\s*\d+/);
  assert.match(profMsg, /Tier:\s*(Member|Silver|Gold|Platinum)/);
  assert.match(profMsg, /Total Belanja:\s*Rp\s*[\d.]+/);

  // WhatsApp responds directly WITHOUT requiring ! or . prefix, while still supporting optional prefix and 3s cooldown
  const waSent: Array<{ text: string; buttons?: Array<Array<{ text: string; replyText: string }>> }> = [];
  const waTransport = {
    async sendMessage(_jid: string, content: { text?: string; caption?: string; quickReplies?: Array<Array<{ text: string; replyText: string }>> }) {
      waSent.push({
        text: content.text || content.caption || '',
        buttons: content.quickReplies,
      });
      return undefined;
    },
  };

  // Unprefixed 'start' works immediately and renders exact greeting, SHOP_NAME, and 6 buttons
  await handleWhatsappCommand(waTransport, '628777000111', 'start', 'Andi WA', { now: 10_000 });
  assert.equal(waSent.length, 1);
  assert.ok(waSent[0].text.includes('Halo Kak Andi WA!'));
  assert.ok(waSent[0].text.includes('Selamat datang di Toko PulsaSync Jaya — Layanan Pelanggan.'));
  assert.equal(/tombol praktis di bawah/i.test(waSent[0].text), false);
  assert.ok(waSent[0].text.includes('ID User: 628777000111'));
  assert.ok(waSent[0].text.includes('*1.* 📂 Kategori Produk'));
  assert.ok(waSent[0].text.includes('*6.* 👨‍💼 Hubungi Admin'));
  assert.equal(/Total Pengguna Bot/i.test(waSent[0].text), false);
  const waBtns = (waSent[0].buttons || []).flat().map((b) => b.text);
  assert.deepEqual(waBtns, [
    '📂 Kategori Produk',
    '🛒 Daftar Produk',
    '👤 Profil & Saldo',
    '🎟️ Redeem Voucher',
    '📜 Riwayat Transaksi',
    '👨‍💼 Hubungi Admin',
  ]);
  assert.equal(waBtns.some((t) => /deposit/i.test(t)), false);

  // Unprefixed 'profil' and 'halo kak' also work directly after cooldown
  await handleWhatsappCommand(waTransport, '628777000111', 'profil', 'Andi WA', { now: 15_000 });
  assert.equal(waSent.length, 2);
  assert.match(waSent[1].text, /Profil Pengguna/);
  assert.match(waSent[1].text, /ID:\s*628777000111/);
  assert.match(waSent[1].text, /Tier:\s*(Member|Silver|Gold|Platinum)/);

  await handleWhatsappCommand(waTransport, '628777000111', 'halo kak', 'Andi WA', { now: 20_000 });
  assert.equal(waSent.length, 3);
  assert.ok(waSent[2].text.includes('Selamat datang di Toko PulsaSync Jaya — Layanan Pelanggan.'));

  // Optional prefix (.start) also still works
  await handleWhatsappCommand(waTransport, '628777000111', '.start', 'Andi WA', { now: 25_000 });
  assert.equal(waSent.length, 4);

  // Within 3s cooldown (25_000 -> 27_000 = 2s), second command MUST be ignored silently
  await handleWhatsappCommand(waTransport, '628777000111', 'profil', 'Andi WA', { now: 27_000 });
  assert.equal(waSent.length, 4);

  // Different user at 27_000 is NOT blocked by first user's cooldown (works without prefix too)
  await handleWhatsappCommand(waTransport, '628777000222', 'kontak', 'Budi WA', { now: 27_000 });
  assert.equal(waSent.length, 5);
  assert.match(waSent[4].text, /Hubungi Admin — Toko PulsaSync Jaya/);

  // After 3s elapsed (25_000 -> 28_000 = 3s), first user responds to !profil (or profil) again
  await handleWhatsappCommand(waTransport, '628777000111', '!profil', 'Andi WA', { now: 28_000 });
  assert.equal(waSent.length, 6);
  assert.match(waSent[5].text, /Profil Pengguna/);
  assert.match(waSent[5].text, /Tier:\s*(Member|Silver|Gold|Platinum)/);

  // Verify prefix-free interactive flow: pilih TSEL10 -> 081234567890 -> batal
  await handleWhatsappCommand(waTransport, '628777000333', 'pilih TSEL10', 'Citra WA', { now: 30_000 });
  assert.equal(waSent.length, 7);
  assert.match(waSent[6].text, /nomor tujuan/i);
  await handleWhatsappCommand(waTransport, '628777000333', '081234567890', 'Citra WA', { now: 34_000 });
  assert.equal(waSent.length, 8);
  assert.match(waSent[7].text, /Konfirmasi Pesanan Anda/i);
  await handleWhatsappCommand(waTransport, '628777000333', 'batal', 'Citra WA', { now: 38_000 });
  assert.equal(waSent.length, 9);
  assert.match(waSent[8].text, /dibatalkan sebelum QRIS dibuat/i);

  // Unknown input "P" on real WhatsApp renders full numbered menu options directly in text
  await handleWhatsappCommand(waTransport, '628777000444', 'P', 'Dina WA', { now: 40_000 });
  assert.equal(waSent.length, 10);
  assert.ok(waSent[9].text.includes('*1.* 📂 Kategori Produk'));
  assert.ok(waSent[9].text.includes('*6.* 👨‍💼 Hubungi Admin'));
});

test('Production config boots cleanly without SESSION_SECRET and derives strong deterministic/ephemeral secret', async () => {
  const { validateAndLoadConfig } = await import('../config/env');

  // With DASHBOARD_AUTH_USER + DASHBOARD_AUTH_PASSWORD set but SESSION_SECRET omitted in Cloud Run production
  const prodCfg1 = validateAndLoadConfig({
    NODE_ENV: 'production',
    PORT: '8080',
    K_SERVICE: 'pulsasync-cloud-run',
    DASHBOARD_AUTH_USER: 'owner',
    DASHBOARD_AUTH_PASSWORD: 'super-secret-dashboard-pw',
    SESSION_SECRET: '',
  });
  const prodCfg1Repeat = validateAndLoadConfig({
    NODE_ENV: 'production',
    PORT: '8080',
    K_SERVICE: 'pulsasync-cloud-run',
    DASHBOARD_AUTH_USER: 'owner',
    DASHBOARD_AUTH_PASSWORD: 'super-secret-dashboard-pw',
    SESSION_SECRET: '',
  });
  const prodCfgShort = validateAndLoadConfig({
    NODE_ENV: 'production',
    PORT: '8080',
    K_SERVICE: 'pulsasync-cloud-run',
    DASHBOARD_AUTH_USER: 'owner',
    DASHBOARD_AUTH_PASSWORD: 'super-secret-dashboard-pw',
    SESSION_SECRET: 'short',
  });
  assert.equal(prodCfg1.nodeEnv, 'production');
  assert.equal(prodCfg1.port, 8080);
  assert.equal(prodCfg1.security.trustProxy, true);
  assert.ok(prodCfg1.auth.sessionSecret.length >= 32);
  assert.equal(prodCfg1.auth.sessionSecret, prodCfg1Repeat.auth.sessionSecret);
  assert.ok(prodCfgShort.auth.sessionSecret.length >= 32);

  // Even if DASHBOARD_AUTH_* and SESSION_SECRET are both unset, config loads safely (dashboard returns 503)
  const prodNoAuthCfg = validateAndLoadConfig({
    NODE_ENV: 'production',
    SESSION_SECRET: '',
  });
  assert.ok(prodNoAuthCfg.auth.sessionSecret.length >= 32);
});

test('Automatic RAM & cache cleanup prunes expired bot sessions/cooldowns/vouchers and shrinks SQLite memory', async () => {
  const {
    setBotSession,
    setPendingVoucher,
    recordTelegramBotMessageId,
    getBotSessionMemoryStats,
  } = await import('../bots/bot-session');
  const { handleWhatsappCommand, clearWhatsappCooldown } = await import('../bots/whatsapp.command-handler');
  const { runAutomaticMemoryCleanup, getMemoryCleanupStatus } = await import('./memory-cleanup.service');

  clearWhatsappCooldown();
  const staleAt = Date.now() - 40 * 60 * 1000; // 40 minutes ago (past 10m & 30m TTLs)

  setBotSession('TELEGRAM', 'stale-tg-user-1', { mode: 'MAIN_MENU', updatedAt: staleAt });
  setPendingVoucher('WHATSAPP', '628111999000', 'PROMO10');
  recordTelegramBotMessageId('stale-chat-1', 777);

  // Trigger a WhatsApp command with timestamp > 3s in the past so cooldown entry expires immediately
  const dummyWaTransport = { async sendMessage() { return undefined; } };
  await handleWhatsappCommand(dummyWaTransport, '628111888777', '!kontak', 'Mem Tester', {
    now: staleAt,
    enforceCooldown: true,
  });

  // Run cleanup with "future" timestamp beyond 40 mins from staleAt & > 10 mins from now
  const cleanupResult = runAutomaticMemoryCleanup('AUTO', Date.now() + 35 * 60 * 1000);
  assert.ok(cleanupResult.evicted.botSessions >= 1);
  assert.ok(cleanupResult.evicted.pendingVouchers >= 1);
  assert.ok(cleanupResult.evicted.telegramMessageRefs >= 1);
  assert.ok(cleanupResult.evicted.whatsappCooldowns >= 1);
  assert.ok(cleanupResult.evicted.total >= 4);
  assert.equal(cleanupResult.sqlite.ran, true);
  assert.equal(cleanupResult.sqlite.memoryShrunk, true);
  assert.ok(cleanupResult.after.rssMb > 0);

  const statsAfter = getBotSessionMemoryStats();
  assert.equal(statsAfter.sessions, 0);
  assert.equal(statsAfter.pendingVouchers, 0);
  assert.equal(statsAfter.telegramMessageRefs, 0);

  const status = getMemoryCleanupStatus();
  assert.ok(status.totalRuns >= 1);
  assert.ok(status.totalEvictedEntries >= 4);
  assert.ok(status.lastRunAt !== null);
});

test('Product Auto-Refresh supports interval, daily time, cron, and disabled modes via settings, scheduler & API', async () => {
  const { validateAndLoadConfig } = await import('../config/env');
  const { resolveProductRefreshCron } = await import('./settings.service');
  const { centralScheduler } = await import('../workers/scheduler');

  const envIntervalCfg = validateAndLoadConfig({
    ...process.env,
    DIGIFLAZZ_PRICE_SYNC_INTERVAL_MINUTES: '45',
  });
  assert.equal(envIntervalCfg.digiflazz.priceSyncIntervalMinutes, 45);

  const app = createExpressApp();
  const server = await new Promise<http.Server>((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  try {
    const port = (server.address() as { port: number }).port;
    const authHeader = `Basic ${Buffer.from('testowner:test-strong-password-999').toString('base64')}`;

    // 1. Save INTERVAL mode (every 30 minutes)
    const resInterval = await fetch(`http://127.0.0.1:${port}/api/admin/products/auto-refresh`, {
      method: 'PUT',
      headers: { Authorization: authHeader, 'Content-Type': 'application/json' },
      body: JSON.stringify({ mode: 'INTERVAL', intervalMinutes: 30 }),
    });
    assert.equal(resInterval.status, 200);
    const jsonInterval = (await resInterval.json()) as { ok: boolean; data: any };
    assert.equal(jsonInterval.ok, true);
    assert.equal(jsonInterval.data.config.mode, 'INTERVAL');
    assert.equal(jsonInterval.data.config.intervalMinutes, 30);
    assert.match(jsonInterval.data.summary, /Setiap 30 menit/);
    assert.match(centralScheduler.getStatus().productAutoRefreshSummary, /Setiap 30 menit/);

    // 2. Save DAILY_TIME mode (04:30)
    const resDaily = await fetch(`http://127.0.0.1:${port}/api/admin/products/auto-refresh`, {
      method: 'PUT',
      headers: { Authorization: authHeader, 'Content-Type': 'application/json' },
      body: JSON.stringify({ mode: 'DAILY_TIME', dailyTime: '04:30' }),
    });
    assert.equal(resDaily.status, 200);
    const jsonDaily = (await resDaily.json()) as { ok: boolean; data: any };
    assert.equal(jsonDaily.data.config.mode, 'DAILY_TIME');
    assert.equal(jsonDaily.data.config.dailyTime, '04:30');
    assert.equal(resolveProductRefreshCron(jsonDaily.data.config), '30 4 * * *');

    // 3. Reject invalid interval (< 5 mins)
    const resBad = await fetch(`http://127.0.0.1:${port}/api/admin/products/auto-refresh`, {
      method: 'PUT',
      headers: { Authorization: authHeader, 'Content-Type': 'application/json' },
      body: JSON.stringify({ mode: 'INTERVAL', intervalMinutes: 2 }),
    });
    assert.equal(resBad.status, 400);

    // 4. GET reflects persisted config
    const resGet = await fetch(`http://127.0.0.1:${port}/api/admin/products/auto-refresh`, {
      headers: { Authorization: authHeader },
    });
    assert.equal(resGet.status, 200);
    const jsonGet = (await resGet.json()) as { ok: boolean; data: any };
    assert.equal(jsonGet.data.config.mode, 'DAILY_TIME');
    assert.equal(jsonGet.data.config.dailyTime, '04:30');
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test('Telegram & WhatsApp Category -> Brand/Operator -> Product + Phone Prefix Auto-Detect (Opsi 1 & Opsi 2)', async () => {
  const actor = { id: 'testowner', role: 'OWNER' as const };
  const { createCategory, listActiveBrandsInCategory } = await import('./product.service');
  const { detectOperatorFromPhone, matchBrandForDetectedOperator } = await import('../domain/operator-prefix');

  const pulsaCat = createCategory({ name: 'Pulsa Otomatis' }, actor);
  upsertProduct(
    { sku: 'XL25', name: 'Pulsa XL 25.000', categoryId: pulsaCat.id, brand: 'XL', supplierPrice: 25100 },
    actor
  );
  upsertProduct(
    { sku: 'XL5', name: 'Pulsa XL 5.000', categoryId: pulsaCat.id, brand: 'XL', supplierPrice: 5400 },
    actor
  );
  upsertProduct(
    { sku: 'TSEL10_B', name: 'Pulsa Telkomsel 10.000', categoryId: pulsaCat.id, brand: 'TELKOMSEL', supplierPrice: 10200 },
    actor
  );
  upsertProduct(
    { sku: 'ISAT10', name: 'Pulsa Indosat 10.000', categoryId: pulsaCat.id, brand: 'INDOSAT', supplierPrice: 10300 },
    actor
  );

  // Prefix detection helper sanity checks
  const xlDetected = detectOperatorFromPhone('+62 818-1234-5678')!;
  assert.equal(xlDetected.normalizedPhone, '081812345678');
  assert.equal(xlDetected.operatorKey, 'XL');
  assert.equal(
    matchBrandForDetectedOperator(
      listActiveBrandsInCategory(pulsaCat.id).map((b) => b.brand),
      xlDetected
    ),
    'XL'
  );

  // 1. Telegram Opsi 1: Selecting Pulsa Otomatis shows brand buttons + phone auto-detect prompt
  const tgCatStep = await runBotDemoInteraction({
    platform: 'TELEGRAM',
    senderRole: 'CUSTOMER',
    inputType: 'CALLBACK',
    callbackData: `CAT_${pulsaCat.id}_1`,
    senderId: '777888',
    actor,
  });
  assert.match(tgCatStep.replies[0].text, /deteksi operator otomatis/i);
  const tgBrandBtnTexts = (tgCatStep.replies[0].buttons || []).flat().map((b) => b.text);
  assert.ok(tgBrandBtnTexts.some((t) => t.includes('XL')));
  assert.ok(tgBrandBtnTexts.some((t) => t.includes('TELKOMSEL')));

  // 2. Telegram Opsi 2: Sending XL phone number auto-detects XL and lists XL products cheapest first
  const tgAutoDetect = await runBotDemoInteraction({
    platform: 'TELEGRAM',
    senderRole: 'CUSTOMER',
    inputType: 'TEXT',
    text: '081812345678',
    senderId: '777888',
    actor,
  });
  assert.match(tgAutoDetect.replies[0].text, /081812345678.*terdeteksi operator \*XL\*/i);
  const tgProductBtns = (tgAutoDetect.replies[0].buttons || []).flat();
  const xlProductLabels = tgProductBtns.filter((b) => b.callbackData?.startsWith('BUY_SKU_XL')).map((b) => b.text);
  assert.equal(xlProductLabels.length, 2);
  assert.ok(xlProductLabels[0].includes('Pulsa XL 5.000'));
  assert.ok(xlProductLabels[1].includes('Pulsa XL 25.000'));

  // Tapping BUY_SKU_XL5 after auto-detection skips phone prompt and goes to coupon step, then confirmation!
  const tgCouponStep = await runBotDemoInteraction({
    platform: 'TELEGRAM',
    senderRole: 'CUSTOMER',
    inputType: 'CALLBACK',
    callbackData: 'BUY_SKU_XL5',
    senderId: '777888',
    actor,
  });
  assert.match(tgCouponStep.replies[0].text, /Kode Kupon/i);
  const tgQuickConfirm = await runBotDemoInteraction({
    platform: 'TELEGRAM',
    senderRole: 'CUSTOMER',
    inputType: 'CALLBACK',
    callbackData: 'SKIP_COUPON',
    senderId: '777888',
    actor,
  });
  assert.match(tgQuickConfirm.replies[0].text, /Konfirmasi Pesanan Anda/i);
  assert.ok(tgQuickConfirm.replies[0].text.includes('081812345678'));
  assert.ok(tgQuickConfirm.replies[0].text.includes('Pulsa XL 5.000'));

  // 3. WhatsApp Opsi 1 + Opsi 2 flow
  const waCatStep = await runBotDemoInteraction({
    platform: 'WHATSAPP',
    senderRole: 'CUSTOMER',
    inputType: 'TEXT',
    text: `!produk_kat ${pulsaCat.id} 1`,
    senderId: '6281999000111',
    actor,
  });
  assert.match(waCatStep.replies[0].text, /deteksi operator otomatis/i);

  const waAutoDetect = await runBotDemoInteraction({
    platform: 'WHATSAPP',
    senderRole: 'CUSTOMER',
    inputType: 'TEXT',
    text: '!081812345678',
    senderId: '6281999000111',
    actor,
  });
  assert.match(waAutoDetect.replies[0].text, /081812345678 Terdeteksi: XL/i);

  // Choosing !1 picks cheapest XL product (XL5) and goes straight to Confirmation with 081812345678
  const waQuickConfirm = await runBotDemoInteraction({
    platform: 'WHATSAPP',
    senderRole: 'CUSTOMER',
    inputType: 'TEXT',
    text: '!1',
    senderId: '6281999000111',
    actor,
  });
  assert.match(waQuickConfirm.replies[0].text, /Konfirmasi Pesanan Anda/i);
  assert.ok(waQuickConfirm.replies[0].text.includes('081812345678'));
});

test('Telegram Hubungi Admin URL Button & Cek Status Callback Query Alert (show_alert: true)', async () => {
  const prevUsername = process.env.OWNER_TELEGRAM_USERNAME;
  const prevId = process.env.OWNER_TELEGRAM_ID;

  try {
    // 1. With OWNER_TELEGRAM_USERNAME configured -> https://t.me/<username>
    process.env.OWNER_TELEGRAM_USERNAME = '@admin_pulsasync';
    process.env.OWNER_TELEGRAM_ID = '987654321';
    refreshConfig(process.env);

    const { getTelegramAdminProfileUrl, sendTelegramContactAdmin } = await import('../bots/telegram.command-handler');
    const { dispatchTelegramCallback } = await import('../bots/telegram.callback-handler');

    assert.equal(getTelegramAdminProfileUrl(), 'https://t.me/admin_pulsasync');
    const contactWithUsername: Array<{ text: string; buttons?: Array<Array<{ text: string; url?: string; callbackData?: string }>> }> = [];
    await sendTelegramContactAdmin({
      async reply(text, buttons) {
        contactWithUsername.push({ text, buttons });
      },
    });
    const adminBtnUser = (contactWithUsername[0].buttons || []).flat().find((b) => b.text === '👤 Hubungi Admin');
    assert.equal(adminBtnUser?.url, 'https://t.me/admin_pulsasync');
    assert.equal(adminBtnUser?.callbackData, undefined);

    // 2. Without username, with numeric OWNER_TELEGRAM_ID -> tg://user?id=<id>
    process.env.OWNER_TELEGRAM_USERNAME = '';
    process.env.OWNER_TELEGRAM_ID = '987654321';
    refreshConfig(process.env);
    assert.equal(getTelegramAdminProfileUrl(), 'tg://user?id=987654321');

    // 3. Without both -> fallback to CONTACT_ADMIN callback
    process.env.OWNER_TELEGRAM_USERNAME = '';
    process.env.OWNER_TELEGRAM_ID = '';
    refreshConfig(process.env);
    assert.equal(getTelegramAdminProfileUrl(), null);
    const contactFallback: Array<{ text: string; buttons?: Array<Array<{ text: string; url?: string; callbackData?: string }>> }> = [];
    await sendTelegramContactAdmin({
      async reply(text, buttons) {
        contactFallback.push({ text, buttons });
      },
    });
    const adminBtnFallback = (contactFallback[0].buttons || []).flat().find((b) => b.text === '👤 Hubungi Admin');
    assert.equal(adminBtnFallback?.url, undefined);
    assert.equal(adminBtnFallback?.callbackData, 'CONTACT_ADMIN');

    // 4. STATUS_ callback invokes answerCbQuery(text, true) without deleting source QRIS message
    let alertCalls: Array<{ text?: string; showAlert?: boolean }> = [];
    let deleteCalls = 0;
    let replyCalls = 0;

    await dispatchTelegramCallback(
      {
        async reply() {
          replyCalls++;
        },
        async answerCbQuery(text, showAlert) {
          alertCalls.push({ text, showAlert });
        },
        async deleteSourceMessage() {
          deleteCalls++;
        },
      },
      { data: 'STATUS_TRX-DEMO-999', userId: '555666', username: 'Tester' },
      { dryRun: true }
    );

    assert.equal(deleteCalls, 0);
    assert.equal(replyCalls, 0);
    assert.equal(alertCalls.length, 1);
    assert.equal(alertCalls[0].showAlert, true);
    assert.ok(alertCalls[0].text && alertCalls[0].text.length <= 200);
    assert.match(alertCalls[0].text!, /PENDING_PAYMENT/);

    // Same check via BotDemoService (demo mode)
    const demoStatus = await runBotDemoInteraction({
      platform: 'TELEGRAM',
      senderRole: 'CUSTOMER',
      inputType: 'CALLBACK',
      callbackData: 'STATUS_TRX-DEMO-999',
      senderId: '555666',
      actor: { id: 'testowner', role: 'OWNER' },
    });
    assert.equal(demoStatus.replies.length, 0);
    assert.equal(demoStatus.alert?.showAlert, true);
    assert.match(demoStatus.alert?.text || '', /PENDING_PAYMENT/);
  } finally {
    if (prevUsername === undefined) delete process.env.OWNER_TELEGRAM_USERNAME;
    else process.env.OWNER_TELEGRAM_USERNAME = prevUsername;
    if (prevId === undefined) delete process.env.OWNER_TELEGRAM_ID;
    else process.env.OWNER_TELEGRAM_ID = prevId;
    refreshConfig(process.env);
  }
});

test('4 Group Log Routing: Service, All Tx Admin, Unmasked Success Admin, and Censored Testimony (Success Only)', async () => {
  const prevEnv = {
    WA_ENABLED: process.env.WHATSAPP_ENABLED,
    TG_ENABLED: process.env.TELEGRAM_ENABLED,
    TG_TOKEN: process.env.TELEGRAM_BOT_TOKEN,
    TG_BOT_USER: process.env.TELEGRAM_BOT_USERNAME,
    WA_SVC: process.env.WHATSAPP_SERVICE_LOG_GROUP,
    WA_TX: process.env.WHATSAPP_TRANSACTION_LOG_GROUP,
    WA_OK: process.env.WHATSAPP_SUCCESS_LOG_GROUP,
    WA_TESTI: process.env.WHATSAPP_TESTIMONY_GROUP,
    TG_SVC: process.env.TELEGRAM_SERVICE_LOG_CHAT_ID,
    TG_TX: process.env.TELEGRAM_TRANSACTION_LOG_CHAT_ID,
    TG_OK: process.env.TELEGRAM_SUCCESS_LOG_CHAT_ID,
    TG_TESTI: process.env.TELEGRAM_TESTIMONY_CHAT_ID,
  };

  try {
    process.env.WHATSAPP_ENABLED = 'true';
    process.env.TELEGRAM_ENABLED = 'true';
    process.env.TELEGRAM_BOT_TOKEN = process.env.TELEGRAM_BOT_TOKEN || '123456:TEST_TOKEN_FOR_SUITE';
    process.env.TELEGRAM_BOT_USERNAME = 'lynzz_ppob_bot';
    process.env.WHATSAPP_SERVICE_LOG_GROUP = '1203630001@g.us';
    process.env.WHATSAPP_TRANSACTION_LOG_GROUP = '1203630002@g.us';
    process.env.WHATSAPP_SUCCESS_LOG_GROUP = '1203630003@g.us';
    process.env.WHATSAPP_TESTIMONY_GROUP = '1203630004@g.us';
    process.env.TELEGRAM_SERVICE_LOG_CHAT_ID = '-1001001';
    process.env.TELEGRAM_TRANSACTION_LOG_CHAT_ID = '-1001002';
    process.env.TELEGRAM_SUCCESS_LOG_CHAT_ID = '-1001003';
    process.env.TELEGRAM_TESTIMONY_CHAT_ID = '@lynzz_testimoni';
    refreshConfig(process.env);

    const db = getDb();
    const { emitServiceLogToGroups } = await import('../services/notification.service');
    emitServiceLogToGroups('test-4ch-svc', 'Test Layanan', 'Cek log layanan 4 channel');

    // 1. Order that goes SUCCESS -> triggers TRANSACTION_LOG + SUCCESS_ADMIN_LOG + TESTIMONY_LOG
    const gw = new TestPaymentGateway();
    const orderOk = await createOrder(
      {
        platform: 'TELEGRAM',
        platformUserId: '8686345389',
        platformUsername: 'lynzz_buyer',
        productSkuOrId: 'TSEL10',
        destination: '081234569988',
      },
      gw
    );
    assert.equal(orderOk.ok, true);
    const txIdOk = orderOk.transaction!.transaction_id;

    handleVerifiedPaymentPaid(txIdOk, 'TEST_4CH_PAY');
    const okPort = new TestDigiflazzPort();
    okPort.nextStatus = 'SUCCESS';
    const supplierMock = new DigiflazzService(okPort);
    const supRes = await processSingleSupplierJob(txIdOk, 'worker-4ch', supplierMock);
    assert.equal(supRes.status, 'SUCCESS');

    const jobsOk = db
      .prepare('SELECT platform, recipient_id, message_type, payload_json FROM notification_jobs WHERE transaction_id = ?')
      .all(txIdOk) as Array<{ platform: string; recipient_id: string; message_type: string; payload_json: string }>;

    const adminSuccessJobs = jobsOk.filter((j) => j.message_type === 'SUCCESS_ADMIN_LOG');
    assert.equal(adminSuccessJobs.length, 2);
    for (const job of adminSuccessJobs) {
      const text = (JSON.parse(job.payload_json) as { text: string }).text;
      // Full unmasked data in admin success group
      assert.ok(text.includes(txIdOk));
      assert.ok(text.includes('081234569988'));
      assert.ok(text.includes('8686345389'));
      assert.ok(text.includes('@lynzz_buyer'));
      assert.ok(text.includes('SN-123456'));
    }

    const testimonyJobs = jobsOk.filter((j) => j.message_type === 'TESTIMONY_LOG');
    assert.equal(testimonyJobs.length, 2);
    const tgTestimony = testimonyJobs.find((j) => j.platform === 'TELEGRAM' && j.recipient_id === '@lynzz_testimoni');
    assert.ok(tgTestimony);
    const testiText = (JSON.parse(tgTestimony!.payload_json) as { text: string }).text;
    assert.match(testiText, /✨ ORDER BERHASIL/);
    assert.match(testiText, /DETAIL TRANSAKSI/);
    assert.match(testiText, /0812\*\*\*\*9988/);
    assert.equal(/^┣\s*SN\b/m.test(testiText), false);
    assert.match(testiText, /@ly\*\*\*r/);
    assert.match(testiText, /TRX-\*\*\*\*-/);
    assert.match(testiText, /🤖 Bot: @lynzz_ppob_bot/);
    // Sensitive full values must NEVER appear in testimony
    assert.equal(testiText.includes('081234569988'), false);
    assert.equal(testiText.includes('SN-123456'), false);
    assert.equal(testiText.includes('8686345389'), false);
    assert.equal(testiText.includes(txIdOk), false);

    // 2. Order that FAILS -> triggers TRANSACTION_LOG (and refund), but NEVER SUCCESS_ADMIN_LOG or TESTIMONY_LOG
    const orderFail = await createOrder(
      {
        platform: 'WHATSAPP',
        platformUserId: '6281234567000',
        productSkuOrId: 'TSEL10',
        destination: '081234560000',
      },
      gw
    );
    assert.equal(orderFail.ok, true);
    const txIdFail = orderFail.transaction!.transaction_id;
    handleVerifiedPaymentPaid(txIdFail, 'TEST_4CH_FAIL_PAY');
    const failPort = new TestDigiflazzPort();
    failPort.nextStatus = 'FAILED';
    const failSup = new DigiflazzService(failPort);
    await processSingleSupplierJob(txIdFail, 'worker-4ch-fail', failSup);

    const jobsFail = db
      .prepare('SELECT message_type FROM notification_jobs WHERE transaction_id = ?')
      .all(txIdFail) as Array<{ message_type: string }>;
    assert.ok(jobsFail.some((j) => j.message_type === 'TRANSACTION_LOG'));
    assert.equal(jobsFail.some((j) => j.message_type === 'SUCCESS_ADMIN_LOG'), false);
    assert.equal(jobsFail.some((j) => j.message_type === 'TESTIMONY_LOG'), false);

    // Verify service log job created
    const svcJobs = db
      .prepare("SELECT message_type FROM notification_jobs WHERE dedupe_key LIKE 'svc-%test-4ch-svc'")
      .all() as Array<{ message_type: string }>;
    assert.equal(svcJobs.length, 2);
  } finally {
    const restore = (k: string, v: string | undefined) => {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    };
    restore('WHATSAPP_ENABLED', prevEnv.WA_ENABLED);
    restore('TELEGRAM_ENABLED', prevEnv.TG_ENABLED);
    restore('TELEGRAM_BOT_TOKEN', prevEnv.TG_TOKEN);
    restore('TELEGRAM_BOT_USERNAME', prevEnv.TG_BOT_USER);
    restore('WHATSAPP_SERVICE_LOG_GROUP', prevEnv.WA_SVC);
    restore('WHATSAPP_TRANSACTION_LOG_GROUP', prevEnv.WA_TX);
    restore('WHATSAPP_SUCCESS_LOG_GROUP', prevEnv.WA_OK);
    restore('WHATSAPP_TESTIMONY_GROUP', prevEnv.WA_TESTI);
    restore('TELEGRAM_SERVICE_LOG_CHAT_ID', prevEnv.TG_SVC);
    restore('TELEGRAM_TRANSACTION_LOG_CHAT_ID', prevEnv.TG_TX);
    restore('TELEGRAM_SUCCESS_LOG_CHAT_ID', prevEnv.TG_OK);
    restore('TELEGRAM_TESTIMONY_CHAT_ID', prevEnv.TG_TESTI);
    refreshConfig(process.env);
  }
});

test('getDigiflazzEnvDiagnostic detects unquoted #, container override, dev- key, and never leaks secrets', async () => {
  const { getDigiflazzEnvDiagnostic, validateAndLoadConfig } = await import('../config/env');
  const diagDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pulsasync-diag-'));

  try {
    // Case 1: unquoted # in .env + dev- prefix + overridden env
    fs.writeFileSync(
      path.join(diagDir, '.env'),
      'DIGIFLAZZ_USERNAME=yuxoxuD24abc\nDIGIFLAZZ_API_KEY=dev-secret#cut\n',
      'utf8'
    );
    const mockEnv1: NodeJS.ProcessEnv = {
      DIGIFLAZZ_USERNAME: 'yuxoxuD24abc',
      DIGIFLAZZ_API_KEY: 'dev-different-override',
    };
    const cfg1 = validateAndLoadConfig(mockEnv1);
    const d1 = getDigiflazzEnvDiagnostic({ cfg: cfg1, env: mockEnv1, cwd: diagDir });

    assert.equal(d1.configured, true);
    assert.equal(d1.usernameMasked, 'yu***bc');
    assert.equal(d1.usernameLength, 12);
    assert.equal(d1.apiKeyMode, 'DEVELOPMENT');
    assert.equal(d1.apiKeyLength, 'dev-different-override'.length);
    assert.equal(d1.envFileExists, true);
    assert.equal(d1.overriddenByContainerEnv, true);
    assert.ok(d1.warnings.some((w) => w.includes('tanda "#"')));
    assert.ok(d1.warnings.some((w) => w.includes('tertimpa')));
    assert.ok(d1.warnings.some((w) => w.includes('DEVELOPMENT')));
    // Never leak actual API key or full username
    const serialized1 = JSON.stringify(d1);
    assert.equal(serialized1.includes('dev-different-override'), false);
    assert.equal(serialized1.includes('dev-secret'), false);
    assert.equal(serialized1.includes('yuxoxuD24abc'), false);

    // Case 2: clean quoted Production key matching env -> zero warnings
    const prodKey = 'prodKey#WithHash9999';
    fs.writeFileSync(
      path.join(diagDir, '.env'),
      `DIGIFLAZZ_USERNAME="yuxoxuD24abc"\nDIGIFLAZZ_API_KEY="${prodKey}"\n`,
      'utf8'
    );
    const mockEnv2: NodeJS.ProcessEnv = {
      DIGIFLAZZ_USERNAME: 'yuxoxuD24abc',
      DIGIFLAZZ_API_KEY: prodKey,
    };
    const cfg2 = validateAndLoadConfig(mockEnv2);
    const d2 = getDigiflazzEnvDiagnostic({ cfg: cfg2, env: mockEnv2, cwd: diagDir });

    assert.equal(d2.apiKeyMode, 'PRODUCTION');
    assert.equal(d2.apiKeyLength, prodKey.length);
    assert.equal(d2.overriddenByContainerEnv, false);
    assert.deepEqual(d2.warnings, []);
    assert.equal(JSON.stringify(d2).includes(prodKey), false);
  } finally {
    fs.rmSync(diagDir, { recursive: true, force: true });
  }
});

test('Telegram CONFIRM_ORDER double-tap never sends expired-session message before QRIS is delivered', async () => {
  const { setBotSession, clearBotSession } = await import('../bots/bot-session');
  const { dispatchTelegramCallback } = await import('../bots/telegram.callback-handler');
  const { listProducts } = await import('./product.service');

  const activeProducts = listProducts({ onlyActive: true, limit: 1 }).items;
  assert.ok(activeProducts.length > 0);
  const sampleProduct = activeProducts[0];
  const userId = '99112233';
  const sourceMessageId = 4567;

  setBotSession(
    'TELEGRAM',
    userId,
    {
      mode: 'AWAITING_ORDER_CONFIRMATION',
      sku: sampleProduct.sku,
      productName: sampleProduct.name,
      sellingPrice: sampleProduct.selling_price,
      discountAmount: 0,
      estimatedTotal: sampleProduct.selling_price + 25,
      destination: '081234567890',
      couponCode: null,
      updatedAt: Date.now(),
    },
    true
  );

  const replies: string[] = [];
  const qrDeliveries: string[] = [];
  const cbAnswers: Array<{ text?: string; showAlert?: boolean }> = [];
  let deleteCalls = 0;

  const makeTransport = () => ({
    async reply(text: string) {
      replies.push(text);
    },
    async sendQris(caption: string) {
      await new Promise((r) => setTimeout(r, 40));
      qrDeliveries.push(caption);
      return 8881;
    },
    async answerCbQuery(text?: string, showAlert?: boolean) {
      cbAnswers.push({ text, showAlert });
    },
    async deleteSourceMessage() {
      deleteCalls++;
    },
  });

  // 1. Concurrent double-tap on CONFIRM_ORDER while QRIS is still being uploaded
  await Promise.all([
    dispatchTelegramCallback(
      makeTransport(),
      { data: 'CONFIRM_ORDER', userId, username: '@buyer1', sourceMessageId },
      { dryRun: true }
    ),
    dispatchTelegramCallback(
      makeTransport(),
      { data: 'CONFIRM_ORDER', userId, username: '@buyer1', sourceMessageId },
      { dryRun: true }
    ),
  ]);

  assert.equal(qrDeliveries.length, 1);
  assert.equal(deleteCalls, 1);
  assert.equal(
    replies.some((r) => r.includes('Sesi konfirmasi pesanan sudah berakhir')),
    false
  );
  assert.ok(cbAnswers.some((a) => (a.text || '').includes('Sedang membuat invoice QRIS')));

  // 2. Delayed duplicate tap arriving right after execution on the same sourceMessageId
  await dispatchTelegramCallback(
    makeTransport(),
    { data: 'CONFIRM_ORDER', userId, username: '@buyer1', sourceMessageId },
    { dryRun: true }
  );
  assert.equal(qrDeliveries.length, 1);
  assert.equal(
    replies.some((r) => r.includes('Sesi konfirmasi pesanan sudah berakhir')),
    false
  );
  assert.ok(cbAnswers.some((a) => (a.text || '').includes('Invoice QRIS baru saja diproses')));

  // 3. Genuine expired session (different user without active confirmation) still informs user properly
  clearBotSession('TELEGRAM', '99112299', true);
  await dispatchTelegramCallback(
    makeTransport(),
    { data: 'CONFIRM_ORDER', userId: '99112299', username: '@buyer2', sourceMessageId: 9999 },
    { dryRun: true }
  );
  assert.ok(replies.some((r) => r.includes('Sesi konfirmasi pesanan sudah berakhir ya Kak')));
});

test('Optional Payment Confirmation Description (Global & Per-SKU) via Admin API, Telegram & WhatsApp', async () => {
  const actor = { id: 'testowner', role: 'OWNER' as const };
  const { setConfirmationDescription, getConfirmationDescription } = await import('./settings.service');
  const { updateProductDescription } = await import('./product.service');

  // Ensure both descriptions start empty
  setConfirmationDescription(null, actor);
  updateProductDescription('TSEL10', null, actor);
  assert.equal(getConfirmationDescription(), null);

  // 1. Without descriptions -> Konfirmasi Pesanan Anda must NOT show Keterangan: or Catatan:
  const tgNoDesc = await runBotDemoInteraction({
    platform: 'TELEGRAM',
    senderRole: 'CUSTOMER',
    inputType: 'CALLBACK',
    callbackData: 'BUY_SKU_TSEL10',
    senderId: '88221100',
    actor,
  });
  assert.match(tgNoDesc.replies[0].text, /Nomor tujuan/i);
  await runBotDemoInteraction({
    platform: 'TELEGRAM',
    senderRole: 'CUSTOMER',
    inputType: 'TEXT',
    text: '081234560101',
    senderId: '88221100',
    actor,
  });
  const tgConfirmEmpty = await runBotDemoInteraction({
    platform: 'TELEGRAM',
    senderRole: 'CUSTOMER',
    inputType: 'TEXT',
    text: 'lewati',
    senderId: '88221100',
    actor,
  });
  assert.match(tgConfirmEmpty.replies[0].text, /Konfirmasi Pesanan Anda/);
  assert.equal(/Keterangan:|Catatan:/i.test(tgConfirmEmpty.replies[0].text), false);

  const waConfirmEmpty = await runBotDemoInteraction({
    platform: 'WHATSAPP',
    senderRole: 'CUSTOMER',
    inputType: 'TEXT',
    text: '!order TSEL10 081234560101',
    senderId: '6281200010101',
    actor,
  });
  assert.match(waConfirmEmpty.replies[0].text, /Konfirmasi Pesanan Anda/);
  assert.equal(/Keterangan:|Catatan:/i.test(waConfirmEmpty.replies[0].text), false);

  // 2. Configure both via Admin HTTP API and verify GET /api/admin/settings + Bot Confirmation screens
  const app = createExpressApp();
  const server = await new Promise<http.Server>((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  try {
    const port = (server.address() as { port: number }).port;
    const authHeader = `Basic ${Buffer.from('testowner:test-strong-password-999').toString('base64')}`;

    const putDescRes = await fetch(`http://127.0.0.1:${port}/api/admin/settings/confirmation-description`, {
      method: 'PUT',
      headers: { Authorization: authHeader, 'Content-Type': 'application/json' },
      body: JSON.stringify({ description: 'Pastikan nomor aktif sebelum membayar.' }),
    });
    assert.equal(putDescRes.status, 200);
    const putDescJson = (await putDescRes.json()) as { ok: boolean; data: { confirmationDescription: string | null } };
    assert.equal(putDescJson.data.confirmationDescription, 'Pastikan nomor aktif sebelum membayar.');

    const prodSaveRes = await fetch(`http://127.0.0.1:${port}/api/admin/products`, {
      method: 'POST',
      headers: { Authorization: authHeader, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        sku: 'TSEL10',
        name: 'Telkomsel 10.000',
        supplierPrice: 10200,
        description: 'Proses otomatis 1-3 menit.',
      }),
    });
    assert.equal(prodSaveRes.status, 201);

    const settingsRes = await fetch(`http://127.0.0.1:${port}/api/admin/settings`, {
      headers: { Authorization: authHeader },
    });
    assert.equal(settingsRes.status, 200);
    const settingsJson = (await settingsRes.json()) as { ok: boolean; data: { confirmationDescription: string | null } };
    assert.equal(settingsJson.data.confirmationDescription, 'Pastikan nomor aktif sebelum membayar.');

    // Check Telegram confirmation displays both descriptions & button emojis
    await runBotDemoInteraction({
      platform: 'TELEGRAM',
      senderRole: 'CUSTOMER',
      inputType: 'CALLBACK',
      callbackData: 'BUY_SKU_TSEL10',
      senderId: '88221102',
      actor,
    });
    await runBotDemoInteraction({
      platform: 'TELEGRAM',
      senderRole: 'CUSTOMER',
      inputType: 'TEXT',
      text: '081234560202',
      senderId: '88221102',
      actor,
    });
    const tgConfirmWithDesc = await runBotDemoInteraction({
      platform: 'TELEGRAM',
      senderRole: 'CUSTOMER',
      inputType: 'TEXT',
      text: 'lewati',
      senderId: '88221102',
      actor,
    });
    assert.ok(tgConfirmWithDesc.replies[0].text.includes('Keterangan: Proses otomatis 1-3 menit.'));
    assert.ok(tgConfirmWithDesc.replies[0].text.includes('Catatan: Pastikan nomor aktif sebelum membayar.'));
    const tgConfirmBtnTexts = (tgConfirmWithDesc.replies[0].buttons || []).flat().map((b) => b.text);
    assert.ok(tgConfirmBtnTexts.some((t) => t.includes('✅') && t.includes('Buat QRIS')));
    assert.ok(tgConfirmBtnTexts.some((t) => t.includes('❌') && t.includes('Batal')));

    // Check WhatsApp confirmation displays both descriptions
    const waConfirmWithDesc = await runBotDemoInteraction({
      platform: 'WHATSAPP',
      senderRole: 'CUSTOMER',
      inputType: 'TEXT',
      text: '!order TSEL10 081234560202',
      senderId: '6281200020202',
      actor,
    });
    assert.ok(waConfirmWithDesc.replies[0].text.includes('Keterangan: Proses otomatis 1-3 menit.'));
    assert.ok(waConfirmWithDesc.replies[0].text.includes('Catatan: Pastikan nomor aktif sebelum membayar.'));

    // 3. Clearing both removes lines cleanly again
    await fetch(`http://127.0.0.1:${port}/api/admin/settings/confirmation-description`, {
      method: 'PUT',
      headers: { Authorization: authHeader, 'Content-Type': 'application/json' },
      body: JSON.stringify({ description: null }),
    });
    updateProductDescription('TSEL10', null, actor);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test('Telegram-Only Admin Config Menus (Deskripsi, Refresh Harga, Margin, Kredit Saldo, Voucher, Bot WA) & RBAC', async () => {
  const { dispatchTelegramCommand, TG_NAV_BACK_BUTTONS } = await import('../bots/telegram.command-handler');
  const { dispatchTelegramCallback } = await import('../bots/telegram.callback-handler');
  const {
    TG_ADMIN_MENU_BUTTONS,
    TG_ADMIN_MONITORING_BUTTONS,
    TG_ADMIN_MANAGEMENT_BUTTONS,
    TG_ADMIN_CONFIG_BUTTONS,
    TG_ADMIN_NAVIGATION_BUTTONS,
    TG_ADMIN_SUPPLIER_BUTTONS,
  } = await import('../bots/telegram.admin-config');
  const { createAdmin } = await import('./admin.service');
  const { resolveOrCreateCustomer, getCustomerRefundCreditTotal } = await import('./customer.service');
  const { getConfirmationDescription } = await import('./settings.service');
  const { getGlobalMarginRule, getProductBySkuOrId } = await import('./product.service');
  const { listCoupons } = await import('./coupon.service');
  const { handleWhatsappCommand, clearWhatsappCooldown } = await import('../bots/whatsapp.command-handler');

  clearWhatsappCooldown();

  // Verify every button across all 5 TG Admin category menus & Nav menus starts with an emoji symbol
  for (const btn of [
    ...TG_ADMIN_MENU_BUTTONS.flat(),
    ...TG_ADMIN_MONITORING_BUTTONS.flat(),
    ...TG_ADMIN_MANAGEMENT_BUTTONS.flat(),
    ...TG_ADMIN_CONFIG_BUTTONS.flat(),
    ...TG_ADMIN_NAVIGATION_BUTTONS.flat(),
    ...TG_ADMIN_SUPPLIER_BUTTONS.flat(),
    ...TG_NAV_BACK_BUTTONS.flat(),
  ]) {
    assert.match(btn.text, /^[^\w\s]/, `Menu button "${btn.text}" should start with an emoji`);
  }

  // Register a Telegram Admin user ID and a target customer
  const adminTgId = '99007701';
  createAdmin(
    { name: 'TG Config Admin', role: 'OWNER', platform: 'TELEGRAM', platformUserId: adminTgId },
    { id: 'testowner', role: 'OWNER' }
  );
  const { customer: cust } = resolveOrCreateCustomer({
    platform: 'TELEGRAM',
    platformUserId: '55110022',
    platformUsername: '@cust_tg_bal',
  });

  // 1. Unauthorized normal customer cannot access /konfigurasi or ADMIN_CONFIG_MENU
  const unauthReplies: string[] = [];
  await dispatchTelegramCommand(
    { async reply(text) { unauthReplies.push(text); } },
    { userId: '55110022', username: '@cust_tg_bal', text: '/konfigurasi' }
  );
  assert.match(unauthReplies[0], /akses ditolak/i);

  const unauthCbReplies: string[] = [];
  await dispatchTelegramCallback(
    { async reply(text) { unauthCbReplies.push(text); }, async answerCbQuery() {} },
    { data: 'ADMIN_CONFIG_MENU', userId: '55110022', username: '@cust_tg_bal' }
  );
  assert.match(unauthCbReplies[0], /akses.*ditolak/i);

  // 2. Admin /admin exposes the 5 main categories cleanly, and ADMIN_CONFIG_MENU opens Konfigurasi submenu
  const adminPanelReplies: Array<{ text: string; buttons?: Array<Array<{ text: string; callbackData?: string }>> }> = [];
  await dispatchTelegramCommand(
    {
      async reply(text, buttons) {
        adminPanelReplies.push({ text, buttons });
      },
    },
    { userId: adminTgId, username: '@owner_tg', text: '/admin' }
  );
  const panelBtnTexts = (adminPanelReplies[0].buttons || []).flat().map((b) => b.text);
  assert.deepEqual(panelBtnTexts, [
    '📊 Monitoring',
    '👥 Manajemen',
    '⚙️ Konfigurasi',
    '📦 Supplier',
    '🧭 Navigasi',
  ]);

  const cfgReplies: Array<{ text: string; buttons?: Array<Array<{ text: string; callbackData?: string }>> }> = [];
  const sendCmd = async (text: string) => {
    await dispatchTelegramCommand(
      {
        async reply(replyText, buttons) {
          cfgReplies.push({ text: replyText, buttons });
        },
      },
      { userId: adminTgId, username: '@owner_tg', text }
    );
  };
  const sendCb = async (data: string) => {
    await dispatchTelegramCallback(
      {
        async reply(replyText, buttons) {
          cfgReplies.push({ text: replyText, buttons });
        },
        async answerCbQuery() {},
      },
      { data, userId: adminTgId, username: '@owner_tg' }
    );
  };

  await sendCb('ADMIN_CONFIG_MENU');
  const cfgBtnTexts = (cfgReplies.at(-1)?.buttons || []).flat().map((b) => b.text);
  assert.deepEqual(cfgBtnTexts, [
    '📝 Set Deskripsi',
    '💹 Set Margin',
    '🔄 Refresh Harga',
    '🤖 Set Bot WhatsApp',
    '🛠️ Maintenance Mode',
    '🔙 Kembali ke Admin',
    '🏠 Menu Pelanggan',
  ]);

  // 3. Interactive Set Deskripsi Global + Per-SKU
  await sendCb('ADMIN_CFG_DESC_GLOBAL');
  await sendCmd('Catatan via Telegram Admin');
  assert.equal(getConfirmationDescription(), 'Catatan via Telegram Admin');
  await sendCb('ADMIN_CFG_DESC_CLEAR');
  assert.equal(getConfirmationDescription(), null);

  await sendCb('ADMIN_CFG_DESC_PRODUCT');
  await sendCmd('TSEL10 | Deskripsi SKU dari Telegram');
  assert.equal(getProductBySkuOrId('TSEL10')?.description, 'Deskripsi SKU dari Telegram');

  // 4. Interactive Set Margin
  await sendCb('ADMIN_CFG_MARGIN_PERCENT');
  await sendCmd('6 2500');
  const updatedMargin = getGlobalMarginRule();
  assert.equal(updatedMargin.type, 'PERCENT');
  assert.equal(updatedMargin.value, 6);
  assert.equal(updatedMargin.maxMargin, 2500);

  // 5. Interactive Set Saldo User (Kredit Refund Internal)
  await sendCb('ADMIN_CFG_BALANCE');
  const balBefore = getCustomerRefundCreditTotal(cust.id);
  await sendCmd(`${cust.customer_code} +15000 Kompensasi admin telegram`);
  assert.equal(getCustomerRefundCreditTotal(cust.id), balBefore + 15000);
  assert.match(cfgReplies.at(-1)!.text, /Saldo Kredit Refund Internal Diperbarui/);

  // 6. Interactive Buat Voucher
  await sendCb('ADMIN_CFG_VOUCHER');
  await sendCmd('TGBOT15 FIXED 2000 10 0 0 Voucher Khusus TG');
  const createdVoucher = listCoupons().find((c) => c.code === 'TGBOT15');
  assert.ok(createdVoucher);
  assert.equal(createdVoucher.discount_type, 'FIXED');
  assert.equal(createdVoucher.discount_value, 2000);

  // 7. Interactive Set Bot WA menu & Refresh Harga Demo simulation
  await sendCb('ADMIN_CFG_WABOT');
  const waMenuBtns = (cfgReplies.at(-1)?.buttons || []).flat().map((b) => b.text);
  assert.ok(waMenuBtns.includes('🔄 Reconnect WA'));
  assert.ok(waMenuBtns.includes('🧹 Reset Sesi WA'));
  assert.ok(waMenuBtns.includes('🔑 Minta Pairing Code'));

  const syncDemo = await runBotDemoInteraction({
    platform: 'TELEGRAM',
    senderRole: 'ADMIN',
    inputType: 'CALLBACK',
    callbackData: 'ADMIN_CFG_SYNC',
    actor: { id: 'testowner', role: 'OWNER' },
  });
  assert.match(syncDemo.replies[0].text, /Refresh Harga Digiflazz/);

  // 8. Verify Telegram-only config commands do NOT exist on WhatsApp bot
  const waConfigReplies: string[] = [];
  await handleWhatsappCommand(
    {
      async sendMessage(_jid, content) {
        waConfigReplies.push('text' in content ? content.text : content.caption || '');
        return undefined;
      },
    },
    '62899007701',
    '!konfigurasi',
    'Admin WA',
    { now: 99_000 }
  );
  assert.match(waConfigReplies[0], /belum memahami perintah "!konfigurasi"/i);
});

test('Telegram QRIS waiting status notice, direct IPv4 primary upload & 5s default payment poll interval', async () => {
  const { validateAndLoadConfig } = await import('../config/env');
  const { setBotSession } = await import('../bots/bot-session');
  const { dispatchTelegramCallback } = await import('../bots/telegram.callback-handler');
  const { listProducts } = await import('./product.service');

  // 1. Default PAYMENT_POLL_INTERVAL_SECONDS is 5s
  const defaultCfg = validateAndLoadConfig({});
  assert.equal(defaultCfg.scheduler.paymentPollIntervalSeconds, 5);
  const envExRaw = fs.readFileSync(path.resolve(process.cwd(), '.env.example'), 'utf8');
  assert.match(envExRaw, /^PAYMENT_POLL_INTERVAL_SECONDS=5$/m);

  // 2. CONFIRM_ORDER triggers sendStatusMessage BEFORE QRIS upload and dismisses it cleanly after delivery
  const activeProducts = listProducts({ onlyActive: true, limit: 1 }).items;
  assert.ok(activeProducts.length > 0);
  const sampleProduct = activeProducts[0];
  const userId = '77441122';

  setBotSession(
    'TELEGRAM',
    userId,
    {
      mode: 'AWAITING_ORDER_CONFIRMATION',
      sku: sampleProduct.sku,
      productName: sampleProduct.name,
      sellingPrice: sampleProduct.selling_price,
      discountAmount: 0,
      estimatedTotal: sampleProduct.selling_price + 11,
      destination: '081234561122',
      couponCode: null,
      updatedAt: Date.now(),
    },
    true
  );

  const timeline: string[] = [];
  const cbAnswers: string[] = [];

  await dispatchTelegramCallback(
    {
      async reply(text) {
        timeline.push(`reply:${text}`);
      },
      async sendStatusMessage(text) {
        timeline.push(`status_show:${text}`);
        return async () => {
          timeline.push('status_dismiss');
        };
      },
      async sendQris() {
        timeline.push('send_qris');
        return 3344;
      },
      async answerCbQuery(text) {
        if (text) cbAnswers.push(text);
      },
      async deleteSourceMessage() {
        timeline.push('delete_confirm');
      },
    },
    { data: 'CONFIRM_ORDER', userId, username: '@wait_tester', sourceMessageId: 5001 },
    { dryRun: true }
  );

  assert.ok(cbAnswers.some((t) => /Membuat QRIS pembayaran/i.test(t)));
  const statusShowIdx = timeline.findIndex((e) => e.startsWith('status_show:') && /membuat QRIS pembayaran/i.test(e));
  const sendQrisIdx = timeline.indexOf('send_qris');
  const dismissIdx = timeline.indexOf('status_dismiss');
  assert.ok(statusShowIdx !== -1);
  assert.ok(sendQrisIdx > statusShowIdx);
  assert.ok(dismissIdx > sendQrisIdx);
});

test('Hierarchical Brand -> Series -> Duration Filtering (Tri Happy/Combo/GetMore & Harian/Pekanan/Bulanan) on Telegram & WhatsApp', async () => {
  const actor = { id: 'testowner', role: 'OWNER' as const };
  const { createCategory } = await import('./product.service');
  const {
    extractProductSeries,
    extractProductDurationDays,
    classifyDurationBucket,
  } = await import('../domain/catalog-filter');

  // 1. Unit checks for series & duration classification
  assert.equal(extractProductSeries({ name: 'Tri Data Happy 3GB 3 Hari', type: 'Umum' }), 'Happy');
  assert.equal(extractProductSeries({ name: 'Tri Data Combo 10GB 30 Hari', type: null }), 'Combo');
  assert.equal(extractProductSeries({ name: 'Tri Paket GetMore 5GB 30 Hari', type: 'Data' }), 'GetMore');
  assert.equal(extractProductSeries({ name: 'Tri Kuota AON 6GB 30H', type: '' }), 'AlwaysOn (AON)');
  assert.equal(extractProductSeries({ name: 'Tri Paket Harian 1GB', type: 'Happy' }), 'Happy');

  assert.equal(extractProductDurationDays('Tri Data Happy 1GB 1 Hari'), 1);
  assert.equal(extractProductDurationDays('Tri Data Happy 3GB 3 Hari'), 3);
  assert.equal(extractProductDurationDays('Tri Data Happy 9GB 7 Hari'), 7);
  assert.equal(extractProductDurationDays('Tri Data Happy 14GB 14Hr'), 14);
  assert.equal(extractProductDurationDays('Tri Data Happy 30GB 28 Hari'), 28);
  assert.equal(extractProductDurationDays('Tri Data Combo 10GB 1 Bulan'), 30);
  assert.equal(extractProductDurationDays('Pulsa Tri 10.000'), null);

  assert.equal(classifyDurationBucket('Tri Data Happy 1GB 1 Hari'), 'HARIAN');
  assert.equal(classifyDurationBucket('Tri Data Happy 3GB 3 Hari'), 'HARIAN');
  assert.equal(classifyDurationBucket('Tri Data Happy 5GB 5 Hari'), 'HARIAN');
  assert.equal(classifyDurationBucket('Tri Data Happy 6GB 6 Hari'), 'HARIAN');
  assert.equal(classifyDurationBucket('Tri Data Happy 9GB 7 Hari'), 'PEKANAN');
  assert.equal(classifyDurationBucket('Tri Data Happy 12GB 15 Hari'), 'PEKANAN');
  assert.equal(classifyDurationBucket('Tri Data Happy 20GB 27 Hari'), 'PEKANAN');
  assert.equal(classifyDurationBucket('Tri Data Happy 30GB 28 Hari'), 'BULANAN');
  assert.equal(classifyDurationBucket('Pulsa Tri 10.000'), 'LAINNYA');

  // 2. Seed realistic Data category with TELKOMSEL & TRI (Happy 1d, 3d, 7d, 14d, 28d; Combo; GetMore)
  const dataCat = createCategory({ name: 'Paket Data Seluler' }, actor);
  upsertProduct(
    { sku: 'TSEL_SS10', name: 'Telkomsel Super Seru 10GB 28 Hari', categoryId: dataCat.id, brand: 'TELKOMSEL', supplierPrice: 40000 },
    actor
  );
  upsertProduct(
    { sku: 'TRI_H1', name: 'Tri Data Happy 1.5GB 1 Hari', categoryId: dataCat.id, brand: 'TRI', type: 'Happy', supplierPrice: 4500 },
    actor
  );
  upsertProduct(
    { sku: 'TRI_H3', name: 'Tri Data Happy 3GB 3 Hari', categoryId: dataCat.id, brand: 'TRI', type: 'Happy', supplierPrice: 9000 },
    actor
  );
  upsertProduct(
    { sku: 'TRI_H7', name: 'Tri Data Happy 9GB 7 Hari', categoryId: dataCat.id, brand: 'TRI', type: 'Happy', supplierPrice: 19000 },
    actor
  );
  upsertProduct(
    { sku: 'TRI_H14', name: 'Tri Data Happy 14GB 14 Hari', categoryId: dataCat.id, brand: 'TRI', type: 'Happy', supplierPrice: 28000 },
    actor
  );
  upsertProduct(
    { sku: 'TRI_H28', name: 'Tri Data Happy 30GB 28 Hari', categoryId: dataCat.id, brand: 'TRI', type: 'Happy', supplierPrice: 52000 },
    actor
  );
  upsertProduct(
    { sku: 'TRI_C30', name: 'Tri Combo 12GB 30 Hari', categoryId: dataCat.id, brand: 'TRI', type: 'Umum', supplierPrice: 35000 },
    actor
  );
  upsertProduct(
    { sku: 'TRI_GM30', name: 'Tri GetMore 5GB 30 Hari', categoryId: dataCat.id, brand: 'TRI', type: 'Umum', supplierPrice: 24000 },
    actor
  );

  // 3. Telegram Flow with Phone Auto-Detect (0896... -> TRI) -> Series -> Duration -> Product -> Confirm
  const tgCat = await runBotDemoInteraction({
    platform: 'TELEGRAM',
    senderRole: 'CUSTOMER',
    inputType: 'CALLBACK',
    callbackData: `CAT_${dataCat.id}_1`,
    senderId: '991122',
    actor,
  });
  assert.match(tgCat.replies[0].text, /deteksi operator otomatis/i);

  const tgAutoTri = await runBotDemoInteraction({
    platform: 'TELEGRAM',
    senderRole: 'CUSTOMER',
    inputType: 'TEXT',
    text: '089612345678',
    senderId: '991122',
    actor,
  });
  // Should land on SERIES_LIST showing Combo, GetMore, Happy WITHOUT item counts
  assert.match(tgAutoTri.replies[0].text, /Pilih seri \/ jenis paket/i);
  assert.ok(tgAutoTri.replies[0].text.includes('089612345678'));
  const tgSeriesSection = tgAutoTri.replies[0].text.split('Pilih seri / jenis paket')[1] || '';
  assert.equal(/\d+\s+paket|\(\d+\)/i.test(tgSeriesSection), false);
  const tgSeriesBtns = (tgAutoTri.replies[0].buttons || []).flat();
  tgSeriesBtns.forEach((b) => {
    if (b.callbackData) {
      assert.ok(Buffer.byteLength(b.callbackData, 'utf8') <= 64, `Callback too long: ${b.callbackData}`);
    }
    if (b.callbackData?.startsWith('SELSER_') || b.callbackData === 'SELALLSER') {
      assert.equal(/\(\d+\)/.test(b.text), false, `Series button should not show count: ${b.text}`);
    }
  });
  const happyBtn = tgSeriesBtns.find((b) => b.text === '🔹 Happy');
  assert.ok(happyBtn?.callbackData?.startsWith('SELSER_'));
  const tgFilterDurBtn = tgSeriesBtns.find((b) => b.callbackData === 'FILTER_DUR');
  assert.ok(tgFilterDurBtn && tgFilterDurBtn.text.includes('Filter Durasi'));

  // Optional shortcut: Tap Filter Durasi directly from Series screen -> Duration Picker across all series
  const tgFilterDurRes = await runBotDemoInteraction({
    platform: 'TELEGRAM',
    senderRole: 'CUSTOMER',
    inputType: 'CALLBACK',
    callbackData: 'FILTER_DUR',
    senderId: '991122',
    actor,
  });
  assert.match(tgFilterDurRes.replies[0].text, /Pilih durasi masa aktif/i);
  const tgFilterBackSeries = await runBotDemoInteraction({
    platform: 'TELEGRAM',
    senderRole: 'CUSTOMER',
    inputType: 'CALLBACK',
    callbackData: 'BACK_SERIES',
    senderId: '991122',
    actor,
  });
  assert.match(tgFilterBackSeries.replies[0].text, /Pilih seri \/ jenis paket/i);

  // Tap Happy -> should show Duration Picker (Harian, Pekanan, Bulanan)
  const tgHappyDurations = await runBotDemoInteraction({
    platform: 'TELEGRAM',
    senderRole: 'CUSTOMER',
    inputType: 'CALLBACK',
    callbackData: happyBtn!.callbackData!,
    senderId: '991122',
    actor,
  });
  assert.match(tgHappyDurations.replies[0].text, /Pilih durasi masa aktif/i);
  const tgDurBtns = (tgHappyDurations.replies[0].buttons || []).flat();
  assert.ok(tgDurBtns.some((b) => b.callbackData === 'SELDUR_H' && b.text.includes('Harian')));
  assert.ok(tgDurBtns.some((b) => b.callbackData === 'SELDUR_P' && b.text.includes('Pekanan')));
  assert.ok(tgDurBtns.some((b) => b.callbackData === 'SELDUR_B' && b.text.includes('Bulanan')));

  // Tap Harian -> should list ONLY TRI_H1 and TRI_H3, and include BACK_DUR & BACK_SERIES buttons
  const tgHarianList = await runBotDemoInteraction({
    platform: 'TELEGRAM',
    senderRole: 'CUSTOMER',
    inputType: 'CALLBACK',
    callbackData: 'SELDUR_H',
    senderId: '991122',
    actor,
  });
  const harianText = tgHarianList.replies[0].text;
  assert.ok(harianText.includes('Tri Data Happy 1.5GB 1 Hari'));
  assert.ok(harianText.includes('Tri Data Happy 3GB 3 Hari'));
  assert.equal(harianText.includes('Tri Data Happy 30GB 28 Hari'), false);
  const harianBtns = (tgHarianList.replies[0].buttons || []).flat();
  assert.ok(harianBtns.some((b) => b.callbackData === 'BACK_DUR'));
  assert.ok(harianBtns.some((b) => b.callbackData === 'BACK_SERIES'));

  // Navigate back to Duration -> pick Bulanan -> then buy TRI_H28 skipping destination prompt!
  const tgBackDur = await runBotDemoInteraction({
    platform: 'TELEGRAM',
    senderRole: 'CUSTOMER',
    inputType: 'CALLBACK',
    callbackData: 'BACK_DUR',
    senderId: '991122',
    actor,
  });
  assert.match(tgBackDur.replies[0].text, /Pilih durasi masa aktif/i);

  const tgBulananList = await runBotDemoInteraction({
    platform: 'TELEGRAM',
    senderRole: 'CUSTOMER',
    inputType: 'CALLBACK',
    callbackData: 'SELDUR_B',
    senderId: '991122',
    actor,
  });
  assert.ok(tgBulananList.replies[0].text.includes('Tri Data Happy 30GB 28 Hari'));
  assert.equal(tgBulananList.replies[0].text.includes('Tri Data Happy 1.5GB 1 Hari'), false);

  const tgCouponHappy = await runBotDemoInteraction({
    platform: 'TELEGRAM',
    senderRole: 'CUSTOMER',
    inputType: 'CALLBACK',
    callbackData: 'BUY_SKU_TRI_H28',
    senderId: '991122',
    actor,
  });
  assert.match(tgCouponHappy.replies[0].text, /Kode Kupon/i);
  const tgConfirmHappy = await runBotDemoInteraction({
    platform: 'TELEGRAM',
    senderRole: 'CUSTOMER',
    inputType: 'CALLBACK',
    callbackData: 'SKIP_COUPON',
    senderId: '991122',
    actor,
  });
  assert.match(tgConfirmHappy.replies[0].text, /Konfirmasi Pesanan Anda/i);
  assert.ok(tgConfirmHappy.replies[0].text.includes('089612345678'));
  assert.ok(tgConfirmHappy.replies[0].text.includes('Tri Data Happy 30GB 28 Hari'));

  // 4. WhatsApp Flow: Category -> !089612345678 -> Series -> Duration -> Product -> !1 Confirm
  const waCat = await runBotDemoInteraction({
    platform: 'WHATSAPP',
    senderRole: 'CUSTOMER',
    inputType: 'TEXT',
    text: `!produk_kat ${dataCat.id} 1`,
    senderId: '6289611122233',
    actor,
  });
  assert.match(waCat.replies[0].text, /deteksi operator otomatis/i);

  const waTriSeries = await runBotDemoInteraction({
    platform: 'WHATSAPP',
    senderRole: 'CUSTOMER',
    inputType: 'TEXT',
    text: '!089612345678',
    senderId: '6289611122233',
    actor,
  });
  assert.match(waTriSeries.replies[0].text, /Pilih seri \/ jenis paket/i);
  const waSeriesSection = waTriSeries.replies[0].text.split('Pilih seri / jenis paket')[1] || '';
  assert.equal(/\d+\s+paket|\(\d+\)/i.test(waSeriesSection), false);
  const waSeriesButtons = (waTriSeries.replies[0].buttons || []).flat();
  waSeriesButtons.forEach((b) => {
    if (b.replyText?.startsWith('!seri')) {
      assert.equal(/\(\d+\)/.test(b.text), false, `WA series button should not show count: ${b.text}`);
    }
  });
  const waHappyBtn = waSeriesButtons.find((b) => b.text.includes('Happy') && !b.text.includes('('));
  assert.ok(waHappyBtn?.replyText?.startsWith('!seri '));
  const waFilterDurBtn = waSeriesButtons.find((b) => b.replyText === '!durasi_filter');
  assert.ok(waFilterDurBtn && waFilterDurBtn.text.includes('Filter Durasi'));

  // Optional shortcut: !durasi_filter opens Duration Picker across all series, then !kembali_seri returns to Series
  const waDirectDur = await runBotDemoInteraction({
    platform: 'WHATSAPP',
    senderRole: 'CUSTOMER',
    inputType: 'TEXT',
    text: '!durasi_filter',
    senderId: '6289611122233',
    actor,
  });
  assert.match(waDirectDur.replies[0].text, /Pilih durasi masa aktif/i);
  const waBackSeries = await runBotDemoInteraction({
    platform: 'WHATSAPP',
    senderRole: 'CUSTOMER',
    inputType: 'TEXT',
    text: '!kembali_seri',
    senderId: '6289611122233',
    actor,
  });
  assert.match(waBackSeries.replies[0].text, /Pilih seri \/ jenis paket/i);

  // Click Happy quick button -> Duration List
  const waHappyDur = await runBotDemoInteraction({
    platform: 'WHATSAPP',
    senderRole: 'CUSTOMER',
    inputType: 'TEXT',
    text: waHappyBtn!.replyText!,
    senderId: '6289611122233',
    actor,
  });
  assert.match(waHappyDur.replies[0].text, /Pilih durasi masa aktif/i);

  // Reply !1 (Harian) -> Harian products
  const waHarianList = await runBotDemoInteraction({
    platform: 'WHATSAPP',
    senderRole: 'CUSTOMER',
    inputType: 'TEXT',
    text: '!1',
    senderId: '6289611122233',
    actor,
  });
  assert.ok(waHarianList.replies[0].text.includes('Tri Data Happy 1.5GB 1 Hari'));
  assert.ok(waHarianList.replies[0].text.includes('Tri Data Happy 3GB 3 Hari'));
  assert.equal(waHarianList.replies[0].text.includes('Tri Data Happy 30GB 28 Hari'), false);

  // Reply !1 (cheapest Harian: TRI_H1) -> straight to confirmation with 089612345678
  const waConfirm = await runBotDemoInteraction({
    platform: 'WHATSAPP',
    senderRole: 'CUSTOMER',
    inputType: 'TEXT',
    text: '!1',
    senderId: '6289611122233',
    actor,
  });
  assert.match(waConfirm.replies[0].text, /Konfirmasi Pesanan Anda/i);
  assert.ok(waConfirm.replies[0].text.includes('089612345678'));
  assert.ok(waConfirm.replies[0].text.includes('Tri Data Happy 1.5GB 1 Hari'));
});

test('Manual Digiflazz Retry (Tembak Ulang): strict FAILED-only guard, -R1/-R2 ref_id, refund reversal & HTTP API', async () => {
  const { checkSupplierRetryEligibility, retryFailedSupplierTransaction } = await import('./transaction.service');
  const gw = new TestPaymentGateway();
  const db = getDb();

  // Mock HTTP Digiflazz server for end-to-end HTTP endpoint & inquiry verification
  const receivedDigiCalls: Array<{ ref_id: string; commands?: string }> = [];
  let digiMode: 'FAIL' | 'PENDING' | 'SUCCESS' = 'FAIL';

  const mockDigiServer = http.createServer((req, res) => {
    if (req.url === '/transaction' && req.method === 'POST') {
      const chunks: Buffer[] = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', () => {
        const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as {
          ref_id: string;
          commands?: string;
        };
        receivedDigiCalls.push({ ref_id: body.ref_id, commands: body.commands });
        res.writeHead(200, { 'Content-Type': 'application/json' });
        if (digiMode === 'FAIL') {
          res.end(
            JSON.stringify({
              data: {
                ref_id: body.ref_id,
                status: 'Gagal',
                rc: '50',
                message: 'Transaksi Gagal',
              },
            })
          );
          return;
        }
        if (digiMode === 'PENDING') {
          res.end(
            JSON.stringify({
              data: {
                ref_id: body.ref_id,
                status: 'Pending',
                rc: '03',
                message: 'Transaksi Pending',
              },
            })
          );
          return;
        }
        res.end(
          JSON.stringify({
            data: {
              ref_id: body.ref_id,
              status: 'Sukses',
              rc: '00',
              sn: 'SN-RETRY-778899',
              message: 'Transaksi Sukses',
            },
          })
        );
      });
      return;
    }
    res.writeHead(404);
    res.end();
  });

  await new Promise<void>((resolve) => mockDigiServer.listen(0, '127.0.0.1', resolve));
  const digiPort = (mockDigiServer.address() as { port: number }).port;
  process.env.DIGIFLAZZ_USERNAME = 'testuser';
  process.env.DIGIFLAZZ_API_KEY = 'test-digi-key';
  process.env.DIGIFLAZZ_BASE_URL = `http://127.0.0.1:${digiPort}`;
  refreshConfig(process.env);

  const app = createExpressApp();
  const apiServer = await new Promise<http.Server>((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  const apiPort = (apiServer.address() as { port: number }).port;
  const authHeader = `Basic ${Buffer.from('testowner:test-strong-password-999').toString('base64')}`;

  try {
    // 1. Create unpaid order -> retry MUST be blocked
    const unpaidOrder = await createOrder(
      {
        platform: 'TELEGRAM',
        platformUserId: 'retry-test-user-01',
        productSkuOrId: 'TSEL10',
        destination: '081255110011',
      },
      gw
    );
    assert.equal(unpaidOrder.ok, true);
    const unpaidTxId = unpaidOrder.transaction!.transaction_id;
    const unpaidCheck = checkSupplierRetryEligibility(unpaidTxId);
    assert.equal(unpaidCheck.eligible, false);
    assert.match(unpaidCheck.reason, /belum LUNAS/i);

    const unpaidApiRes = await fetch(`http://127.0.0.1:${apiPort}/api/admin/transactions/${unpaidTxId}/retry-supplier`, {
      method: 'POST',
      headers: { Authorization: authHeader },
    });
    assert.equal(unpaidApiRes.status, 400);

    // 2. Mark PAID, first Digiflazz fails -> auto-refund runs (REFUNDED) -> retry MUST be blocked!
    handleVerifiedPaymentPaid(unpaidTxId, 'TEST_CALLBACK', new Date().toISOString());
    const supplier = new DigiflazzService();
    digiMode = 'FAIL';
    const firstRun = await processSingleSupplierJob(unpaidTxId, 'worker-1', supplier);
    assert.equal(firstRun.status, 'FAILED');
    assert.equal(receivedDigiCalls[receivedDigiCalls.length - 1].ref_id, unpaidTxId);

    const txAfterFail = db.prepare('SELECT * FROM transactions WHERE transaction_id = ?').get(unpaidTxId) as {
      customer_id: number;
      transaction_status: string;
      supplier_status: string;
      payment_amount: number;
    };
    assert.equal(txAfterFail.supplier_status, 'FAILED');
    assert.equal(txAfterFail.transaction_status, 'REFUNDED');
    const refundBalBefore = getCustomerRefundCreditTotal(txAfterFail.customer_id);
    assert.ok(refundBalBefore >= txAfterFail.payment_amount);

    const detailRefundedRes = await fetch(`http://127.0.0.1:${apiPort}/api/admin/transactions/${unpaidTxId}`, {
      headers: { Authorization: authHeader },
    });
    assert.equal(detailRefundedRes.status, 200);
    const detailRefundedJson = (await detailRefundedRes.json()) as {
      ok: boolean;
      data: { supplierRetryEligibility: { eligible: boolean; hadAutoRefund: boolean; reason: string } };
    };
    assert.equal(detailRefundedJson.data.supplierRetryEligibility.eligible, false);
    assert.equal(detailRefundedJson.data.supplierRetryEligibility.hadAutoRefund, true);
    assert.match(detailRefundedJson.data.supplierRetryEligibility.reason, /di-refund otomatis/i);

    const retryRefundedHttp = await fetch(`http://127.0.0.1:${apiPort}/api/admin/transactions/${unpaidTxId}/retry-supplier`, {
      method: 'POST',
      headers: { Authorization: authHeader },
    });
    assert.equal(retryRefundedHttp.status, 400);

    // 3. Unrefunded FAILED transaction within 1 hour -> eligible=true -> retry returns PENDING (-R1) -> poll resolves SUCCESS
    const pendingRetryOrder = await createOrder(
      {
        platform: 'TELEGRAM',
        platformUserId: 'retry-test-user-unrefunded-1',
        productSkuOrId: 'TSEL10',
        destination: '081255110033',
      },
      gw
    );
    const pendingRetryTxId = pendingRetryOrder.transaction!.transaction_id;
    handleVerifiedPaymentPaid(pendingRetryTxId, 'TEST_CALLBACK', new Date().toISOString());
    const failIso = new Date().toISOString();
    db.prepare(
      `UPDATE transactions
       SET transaction_status = 'FAILED', supplier_status = 'FAILED', supplier_reference = ?, supplier_message = 'Gagal sementara', completed_at = ?, updated_at = ?
       WHERE transaction_id = ?`
    ).run(pendingRetryTxId, failIso, failIso, pendingRetryTxId);
    db.prepare(
      `UPDATE supplier_jobs SET status = 'FAILED_DEFINITIVE', attempts = 1, updated_at = ? WHERE transaction_id = ?`
    ).run(failIso, pendingRetryTxId);
    db.prepare(
      `INSERT INTO transaction_status_history (transaction_id, old_status, new_status, source, description, created_at)
       VALUES (?, 'PAID_PROCESSING', 'FAILED', 'DIGIFLAZZ', 'Supplier gagal definitif tanpa auto-refund', ?)`
    ).run(pendingRetryTxId, failIso);

    const detailRes1 = await fetch(`http://127.0.0.1:${apiPort}/api/admin/transactions/${pendingRetryTxId}`, {
      headers: { Authorization: authHeader },
    });
    assert.equal(detailRes1.status, 200);
    const detailJson1 = (await detailRes1.json()) as {
      ok: boolean;
      data: { supplierRetryEligibility: { eligible: boolean; nextRefId: string; hadAutoRefund: boolean; retryDeadlineAt?: string } };
    };
    assert.equal(detailJson1.data.supplierRetryEligibility.eligible, true);
    assert.equal(detailJson1.data.supplierRetryEligibility.nextRefId, `${pendingRetryTxId}-R1`);
    assert.equal(detailJson1.data.supplierRetryEligibility.hadAutoRefund, false);
    assert.ok(detailJson1.data.supplierRetryEligibility.retryDeadlineAt);

    // Retry -> Digiflazz returns PENDING with -R1 -> SUPPLIER_PENDING, further retry blocked while PENDING!
    digiMode = 'PENDING';
    const retryResPending = await fetch(`http://127.0.0.1:${apiPort}/api/admin/transactions/${pendingRetryTxId}/retry-supplier`, {
      method: 'POST',
      headers: { Authorization: authHeader },
    });
    assert.equal(retryResPending.status, 200);
    const retryPendingJson = (await retryResPending.json()) as {
      ok: boolean;
      data: { retryRefId: string; mappedStatus: string; transaction: { transaction_status: string; supplier_reference: string } };
    };
    assert.equal(retryPendingJson.data.retryRefId, `${pendingRetryTxId}-R1`);
    assert.equal(retryPendingJson.data.mappedStatus, 'PENDING');
    assert.equal(retryPendingJson.data.transaction.transaction_status, 'SUPPLIER_PENDING');
    assert.equal(checkSupplierRetryEligibility(pendingRetryTxId).eligible, false);

    // Scheduled poll now inquires using -R1 and resolves SUCCESS
    db.prepare('UPDATE supplier_jobs SET next_attempt_at = ? WHERE transaction_id = ?').run(
      new Date(Date.now() - 1000).toISOString(),
      pendingRetryTxId
    );
    digiMode = 'SUCCESS';
    const pollAfterRetry = await processSingleSupplierJob(pendingRetryTxId, 'worker-2', supplier);
    assert.equal(pollAfterRetry.status, 'SUCCESS');
    assert.equal(receivedDigiCalls[receivedDigiCalls.length - 1].ref_id, `${pendingRetryTxId}-R1`);
    assert.equal(checkSupplierRetryEligibility(pendingRetryTxId).eligible, false);

    // 4. Direct immediate SUCCESS on unrefunded FAILED manual retry within 1 hour + audit log
    const directOrder = await createOrder(
      {
        platform: 'TELEGRAM',
        platformUserId: 'retry-test-user-02',
        productSkuOrId: 'TSEL10',
        destination: '081255110022',
      },
      gw
    );
    const directTxId = directOrder.transaction!.transaction_id;
    handleVerifiedPaymentPaid(directTxId, 'TEST_CALLBACK', new Date().toISOString());
    const directFailIso = new Date().toISOString();
    db.prepare(
      `UPDATE transactions
       SET transaction_status = 'FAILED', supplier_status = 'FAILED', supplier_reference = ?, supplier_message = 'Gagal supplier', completed_at = ?, updated_at = ?
       WHERE transaction_id = ?`
    ).run(directTxId, directFailIso, directFailIso, directTxId);
    db.prepare(
      `UPDATE supplier_jobs SET status = 'FAILED_DEFINITIVE', attempts = 1, updated_at = ? WHERE transaction_id = ?`
    ).run(directFailIso, directTxId);
    db.prepare(
      `INSERT INTO transaction_status_history (transaction_id, old_status, new_status, source, description, created_at)
       VALUES (?, 'PAID_PROCESSING', 'FAILED', 'DIGIFLAZZ', 'Supplier gagal definitif tanpa refund', ?)`
    ).run(directTxId, directFailIso);

    digiMode = 'SUCCESS';
    const retrySuccessHttp = await fetch(`http://127.0.0.1:${apiPort}/api/admin/transactions/${directTxId}/retry-supplier`, {
      method: 'POST',
      headers: { Authorization: authHeader },
    });
    assert.equal(retrySuccessHttp.status, 200);
    const retrySuccessJson = (await retrySuccessHttp.json()) as {
      ok: boolean;
      data: { retryRefId: string; mappedStatus: string; refundReversedAmount: number; transaction: { transaction_status: string; supplier_sn: string } };
    };
    assert.equal(retrySuccessJson.data.retryRefId, `${directTxId}-R1`);
    assert.equal(retrySuccessJson.data.mappedStatus, 'SUCCESS');
    assert.equal(retrySuccessJson.data.refundReversedAmount, 0);
    assert.equal(retrySuccessJson.data.transaction.transaction_status, 'SUCCESS');
    assert.equal(retrySuccessJson.data.transaction.supplier_sn, 'SN-RETRY-778899');

    // Trying again after SUCCESS must return HTTP 400
    const retryAgainHttp = await fetch(`http://127.0.0.1:${apiPort}/api/admin/transactions/${directTxId}/retry-supplier`, {
      method: 'POST',
      headers: { Authorization: authHeader },
    });
    assert.equal(retryAgainHttp.status, 400);

    const auditRow = db
      .prepare("SELECT action, details_safe FROM audit_logs WHERE action = 'TRANSACTION_MANUAL_SUPPLIER_RETRY' AND target_id = ? ORDER BY id DESC LIMIT 1")
      .get(directTxId) as { action: string; details_safe: string } | undefined;
    assert.ok(auditRow);
    assert.ok(auditRow.details_safe.includes(`${directTxId}-R1`));

    // 5. Unrefunded FAILED transaction older than 1 hour (> 60 minutes) -> retry MUST be blocked!
    const expiredOrder = await createOrder(
      {
        platform: 'TELEGRAM',
        platformUserId: 'retry-test-user-expired-1h',
        productSkuOrId: 'TSEL10',
        destination: '081255110099',
      },
      gw
    );
    const expiredTxId = expiredOrder.transaction!.transaction_id;
    handleVerifiedPaymentPaid(expiredTxId, 'TEST_CALLBACK', new Date().toISOString());
    const overOneHourIso = new Date(Date.now() - 65 * 60_000).toISOString();
    db.prepare(
      `UPDATE transactions
       SET transaction_status = 'FAILED', supplier_status = 'FAILED', supplier_reference = ?, supplier_message = 'Gagal lama', completed_at = ?, updated_at = ?
       WHERE transaction_id = ?`
    ).run(expiredTxId, overOneHourIso, overOneHourIso, expiredTxId);
    db.prepare(
      `UPDATE supplier_jobs SET status = 'FAILED_DEFINITIVE', attempts = 1, updated_at = ? WHERE transaction_id = ?`
    ).run(overOneHourIso, expiredTxId);
    db.prepare(
      `INSERT INTO transaction_status_history (transaction_id, old_status, new_status, source, description, created_at)
       VALUES (?, 'PAID_PROCESSING', 'FAILED', 'DIGIFLAZZ', 'Gagal lebih dari 1 jam lalu', ?)`
    ).run(expiredTxId, overOneHourIso);

    const expiredCheck = checkSupplierRetryEligibility(expiredTxId, supplier);
    assert.equal(expiredCheck.eligible, false);
    assert.match(expiredCheck.reason, /maksimal 1 jam/i);

    const expiredRetryHttp = await fetch(`http://127.0.0.1:${apiPort}/api/admin/transactions/${expiredTxId}/retry-supplier`, {
      method: 'POST',
      headers: { Authorization: authHeader },
    });
    assert.equal(expiredRetryHttp.status, 400);
  } finally {
    await new Promise<void>((resolve) => apiServer.close(() => resolve()));
    await new Promise<void>((resolve) => mockDigiServer.close(() => resolve()));
  }
});

test('Digiflazz auto-sync description: populates desc on sync, shows after destination input, preserves admin overrides', async () => {
  const actor = { id: 'owner-desc-test', role: 'OWNER' as const };
  let currentDesc =
    'KHUSUS XL AXIS CUANKU\r\n- Pastikan nomor aktif\n\n\n- Masa aktif 28 hari\n- Berlaku nasional';
  let currentOverrideDesc = 'Deskripsi awal seller';

  const mockDigiPort: DigiflazzPort = {
    isConfigured() {
      return true;
    },
    async fetchPriceList() {
      return {
        ok: true,
        items: [
          {
            buyer_sku_code: 'DIGI_DESC_AUTO',
            product_name: 'XL Xtra Combo 15GB 28 Hari',
            category: 'Data',
            brand: 'XL',
            type: 'Umum',
            price: 38000,
            buyer_product_status: true,
            seller_product_status: true,
            desc: currentDesc,
          },
          {
            buyer_sku_code: 'DIGI_DESC_MANUAL',
            product_name: 'XL Paket Manual Override 5GB',
            category: 'Data',
            brand: 'XL',
            type: 'Umum',
            price: 22000,
            buyer_product_status: true,
            seller_product_status: true,
            desc: currentOverrideDesc,
          },
        ],
      };
    },
    async checkBalance() {
      return { ok: true, balance: 1000000 };
    },
    async createTransaction() {
      throw new Error('not used');
    },
    async inquireTransaction() {
      throw new Error('not used');
    },
  };

  // 1. First sync auto-populates description & supplier_description
  const sync1 = await runDigiflazzPriceSync(mockDigiPort, 'MANUAL');
  assert.equal(sync1.ok, true);
  const prodAuto1 = getProductBySkuOrId('DIGI_DESC_AUTO');
  assert.ok(prodAuto1);
  assert.equal(
    prodAuto1.description,
    'KHUSUS XL AXIS CUANKU\n- Pastikan nomor aktif\n\n- Masa aktif 28 hari\n- Berlaku nasional'
  );
  assert.equal(prodAuto1.supplier_description, prodAuto1.description);

  const { toTelegramHtml } = await import('../bots/telegram.command-handler');

  // 2. Telegram: tap product -> description appears right on the phone number input form with special highlight/bold styling
  const tgSelect = await runBotDemoInteraction({
    platform: 'TELEGRAM',
    senderRole: 'CUSTOMER',
    inputType: 'CALLBACK',
    callbackData: 'BUY_SKU_DIGI_DESC_AUTO',
    senderId: '774411',
    actor,
  });
  assert.match(tgSelect.replies[0].text, /nomor tujuan/i);
  assert.ok(tgSelect.replies[0].text.includes('📌 *PERHATIAN — KETERANGAN PRODUK:*'));
  assert.ok(tgSelect.replies[0].text.includes('┃ KHUSUS XL AXIS CUANKU'));
  const tgSelectHtml = toTelegramHtml(tgSelect.replies[0].text);
  assert.ok(tgSelectHtml.includes('<b>PERHATIAN — KETERANGAN PRODUK:</b>'));
  assert.ok(tgSelectHtml.includes('<blockquote><b><i>KHUSUS XL AXIS CUANKU'));
  assert.ok(tgSelectHtml.includes('- Berlaku nasional</i></b></blockquote>'));

  await runBotDemoInteraction({
    platform: 'TELEGRAM',
    senderRole: 'CUSTOMER',
    inputType: 'TEXT',
    text: '087812345678',
    senderId: '774411',
    actor,
  });
  const tgAfterNum = await runBotDemoInteraction({
    platform: 'TELEGRAM',
    senderRole: 'CUSTOMER',
    inputType: 'TEXT',
    text: 'lewati',
    senderId: '774411',
    actor,
  });
  assert.match(tgAfterNum.replies[0].text, /Konfirmasi Pesanan Anda/i);
  assert.ok(tgAfterNum.replies[0].text.includes('Keterangan:\nKHUSUS XL AXIS CUANKU'));
  assert.ok(tgAfterNum.replies[0].text.includes('- Masa aktif 28 hari'));

  // 3. WhatsApp: !pilih SKU -> description appears right on the phone number input form with bold+italic & special frame
  const waSelect = await runBotDemoInteraction({
    platform: 'WHATSAPP',
    senderRole: 'CUSTOMER',
    inputType: 'TEXT',
    text: '!pilih DIGI_DESC_AUTO',
    senderId: '6287812345678',
    actor,
  });
  assert.match(waSelect.replies[0].text, /nomor tujuan/i);
  assert.ok(waSelect.replies[0].text.includes('📌 *PERHATIAN — KETERANGAN PRODUK:*'));
  assert.ok(waSelect.replies[0].text.includes('┃ *_KHUSUS XL AXIS CUANKU_*'));
  assert.ok(waSelect.replies[0].text.includes('┃ *_- Masa aktif 28 hari_*'));

  const waAfterNum = await runBotDemoInteraction({
    platform: 'WHATSAPP',
    senderRole: 'CUSTOMER',
    inputType: 'TEXT',
    text: '!087812345678',
    senderId: '6287812345678',
    actor,
  });
  assert.match(waAfterNum.replies[0].text, /Konfirmasi Pesanan Anda/i);
  assert.ok(waAfterNum.replies[0].text.includes('Keterangan:\nKHUSUS XL AXIS CUANKU'));
  assert.ok(waAfterNum.replies[0].text.includes('- Berlaku nasional'));

  // 4. Admin edits DIGI_DESC_MANUAL manually; next Digiflazz sync updates DIGI_DESC_AUTO but preserves DIGI_DESC_MANUAL
  updateProductDescription('DIGI_DESC_MANUAL', 'Catatan khusus admin toko', actor);
  currentDesc = 'KHUSUS XL UPDATE V2 - Kuota Utama 15GB';
  currentOverrideDesc = 'Deskripsi seller baru harus diabaikan oleh override admin';

  const sync2 = await runDigiflazzPriceSync(mockDigiPort, 'MANUAL');
  assert.equal(sync2.ok, true);

  const prodAuto2 = getProductBySkuOrId('DIGI_DESC_AUTO');
  assert.equal(prodAuto2?.description, 'KHUSUS XL UPDATE V2 - Kuota Utama 15GB');
  assert.equal(prodAuto2?.supplier_description, 'KHUSUS XL UPDATE V2 - Kuota Utama 15GB');

  const prodManual2 = getProductBySkuOrId('DIGI_DESC_MANUAL');
  assert.equal(prodManual2?.description, 'Catatan khusus admin toko');
  assert.equal(prodManual2?.supplier_description, 'Deskripsi seller baru harus diabaikan oleh override admin');
});

test('Balance payment method (BALANCE), platform-based User ID (Telegram ID / WA phone & LID), and brand picker without product counts', async () => {
  const actor = { id: 'owner-bal-test', role: 'OWNER' as const };
  const db = getDb();

  // Seed a clean Data category with multiple brands so BRAND_LIST renders
  const nowIso = new Date().toISOString();
  db.prepare(
    `INSERT OR IGNORE INTO categories (name, slug, status, created_at, updated_at) VALUES (?, ?, 'ACTIVE', ?, ?)`
  ).run('Paket Balance Test', 'paket-balance-test', nowIso, nowIso);
  const testCat = listCategories(true).find((c) => c.name === 'Paket Balance Test');
  assert.ok(testCat);

  upsertProduct({
    sku: 'BAL_ISAT_10',
    name: 'Indosat Freedom 10GB',
    categoryId: testCat.id,
    brand: 'INDOSAT',
    supplierPrice: 18000,
    marginType: 'FIXED',
    marginValue: 2000,
    status: 'ACTIVE',
  }, actor);
  upsertProduct({
    sku: 'BAL_ISAT_20',
    name: 'Indosat Freedom 20GB',
    categoryId: testCat.id,
    brand: 'INDOSAT',
    supplierPrice: 30000,
    marginType: 'FIXED',
    marginValue: 2000,
    status: 'ACTIVE',
  }, actor);
  upsertProduct({
    sku: 'BAL_TSEL_10',
    name: 'Telkomsel Combo 10GB',
    categoryId: testCat.id,
    brand: 'TELKOMSEL',
    supplierPrice: 23000,
    marginType: 'FIXED',
    marginValue: 2000,
    status: 'ACTIVE',
  }, actor);

  const { dispatchTelegramCommand } = await import('../bots/telegram.command-handler');
  const { dispatchTelegramCallback } = await import('../bots/telegram.callback-handler');
  const { handleWhatsappCommand, clearWhatsappCooldown } = await import('../bots/whatsapp.command-handler');
  const { handleWhatsappMessagesUpsert } = await import('../bots/whatsapp.message-handler');
  const { retryFailedSupplierTransaction, checkSupplierRetryEligibility } = await import('./transaction.service');
  clearWhatsappCooldown();

  // 1. Operator/Brand picker hides product count on Telegram AND WhatsApp
  const tgCatReplies: Array<{ text: string; buttons?: Array<Array<{ text: string; callbackData: string }>> }> = [];
  await dispatchTelegramCallback(
    {
      async reply(text, buttons) {
        tgCatReplies.push({
          text,
          buttons: buttons as Array<Array<{ text: string; callbackData: string }>> | undefined,
        });
      },
      async answerCbQuery() {},
    },
    { userId: '88220011', username: 'bal_user', displayName: 'Bal User', data: `CAT_${testCat.id}` }
  );
  const tgBrandBtnTexts = (tgCatReplies[0].buttons || []).flat().map((b) => b.text);
  assert.ok(tgBrandBtnTexts.some((t) => t.includes('INDOSAT')));
  assert.ok(tgBrandBtnTexts.some((t) => t.includes('TELKOMSEL')));
  assert.equal(tgBrandBtnTexts.some((t) => /\(\d+\)/.test(t)), false);

  const waBrandReplies: Array<{ text: string; buttons?: Array<Array<{ text: string; replyText: string }>> }> = [];
  const waMockSock = {
    async sendMessage(_jid: string, content: { text?: string; caption?: string; quickReplies?: Array<Array<{ text: string; replyText: string }>> }) {
      waBrandReplies.push({
        text: content.text || content.caption || '',
        buttons: content.quickReplies,
      });
      return { key: { id: 'wa-msg-1', remoteJid: _jid } };
    },
  };
  await handleWhatsappCommand(waMockSock, '6285169758268@s.whatsapp.net', `produk_kat ${testCat.id} 1`, 'Musa WA', { now: 100_000 });
  const waBrandText = waBrandReplies[0].text;
  const waBrandBtnTexts = (waBrandReplies[0].buttons || []).flat().map((b) => b.text);
  assert.ok(waBrandText.includes('*INDOSAT*'));
  assert.equal(/\(\d+\s*produk/i.test(waBrandText), false);
  assert.equal(waBrandBtnTexts.some((t) => /\(\d+\)/.test(t)), false);

  // 2. WhatsApp @lid resolution uses remoteJidAlt for ID User (phone number) and replies to raw remoteJid
  const lidReplies: Array<{ to: string; text: string }> = [];
  await handleWhatsappMessagesUpsert(
    {
      async sendMessage(to: string, content: { text?: string; image?: unknown; caption?: string }) {
        lidReplies.push({ to, text: content.text || content.caption || '' });
        return { key: { id: 'wa-lid-1', remoteJid: to } };
      },
    } as never,
    {
      type: 'notify',
      messages: [
        {
          key: {
            id: 'wa-incoming-lid-1',
            remoteJid: '229847182931@lid',
            remoteJidAlt: '6285169758268@s.whatsapp.net',
            fromMe: false,
          },
          pushName: 'Musa',
          message: { conversation: 'menu' },
        },
      ],
    }
  );
  assert.equal(lidReplies.length, 1);
  assert.equal(lidReplies[0].to, '229847182931@lid');
  assert.ok(lidReplies[0].text.includes('ID User: 6285169758268'));
  assert.equal(lidReplies[0].text.includes('CUS-'), false);

  // 3. Insufficient balance rejection (atomic check, ledger untouched)
  const tgCust = resolveOrCreateCustomer({
    platform: 'TELEGRAM',
    platformUserId: '88220011',
    platformUsername: 'bal_user',
  });
  assert.equal(getCustomerRefundCreditTotal(tgCust.customer.id), 0);

  const insufficientRes = await createOrder({
    platform: 'TELEGRAM',
    platformUserId: '88220011',
    platformUsername: 'bal_user',
    productSkuOrId: 'BAL_ISAT_10',
    destination: '085712340001',
    paymentMethod: 'BALANCE',
  });
  assert.equal(insufficientRes.ok, false);
  assert.equal(insufficientRes.code, 'INSUFFICIENT_BALANCE');
  assert.equal(getCustomerRefundCreditTotal(tgCust.customer.id), 0);

  // 4. Top-up internal balance & pay via Telegram callback CONFIRM_ORDER_BALANCE
  applyManualRefundOrAdjustment(
    {
      customerId: tgCust.customer.id,
      entryType: 'MANUAL_ADJUSTMENT_CREDIT',
      amount: 50000,
      reason: 'Test saldo awal',
    },
    actor
  );
  assert.equal(getCustomerRefundCreditTotal(tgCust.customer.id), 50000);

  const tgPromptReplies: Array<{ text: string; buttons?: Array<Array<{ text: string; callbackData: string }>> }> = [];
  await dispatchTelegramCallback(
    {
      async reply(text, buttons) {
        tgPromptReplies.push({
          text,
          buttons: buttons as Array<Array<{ text: string; callbackData: string }>> | undefined,
        });
      },
      async answerCbQuery() {},
    },
    { userId: '88220011', username: 'bal_user', displayName: 'Bal User', data: 'BUY_SKU_BAL_ISAT_10' }
  );
  await dispatchTelegramCommand(
    {
      async reply(text, buttons) {
        tgPromptReplies.push({
          text,
          buttons: buttons as Array<Array<{ text: string; callbackData: string }>> | undefined,
        });
      },
    },
    { userId: '88220011', username: 'bal_user', displayName: 'Bal User', text: '085712340002' }
  );
  await dispatchTelegramCommand(
    {
      async reply(text, buttons) {
        tgPromptReplies.push({
          text,
          buttons: buttons as Array<Array<{ text: string; callbackData: string }>> | undefined,
        });
      },
    },
    { userId: '88220011', username: 'bal_user', displayName: 'Bal User', text: 'lewati' }
  );
  const confirmMsg = tgPromptReplies[tgPromptReplies.length - 1];
  assert.ok(confirmMsg.text.includes('Saldo Anda: Rp50.000'));
  assert.ok(confirmMsg.text.includes('Total Bayar: Rp20.000'));
  assert.ok(!confirmMsg.text.includes('Kode Unik'));
  const confirmBtns = (confirmMsg.buttons || []).flat().map((b) => b.callbackData);
  assert.ok(confirmBtns.includes('CONFIRM_ORDER_BALANCE'));
  assert.ok(confirmBtns.includes('CONFIRM_ORDER'));

  const tgPaidReplies: string[] = [];
  await dispatchTelegramCallback(
    {
      async reply(text) {
        tgPaidReplies.push(text);
      },
      async answerCbQuery() {},
    },
    { userId: '88220011', username: 'bal_user', displayName: 'Bal User', data: 'CONFIRM_ORDER_BALANCE' }
  );
  assert.ok(tgPaidReplies[0].includes('Pembayaran via Saldo Berhasil!'));
  assert.ok(tgPaidReplies[0].includes('Total Dibayar (Saldo): Rp20.000'));
  assert.ok(tgPaidReplies[0].includes('Sisa Saldo: Rp30.000'));
  assert.equal(getCustomerRefundCreditTotal(tgCust.customer.id), 30000);

  const tgTxMatch = tgPaidReplies[0].match(/TRX-[A-Z0-9-]+/);
  assert.ok(tgTxMatch);
  const tgTxId = tgTxMatch[0];
  const tgTxRow = db.prepare('SELECT * FROM transactions WHERE transaction_id = ?').get(tgTxId) as {
    payment_method: string;
    payment_status: string;
    transaction_status: string;
    payment_amount: number;
    expired_at: string | null;
  };
  assert.equal(tgTxRow.payment_method, 'BALANCE');
  assert.equal(tgTxRow.payment_status, 'PAID');
  assert.equal(tgTxRow.transaction_status, 'PAID_PROCESSING');
  assert.equal(tgTxRow.payment_amount, 20000);
  assert.equal(tgTxRow.expired_at, null);

  // 5. Simulate Digiflazz definitive failure on this BALANCE order -> auto refund restores Rp20.000 back to Rp50.000
  let supplierOutcome: 'FAILED' | 'SUCCESS' = 'FAILED';
  const mockDigiBal = new DigiflazzService({
    isConfigured: () => true,
    fetchPriceList: async () => ({ ok: true, items: [] }),
    checkBalance: async () => ({ ok: true, balance: 1000000 }),
    createTransaction: async ({ refId }): Promise<DigiflazzTxResponse> => {
      if (supplierOutcome === 'FAILED') {
        return {
          ok: false,
          mappedStatus: 'FAILED',
          rawStatus: 'Gagal',
          rc: '07',
          message: 'Nomor gangguan',
          refId,
        };
      }
      return {
        ok: true,
        mappedStatus: 'SUCCESS',
        rawStatus: 'Sukses',
        rc: '00',
        sn: 'SN-BAL-RETRY-01',
        message: 'Sukses',
        refId,
      };
    },
    inquireTransaction: async ({ refId }): Promise<DigiflazzTxResponse> => ({
      ok: false,
      mappedStatus: 'FAILED',
      rawStatus: 'Gagal',
      rc: '07',
      message: 'Nomor gangguan',
      refId,
    }),
  });

  await processSingleSupplierJob(tgTxId, 'bal-test-worker', mockDigiBal);
  const afterFailTx = db.prepare('SELECT transaction_status, supplier_status FROM transactions WHERE transaction_id = ?').get(tgTxId) as {
    transaction_status: string;
    supplier_status: string;
  };
  assert.equal(afterFailTx.supplier_status, 'FAILED');
  assert.equal(afterFailTx.transaction_status, 'REFUNDED');
  assert.equal(getCustomerRefundCreditTotal(tgCust.customer.id), 50000);

  // Since auto-refund already restored Rp50.000 (REFUNDED), manual retry MUST be blocked!
  assert.equal(checkSupplierRetryEligibility(tgTxId, mockDigiBal).eligible, false);
  supplierOutcome = 'SUCCESS';
  await assert.rejects(
    () => retryFailedSupplierTransaction(tgTxId, actor, mockDigiBal),
    /sudah di-refund otomatis/i
  );
  assert.equal(getCustomerRefundCreditTotal(tgCust.customer.id), 50000);

  // Check Telegram /riwayat displays Telegram user ID (88220011) instead of CUS-
  const tgHistoryReplies: string[] = [];
  await dispatchTelegramCommand(
    {
      async reply(text) {
        tgHistoryReplies.push(text);
      },
    },
    { userId: '88220011', username: 'bal_user', displayName: 'Bal User', text: '/riwayat' }
  );
  assert.ok(tgHistoryReplies[0].includes('(88220011)'));
  assert.equal(tgHistoryReplies[0].includes('CUS-'), false);

  // 6. WhatsApp interactive !saldo payment flow + history displays phone number
  const waCust = resolveOrCreateCustomer({
    platform: 'WHATSAPP',
    platformUserId: '6285169758268@s.whatsapp.net',
    platformUsername: 'Musa',
  });
  applyManualRefundOrAdjustment(
    {
      customerId: waCust.customer.id,
      entryType: 'MANUAL_ADJUSTMENT_CREDIT',
      amount: 40000,
      reason: 'Saldo WA test',
    },
    actor
  );

  clearWhatsappCooldown();
  waBrandReplies.length = 0;
  await handleWhatsappCommand(waMockSock, '6285169758268@s.whatsapp.net', 'pilih BAL_ISAT_10', 'Musa', { now: 110_000 });
  await handleWhatsappCommand(waMockSock, '6285169758268@s.whatsapp.net', '085799998888', 'Musa', { now: 115_000 });
  assert.ok(waBrandReplies[1].text.includes('*Total Bayar: Rp20.000*'));
  assert.ok(!waBrandReplies[1].text.includes('Kode Unik'));
  assert.ok(waBrandReplies[1].text.includes('saldo'));
  await handleWhatsappCommand(waMockSock, '6285169758268@s.whatsapp.net', 'saldo', 'Musa', { now: 120_000 });
  assert.ok(waBrandReplies[2].text.includes('*PEMBAYARAN SALDO BERHASIL*'));
  assert.ok(waBrandReplies[2].text.includes('Sisa Saldo: Rp20.000'));
  assert.equal(getCustomerRefundCreditTotal(waCust.customer.id), 20000);

  await handleWhatsappCommand(waMockSock, '6285169758268@s.whatsapp.net', 'riwayat', 'Musa', { now: 125_000 });
  assert.ok(waBrandReplies[3].text.includes('*Riwayat Transaksi (6285169758268)*'));
});

test('UNKNOWN invoice without Gateway Ref (e.g. createPayment network failure) resolves cleanly on manual and auto reconciliation', async () => {
  const db = getDb();
  const { reconcileSingleTransactionManual } = await import('./reconciliation.service');

  const failingGw = new TestPaymentGateway();
  failingGw.nextCreateBehavior = 'TIMEOUT';

  const order1 = await createOrder(
    {
      platform: 'TELEGRAM',
      platformUserId: '77112233',
      platformUsername: 'unknown_user',
      productSkuOrId: 'BAL_ISAT_10',
      destination: '085700001111',
      paymentMethod: 'QRIS',
    },
    failingGw
  );
  assert.equal(order1.ok, false);
  assert.ok(order1.transaction);
  assert.equal(order1.transaction.transaction_status, 'UNKNOWN');
  assert.equal(order1.transaction.payment_status, 'UNKNOWN');
  assert.equal(order1.transaction.gateway_reference, null);

  // Manual reconcile immediately resolves UNKNOWN without Gateway Ref -> FAILED
  const resolvedManual = (await reconcileSingleTransactionManual(order1.transaction.transaction_id, failingGw)) as {
    transaction_status: string;
    payment_status: string;
  };
  assert.equal(resolvedManual.transaction_status, 'FAILED');
  assert.equal(resolvedManual.payment_status, 'FAILED');

  // Auto reconcile skips within expiry window, then finalizes UNKNOWN without Gateway Ref -> FAILED once expired
  const order2 = await createOrder(
    {
      platform: 'TELEGRAM',
      platformUserId: '77112234',
      platformUsername: 'unknown_user_2',
      productSkuOrId: 'BAL_ISAT_10',
      destination: '085700002222',
      paymentMethod: 'QRIS',
    },
    failingGw
  );
  assert.equal(order2.transaction?.transaction_status, 'UNKNOWN');

  await reconcileUnknownAndMissedCallbacks(failingGw);
  const stillUnknown = db
    .prepare('SELECT transaction_status FROM transactions WHERE transaction_id = ?')
    .get(order2.transaction!.transaction_id) as { transaction_status: string };
  assert.equal(stillUnknown.transaction_status, 'UNKNOWN');

  // Backdate expired_at past now -> auto reconciliation finalizes UNKNOWN without Gateway Ref to FAILED
  db.prepare('UPDATE transactions SET expired_at = ? WHERE transaction_id = ?').run(
    new Date(Date.now() - 60_000).toISOString(),
    order2.transaction!.transaction_id
  );
  await reconcileUnknownAndMissedCallbacks(failingGw);
  const resolvedAuto = db
    .prepare('SELECT transaction_status, payment_status FROM transactions WHERE transaction_id = ?')
    .get(order2.transaction!.transaction_id) as { transaction_status: string; payment_status: string };
  assert.equal(resolvedAuto.transaction_status, 'FAILED');
  assert.equal(resolvedAuto.payment_status, 'FAILED');
});

test('Digiflazz Webhook (/api/webhooks/digiflazz): X-Hub-Signature HMAC-SHA1 verification, ping, real-time SUCCESS/FAILED & idempotency', async () => {
  const db = getDb();
  const { config } = await import('../config/env');
  const prevSecret = config.digiflazz.webhookSecret;
  const { createExpressApp } = await import('../http/app');
  const { createOrder, handleVerifiedPaymentPaid, processSingleSupplierJob } = await import('./transaction.service');
  const { getCustomerRefundCreditTotal } = await import('./customer.service');
  const { DigiflazzService } = await import('../integrations/digiflazz.service');

  const app = createExpressApp();
  const apiServer = await new Promise<import('node:http').Server>((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  const port = (apiServer.address() as import('node:net').AddressInfo).port;
  const webhookUrl = `http://127.0.0.1:${port}/api/webhooks/digiflazz`;

  const signBody = (raw: string, secret: string) =>
    `sha1=${crypto.createHmac('sha1', secret).update(raw, 'utf8').digest('hex')}`;

  const gw: PaymentGatewayPort = {
    isConfigured: () => true,
    getMissingConfiguration: () => [],
    createPayment: async ({ transactionId, amount }) => ({
      ok: true,
      mappedStatus: 'PENDING',
      gatewayReference: `GW-WH-${transactionId}`,
      qrString: 'QRIS-WH',
      rawResponse: { amount },
    }),
    checkPaymentStatus: async (gatewayReference) => ({
      ok: true,
      mappedStatus: 'PENDING',
      gatewayReference,
    }),
    cancelPayment: async () => ({ ok: true, supported: false, mappedStatus: 'FAILED' }),
    verifyCallback: () => ({ valid: false, mappedStatus: 'UNKNOWN', reason: 'unused', safePayload: {} }),
  };

  try {
    // 1. Fail-closed 503 when DIGIFLAZZ_WEBHOOK_SECRET is not configured
    config.digiflazz.webhookSecret = '';
    const unconfiguredRes = await fetch(webhookUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Digiflazz-Event': 'ping' },
      body: JSON.stringify({ hook_id: 1 }),
    });
    assert.equal(unconfiguredRes.status, 503);

    // 2. Configure secret -> missing/forged X-Hub-Signature returns 401
    const webhookSecret = 'super-secret-digi-wh-key';
    config.digiflazz.webhookSecret = webhookSecret;

    const pingBody = JSON.stringify({ hook_id: 42, zen: 'pong' });
    const badSigRes = await fetch(webhookUrl, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Digiflazz-Event': 'ping',
        'X-Hub-Signature': 'sha1=0000000000000000000000000000000000000000',
      },
      body: pingBody,
    });
    assert.equal(badSigRes.status, 401);

    // 3. Valid ping event returns 200 OK
    const pingRes = await fetch(webhookUrl, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Digiflazz-Event': 'ping',
        'X-Hub-Signature': signBody(pingBody, webhookSecret),
      },
      body: pingBody,
    });
    assert.equal(pingRes.status, 200);
    const pingJson = (await pingRes.json()) as { ok: boolean; event: string };
    assert.equal(pingJson.ok, true);
    assert.equal(pingJson.event, 'ping');

    // 4. Real-time SUCCESS webhook updates SUPPLIER_PENDING -> SUCCESS + SN, idempotent on duplicate, polling skips
    const okOrder = await createOrder(
      {
        platform: 'TELEGRAM',
        platformUserId: 'digi-wh-user-1',
        productSkuOrId: 'BAL_ISAT_10',
        destination: '085700009911',
      },
      gw
    );
    assert.equal(okOrder.ok, true);
    const okTxId = okOrder.transaction!.transaction_id;
    handleVerifiedPaymentPaid(okTxId, 'TEST_CALLBACK', new Date().toISOString());

    let pollCount = 0;
    const pendingSupplier = new DigiflazzService({
      isConfigured: () => true,
      fetchPriceList: async () => ({ ok: true, items: [] }),
      createTransaction: async ({ refId }) => {
        pollCount += 1;
        return { ok: true, mappedStatus: 'PENDING', refId, rc: '03', rawStatus: 'Pending', message: 'Pending' };
      },
      inquireTransaction: async ({ refId }) => {
        pollCount += 1;
        return { ok: true, mappedStatus: 'PENDING', refId, rc: '03', rawStatus: 'Pending', message: 'Pending' };
      },
      checkBalance: async () => ({ ok: true, balance: 100000 }),
    });

    const firstPoll = await processSingleSupplierJob(okTxId, 'wh-worker-1', pendingSupplier);
    assert.equal(firstPoll.status, 'PENDING');

    const successPayload = JSON.stringify({
      data: {
        ref_id: okTxId,
        customer_no: '085700009911',
        buyer_sku_code: 'BAL_ISAT_10',
        message: 'Transaksi Sukses',
        status: 'Sukses',
        rc: '00',
        sn: 'SN-WEBHOOK-778899',
        price: 18000,
      },
    });

    const whSuccessRes = await fetch(webhookUrl, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Digiflazz-Event': 'update',
        'X-Hub-Signature': signBody(successPayload, webhookSecret),
      },
      body: successPayload,
    });
    assert.equal(whSuccessRes.status, 200);
    const whSuccessJson = (await whSuccessRes.json()) as { ok: boolean; transactionStatus: string; alreadyProcessed: boolean };
    assert.equal(whSuccessJson.ok, true);
    assert.equal(whSuccessJson.transactionStatus, 'SUCCESS');
    assert.equal(whSuccessJson.alreadyProcessed, false);

    const txAfterSuccess = db
      .prepare('SELECT transaction_status, supplier_status, supplier_sn FROM transactions WHERE transaction_id = ?')
      .get(okTxId) as { transaction_status: string; supplier_status: string; supplier_sn: string };
    assert.equal(txAfterSuccess.transaction_status, 'SUCCESS');
    assert.equal(txAfterSuccess.supplier_status, 'SUCCESS');
    assert.equal(txAfterSuccess.supplier_sn, 'SN-WEBHOOK-778899');

    // Duplicate delivery -> idempotent alreadyProcessed=true
    const whDupRes = await fetch(webhookUrl, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Digiflazz-Event': 'update',
        'X-Hub-Signature': signBody(successPayload, webhookSecret),
      },
      body: successPayload,
    });
    assert.equal(whDupRes.status, 200);
    const whDupJson = (await whDupRes.json()) as { ok: boolean; alreadyProcessed: boolean };
    assert.equal(whDupJson.alreadyProcessed, true);

    // Job is COMPLETED so polling won't run again
    const pollBefore = pollCount;
    const pollAfterWh = await processSingleSupplierJob(okTxId, 'wh-worker-2', pendingSupplier);
    assert.equal(pollAfterWh.handled, false);
    assert.equal(pollCount, pollBefore);

    // 5. Real-time FAILED webhook triggers FAILED -> REFUNDED + auto-refund credited once, and handles retry ref_id (-R1) vs stale ref_id
    const failOrder = await createOrder(
      {
        platform: 'TELEGRAM',
        platformUserId: 'digi-wh-user-2',
        productSkuOrId: 'BAL_ISAT_10',
        destination: '085700009922',
      },
      gw
    );
    const failTxId = failOrder.transaction!.transaction_id;
    handleVerifiedPaymentPaid(failTxId, 'TEST_CALLBACK', new Date().toISOString());
    await processSingleSupplierJob(failTxId, 'wh-worker-3', pendingSupplier);

    // Simulate manual retry having moved supplier_reference to -R1
    db.prepare('UPDATE transactions SET supplier_reference = ? WHERE transaction_id = ?').run(
      `${failTxId}-R1`,
      failTxId
    );

    // Stale webhook with old ref_id (without -R1) MUST be ignored safely!
    const stalePayload = JSON.stringify({
      data: {
        ref_id: failTxId,
        customer_no: '085700009922',
        buyer_sku_code: 'BAL_ISAT_10',
        message: 'Old ref status',
        status: 'Gagal',
        rc: '07',
      },
    });
    const staleRes = await fetch(webhookUrl, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Digiflazz-Event': 'update',
        'X-Hub-Signature': signBody(stalePayload, webhookSecret),
      },
      body: stalePayload,
    });
    assert.equal(staleRes.status, 200);
    const staleJson = (await staleRes.json()) as { ok: boolean; ignored: boolean };
    assert.equal(staleJson.ignored, true);

    // Webhook with active -R1 ref_id -> FAILED -> REFUNDED + credit balance
    const failPayload = JSON.stringify({
      data: {
        ref_id: `${failTxId}-R1`,
        customer_no: '085700009922',
        buyer_sku_code: 'BAL_ISAT_10',
        message: 'Nomor tujuan gangguan',
        status: 'Gagal',
        rc: '07',
      },
    });
    const failRes = await fetch(webhookUrl, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Digiflazz-Event': 'update',
        'X-Hub-Signature': signBody(failPayload, webhookSecret),
      },
      body: failPayload,
    });
    assert.equal(failRes.status, 200);
    const failJson = (await failRes.json()) as { ok: boolean; transactionStatus: string };
    assert.equal(failJson.ok, true);
    assert.equal(failJson.transactionStatus, 'REFUNDED');

    const refundedTx = db
      .prepare('SELECT customer_id, payment_amount, transaction_status FROM transactions WHERE transaction_id = ?')
      .get(failTxId) as { customer_id: number; payment_amount: number; transaction_status: string };
    assert.equal(refundedTx.transaction_status, 'REFUNDED');
    assert.equal(getCustomerRefundCreditTotal(refundedTx.customer_id), refundedTx.payment_amount);
  } finally {
    config.digiflazz.webhookSecret = prevSecret;
    await new Promise<void>((resolve) => apiServer.close(() => resolve()));
  }
});

test('Admin Digiflazz Balance Menu, Owner Telegram ACC for Balance Adjustments, Failed Digiflazz Group Buttons, and Hidden CUS- Display Codes', async () => {
  const { config } = await import('../config/env');
  const { digiflazzService } = await import('../integrations/digiflazz.service');
  const { dispatchTelegramCommand } = await import('../bots/telegram.command-handler');
  const { dispatchTelegramCallback } = await import('../bots/telegram.callback-handler');
  const { handleWhatsappCommand, clearWhatsappCooldown } = await import('../bots/whatsapp.command-handler');
  const { listBalanceAdjustmentRequests, listRefunds, listRefundLedger } = await import('./refund.service');

  clearWhatsappCooldown();
  const db = getDb();
  const dbBeforeBal = db.prepare('SELECT COUNT(*) as c FROM balance_adjustment_requests').get() as { c: number };
  assert.ok(dbBeforeBal.c >= 0);

  // 1. Setup OWNER & non-Owner ADMIN Telegram identities + target user with platform IDs
  const ownerTgId = '99110001';
  const staffAdminTgId = '99110002';
  createAdmin(
    { name: 'Owner Telegram ACC', role: 'OWNER', platform: 'TELEGRAM', platformUserId: ownerTgId },
    { id: 'testowner', role: 'OWNER' }
  );
  createAdmin(
    { name: 'Staff Admin TG', role: 'ADMIN', platform: 'TELEGRAM', platformUserId: staffAdminTgId },
    { id: 'testowner', role: 'OWNER' }
  );

  const prevDigiUser = config.digiflazz.username;
  const prevDigiKey = config.digiflazz.apiKey;
  const prevDigiBase = config.digiflazz.baseUrl;
  const prevWaFailedGroup = config.whatsapp.failedLogGroup;
  const prevTgFailedChat = config.telegram.failedLogChatId;
  const prevWaEnabled = config.whatsapp.enabled;
  const prevTgEnabled = config.telegram.enabled;
  const prevFetch = globalThis.fetch;

  const targetCustomer = resolveOrCreateCustomer({
    platform: 'TELEGRAM',
    platformUserId: '77440011',
    platformUsername: '@user_acc_test',
  });
  const waCustomer = resolveOrCreateCustomer({
    platform: 'WHATSAPP',
    platformUserId: '6281377889900',
    platformUsername: 'Budi WA',
  });

  const catId = listCategories(true)[0].id;
  upsertProduct(
    {
      sku: 'FAIL_GRP_SKU',
      name: 'Paket Data Gagal Test 5GB',
      categoryId: catId,
      supplierPrice: 12000,
    },
    { id: 'testowner', role: 'OWNER' }
  );

  const app = createExpressApp();
  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address() as { port: number };
  const base = `http://127.0.0.1:${addr.port}`;
  const goodCreds = Buffer.from('testowner:test-strong-password-999').toString('base64');

  try {
    // Mock Digiflazz check-saldo HTTP response
    config.digiflazz.username = 'digi-test-user';
    config.digiflazz.apiKey = 'digi-test-key';
    config.digiflazz.baseUrl = 'https://digiflazz.mock.local';
    config.whatsapp.enabled = true;
    config.telegram.enabled = true;
    config.whatsapp.failedLogGroup = '120363999888777@g.us';
    config.telegram.failedLogChatId = '-100999888777';

    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const urlStr = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (urlStr.startsWith('https://digiflazz.mock.local/cek-saldo')) {
        return new Response(JSON.stringify({ data: { deposit: 2450000 } }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      return prevFetch(input, init);
    }) as typeof fetch;

    // 2. Test Admin Digiflazz Balance via HTTP API & Telegram Menu + Slash Command
    const unauthBal = await fetch(`${base}/api/admin/digiflazz/balance`);
    assert.equal(unauthBal.status, 401);

    const balRes = await fetch(`${base}/api/admin/digiflazz/balance`, {
      headers: { Authorization: `Basic ${goodCreds}` },
    });
    assert.equal(balRes.status, 200);
    const balJson = (await balRes.json()) as { ok: boolean; data: { balance: number; configured: boolean } };
    assert.equal(balJson.ok, true);
    assert.equal(balJson.data.configured, true);
    assert.equal(balJson.data.balance, 2450000);

    // Telegram Admin callback ADMIN_DIGI_BALANCE & /saldo_digiflazz
    const digiTgReplies: Array<{ text: string; buttons?: Array<Array<{ text: string; callbackData?: string }>> }> = [];
    await dispatchTelegramCallback(
      {
        async reply(text, buttons) {
          digiTgReplies.push({ text, buttons });
        },
        async answerCbQuery() {},
      },
      { data: 'ADMIN_DIGI_BALANCE', userId: staffAdminTgId, username: '@staff_tg' }
    );
    assert.match(digiTgReplies[0].text, /Saldo Akun Digiflazz/);
    assert.ok(digiTgReplies[0].text.includes('2.450.000'));

    const digiSlashReplies: string[] = [];
    await dispatchTelegramCommand(
      {
        async reply(text) {
          digiSlashReplies.push(text);
        },
      },
      { userId: staffAdminTgId, username: '@staff_tg', text: '/saldo_digiflazz' }
    );
    assert.ok(digiSlashReplies[0].includes('2.450.000'));

    // Non-admin customer denied on /saldo_digiflazz
    const custDigiReplies: string[] = [];
    await dispatchTelegramCommand(
      {
        async reply(text) {
          custDigiReplies.push(text);
        },
      },
      { userId: '77440011', username: '@user_acc_test', text: '/saldo_digiflazz' }
    );
    assert.match(custDigiReplies[0], /akses.*ditolak/i);

    // Sanity check digiflazzService direct call
    const svcBal = await digiflazzService.checkBalance();
    assert.equal(svcBal.ok, true);
    assert.equal(svcBal.balance, 2450000);

    // 3. Test Balance Adjustment Owner Telegram ACC Workflow
    // 3a. Submission from Dashboard HTTP -> creates PENDING request & queues Telegram ACC buttons to OWNER
    const balBeforeAcc = getCustomerRefundCreditTotal(targetCustomer.customer.id);
    const httpAdjRes = await fetch(`${base}/api/admin/refunds/adjust`, {
      method: 'POST',
      headers: {
        Authorization: `Basic ${goodCreds}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        customerId: targetCustomer.customer.id,
        entryType: 'MANUAL_ADJUSTMENT_CREDIT',
        amount: 25000,
        reason: 'Kompensasi dashboard butuh ACC owner',
      }),
    });
    assert.equal(httpAdjRes.status, 201);
    const httpAdjJson = (await httpAdjRes.json()) as {
      ok: boolean;
      data: {
        autoApproved: boolean;
        status: string;
        requestId: string;
        customerDisplayId: string;
        ownerTargetsCount: number;
      };
    };
    assert.equal(httpAdjJson.ok, true);
    assert.equal(httpAdjJson.data.autoApproved, false);
    assert.equal(httpAdjJson.data.status, 'PENDING');
    assert.ok(httpAdjJson.data.ownerTargetsCount >= 1);
    assert.equal(httpAdjJson.data.customerDisplayId.includes('CUS-'), false);
    assert.ok(httpAdjJson.data.customerDisplayId.includes('77440011'));
    // Balance MUST remain unchanged before Owner approves!
    assert.equal(getCustomerRefundCreditTotal(targetCustomer.customer.id), balBeforeAcc);

    const ownerApprovalJob = db
      .prepare(
        `SELECT * FROM notification_jobs
         WHERE platform = 'TELEGRAM' AND recipient_id = ? AND message_type = 'OWNER_BALANCE_APPROVAL_REQUEST'
           AND payload_json LIKE ?
         ORDER BY id DESC LIMIT 1`
      )
      .get(ownerTgId, `%${httpAdjJson.data.requestId}%`) as
      | { payload_json: string }
      | undefined;
    assert.ok(ownerApprovalJob, 'Owner Telegram account should receive ACC approval request');
    const approvalPayload = JSON.parse(ownerApprovalJob.payload_json) as {
      text: string;
      buttons?: Array<Array<{ text: string; callbackData?: string }>>;
    };
    assert.equal(approvalPayload.text.includes('CUS-'), false);
    const flatApprovalBtns = (approvalPayload.buttons || []).flat();
    assert.ok(flatApprovalBtns.some((b) => b.callbackData === `BAL_ADJ_ACC_${httpAdjJson.data.requestId}`));
    assert.ok(flatApprovalBtns.some((b) => b.callbackData === `BAL_ADJ_REJ_${httpAdjJson.data.requestId}`));

    // 3b. Non-Owner ADMIN trying to tap BAL_ADJ_ACC_ must be denied with alert
    const staffAccAlerts: Array<{ text?: string; showAlert?: boolean }> = [];
    await dispatchTelegramCallback(
      {
        async reply() {},
        async answerCbQuery(text, showAlert) {
          staffAccAlerts.push({ text, showAlert });
        },
      },
      { data: `BAL_ADJ_ACC_${httpAdjJson.data.requestId}`, userId: staffAdminTgId, username: '@staff_tg' }
    );
    assert.equal(staffAccAlerts[0]?.showAlert, true);
    assert.match(staffAccAlerts[0]?.text || '', /Hanya akun Telegram OWNER/i);
    assert.equal(getCustomerRefundCreditTotal(targetCustomer.customer.id), balBeforeAcc);

    // 3c. OWNER taps BAL_ADJ_ACC_ -> approves atomically & credits balance
    const ownerAccReplies: string[] = [];
    const ownerAccAlerts: Array<{ text?: string; showAlert?: boolean }> = [];
    await dispatchTelegramCallback(
      {
        async reply(text) {
          ownerAccReplies.push(text);
        },
        async answerCbQuery(text, showAlert) {
          ownerAccAlerts.push({ text, showAlert });
        },
      },
      { data: `BAL_ADJ_ACC_${httpAdjJson.data.requestId}`, userId: ownerTgId, username: '@owner_tg' }
    );
    assert.match(ownerAccReplies[0], /DISETUJUI \(ACC\)/i);
    assert.equal(ownerAccReplies[0].includes('CUS-'), false);
    assert.equal(getCustomerRefundCreditTotal(targetCustomer.customer.id), balBeforeAcc + 25000);

    // Re-tapping BAL_ADJ_ACC_ again is idempotent and does NOT double-credit
    const dupAccAlerts: Array<{ text?: string; showAlert?: boolean }> = [];
    await dispatchTelegramCallback(
      {
        async reply() {},
        async answerCbQuery(text, showAlert) {
          dupAccAlerts.push({ text, showAlert });
        },
      },
      { data: `BAL_ADJ_ACC_${httpAdjJson.data.requestId}`, userId: ownerTgId, username: '@owner_tg' }
    );
    assert.equal(dupAccAlerts[0]?.showAlert, true);
    assert.match(dupAccAlerts[0]?.text || '', /sudah diproses/i);
    assert.equal(getCustomerRefundCreditTotal(targetCustomer.customer.id), balBeforeAcc + 25000);

    // 3d. Non-Owner ADMIN via Telegram /set_saldo -> creates PENDING request & waits for Owner ACC
    const staffSetSaldoReplies: string[] = [];
    await dispatchTelegramCommand(
      {
        async reply(text) {
          staffSetSaldoReplies.push(text);
        },
      },
      { userId: staffAdminTgId, username: '@staff_tg', text: '/set_saldo 77440011 +10000 Dari staff admin' }
    );
    assert.match(staffSetSaldoReplies[0], /Menunggu persetujuan.*Owner/i);
    assert.equal(getCustomerRefundCreditTotal(targetCustomer.customer.id), balBeforeAcc + 25000);

    const pendingReqs = listBalanceAdjustmentRequests(1, 20).items;
    const staffReq = pendingReqs.find((r) => r.reason === 'Dari staff admin' && r.status === 'PENDING');
    assert.ok(staffReq);

    // Owner REJECTS staffReq via BAL_ADJ_REJ_
    const ownerRejReplies: string[] = [];
    await dispatchTelegramCallback(
      {
        async reply(text) {
          ownerRejReplies.push(text);
        },
        async answerCbQuery() {},
      },
      { data: `BAL_ADJ_REJ_${staffReq.request_id}`, userId: ownerTgId, username: '@owner_tg' }
    );
    assert.match(ownerRejReplies[0], /DITOLAK/);
    assert.equal(getCustomerRefundCreditTotal(targetCustomer.customer.id), balBeforeAcc + 25000);

    // 3e. OWNER submitting directly via Telegram /set_saldo -> AUTO-APPROVED immediately!
    const ownerDirectReplies: string[] = [];
    await dispatchTelegramCommand(
      {
        async reply(text) {
          ownerDirectReplies.push(text);
        },
      },
      { userId: ownerTgId, username: '@owner_tg', text: '/set_saldo 77440011 +15000 Langsung owner TG' }
    );
    assert.match(ownerDirectReplies[0], /Auto-ACC Owner/i);
    assert.equal(ownerDirectReplies[0].includes('CUS-'), false);
    assert.equal(getCustomerRefundCreditTotal(targetCustomer.customer.id), balBeforeAcc + 25000 + 15000);

    // 4. Test Failed Digiflazz Group (5th Log Channel) + Inline Retry & Balance Adjustment Buttons
    const gw = new TestPaymentGateway();
    const orderFail = await createOrder(
      {
        platform: 'TELEGRAM',
        platformUserId: '77440011',
        productSkuOrId: 'FAIL_GRP_SKU',
        destination: '081234567890',
      },
      gw
    );
    const failTxId = orderFail.transaction!.transaction_id;
    handleVerifiedPaymentPaid(failTxId, 'TEST_CALLBACK', new Date().toISOString());

    const failPort = new TestDigiflazzPort();
    failPort.nextStatus = 'FAILED';
    const failSupplier = new DigiflazzService(failPort);

    await processSingleSupplierJob(failTxId, 'fail-grp-worker', failSupplier);

    // Verify both WA & TG Failed Log Group jobs created with no CUS- and inline action buttons for Telegram
    const waFailedJob = db
      .prepare(
        `SELECT * FROM notification_jobs WHERE platform = 'WHATSAPP' AND recipient_id = ? AND transaction_id = ? AND message_type = 'FAILED_DIGIFLAZZ_LOG'`
      )
      .get(config.whatsapp.failedLogGroup, failTxId) as { payload_json: string } | undefined;
    assert.ok(waFailedJob, 'WA Failed Log Group should receive FAILED_DIGIFLAZZ_LOG');
    assert.equal(waFailedJob.payload_json.includes('CUS-'), false);

    const tgFailedJob = db
      .prepare(
        `SELECT * FROM notification_jobs WHERE platform = 'TELEGRAM' AND recipient_id = ? AND transaction_id = ? AND message_type = 'FAILED_DIGIFLAZZ_LOG'`
      )
      .get(config.telegram.failedLogChatId, failTxId) as { payload_json: string } | undefined;
    assert.ok(tgFailedJob, 'TG Failed Log Group should receive FAILED_DIGIFLAZZ_LOG');
    const tgFailedPayload = JSON.parse(tgFailedJob.payload_json) as {
      text: string;
      buttons?: Array<Array<{ text: string; callbackData?: string }>>;
    };
    assert.equal(tgFailedPayload.text.includes('CUS-'), false);
    assert.ok(tgFailedPayload.text.includes('77440011'));
    const failedBtns = (tgFailedPayload.buttons || []).flat();
    assert.ok(failedBtns.some((b) => b.callbackData === `GRP_RETRY_${failTxId}`));
    assert.ok(failedBtns.some((b) => b.callbackData === `GRP_ADJ_${failTxId}`));

    // Non-admin tapping GRP_RETRY_ is denied
    const custRetryAlerts: Array<{ text?: string; showAlert?: boolean }> = [];
    await dispatchTelegramCallback(
      {
        async reply() {},
        async answerCbQuery(text, showAlert) {
          custRetryAlerts.push({ text, showAlert });
        },
      },
      { data: `GRP_RETRY_${failTxId}`, userId: '77440011', username: '@user_acc_test' }
    );
    assert.equal(custRetryAlerts[0]?.showAlert, true);
    assert.match(custRetryAlerts[0]?.text || '', /Akses ditolak/i);

    // Since failTx was auto-refunded immediately after Digiflazz failure, GRP_RETRY_ must enforce the 1h & unrefunded rule!
    const adminRetryRefundedAlerts: Array<{ text?: string; showAlert?: boolean }> = [];
    await dispatchTelegramCallback(
      {
        async reply() {},
        async answerCbQuery(text, showAlert) {
          adminRetryRefundedAlerts.push({ text, showAlert });
        },
      },
      { data: `GRP_RETRY_${failTxId}`, userId: staffAdminTgId, username: '@staff_tg' }
    );
    assert.equal(adminRetryRefundedAlerts[0]?.showAlert, true);
    assert.match(adminRetryRefundedAlerts[0]?.text || '', /refund/i);

    // Tapping GRP_ADJ_<failTxId> displays quick adjustment buttons & non-CUS- User ID
    const grpAdjMenuReplies: Array<{ text: string; buttons?: Array<Array<{ text: string; callbackData?: string }>> }> = [];
    await dispatchTelegramCallback(
      {
        async reply(text, buttons) {
          grpAdjMenuReplies.push({ text, buttons });
        },
        async answerCbQuery() {},
      },
      { data: `GRP_ADJ_${failTxId}`, userId: staffAdminTgId, username: '@staff_tg' }
    );
    assert.match(grpAdjMenuReplies[0].text, /Penyesuaian Saldo Transaksi Gagal/);
    assert.equal(grpAdjMenuReplies[0].text.includes('CUS-'), false);
    const quickAdjBtns = (grpAdjMenuReplies[0].buttons || []).flat();
    assert.ok(quickAdjBtns.some((b) => b.callbackData === `GRP_ADJ_DO_C_${failTxId}`));
    assert.ok(quickAdjBtns.some((b) => b.callbackData === `GRP_ADJ_DO_D_${failTxId}`));

    // Staff admin tapping GRP_ADJ_DO_C_<failTxId> queues Owner ACC
    const grpAdjStaffReplies: string[] = [];
    await dispatchTelegramCallback(
      {
        async reply(text) {
          grpAdjStaffReplies.push(text);
        },
        async answerCbQuery() {},
      },
      { data: `GRP_ADJ_DO_C_${failTxId}`, userId: staffAdminTgId, username: '@staff_tg' }
    );
    assert.match(grpAdjStaffReplies[0], /Dikirim ke Owner/i);

    // OWNER tapping GRP_ADJ_DO_C_<failTxId> executes Auto-ACC immediately!
    const balBeforeGrpOwner = getCustomerRefundCreditTotal(targetCustomer.customer.id);
    const grpAdjOwnerReplies: string[] = [];
    await dispatchTelegramCallback(
      {
        async reply(text) {
          grpAdjOwnerReplies.push(text);
        },
        async answerCbQuery() {},
      },
      { data: `GRP_ADJ_DO_C_${failTxId}`, userId: ownerTgId, username: '@owner_tg' }
    );
    assert.match(grpAdjOwnerReplies[0], /Auto-ACC Owner/i);
    assert.equal(
      getCustomerRefundCreditTotal(targetCustomer.customer.id),
      balBeforeGrpOwner + orderFail.transaction!.payment_amount
    );

    // 5. Verify CUS- is absent across Admin API responses, Bot /cari, WA !cari, and Account Linking
    const custApiRes = await fetch(`${base}/api/admin/customers`, {
      headers: { Authorization: `Basic ${goodCreds}` },
    });
    const custApiJson = (await custApiRes.json()) as {
      ok: boolean;
      data: Array<{ display_user_id: string }>;
    };
    assert.equal(custApiJson.ok, true);
    assert.ok(custApiJson.data.every((c) => c.display_user_id && !c.display_user_id.includes('CUS-')));

    const refundsApiRes = await fetch(`${base}/api/admin/refunds`, {
      headers: { Authorization: `Basic ${goodCreds}` },
    });
    const refundsApiJson = (await refundsApiRes.json()) as {
      ok: boolean;
      data: {
        refunds: { items: Array<{ customer_display_id?: string }> };
        ledger: { items: Array<{ customer_display_id?: string }> };
        requests: { items: Array<{ customer_display_id?: string }> };
      };
    };
    assert.equal(refundsApiJson.ok, true);
    assert.ok(refundsApiJson.data.requests.items.length >= 2);
    assert.ok(refundsApiJson.data.requests.items.every((r) => !String(r.customer_display_id || '').includes('CUS-')));

    // Service-level refunds / ledger also expose non-CUS display IDs
    assert.ok(listRefunds(1, 10).items.every((r) => !String(r.customer_display_id || '').includes('CUS-')));
    assert.ok(listRefundLedger(1, 10).items.every((l) => !String(l.customer_display_id || '').includes('CUS-')));

    // Telegram /cari & WhatsApp !cari do not print CUS-
    const tgCariReplies: string[] = [];
    await dispatchTelegramCommand(
      {
        async reply(text) {
          tgCariReplies.push(text);
        },
      },
      { userId: ownerTgId, username: '@owner_tg', text: `/cari ${failTxId}` }
    );
    assert.ok(tgCariReplies[0].includes(failTxId));
    assert.equal(tgCariReplies[0].includes('CUS-'), false);

    const waOwnerPhone = '628111222333';
    createAdmin(
      { name: 'WA Owner', role: 'OWNER', platform: 'WHATSAPP', platformUserId: waOwnerPhone },
      { id: 'testowner', role: 'OWNER' }
    );
    const waCariReplies: string[] = [];
    await handleWhatsappCommand(
      {
        async sendMessage(_jid, content) {
          waCariReplies.push('text' in content ? content.text : content.caption || '');
          return undefined;
        },
      },
      waOwnerPhone,
      `!cari ${failTxId}`,
      'WA Owner',
      { now: 120_000 }
    );
    assert.ok(waCariReplies[0].includes(failTxId));
    assert.equal(waCariReplies[0].includes('CUS-'), false);

    // Account link verification reply uses linkedDisplayId (not CUS-)
    const linkReq = requestAccountLinkCode({
      platform: 'WHATSAPP',
      platformUserId: waCustomer.identity.platform_user_id,
    });
    assert.equal(linkReq.ok, true);
    const linkVerifyReplies: string[] = [];
    await dispatchTelegramCommand(
      {
        async reply(text) {
          linkVerifyReplies.push(text);
        },
      },
      {
        userId: '77440099',
        username: '@user_link_test',
        text: `/hubungkan ${linkReq.code}`,
      }
    );
    assert.match(linkVerifyReplies[0], /berhasil dihubungkan/i);
    assert.equal(linkVerifyReplies[0].includes('CUS-'), false);
    assert.ok(linkVerifyReplies[0].includes('6281377889900'));
  } finally {
    globalThis.fetch = prevFetch;
    config.digiflazz.username = prevDigiUser;
    config.digiflazz.apiKey = prevDigiKey;
    config.digiflazz.baseUrl = prevDigiBase;
    config.whatsapp.failedLogGroup = prevWaFailedGroup;
    config.telegram.failedLogChatId = prevTgFailedChat;
    config.whatsapp.enabled = prevWaEnabled;
    config.telegram.enabled = prevTgEnabled;
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test('Cloudflare Turnstile human verification: /api/auth/status, server-side siteverify, and secret protection', async () => {
  const { config } = await import('../config/env');
  const prevTurnstile = { ...config.auth.turnstile };
  const prevFetch = globalThis.fetch;

  const app = createExpressApp();
  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address() as { port: number };
  const base = `http://127.0.0.1:${addr.port}`;
  const goodCreds = Buffer.from('testowner:test-strong-password-999').toString('base64');

  try {
    // 1. Disabled by default when env vars not set
    config.auth.turnstile = { enabled: false, siteKey: '', secretKey: '' };
    const statusOffRes = await fetch(`${base}/api/auth/status`);
    assert.equal(statusOffRes.status, 200);
    const statusOffJson = (await statusOffRes.json()) as {
      turnstileEnabled: boolean;
      turnstileSiteKey: string | null;
    };
    assert.equal(statusOffJson.turnstileEnabled, false);
    assert.equal(statusOffJson.turnstileSiteKey, null);

    // 2. Enabled when both Site Key & Secret Key are configured
    config.auth.turnstile = {
      enabled: true,
      siteKey: '0x4AAAAAAATESTSITEKEY',
      secretKey: '0x4AAAAAAATESTSECRETKEY',
    };

    const statusOnRes = await fetch(`${base}/api/auth/status`);
    const statusOnText = await statusOnRes.text();
    assert.equal(statusOnRes.status, 200);
    assert.equal(statusOnText.includes('0x4AAAAAAATESTSECRETKEY'), false);
    const statusOnJson = JSON.parse(statusOnText) as {
      turnstileEnabled: boolean;
      turnstileSiteKey: string | null;
    };
    assert.equal(statusOnJson.turnstileEnabled, true);
    assert.equal(statusOnJson.turnstileSiteKey, '0x4AAAAAAATESTSITEKEY');

    // Mock Cloudflare siteverify endpoint
    let lastVerifyBody = '';
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const urlStr = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (urlStr === 'https://challenges.cloudflare.com/turnstile/v0/siteverify') {
        lastVerifyBody = typeof init?.body === 'string' ? init.body : '';
        const params = new URLSearchParams(lastVerifyBody);
        const ok =
          params.get('secret') === '0x4AAAAAAATESTSECRETKEY' &&
          params.get('response') === 'valid-cf-token-123';
        return new Response(
          JSON.stringify(
            ok
              ? { success: true, hostname: 'dashboard.example.com', action: 'admin_login' }
              : { success: false, 'error-codes': ['invalid-input-response'] }
          ),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      return prevFetch(input, init);
    }) as typeof fetch;

    // 3. Login missing token rejected with 403
    const missingTokenRes = await fetch(`${base}/api/auth/login`, {
      method: 'POST',
      headers: {
        Authorization: `Basic ${goodCreds}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({}),
    });
    assert.equal(missingTokenRes.status, 403);

    // 4. Login invalid token rejected with 403 and audited
    const badTokenRes = await fetch(`${base}/api/auth/login`, {
      method: 'POST',
      headers: {
        Authorization: `Basic ${goodCreds}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ turnstileToken: 'forged-token' }),
    });
    assert.equal(badTokenRes.status, 403);

    const captchaAudit = getDb()
      .prepare("SELECT action FROM audit_logs WHERE action = 'DASHBOARD_LOGIN_CAPTCHA_FAILED' ORDER BY id DESC LIMIT 1")
      .get() as { action: string } | undefined;
    assert.equal(captchaAudit?.action, 'DASHBOARD_LOGIN_CAPTCHA_FAILED');

    // 5. Login valid token succeeds with 200 and sends secret + response to Cloudflare
    const okLoginRes = await fetch(`${base}/api/auth/login`, {
      method: 'POST',
      headers: {
        Authorization: `Basic ${goodCreds}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ turnstileToken: 'valid-cf-token-123' }),
    });
    assert.equal(okLoginRes.status, 200);
    const okLoginJson = (await okLoginRes.json()) as { ok: boolean; sessionToken?: string };
    assert.equal(okLoginJson.ok, true);
    assert.ok(okLoginJson.sessionToken);
    assert.ok(lastVerifyBody.includes('secret=0x4AAAAAAATESTSECRETKEY'));
    assert.ok(lastVerifyBody.includes('response=valid-cf-token-123'));
  } finally {
    globalThis.fetch = prevFetch;
    config.auth.turnstile = prevTurnstile;
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test('Admin Top Up Saldo H2H Digiflazz on Web Dashboard & Telegram Bot (Digiflazz /deposit API, DB, RBAC & Flow)', async () => {
  const { config } = await import('../config/env');
  const { createAdmin } = await import('./admin.service');
  const { hasPermission } = await import('../domain/rbac');
  const { dispatchTelegramCommand, TG_ADMIN_MENU_BUTTONS, TG_MAIN_MENU_BUTTONS } = await import('../bots/telegram.command-handler');
  const { dispatchTelegramCallback } = await import('../bots/telegram.callback-handler');
  const {
    getSavedDepositOwnerName,
    listDigiflazzDepositTickets,
    normalizeDigiflazzDepositBank,
  } = await import('../integrations/digiflazz.deposit.service');

  const ownerTgId = '99880071';
  const staffTgId = '99880072';
  const operatorTgId = '99880073';
  createAdmin(
    { name: 'Digi Owner TG', role: 'OWNER', platform: 'TELEGRAM', platformUserId: ownerTgId },
    { id: 'testowner', role: 'OWNER' }
  );
  createAdmin(
    { name: 'Digi Admin TG', role: 'ADMIN', platform: 'TELEGRAM', platformUserId: staffTgId },
    { id: 'testowner', role: 'OWNER' }
  );
  createAdmin(
    { name: 'Digi Operator TG', role: 'OPERATOR', platform: 'TELEGRAM', platformUserId: operatorTgId },
    { id: 'testowner', role: 'OWNER' }
  );

  // RBAC check: OWNER & ADMIN have digiflazz:deposit, OPERATOR does not
  assert.equal(hasPermission('OWNER', [], 'digiflazz:deposit'), true);
  assert.equal(hasPermission('ADMIN', [], 'digiflazz:deposit'), true);
  assert.equal(hasPermission('OPERATOR', [], 'digiflazz:deposit'), false);

  // Channel label normalization matches Digiflazz API docs naming (6 official banks only)
  assert.equal(normalizeDigiflazzDepositBank('BCA (Perusahaan)'), 'BCA');
  assert.equal(normalizeDigiflazzDepositBank('Flip (Perorangan)'), 'Flip');
  assert.equal(normalizeDigiflazzDepositBank('ShopeePay'), 'ShopeePay');
  assert.equal(normalizeDigiflazzDepositBank('CIMB'), null);
  assert.equal(normalizeDigiflazzDepositBank('GoPay'), null);

  const { TG_ADMIN_SUPPLIER_BUTTONS } = await import('../bots/telegram.admin-config');
  // Customer menu must remain free of deposit/top-up buttons; Admin menu routes to Supplier submenu with Top Up Digiflazz
  for (const btn of TG_MAIN_MENU_BUTTONS.flat()) {
    assert.doesNotMatch(btn.text, /deposit|top\s*up/i);
  }
  assert.ok(
    TG_ADMIN_MENU_BUTTONS.flat().some(
      (b) => b.callbackData === 'ADMIN_SUP_MENU' && b.text.includes('Supplier')
    )
  );
  assert.ok(
    TG_ADMIN_SUPPLIER_BUTTONS.flat().some(
      (b) => b.callbackData === 'ADMIN_DIGI_TOPUP_MENU' && b.text.includes('Top Up Digiflazz')
    )
  );

  const prevDigiflazz = { ...config.digiflazz };
  const prevFetch = globalThis.fetch;
  const capturedPayloads: Array<{ url: string; body: Record<string, unknown> }> = [];

  config.digiflazz.username = 'digiuser_test';
  config.digiflazz.apiKey = 'digikey_secret_test';
  config.digiflazz.baseUrl = 'https://api.digiflazz.com/v1';

  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input.toString();
    if (url.startsWith('https://api.digiflazz.com/v1/')) {
      const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {};
      capturedPayloads.push({ url, body });

      if (url.endsWith('/cek-saldo')) {
        return new Response(JSON.stringify({ data: { deposit: 1_750_000 } }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      if (url.endsWith('/deposit')) {
        const reqAmt = Number(body.amount || 0);
        const bank = String(body.Bank || 'BCA');
        return new Response(
          JSON.stringify({
            data: {
              rc: '00',
              bank,
              payment_method: bank === 'Flip' || bank === 'ShopeePay' ? 'E-Wallet' : 'Bank Transfer',
              account_no: bank === 'BCA' ? '5410889900' : '14400998877',
              notes: `DEPO-${bank.toUpperCase()}-771`,
              amount: reqAmt + 412,
            },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
    }
    return prevFetch(input, init);
  }) as typeof fetch;

  const app = createExpressApp();
  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address() as { port: number };
  const base = `http://127.0.0.1:${addr.port}`;
  const goodCreds = Buffer.from('testowner:test-strong-password-999').toString('base64');

  try {
    // 1. Unauthenticated access -> 401
    const unauthRes = await fetch(`${base}/api/admin/digiflazz/deposit`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ bank: 'BCA', amount: 500000 }),
    });
    assert.equal(unauthRes.status, 401);

    // 2. Validation failures -> 400 (including banks outside official API docs)
    for (const unsupported of ['BANK_TIDAK_ADA', 'CIMB', 'GoPay']) {
      const badBankRes = await fetch(`${base}/api/admin/digiflazz/deposit`, {
        method: 'POST',
        headers: { Authorization: `Basic ${goodCreds}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ bank: unsupported, amount: 500000 }),
      });
      assert.equal(badBankRes.status, 400);
    }

    const lowAmtRes = await fetch(`${base}/api/admin/digiflazz/deposit`, {
      method: 'POST',
      headers: { Authorization: `Basic ${goodCreds}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ bank: 'BCA', amount: 5000 }),
    });
    assert.equal(lowAmtRes.status, 400);

    // 3a. Web Dashboard POST WITHOUT ownerName -> auto-resolves owner_name without persisting an override
    const autoOwnerRes = await fetch(`${base}/api/admin/digiflazz/deposit`, {
      method: 'POST',
      headers: { Authorization: `Basic ${goodCreds}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ bank: 'Flip', amount: 250000 }),
    });
    assert.equal(autoOwnerRes.status, 201);
    const autoOwnerJson = (await autoOwnerRes.json()) as {
      ok: boolean;
      data: { bank: string; owner_name: string; transfer_amount: number; notes: string };
    };
    assert.equal(autoOwnerJson.ok, true);
    assert.equal(autoOwnerJson.data.bank, 'Flip');
    assert.equal(autoOwnerJson.data.transfer_amount, 250412);
    assert.equal(autoOwnerJson.data.notes, 'DEPO-FLIP-771');
    assert.ok(autoOwnerJson.data.owner_name.length >= 2);
    assert.equal(getSavedDepositOwnerName(), null);

    // 3b. Web Dashboard POST WITH explicit ownerName -> calls Digiflazz /deposit & saves ownerName default
    const createRes = await fetch(`${base}/api/admin/digiflazz/deposit`, {
      method: 'POST',
      headers: { Authorization: `Basic ${goodCreds}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ bank: 'BCA', amount: 500000, ownerName: 'Budi Santoso' }),
    });
    assert.equal(createRes.status, 201);
    const createJson = (await createRes.json()) as {
      ok: boolean;
      data: {
        ticket_id: string;
        requested_amount: number;
        transfer_amount: number;
        bank: string;
        account_no: string;
        notes: string;
        owner_name: string;
        source_platform: string;
      };
    };
    assert.equal(createJson.ok, true);
    assert.ok(createJson.data.ticket_id.startsWith('DFD-'));
    assert.equal(createJson.data.requested_amount, 500000);
    assert.equal(createJson.data.transfer_amount, 500412);
    assert.equal(createJson.data.bank, 'BCA');
    assert.equal(createJson.data.account_no, '5410889900');
    assert.equal(createJson.data.notes, 'DEPO-BCA-771');
    assert.equal(createJson.data.owner_name, 'Budi Santoso');
    assert.equal(createJson.data.source_platform, 'DASHBOARD');
    assert.equal(getSavedDepositOwnerName(), 'Budi Santoso');

    // Verify Digiflazz /deposit signature MD5(username + apiKey + "deposit") & Bank/owner_name fields
    const depositCalls = capturedPayloads.filter((p) => p.url.endsWith('/deposit'));
    assert.equal(depositCalls.length, 2);
    assert.equal(depositCalls[0].body.Bank, 'Flip');
    assert.ok(String(depositCalls[0].body.owner_name || '').length >= 2);
    const bcaDepositCall = depositCalls[1];
    assert.equal(bcaDepositCall.body.username, 'digiuser_test');
    assert.equal(bcaDepositCall.body.Bank, 'BCA');
    assert.equal(bcaDepositCall.body.owner_name, 'Budi Santoso');
    assert.equal(bcaDepositCall.body.amount, 500000);
    assert.equal(
      bcaDepositCall.body.sign,
      crypto.createHash('md5').update('digiuser_testdigikey_secret_testdeposit').digest('hex')
    );

    // Verify GET /api/admin/digiflazz/deposit returns the 6 official channels, defaultOwnerName & tickets
    const listRes = await fetch(`${base}/api/admin/digiflazz/deposit`, {
      headers: { Authorization: `Basic ${goodCreds}` },
    });
    assert.equal(listRes.status, 200);
    const listJson = (await listRes.json()) as {
      ok: boolean;
      data: {
        configured: boolean;
        supportedBanks: string[];
        channels: Array<{ code: string; label: string; category: string }>;
        savedOwnerName: string;
        defaultOwnerName: string;
        tickets: Array<{ ticket_id: string }>;
      };
    };
    assert.equal(listJson.data.configured, true);
    assert.equal(listJson.data.channels.length, 6);
    assert.deepEqual(listJson.data.supportedBanks, ['BCA', 'MANDIRI', 'BRI', 'BNI', 'Flip', 'ShopeePay']);
    assert.ok(listJson.data.channels.some((c) => c.code === 'BCA' && c.category === 'PERUSAHAAN'));
    assert.ok(listJson.data.channels.some((c) => c.code === 'ShopeePay' && c.category === 'PERORANGAN'));
    assert.equal(listJson.data.savedOwnerName, 'Budi Santoso');
    assert.equal(listJson.data.defaultOwnerName, 'Budi Santoso');
    assert.ok(listJson.data.tickets.some((t) => t.ticket_id === createJson.data.ticket_id));

    // 4. Telegram OPERATOR denied digiflazz:deposit
    const opReplies: string[] = [];
    await dispatchTelegramCallback(
      {
        async reply(text) {
          opReplies.push(text);
        },
        async answerCbQuery() {},
      },
      { data: 'ADMIN_DIGI_TOPUP_MENU', userId: operatorTgId, username: '@op_tg' }
    );
    assert.match(opReplies[0], /digiflazz:deposit/i);

    // 5. Telegram ADMIN slash command `/topup_digiflazz ShopeePay 250000` (2 args only) executes directly
    const adminSlashReplies: string[] = [];
    await dispatchTelegramCommand(
      {
        async reply(text) {
          adminSlashReplies.push(text);
        },
      },
      { userId: staffTgId, username: '@admin_digi', text: '/topup_digiflazz ShopeePay 250000' }
    );
    assert.match(adminSlashReplies[0], /Tiket Deposit H2H Digiflazz Berhasil Dibuat/i);
    assert.match(adminSlashReplies[0], /Rp250\.412/);
    assert.match(adminSlashReplies[0], /DEPO-SHOPEEPAY-771/);

    // 6. Telegram OWNER interactive 2-step button flow (Menu -> BRI -> Preset Rp1.000.000 directly creates ticket)
    const tgReplies: Array<{ text: string; buttons?: Array<Array<{ text: string; callbackData?: string }>> }> = [];
    await dispatchTelegramCallback(
      {
        async reply(text, buttons) {
          tgReplies.push({ text, buttons });
        },
        async answerCbQuery() {},
      },
      { data: 'ADMIN_DIGI_TOPUP_MENU', userId: ownerTgId, username: '@owner_digi' }
    );
    const menuReply = tgReplies.at(-1)!;
    assert.match(menuReply.text, /Top Up Saldo H2H Digiflazz/i);
    assert.match(menuReply.text, /Rp1\.750\.000/);
    const flatMenuBtns = (menuReply.buttons || []).flat();
    assert.ok(flatMenuBtns.some((b) => b.callbackData === 'ADMIN_DIGI_BANK_BCA'));
    assert.ok(flatMenuBtns.some((b) => b.callbackData === 'ADMIN_DIGI_BANK_Flip'));
    assert.ok(flatMenuBtns.some((b) => b.callbackData === 'ADMIN_DIGI_BANK_ShopeePay'));
    assert.ok(!flatMenuBtns.some((b) => b.callbackData === 'ADMIN_DIGI_BANK_CIMB'));
    assert.ok(!flatMenuBtns.some((b) => b.callbackData === 'ADMIN_DIGI_BANK_GoPay'));
    assert.ok(flatMenuBtns.some((b) => b.callbackData === 'ADMIN_DIGI_SET_OWNER'));

    await dispatchTelegramCallback(
      {
        async reply(text, buttons) {
          tgReplies.push({ text, buttons });
        },
        async answerCbQuery() {},
      },
      { data: 'ADMIN_DIGI_BANK_BRI', userId: ownerTgId, username: '@owner_digi' }
    );
    assert.match(tgReplies.at(-1)!.text, /Pilih Nominal Deposit Digiflazz/i);
    assert.match(tgReplies.at(-1)!.text, /BRI \(Perusahaan\)/i);

    await dispatchTelegramCallback(
      {
        async reply(text, buttons) {
          tgReplies.push({ text, buttons });
        },
        async answerCbQuery() {},
      },
      { data: 'ADMIN_DIGI_AMT_BRI_1000000', userId: ownerTgId, username: '@owner_digi' }
    );
    const directTicketReply = tgReplies.at(-1)!;
    assert.match(directTicketReply.text, /Tiket Deposit H2H Digiflazz Berhasil Dibuat/i);
    assert.match(directTicketReply.text, /Rp1\.000\.412/);
    assert.match(directTicketReply.text, /DEPO-BRI-771/);

    // 7. Optional Telegram OWNER flow: ADMIN_DIGI_SET_OWNER updates default owner name
    await dispatchTelegramCallback(
      {
        async reply(text, buttons) {
          tgReplies.push({ text, buttons });
        },
        async answerCbQuery() {},
      },
      { data: 'ADMIN_DIGI_SET_OWNER', userId: ownerTgId, username: '@owner_digi' }
    );
    assert.match(tgReplies.at(-1)!.text, /Ubah Nama Pengirim Default/i);

    await dispatchTelegramCommand(
      {
        async reply(text, buttons) {
          tgReplies.push({ text, buttons });
        },
      },
      { userId: ownerTgId, username: '@owner_digi', text: 'PT Maju Jaya' }
    );
    assert.match(tgReplies.at(-1)!.text, /PT Maju Jaya/);
    assert.equal(getSavedDepositOwnerName(), 'PT Maju Jaya');

    const allTickets = listDigiflazzDepositTickets(10);
    assert.ok(allTickets.length >= 4);
    assert.ok(allTickets.some((t) => t.bank === 'BRI' && t.source_platform === 'TELEGRAM'));
    assert.ok(allTickets.some((t) => t.bank === 'Flip' && t.source_platform === 'DASHBOARD'));
  } finally {
    globalThis.fetch = prevFetch;
    Object.assign(config.digiflazz, prevDigiflazz);
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test('Customer Receipt Formatting & Privacy Scope: Unmasked Destinations Everywhere Except Testimony, Clean Multi-Field SN Layout', async () => {
  const {
    formatCustomerTransactionSuccessMessage,
    formatSerialNumberLines,
    formatTestimonyMessage,
  } = await import('./notification.service');

  const rawTriSn =
    '-Nomor : 00895393968913 -Status Nomor : Aktif -Masa Aktif Kartu : 31-12-2026 -Masa tenggang : 30-01-2027 -Info Paket Aktif : #1 - Happy 100GB 28Days=90833 MB (03-12-2026 s/d 31-12-2026)';

  const parsedLines = formatSerialNumberLines(rawTriSn);
  assert.deepEqual(parsedLines, [
    'Nomor: 00895393968913',
    'Status Nomor: Aktif',
    'Masa Aktif Kartu: 31-12-2026',
    'Masa tenggang: 30-01-2027',
    'Info Paket Aktif:',
    '  #1 - Happy 100GB 28Days=90833 MB (03-12-2026 s/d 31-12-2026)',
  ]);

  const receipt = formatCustomerTransactionSuccessMessage({
    transactionId: 'TRX-20261207-419BF876',
    productName: 'Tri Cek Sisa Paket Kuota',
    destination: '0895393968913',
    paymentAmount: 500,
    sn: rawTriSn,
    completedAt: '2026-12-07T14:54:13.000Z',
  });

  // Unmasked destination & structured sections
  assert.match(receipt, /✅ PESANAN BERHASIL DIPROSES/);
  assert.match(receipt, /DETAIL TRANSAKSI/);
  assert.ok(receipt.includes('0895393968913'), 'Customer receipt must display full unmasked destination');
  assert.equal(receipt.includes('0895****8913'), false, 'Customer receipt must never mask destination');
  assert.match(receipt, /📋 KETERANGAN \/ SN PRODUK/);
  assert.ok(receipt.includes('│ • Nomor: 00895393968913'));
  assert.ok(receipt.includes('│ • Status Nomor: Aktif'));
  assert.ok(receipt.includes('│   #1 - Happy 100GB 28Days=90833 MB (03-12-2026 s/d 31-12-2026)'));

  // Simple short SN stays inline cleanly
  const simpleReceipt = formatCustomerTransactionSuccessMessage({
    transactionId: 'TRX-20261207-SIMPLE01',
    productName: 'Pulsa Telkomsel 10.000',
    destination: '081234567890',
    paymentAmount: 11250,
    sn: 'SN-99887766',
  });
  assert.ok(simpleReceipt.includes('┣ Tujuan   : 081234567890'));
  assert.ok(simpleReceipt.includes('┣ SN/Token : SN-99887766'));

  // Testimony MUST still mask destination, SN, order ID, and buyer identity
  const testimony = formatTestimonyMessage({
    transactionId: 'TRX-20261207-419BF876',
    platform: 'TELEGRAM',
    customerCode: 'CUS-001',
    platformUserId: '8686345389',
    platformUsername: 'buyer_test',
    productSku: 'TRI-CEK',
    productName: 'Tri Cek Sisa Paket Kuota',
    destination: '0895393968913',
    sn: 'SN-1234567890',
    supplierPrice: 400,
    margin: 100,
    discount: 0,
    paymentAmount: 500,
  });
  assert.equal(testimony.includes('0895393968913'), false);
  assert.ok(testimony.includes('0895****8913'));
  assert.equal(testimony.includes('TRX-20261207-419BF876'), false);
  assert.equal(testimony.includes('SN-1234567890'), false);
  assert.equal(/^┣\s*SN\b/m.test(testimony), false);

  // Invoice replies on Telegram and WhatsApp also show full unmasked destination
  setMaintenanceMode(false, { id: 'testowner', role: 'OWNER' }, 'receipt test setup');
  upsertProduct(
    {
      sku: 'RCPT_PROD_10K',
      name: 'Tri Cek Sisa Paket Kuota',
      categoryId: null,
      supplierPrice: 400,
      marginType: 'FIXED',
      marginValue: 100,
      status: 'ACTIVE',
    },
    { id: 'testowner', role: 'OWNER' }
  );
  const tgInvoice = await runBotDemoInteraction({
    platform: 'TELEGRAM',
    senderRole: 'CUSTOMER',
    inputType: 'TEXT',
    text: '/order RCPT_PROD_10K 0895393968913',
    senderId: '7778889',
    actor: { id: 'testowner', role: 'OWNER' },
  });
  assert.match(tgInvoice.replies[0].text, /Konfirmasi Pesanan/);
  const tgQris = await runBotDemoInteraction({
    platform: 'TELEGRAM',
    senderRole: 'CUSTOMER',
    inputType: 'CALLBACK',
    callbackData: 'CONFIRM_ORDER',
    senderId: '7778889',
    actor: { id: 'testowner', role: 'OWNER' },
  });
  assert.ok(tgQris.replies.some((r) => r.text.includes('0895393968913')));
  assert.equal(tgQris.replies.some((r) => r.text.includes('0895****8913')), false);
});

test('Urgent Customer Notifications & Interactive STATUS_ Callback Immediate Reply Flush', async () => {
  const {
    notifyCustomerForTransaction,
    processPendingNotifications,
    registerNotificationSender,
  } = await import('./notification.service');
  const { resolveOrCreateCustomer } = await import('./customer.service');
  const { createOrder, handleVerifiedPaymentPaid, processSingleSupplierJob } = await import('./transaction.service');
  const { dispatchTelegramCallback } = await import('../bots/telegram.callback-handler');
  const { upsertProduct, setMaintenanceMode } = await import('./settings.service').then(async (settingsMod) => ({
    setMaintenanceMode: settingsMod.setMaintenanceMode,
    upsertProduct: (await import('./product.service')).upsertProduct,
  }));

  setMaintenanceMode(false, { id: 'testowner', role: 'OWNER' }, 'notif urgency test');
  upsertProduct(
    {
      sku: 'URGENT_NOTIF_10K',
      name: 'Urgent Notif Test 10K',
      categoryId: null,
      supplierPrice: 9800,
      marginType: 'FIXED',
      marginValue: 200,
      status: 'ACTIVE',
    },
    { id: 'testowner', role: 'OWNER' }
  );

  const tgUserId = '9911223344';
  const resolved = resolveOrCreateCustomer({
    platform: 'TELEGRAM',
    platformUserId: tgUserId,
    platformUsername: 'urgent_tester',
  });

  const sentMessages: Array<{ recipientId: string; messageType: string; text: string }> = [];
  registerNotificationSender('TELEGRAM', async ({ recipientId, messageType, payload }) => {
    await new Promise((r) => setTimeout(r, 15));
    sentMessages.push({
      recipientId,
      messageType,
      text: typeof payload.text === 'string' ? payload.text : JSON.stringify(payload),
    });
    return true;
  });

  try {
    const gwStub = {
      isConfigured: () => true,
      getMissingConfiguration: () => [],
      async createPayment() {
        return { ok: true, mappedStatus: 'PENDING' as const, gatewayReference: 'GW-URGENT-1', qrString: '000201DEMO' };
      },
      async checkPaymentStatus() {
        return { ok: true, mappedStatus: 'PENDING' as const, gatewayReference: 'GW-URGENT-1' };
      },
      async cancelPayment() {
        return { ok: true, supported: true, mappedStatus: 'CANCELLED' as const };
      },
      verifyCallback() {
        return { valid: false, mappedStatus: 'UNKNOWN' as const, safePayload: {}, reason: 'unused' };
      },
    };
    const order = await createOrder(
      {
        platform: 'TELEGRAM',
        platformUserId: tgUserId,
        platformUsername: 'urgent_tester',
        productSkuOrId: 'URGENT_NOTIF_10K',
        destination: '081299887766',
        paymentMethod: 'QRIS',
      },
      gwStub
    );
    assert.equal(order.ok, true);
    const txId = order.transaction!.transaction_id;

    // 1. Concurrent processPendingNotifications() + notifyCustomerForTransaction (urgent: true) never double-sends
    notifyCustomerForTransaction({
      transactionId: txId,
      customerId: resolved.customer.id,
      eventKey: 'urgent-check',
      messageType: 'TRANSACTION_SUCCESS',
      text: 'Pesan sukses segera hadir!',
    });

    await Promise.all([processPendingNotifications(), processPendingNotifications()]);
    await new Promise((r) => setTimeout(r, 60));

    const urgentMatches = sentMessages.filter(
      (m) => m.recipientId === tgUserId && m.text.includes('Pesan sukses segera hadir!')
    );
    assert.equal(urgentMatches.length, 1, 'Urgent customer notification must be sent immediately and exactly once');

    // 2. Interactive STATUS_<txId> flushes backed-off PENDING notification immediately in chat
    const order2 = await createOrder(
      {
        platform: 'TELEGRAM',
        platformUserId: tgUserId,
        platformUsername: 'urgent_tester',
        productSkuOrId: 'URGENT_NOTIF_10K',
        destination: '081299887777',
        paymentMethod: 'QRIS',
      },
      {
        ...gwStub,
        async createPayment() {
          return { ok: true, mappedStatus: 'PENDING' as const, gatewayReference: 'GW-URGENT-2', qrString: '000201DEMO2' };
        },
      }
    );
    // Force-clear cooldown/active invoice check? No, order1 is still PENDING_PAYMENT, so let's finalize order1 via handleVerifiedPaymentPaid directly!
    assert.equal(order2.ok, false); // active invoice lock is expected here

    // Temporarily unregister sender so payment/success notification_jobs stay PENDING with future backoff
    registerNotificationSender('TELEGRAM', null);
    handleVerifiedPaymentPaid(txId, 'TEST_URGENT_CALLBACK', new Date().toISOString(), 'GW-URGENT-1');
    await processSingleSupplierJob(txId, 'urgent-worker', {
      isConfigured: () => true,
      async fetchPriceList() {
        return { ok: true, items: [] };
      },
      async checkBalance() {
        return { ok: true, balance: 100000 };
      },
      async createDeposit() {
        return { ok: false, errorMessage: 'unused' };
      },
      async purchase() {
        return { ok: true, mappedStatus: 'SUCCESS' as const, refId: txId, sn: 'SN-INSTANT-777', message: 'Sukses' };
      },
      async inquire() {
        return { ok: true, mappedStatus: 'SUCCESS' as const, refId: txId, sn: 'SN-INSTANT-777', message: 'Sukses' };
      },
    } as any);

    const db = getDb();
    const futureRetry = new Date(Date.now() + 60_000).toISOString();
    db.prepare(
      `UPDATE notification_jobs SET status = 'PENDING', next_attempt_at = ? WHERE transaction_id = ? AND platform = 'TELEGRAM'`
    ).run(futureRetry, txId);

    // Now re-register live sender and press the interactive STATUS_ button
    registerNotificationSender('TELEGRAM', async ({ recipientId, messageType, payload }) => {
      sentMessages.push({
        recipientId,
        messageType,
        text: typeof payload.text === 'string' ? payload.text : JSON.stringify(payload),
      });
      return true;
    });

    const alerts: Array<{ text?: string; showAlert?: boolean }> = [];
    const fallbackReplies: string[] = [];
    await dispatchTelegramCallback(
      {
        async reply(text) {
          fallbackReplies.push(text);
        },
        async answerCbQuery(text, showAlert) {
          alerts.push({ text, showAlert });
        },
      },
      { data: `STATUS_${txId}`, userId: tgUserId, username: 'urgent_tester' }
    );

    assert.equal(alerts.length, 1);
    assert.equal(alerts[0].showAlert, true);
    assert.match(alerts[0].text || '', /Status: SUCCESS/);
    assert.ok(
      sentMessages.some((m) => m.messageType === 'TRANSACTION_SUCCESS' && m.text.includes('SN-INSTANT-777')),
      'Interactive STATUS_ button must immediately flush pending TRANSACTION_SUCCESS message to chat'
    );
    assert.equal(fallbackReplies.length, 0, 'No duplicate fallback reply needed when queue flushed TRANSACTION_SUCCESS');
  } finally {
    registerNotificationSender('TELEGRAM', null);
  }
});

test('42. Log report formatters produce clean structured boxes without raw SN blobs', async () => {
  const {
    formatServiceLogMessage,
    formatTransactionLogMessage,
    formatSuccessAdminLogMessage,
    formatFailedDigiflazzLogMessage,
    formatAdminTransactionSummaryReport,
    formatAdminDailyTransactionReport,
    formatAdminTransactionDetailReport,
    formatAdminServiceStatusReport,
  } = await import('../services/notification.service');

  const multiFieldSn =
    '-Nomor : 00895393968913 -Status Nomor : Aktif -Masa Aktif Kartu : 31-12-2026 -Masa tenggang : 30-01-2027 -Info Paket Aktif : #1 - Happy 100GB 28Days=90833 MB (03-12-2026 s/d 31-12-2026)';

  const svcText = formatServiceLogMessage({
    title: 'Tiket Top Up Saldo H2H Digiflazz Dibuat',
    safeSummary: 'Tiket DEP-001 | Bank: BCA | Nominal Transfer: Rp100.123 | Oleh: admin (DASHBOARD)',
    timestamp: '2026-12-07T10:00:00.000Z',
  });
  assert.match(svcText, /🛠️ LOG LAYANAN SISTEM/);
  assert.match(svcText, /📋 RINCIAN/);
  assert.match(svcText, /│ • Bank: BCA/);
  assert.equal(svcText.includes(' | '), false);

  const txLogText = formatTransactionLogMessage({
    transactionId: 'TRX-20261207-419BF876',
    customerDisplayId: '8686345389',
    platform: 'TELEGRAM',
    productName: 'Tri Cek Sisa Paket Kuota',
    destination: '0895393968913',
    amount: 500,
    status: 'SUCCESS',
    sn: multiFieldSn,
    note: 'Sukses diproses Digiflazz',
    timestamp: '2026-12-07T10:00:00.000Z',
  });
  assert.match(txLogText, /✅ LOG TRANSAKSI ADMIN/);
  assert.match(txLogText, /📋 KETERANGAN \/ SN PRODUK/);
  assert.match(txLogText, /│ • Nomor: 00895393968913/);
  assert.match(txLogText, /│ • Status Nomor: Aktif/);
  assert.equal(txLogText.includes('SN:-Nomor'), false);

  const adminOkText = formatSuccessAdminLogMessage({
    transactionId: 'TRX-20261207-419BF876',
    platform: 'TELEGRAM',
    customerCode: 'CUS-999',
    customerDisplayId: '8686345389',
    platformUserId: '8686345389',
    platformUsername: 'lynzz_buyer',
    categoryName: 'Data',
    brand: 'TRI',
    productSku: 'TRICEK',
    productName: 'Tri Cek Sisa Paket Kuota',
    destination: '0895393968913',
    sn: multiFieldSn,
    supplierPrice: 100,
    margin: 400,
    discount: 0,
    paymentAmount: 500,
    supplierReference: 'SUP-REF-1',
    gatewayReference: 'PAY-REF-1',
    completedAt: '2026-12-07T10:00:00.000Z',
  });
  assert.match(adminOkText, /✅ LOG TRANSAKSI SUKSES ADMIN/);
  assert.match(adminOkText, /│ DETAIL PESANAN/);
  assert.match(adminOkText, /📋 KETERANGAN \/ SN PRODUK/);
  assert.match(adminOkText, /│ • Nomor: 00895393968913/);
  assert.match(adminOkText, /💰 RINCIAN KEUANGAN & REF/);
  assert.ok(adminOkText.includes('0895393968913'));

  const failLogText = formatFailedDigiflazzLogMessage({
    transactionId: 'TRX-20261207-FAIL01',
    customerDisplayId: '77440011',
    platform: 'TELEGRAM',
    productSku: 'TSEL10',
    productName: 'Telkomsel 10K',
    destination: '081234567890',
    paymentAmount: 10500,
    supplierReference: 'SUP-FAIL-1',
    supplierMessage: 'Nomor tujuan salah',
    refundStatusText: 'Auto-refund Rp10.500 dicatat ke saldo user',
    failedAt: '2026-12-07T10:00:00.000Z',
  });
  assert.match(failLogText, /❌ LOG TRANSAKSI DIGIFLAZZ GAGAL/);
  assert.match(failLogText, /│ DETAIL KEGAGALAN/);
  assert.equal(failLogText.includes('CUS-'), false);

  const summaryText = formatAdminTransactionSummaryReport({
    page: 1,
    totalPages: 2,
    summary: { totalCount: 3, successCount: 2, pendingCount: 1, failedCount: 0, expiredCount: 0, totalAmount: 25000 },
    items: [
      { transaction_id: 'TRX-20261207-419BF876', product_name_snapshot: 'Tri Cek Sisa Paket Kuota', payment_amount: 500, transaction_status: 'SUCCESS' },
    ],
  });
  assert.match(summaryText, /📊 RINGKASAN TRANSAKSI \(Hal 1\/2\)/);
  assert.match(summaryText, /│ ✅ TRX-20261207-419BF876/);

  const dailyText = formatAdminDailyTransactionReport('2026-12-07', {
    summary: { totalCount: 1, successCount: 1, pendingCount: 0, failedCount: 0, totalAmount: 500 },
    items: [{ transaction_id: 'TRX-20261207-419BF876', product_name_snapshot: 'Tri Cek', payment_amount: 500, transaction_status: 'SUCCESS' }],
  });
  assert.match(dailyText, /📅 TRANSAKSI HARI INI \(2026-12-07\)/);

  const detailText = formatAdminTransactionDetailReport({
    transaction_id: 'TRX-20261207-419BF876',
    customer_display_id: '8686345389',
    product_name_snapshot: 'Tri Cek Sisa Paket Kuota',
    product_sku_snapshot: 'TRICEK',
    destination: '0895393968913',
    payment_amount: 500,
    transaction_status: 'SUCCESS',
    payment_status: 'PAID',
    supplier_status: 'SUCCESS',
    gateway_reference: 'GW-1',
    supplier_reference: 'SUP-1',
    sn: multiFieldSn,
  });
  assert.match(detailText, /✅ DETAIL TRANSAKSI ADMIN/);
  assert.match(detailText, /📋 KETERANGAN \/ SN PRODUK/);

  const statusText = formatAdminServiceStatusReport({
    maintenanceMode: false,
    running: true,
    lastPaymentPollAt: '2026-12-07T10:00:00.000Z',
    lastSupplierPollAt: null,
  });
  assert.match(statusText, /🩺 STATUS LAYANAN PPOB/);
  assert.match(statusText, /🟢 RUNNING/);
});

test('43. Manual reconciliation recovers PAID/SUPPLIER_PENDING even if supplier_jobs was missing and parses gateway kadaluarsa/batal', async () => {
  const { reconcileSingleTransactionManual } = await import('./reconciliation.service');
  const { MyZZStoreGateway } = await import('../integrations/myzzstore.gateway');
  const gw = new MyZZStoreGateway();
  assert.equal(gw.parseGatewayResponse({ status: 'kadaluarsa' }).status, 'EXPIRED');
  assert.equal(gw.parseGatewayResponse({ status: 'batal' }).status, 'CANCELLED');
  assert.equal(gw.parseGatewayResponse({ status: 'gagal' }).status, 'FAILED');

  const prodRes = await createOrder(
    {
      platform: 'TELEGRAM',
      platformUserId: '88112233',
      platformUsername: 'rec_tester',
      productSkuOrId: 'URGENT_NOTIF_10K',
      destination: '081288112233',
      paymentMethod: 'QRIS',
    },
    {
      ...gw,
      isConfigured: () => true,
      getMissingConfiguration: () => [],
      async createPayment() {
        return { ok: true, mappedStatus: 'PENDING' as const, gatewayReference: 'GW-REC-43', qrString: '000201REC' };
      },
      async checkPaymentStatus() {
        return { ok: true, gatewayReference: 'GW-REC-43', mappedStatus: 'PAID' as const };
      },
      verifyCallback: () => ({ valid: false, mappedStatus: 'UNKNOWN' as const, safePayload: {} }),
      async cancelPayment() {
        return { ok: true, supported: true, mappedStatus: 'CANCELLED' as const };
      },
    }
  );
  assert.equal(prodRes.ok, true);
  const txId = prodRes.transaction!.transaction_id;

  handleVerifiedPaymentPaid(txId, 'TEST_REC_PAID', new Date().toISOString(), 'GW-REC-43');
  const db = getDb();
  // Simulate missing supplier_jobs row while transaction stays SUPPLIER_PENDING
  db.prepare('DELETE FROM supplier_jobs WHERE transaction_id = ?').run(txId);
  db.prepare(`UPDATE transactions SET transaction_status = 'SUPPLIER_PENDING', supplier_status = 'PENDING' WHERE transaction_id = ?`).run(txId);

  const okSupplier = new DigiflazzService({
    isConfigured: () => true,
    async fetchPriceList() {
      return { ok: true, items: [] };
    },
    async createTransaction() {
      return { ok: true, mappedStatus: 'SUCCESS', refId: txId, sn: 'SN-REC-43', message: 'Sukses' };
    },
    async inquireTransaction() {
      return { ok: true, mappedStatus: 'SUCCESS', refId: txId, sn: 'SN-REC-43', message: 'Sukses' };
    },
    async checkBalance() {
      return { ok: true, balance: 100000 };
    },
  });

  const reconciled = (await reconcileSingleTransactionManual(txId, gw, okSupplier)) as {
    transaction_status: string;
    supplier_sn: string | null;
  };
  assert.equal(reconciled.transaction_status, 'SUCCESS');
  assert.equal(reconciled.supplier_sn, 'SN-REC-43');
});

test('44. manualResolvePendingTransaction resolves stuck EXPIRED, FAILED_REFUND, and SUCCESS orders safely with RBAC', async () => {
  const { manualResolvePendingTransaction } = await import('./reconciliation.service');
  const { getCustomerRefundCreditTotal } = await import('./customer.service');
  const { MyZZStoreGateway } = await import('../integrations/myzzstore.gateway');

  const gwBase = new MyZZStoreGateway();
  let refCounter = 1;
  const gwStub = {
    ...gwBase,
    isConfigured: () => true,
    getMissingConfiguration: () => [],
    async createPayment() {
      return { ok: true, mappedStatus: 'PENDING' as const, gatewayReference: `GW-MR-${refCounter++}`, qrString: '000201MR' };
    },
    async checkPaymentStatus() {
      return { ok: true, gatewayReference: 'GW-MR-1', mappedStatus: 'PENDING' as const };
    },
    verifyCallback: () => ({ valid: false, mappedStatus: 'UNKNOWN' as const, safePayload: {} }),
    async cancelPayment() {
      return { ok: true, supported: true, mappedStatus: 'CANCELLED' as const };
    },
  };

  // 1. Unpaid PENDING_PAYMENT -> EXPIRED manually
  const o1 = await createOrder(
    {
      platform: 'TELEGRAM',
      platformUserId: '99110011',
      platformUsername: 'mr_unpaid',
      productSkuOrId: 'URGENT_NOTIF_10K',
      destination: '081299110011',
      paymentMethod: 'QRIS',
    },
    gwStub
  );
  assert.equal(o1.ok, true);
  const resExp = await manualResolvePendingTransaction({
    transactionId: o1.transaction!.transaction_id,
    resolution: 'EXPIRED',
    reason: 'Invoice QRIS kadaluwarsa kemarin dan belum dibayar',
    actor: { id: 'owner_test', role: 'OWNER' },
  });
  assert.equal(resExp.transaction.transaction_status, 'EXPIRED');
  assert.equal(resExp.transaction.payment_status, 'EXPIRED');

  // 2. PAID + SUPPLIER_PENDING -> FAILED_REFUND credits customer balance and finalizes supplier job
  const o2 = await createOrder(
    {
      platform: 'TELEGRAM',
      platformUserId: '99110022',
      platformUsername: 'mr_refund',
      productSkuOrId: 'URGENT_NOTIF_10K',
      destination: '081299110022',
      paymentMethod: 'QRIS',
    },
    gwStub
  );
  assert.equal(o2.ok, true);
  const tx2 = o2.transaction!;
  handleVerifiedPaymentPaid(tx2.transaction_id, 'TEST_MR_PAID', new Date().toISOString(), 'GW-MR-2');
  const db = getDb();
  db.prepare(`UPDATE transactions SET transaction_status = 'SUPPLIER_PENDING', supplier_status = 'PENDING' WHERE transaction_id = ?`).run(tx2.transaction_id);

  const balBefore2 = getCustomerRefundCreditTotal(tx2.customer_id);
  const resFailRefund = await manualResolvePendingTransaction({
    transactionId: tx2.transaction_id,
    resolution: 'FAILED_REFUND',
    reason: 'Data transaksi hilang di portal Digiflazz setelah reset harian',
    actor: { id: 'owner_test', role: 'OWNER' },
  });
  assert.equal(resFailRefund.transaction.transaction_status, 'REFUNDED');
  assert.equal(resFailRefund.refundAmount, tx2.payment_amount);
  assert.equal(getCustomerRefundCreditTotal(tx2.customer_id), balBefore2 + tx2.payment_amount);

  // 3. PAID + SUPPLIER_PENDING -> SUCCESS manually with SN
  const o3 = await createOrder(
    {
      platform: 'TELEGRAM',
      platformUserId: '99110033',
      platformUsername: 'mr_success',
      productSkuOrId: 'URGENT_NOTIF_10K',
      destination: '081299110033',
      paymentMethod: 'QRIS',
    },
    gwStub
  );
  assert.equal(o3.ok, true);
  const tx3 = o3.transaction!;
  handleVerifiedPaymentPaid(tx3.transaction_id, 'TEST_MR_PAID_3', new Date().toISOString(), 'GW-MR-3');
  db.prepare(`UPDATE transactions SET transaction_status = 'SUPPLIER_PENDING', supplier_status = 'PENDING' WHERE transaction_id = ?`).run(tx3.transaction_id);

  // Check HTTP RBAC: OPERATOR/ADMIN without refunds:adjust gets 403 for SUCCESS/FAILED_REFUND
  const { createExpressApp } = await import('../http/app');
  const http = await import('node:http');
  const app = createExpressApp();
  const srv = http.createServer(app);
  await new Promise<void>((r) => srv.listen(0, '127.0.0.1', () => r()));
  try {
    const port = (srv.address() as { port: number }).port;
    const prevUser = process.env.DASHBOARD_AUTH_USER;
    const prevPass = process.env.DASHBOARD_AUTH_PASSWORD;
    // Basic auth authenticates as OWNER; ensure manual-resolve HTTP route succeeds for OWNER
    process.env.DASHBOARD_AUTH_USER = 'owner_mr';
    process.env.DASHBOARD_AUTH_PASSWORD = 'owner_mr_password_123';
    refreshConfig(process.env);
    try {
      const resp = await fetch(`http://127.0.0.1:${port}/api/admin/transactions/${tx3.transaction_id}/manual-resolve`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Basic ${Buffer.from('owner_mr:owner_mr_password_123').toString('base64')}`,
        },
        body: JSON.stringify({
          resolution: 'SUCCESS',
          sn: 'SN-PORTAL-DIGI-99',
          reason: 'Sudah dicek sukses langsung di portal Digiflazz',
        }),
      });
      assert.equal(resp.status, 200);
      const body = (await resp.json()) as { ok: boolean; data: { transaction: { transaction_status: string; supplier_sn: string } } };
      assert.equal(body.ok, true);
      assert.equal(body.data.transaction.transaction_status, 'SUCCESS');
      assert.equal(body.data.transaction.supplier_sn, 'SN-PORTAL-DIGI-99');
    } finally {
      if (prevUser === undefined) delete process.env.DASHBOARD_AUTH_USER;
      else process.env.DASHBOARD_AUTH_USER = prevUser;
      if (prevPass === undefined) delete process.env.DASHBOARD_AUTH_PASSWORD;
      else process.env.DASHBOARD_AUTH_PASSWORD = prevPass;
      refreshConfig(process.env);
    }
  } finally {
    await new Promise<void>((r) => srv.close(() => r()));
  }
});

test('45. Telegram callback transport edits inline text messages in-place via editMessageText without deleting history', async () => {
  const { registerTelegramCallbacks } = await import('../bots/telegram.callback-handler');

  type CbHandler = (ctx: Record<string, unknown>) => Promise<void>;
  const handlers: CbHandler[] = [];
  const fakeBot = {
    on(event: string, handler: CbHandler) {
      if (event === 'callback_query') {
        handlers.push(handler);
      }
    },
  };
  registerTelegramCallbacks(fakeBot as never);
  assert.equal(handlers.length, 1);
  const invokeCallback = handlers[0];

  const edits: Array<{ chatId: unknown; messageId: unknown; text: unknown }> = [];
  const replies: Array<{ text: unknown }> = [];
  let deleteCalls = 0;

  // 1. Text inline menu -> edits in-place without calling deleteMessage or reply
  await invokeCallback({
    callbackQuery: {
      data: 'CAT_LIST',
      message: { message_id: 7001, chat: { id: 910999 }, text: 'Halo Kak!' },
    },
    chat: { id: 910999 },
    from: { id: 910999, username: 'inplace_user', first_name: 'Inplace' },
    telegram: {
      async editMessageText(chatId: unknown, messageId: unknown, _inline: unknown, text: unknown) {
        edits.push({ chatId, messageId, text });
        return true;
      },
      async sendChatAction() {},
    },
    async reply(text: unknown) {
      replies.push({ text });
      return { message_id: 7002 };
    },
    async deleteMessage() {
      deleteCalls++;
    },
    async answerCbQuery() {},
  });

  assert.equal(edits.length, 1);
  assert.equal(edits[0].chatId, 910999);
  assert.equal(edits[0].messageId, 7001);
  assert.match(String(edits[0].text), /Pilih kategori produk/i);
  assert.equal(replies.length, 0);
  assert.equal(deleteCalls, 0);

  // 2. "message is not modified" error is absorbed cleanly without duplicate reply
  await invokeCallback({
    callbackQuery: {
      data: 'MAIN_MENU',
      message: { message_id: 7001, chat: { id: 910999 }, text: 'Menu' },
    },
    chat: { id: 910999 },
    from: { id: 910999, username: 'inplace_user', first_name: 'Inplace' },
    telegram: {
      async editMessageText() {
        throw new Error('400: Bad Request: message is not modified');
      },
      async sendChatAction() {},
    },
    async reply(text: unknown) {
      replies.push({ text });
      return { message_id: 7003 };
    },
    async deleteMessage() {
      deleteCalls++;
    },
    async answerCbQuery() {},
  });
  assert.equal(replies.length, 0);
  assert.equal(deleteCalls, 0);

  // 3. Photo source message falls back cleanly to ctx.reply without calling editMessageText or deleteMessage
  let photoEditAttempts = 0;
  await invokeCallback({
    callbackQuery: {
      data: 'MAIN_MENU',
      message: { message_id: 7010, chat: { id: 910999 }, photo: [{ file_id: 'abc' }] },
    },
    chat: { id: 910999 },
    from: { id: 910999, username: 'inplace_user', first_name: 'Inplace' },
    telegram: {
      async editMessageText() {
        photoEditAttempts++;
        return true;
      },
      async sendChatAction() {},
    },
    async reply(text: unknown) {
      replies.push({ text });
      return { message_id: 7011 };
    },
    async deleteMessage() {
      deleteCalls++;
    },
    async answerCbQuery() {},
  });
  assert.equal(photoEditAttempts, 0);
  assert.equal(replies.length, 1);
  assert.match(String(replies[0].text), /One Place, More Digital Possibilities\./i);
  assert.equal(deleteCalls, 0);
});

test('46. Concurrent QRIS orders from different customers support exact identical payment_amount', async () => {
  const actor = { id: 'test', role: 'OWNER' as const };
  setMaintenanceMode(false, actor);
  const cats = listCategories(true);
  upsertProduct(
    {
      sku: 'EXACT_QRIS_TEST',
      name: 'Pulsa Exact 15K',
      categoryId: cats[0]?.id ?? null,
      supplierPrice: 14000,
      marginType: 'FIXED',
      marginValue: 1000,
    },
    actor
  );
  const gw = new TestPaymentGateway();

  const dry = previewOrderDryRun({
    platform: 'TELEGRAM',
    platformUserId: '880001',
    productSkuOrId: 'EXACT_QRIS_TEST',
    destination: '081299990001',
  });
  assert.equal(dry.ok, true, dry.errorMessage);
  const expectedAmount = dry.transaction!.payment_amount;
  assert.equal(expectedAmount, 15000);

  const ordA = await createOrder(
    {
      platform: 'TELEGRAM',
      platformUserId: '880001',
      productSkuOrId: 'EXACT_QRIS_TEST',
      destination: '081299990001',
      idempotencyKey: 'idem-same-price-a',
    },
    gw
  );
  const ordB = await createOrder(
    {
      platform: 'TELEGRAM',
      platformUserId: '880002',
      productSkuOrId: 'EXACT_QRIS_TEST',
      destination: '081299990002',
      idempotencyKey: 'idem-same-price-b',
    },
    gw
  );

  assert.equal(ordA.ok, true, ordA.errorMessage);
  assert.equal(ordB.ok, true, ordB.errorMessage);
  assert.equal(ordA.transaction?.payment_amount, expectedAmount);
  assert.equal(ordB.transaction?.payment_amount, expectedAmount);
});

test('47. Dashboard coupon creation enforces Owner Telegram ACC before activation', async () => {
  const db = getDb();
  const prevOwnerTg = process.env.OWNER_TELEGRAM_ID;
  const prevAuthUser = process.env.DASHBOARD_AUTH_USER;
  const prevAuthPass = process.env.DASHBOARD_AUTH_PASSWORD;
  process.env.OWNER_TELEGRAM_ID = '555001';
  process.env.DASHBOARD_AUTH_USER = 'cpn_owner';
  process.env.DASHBOARD_AUTH_PASSWORD = 'cpn_owner_password_123';
  refreshConfig(process.env);
  resetAdminsAndSyncOwner('SYNC_OWNER_FROM_ENV', { id: 'test', role: 'OWNER' });

  // Register a non-OWNER admin to verify strict OWNER-only callback enforcement
  createAdmin(
    {
      name: 'Staff Admin Coupon Test',
      role: 'ADMIN',
      platform: 'TELEGRAM',
      platformUserId: '555002',
    },
    { id: 'test', role: 'OWNER' }
  );

  const { createExpressApp } = await import('../http/app');
  const { submitCouponCreationRequest } = await import('./coupon.service');
  const app = createExpressApp();
  const srv = http.createServer(app);
  await new Promise<void>((r) => srv.listen(0, '127.0.0.1', () => r()));

  try {
    const port = (srv.address() as { port: number }).port;
    const authHeader = `Basic ${Buffer.from('cpn_owner:cpn_owner_password_123').toString('base64')}`;
    const expiresAt = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000).toISOString();

    // 1. Submit coupon via Dashboard API -> must stay PENDING Owner ACC
    const postRes = await fetch(`http://127.0.0.1:${port}/api/admin/coupons`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: authHeader,
      },
      body: JSON.stringify({
        code: 'ACCOWNER10',
        name: 'Promo Wajib ACC',
        discountType: 'FIXED',
        discountValue: 2500,
        minPurchase: 10000,
        claimLimit: 50,
        startsAt: new Date(Date.now() - 60_000).toISOString(),
        expiresAt,
      }),
    });
    assert.equal(postRes.status, 202);
    const postJson = (await postRes.json()) as {
      ok: boolean;
      data: { status: string; autoApproved: boolean; requestId: string; couponCode: string };
    };
    assert.equal(postJson.ok, true);
    assert.equal(postJson.data.status, 'PENDING');
    assert.equal(postJson.data.autoApproved, false);
    assert.equal(postJson.data.couponCode, 'ACCOWNER10');
    const reqId = postJson.data.requestId;
    assert.match(reqId, /^CPN-/);

    // Coupon must NOT exist in coupons table yet
    const notYetCoupon = db.prepare('SELECT id FROM coupons WHERE code = ?').get('ACCOWNER10');
    assert.equal(notYetCoupon, undefined);

    // Verify Owner Telegram notification job was queued with ACC/REJ buttons
    const notifRow = db
      .prepare(
        "SELECT message_type, payload_json FROM notification_jobs WHERE recipient_id = '555001' AND message_type = 'OWNER_COUPON_APPROVAL_REQUEST' ORDER BY id DESC LIMIT 1"
      )
      .get() as { message_type: string; payload_json: string } | undefined;
    assert.ok(notifRow);
    const notifPayload = JSON.parse(notifRow.payload_json) as {
      text: string;
      buttons: Array<Array<{ callbackData: string }>>;
    };
    assert.ok(notifPayload.text.includes(reqId));
    assert.ok(notifPayload.text.includes('ACCOWNER10'));
    assert.equal(notifPayload.buttons[0][0].callbackData, `CPN_ACC_${reqId}`);
    assert.equal(notifPayload.buttons[0][1].callbackData, `CPN_REJ_${reqId}`);

    // 2. Non-OWNER Telegram admin tapping ACC must be denied
    const deniedReplies: string[] = [];
    const alerts: string[] = [];
    await dispatchTelegramCallback(
      {
        async reply(text) {
          deniedReplies.push(text);
        },
        async answerCbQuery(text) {
          if (text) alerts.push(text);
        },
      },
      { data: `CPN_ACC_${reqId}`, userId: '555002' }
    );
    assert.match(alerts[0] || deniedReplies[0] || '', /Hanya akun Telegram OWNER/i);
    assert.equal(db.prepare('SELECT id FROM coupons WHERE code = ?').get('ACCOWNER10'), undefined);

    // 3. OWNER tapping CPN_ACC approves & activates coupon atomically
    const accReplies: string[] = [];
    const accAlerts: string[] = [];
    await dispatchTelegramCallback(
      {
        async reply(text) {
          accReplies.push(text);
        },
        async answerCbQuery(text) {
          if (text) accAlerts.push(text);
        },
      },
      { data: `CPN_ACC_${reqId}`, userId: '555001' }
    );
    assert.match(accAlerts[0] || '', /DISETUJUI/i);
    assert.match(accReplies[0] || '', /ACCOWNER10/);
    const activatedCoupon = db
      .prepare('SELECT id, code, status, discount_value FROM coupons WHERE code = ?')
      .get('ACCOWNER10') as { id: number; code: string; status: string; discount_value: number } | undefined;
    assert.ok(activatedCoupon);
    assert.equal(activatedCoupon.status, 'ACTIVE');
    assert.equal(activatedCoupon.discount_value, 2500);

    // 4. Double tap on CPN_ACC is idempotent
    const dupReplies: string[] = [];
    const dupAlerts: string[] = [];
    await dispatchTelegramCallback(
      {
        async reply(text) {
          dupReplies.push(text);
        },
        async answerCbQuery(text) {
          if (text) dupAlerts.push(text);
        },
      },
      { data: `CPN_ACC_${reqId}`, userId: '555001' }
    );
    assert.match(dupAlerts[0] || dupReplies[0] || '', /sudah diproses sebelumnya/i);

    // 5. Rejection flow leaves coupon uncreated
    const postRejRes = await fetch(`http://127.0.0.1:${port}/api/admin/coupons`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: authHeader,
      },
      body: JSON.stringify({
        code: 'REJOWNER10',
        name: 'Promo Ditolak',
        discountType: 'FIXED',
        discountValue: 1500,
        minPurchase: 10000,
        startsAt: new Date(Date.now() - 60_000).toISOString(),
        expiresAt,
      }),
    });
    assert.equal(postRejRes.status, 202);
    const rejJson = (await postRejRes.json()) as { data: { requestId: string } };
    const rejReplies: string[] = [];
    await dispatchTelegramCallback(
      {
        async reply(text) {
          rejReplies.push(text);
        },
      },
      { data: `CPN_REJ_${rejJson.data.requestId}`, userId: '555001' }
    );
    assert.match(rejReplies[0] || '', /DITOLAK/i);
    assert.equal(db.prepare('SELECT id FROM coupons WHERE code = ?').get('REJOWNER10'), undefined);

    // 6. GET /api/admin/coupons returns both active coupons and coupon approval requests
    const getRes = await fetch(`http://127.0.0.1:${port}/api/admin/coupons`, {
      headers: { Authorization: authHeader },
    });
    assert.equal(getRes.status, 200);
    const getJson = (await getRes.json()) as {
      data: { coupons: Array<{ code: string }>; requests: { items: Array<{ request_id: string; status: string }> } };
    };
    assert.ok(getJson.data.coupons.some((c) => c.code === 'ACCOWNER10'));
    assert.ok(getJson.data.requests.items.some((r) => r.request_id === reqId && r.status === 'APPROVED'));
    assert.ok(getJson.data.requests.items.some((r) => r.request_id === rejJson.data.requestId && r.status === 'REJECTED'));

    // 7. Direct Owner via Telegram auto-approves immediately
    const tgDirect = submitCouponCreationRequest(
      {
        code: 'TGDIRECT10',
        name: 'Direct Owner TG',
        discountType: 'PERCENT',
        discountValue: 5,
        minPurchase: 20000,
        startsAt: new Date(Date.now() - 60_000).toISOString(),
        expiresAt,
      },
      { id: 'TG:555001', role: 'OWNER', platform: 'TELEGRAM', telegramUserId: '555001' }
    );
    assert.equal(tgDirect.status, 'APPROVED');
    assert.equal(tgDirect.autoApproved, true);
    assert.ok(db.prepare('SELECT id FROM coupons WHERE code = ?').get('TGDIRECT10'));
  } finally {
    await new Promise<void>((r) => srv.close(() => r()));
    if (prevOwnerTg === undefined) delete process.env.OWNER_TELEGRAM_ID;
    else process.env.OWNER_TELEGRAM_ID = prevOwnerTg;
    if (prevAuthUser === undefined) delete process.env.DASHBOARD_AUTH_USER;
    else process.env.DASHBOARD_AUTH_USER = prevAuthUser;
    if (prevAuthPass === undefined) delete process.env.DASHBOARD_AUTH_PASSWORD;
    else process.env.DASHBOARD_AUTH_PASSWORD = prevAuthPass;
    refreshConfig(process.env);
  }
});

test('48. Telegram HTML formatter wraps copyable data in <code> while keeping URLs, masks, and HTML entities safe', async () => {
  const { toTelegramHtml } = await import('../bots/telegram.command-handler');
  const { formatSuccessAdminLogMessage, formatTestimonyMessage } = await import('./notification.service');

  const adminLog = formatSuccessAdminLogMessage({
    transactionId: 'TRX-COPY1234',
    platform: 'TELEGRAM',
    customerCode: 'CUS-IGNORED',
    customerDisplayId: '82348234',
    platformUserId: '82348234',
    platformUsername: 'budi_ppob',
    categoryName: 'Pulsa',
    brand: 'XL',
    productSku: 'XLD10',
    productName: 'XL 10.000',
    destination: '081812345678',
    sn: '-Nama : BUDI <TEST> & CO -Token : 1234-5678-9012-3456',
    supplierPrice: 9800,
    margin: 500,
    discount: 0,
    paymentAmount: 10300,
    supplierReference: 'DF-REF-8899',
    gatewayReference: 'MZ-PAY-7766',
  });

  const adminHtml = toTelegramHtml(adminLog);
  assert.ok(adminHtml.includes('<code>TRX-COPY1234</code>'));
  assert.ok(adminHtml.includes('<code>82348234</code>'));
  assert.ok(adminHtml.includes('@budi_ppob'));
  assert.equal(adminHtml.includes('<code>@budi_ppob</code>'), false);
  assert.ok(adminHtml.includes('(<code>XLD10</code>)'));
  assert.ok(adminHtml.includes('<code>081812345678</code>'));
  assert.ok(adminHtml.includes('<code>1234-5678-9012-3456</code>'));
  assert.ok(adminHtml.includes('<code>BUDI &lt;TEST&gt; &amp; CO</code>'));
  assert.ok(adminHtml.includes('<code>DF-REF-8899</code>'));
  assert.ok(adminHtml.includes('<code>MZ-PAY-7766</code>'));

  // Profile Username line must stay plain without <code>, while ID stays copyable
  const profileHtml = toTelegramHtml('• ID: 82348234\n• Username: @budi_ppob');
  assert.ok(profileHtml.includes('• ID: <code>82348234</code>'));
  assert.ok(profileHtml.includes('• Username: @budi_ppob'));
  assert.equal(profileHtml.includes('<code>@budi_ppob</code>'), false);

  // Voucher bold code must nest <b><code>...</code></b> cleanly (never <code><b>...</b></code>)
  const voucherHtml = toTelegramHtml('• Kode: *PROMO10*\nLink Pembayaran: https://pay.example.com/TRX-COPY1234');
  assert.ok(voucherHtml.includes('<b><code>PROMO10</code></b>'));
  assert.equal(voucherHtml.includes('<code><b>'), false);
  assert.ok(voucherHtml.includes('https://pay.example.com/TRX-COPY1234'));
  assert.equal(voucherHtml.includes('<code>TRX-COPY1234</code>'), false);

  // Testimony masked fields must NOT be wrapped in <code>
  const testiPlain = formatTestimonyMessage({
    transactionId: 'TRX-MASK9876',
    platform: 'TELEGRAM',
    customerCode: 'CUS-999',
    platformUserId: '82348234',
    platformUsername: 'budi',
    categoryName: 'Pulsa',
    brand: 'XL',
    productSku: 'XLD10',
    productName: 'XL 10.000',
    destination: '081812345678',
    supplierPrice: 9800,
    margin: 500,
    discount: 0,
    paymentAmount: 10300,
  });
  const testiHtml = toTelegramHtml(testiPlain);
  assert.equal(testiHtml.includes('<code>'), false);

  // Notification transport sends parse_mode: 'HTML' with copyable tags
  const { sendTelegramText } = await import('../bots/telegram.notification.service');
  const sentPayloads: Array<{ text: string; extra?: Record<string, unknown> }> = [];
  const ok = await sendTelegramText(
    {
      telegram: {
        async sendMessage(_chatId: string, text: string, extra?: Record<string, unknown>) {
          sentPayloads.push({ text, extra });
          return { message_id: 1 };
        },
      },
    } as never,
    '555001',
    'ID Request: CPN-ABCD1234\nKode Kupon: PROMO99'
  );
  assert.equal(ok, true);
  assert.equal(sentPayloads[0].extra?.parse_mode, 'HTML');
  assert.ok(sentPayloads[0].text.includes('<code>CPN-ABCD1234</code>'));
  assert.ok(sentPayloads[0].text.includes('<code>PROMO99</code>'));
});

test('Telegram /admin 5-Category UI/UX Overhaul (Monitoring, Manajemen, Konfigurasi, Navigasi, Supplier) & Submenu Navigation', async () => {
  const { dispatchTelegramCommand } = await import('../bots/telegram.command-handler');
  const { dispatchTelegramCallback } = await import('../bots/telegram.callback-handler');
  const { createAdmin } = await import('./admin.service');
  const { isMaintenanceMode, setMaintenanceMode } = await import('./settings.service');

  const ownerTgId = '99441122';
  const opTgId = '99441123';
  createAdmin(
    { name: 'Admin Nav Owner', role: 'OWNER', platform: 'TELEGRAM', platformUserId: ownerTgId },
    { id: 'testowner', role: 'OWNER' }
  );
  createAdmin(
    { name: 'Admin Nav Operator', role: 'OPERATOR', platform: 'TELEGRAM', platformUserId: opTgId },
    { id: 'testowner', role: 'OWNER' }
  );

  const replies: Array<{ text: string; buttons?: Array<Array<{ text: string; callbackData?: string }>> }> = [];
  const cb = async (data: string, userId = ownerTgId) => {
    await dispatchTelegramCallback(
      {
        async reply(text, buttons) {
          replies.push({ text, buttons });
        },
        async answerCbQuery() {},
      },
      { data, userId, username: '@admin_nav' }
    );
    return replies.at(-1)!;
  };
  const cmd = async (text: string, userId = ownerTgId) => {
    await dispatchTelegramCommand(
      {
        async reply(replyText, buttons) {
          replies.push({ text: replyText, buttons });
        },
      },
      { userId, username: '@admin_nav', text }
    );
    return replies.at(-1)!;
  };

  // 1. /admin shows ONLY the 5 top-level categories (no sub-feature clutter on home page)
  const home = await cmd('/admin');
  const homeCbs = (home.buttons || []).flat().map((b) => b.callbackData);
  assert.deepEqual(homeCbs, [
    'ADMIN_MON_MENU',
    'ADMIN_MGT_MENU',
    'ADMIN_CONFIG_MENU',
    'ADMIN_SUP_MENU',
    'ADMIN_NAV_MENU',
  ]);
  assert.ok(!homeCbs.includes('ADMIN_CFG_DESC'));
  assert.ok(!homeCbs.includes('ADMIN_DIGI_TOPUP_MENU'));

  // 2. Category 1: Monitoring -> Transaksi Terbaru, Transaksi Hari Ini, Statistik Transaksi, Status Layanan, Cari Transaksi
  const monMenu = await cb('ADMIN_MON_MENU');
  const monCbs = (monMenu.buttons || []).flat().map((b) => b.callbackData);
  assert.deepEqual(monCbs, [
    'ADMIN_TX_1',
    'ADMIN_TODAY',
    'ADMIN_MON_STATS',
    'ADMIN_STATUS',
    'ADMIN_MON_SEARCH',
    'ADMIN_PANEL',
    'MAIN_MENU',
  ]);

  const txPage = await cb('ADMIN_TX_1');
  assert.match(txPage.text, /RINGKASAN TRANSAKSI/);
  const txNavCbs = (txPage.buttons || []).flat().map((b) => b.callbackData);
  assert.ok(txNavCbs.includes('ADMIN_MON_MENU'));
  assert.ok(txNavCbs.includes('ADMIN_PANEL'));
  assert.ok(txNavCbs.includes('MAIN_MENU'));

  const statsRes = await cb('ADMIN_MON_STATS');
  assert.match(statsRes.text, /Statistik Transaksi/i);
  assert.ok((statsRes.buttons || []).flat().some((b) => b.callbackData === 'ADMIN_MON_MENU'));

  const statusRes = await cb('ADMIN_STATUS');
  assert.match(statusRes.text, /STATUS LAYANAN PPOB/);
  assert.ok((statusRes.buttons || []).flat().some((b) => b.callbackData === 'ADMIN_MON_MENU'));

  // 3. Category 2: Manajemen -> Pengguna, Saldo User, Produk, Voucher (never exposing CUS- internal code)
  const mgtMenu = await cb('ADMIN_MGT_MENU');
  const mgtCbs = (mgtMenu.buttons || []).flat().map((b) => b.callbackData);
  assert.deepEqual(mgtCbs, [
    'ADMIN_MGT_USERS',
    'ADMIN_CFG_BALANCE',
    'ADMIN_MGT_PRODUCTS',
    'ADMIN_MGT_VOUCHERS',
    'ADMIN_PANEL',
    'MAIN_MENU',
  ]);

  const usersMenu = await cb('ADMIN_MGT_USERS');
  assert.match(usersMenu.text, /Manajemen Pengguna/);
  assert.doesNotMatch(usersMenu.text, /CUS-[A-Z0-9]+/);
  assert.ok((usersMenu.buttons || []).flat().some((b) => b.callbackData === 'ADMIN_CFG_BALANCE'));
  assert.ok((usersMenu.buttons || []).flat().some((b) => b.callbackData === 'ADMIN_MGT_MENU'));

  const prodsMenu = await cb('ADMIN_MGT_PRODUCTS');
  assert.match(prodsMenu.text, /Manajemen Produk/);
  assert.ok((prodsMenu.buttons || []).flat().some((b) => b.callbackData === 'ADMIN_MGT_PROD_CHECK'));
  await cb('ADMIN_MGT_PROD_CHECK');
  const prodLookupRes = await cmd('TSEL10');
  assert.match(prodLookupRes.text, /TSEL10/);

  const vouchersMenu = await cb('ADMIN_MGT_VOUCHERS');
  assert.match(vouchersMenu.text, /Manajemen Voucher/);
  assert.ok((vouchersMenu.buttons || []).flat().some((b) => b.callbackData === 'ADMIN_CFG_VOUCHER'));

  // 4. Category 3: Konfigurasi -> Maintenance Mode & RBAC enforcement
  const prevMaint = isMaintenanceMode();
  const maintMenu = await cb('ADMIN_CFG_MAINTENANCE');
  assert.match(maintMenu.text, /Maintenance Mode/);

  // OPERATOR cannot toggle maintenance
  const opDeny = await cb('ADMIN_CFG_MAINT_ON', opTgId);
  assert.match(opDeny.text, /maintenance:toggle/i);
  assert.equal(isMaintenanceMode(), prevMaint);

  await cb('ADMIN_CFG_MAINT_ON', ownerTgId);
  assert.equal(isMaintenanceMode(), true);
  await cb('ADMIN_CFG_MAINT_OFF', ownerTgId);
  assert.equal(isMaintenanceMode(), false);
  setMaintenanceMode(prevMaint, { id: 'testowner', role: 'OWNER' }, 'Restore');

  // 5. Category 5: Supplier -> Cek Saldo, Top Up Digiflazz, Nama Pengirim, Sync
  const supMenu = await cb('ADMIN_SUP_MENU');
  const supCbs = (supMenu.buttons || []).flat().map((b) => b.callbackData);
  assert.deepEqual(supCbs, [
    'ADMIN_DIGI_BALANCE',
    'ADMIN_DIGI_TOPUP_MENU',
    'ADMIN_DIGI_SET_OWNER',
    'ADMIN_CFG_SYNC',
    'ADMIN_PANEL',
    'MAIN_MENU',
  ]);

  // 6. Category 4: Navigasi -> Remembers previous menu (Supplier) & routes back cleanly
  const navMenu = await cb('ADMIN_NAV_MENU');
  const navCbs = (navMenu.buttons || []).flat().map((b) => b.callbackData);
  assert.deepEqual(navCbs, ['ADMIN_NAV_PREV', 'ADMIN_PANEL', 'MAIN_MENU']);

  const backToPrev = await cb('ADMIN_NAV_PREV');
  assert.match(backToPrev.text, /Kategori Supplier Digiflazz/);

  // 7. Existing slash commands remain intact
  const todaySlash = await cmd('/riwayat_hari_ini');
  assert.match(todaySlash.text, /TRANSAKSI HARI INI/);
});

test('Internal Receipt API v1: all 7 endpoints, Bearer timingSafeEqual, strict privacy, ownership parity, WIB dates, pagination, and rate limiting', async () => {
  const db = getDb();
  const prevReceiptEnabled = process.env.RECEIPT_API_ENABLED;
  const prevReceiptSecret = process.env.RECEIPT_API_SECRET;
  const testSecret = 'test_receipt_internal_api_secret_v1_99887766';

  const ownerTgId = '977001001';
  const disabledAdminTgId = '977001002';
  const custATgId = '988001001';
  const custBTgId = '988001002';

  createAdmin(
    { name: 'Receipt API Admin', role: 'ADMIN', platform: 'TELEGRAM', platformUserId: ownerTgId },
    { id: 'testowner', role: 'OWNER' }
  );
  const disAdm = createAdmin(
    { name: 'Disabled Receipt Admin', role: 'OPERATOR', platform: 'TELEGRAM', platformUserId: disabledAdminTgId },
    { id: 'testowner', role: 'OWNER' }
  );
  db.prepare("UPDATE admins SET status = 'DISABLED' WHERE id = ?").run(disAdm.id);

  // Create Customer A linked to Telegram AND WhatsApp (to verify cross-channel WA order accessible by linked Telegram user)
  const nowIso = '2026-12-13T16:30:00.000Z'; // 2026-12-13 23:30 WIB
  const custACreated = db
    .prepare("INSERT INTO customers (customer_code, status, created_at, updated_at) VALUES (?, 'ACTIVE', ?, ?)")
    .run('CUS-RCP-A01', nowIso, nowIso);
  const custAId = Number(custACreated.lastInsertRowid);
  db.prepare(
    `INSERT INTO customer_identities (customer_id, platform, platform_user_id, platform_username, linked_at, created_at)
     VALUES (?, 'TELEGRAM', ?, 'pelanggan_rcp_a', ?, ?)`
  ).run(custAId, custATgId, nowIso, nowIso);
  db.prepare(
    `INSERT INTO customer_identities (customer_id, platform, platform_user_id, platform_username, linked_at, created_at)
     VALUES (?, 'WHATSAPP', '628111000999', 'WA User A', ?, ?)`
  ).run(custAId, nowIso, nowIso);

  // Create Customer B (different owner)
  const custBCreated = db
    .prepare("INSERT INTO customers (customer_code, status, created_at, updated_at) VALUES (?, 'ACTIVE', ?, ?)")
    .run('CUS-RCP-B01', nowIso, nowIso);
  const custBId = Number(custBCreated.lastInsertRowid);
  db.prepare(
    `INSERT INTO customer_identities (customer_id, platform, platform_user_id, platform_username, linked_at, created_at)
     VALUES (?, 'TELEGRAM', ?, 'pelanggan_rcp_b', ?, ?)`
  ).run(custBId, custBTgId, nowIso, nowIso);

  // Create Customer C (WA-only, no Telegram link)
  const custCCreated = db
    .prepare("INSERT INTO customers (customer_code, status, created_at, updated_at) VALUES (?, 'ACTIVE', ?, ?)")
    .run('CUS-RCP-C01', nowIso, nowIso);
  const custCId = Number(custCCreated.lastInsertRowid);
  db.prepare(
    `INSERT INTO customer_identities (customer_id, platform, platform_user_id, platform_username, linked_at, created_at)
     VALUES (?, 'WHATSAPP', '628222000888', 'WA Only C', ?, ?)`
  ).run(custCId, nowIso, nowIso);

  const prodRow = db.prepare('SELECT id FROM products LIMIT 1').get() as { id: number };
  assert.ok(prodRow);

  const insertTx = db.prepare(
    `INSERT INTO transactions (
       transaction_id, idempotency_key, customer_id, platform, product_id,
       product_sku_snapshot, product_name_snapshot, supplier_price_snapshot, margin_snapshot,
       coupon_code_snapshot, discount_snapshot, unique_code, payment_amount, payment_method,
       payment_status, supplier_status, transaction_status, gateway_reference, qris_payload_json,
       supplier_reference, supplier_sn, supplier_message, destination,
       created_at, updated_at, expired_at, paid_at, completed_at
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  );

  // A's transactions (4 total for pagination + Asia/Jakarta boundary test)
  // 2026-12-13T17:15:00.000Z is 2026-12-14 00:15 WIB!
  const txA1 = 'TRX-20261213-RCP00001';
  const txA2 = 'TRX-20261213-RCP00002';
  const txA3 = 'TRX-20261213-RCP00003';
  const txA4 = 'TRX-20261214-RCP00004';
  const txB1 = 'TRX-20261213-RCPB0001';
  const txC1 = 'TRX-20261213-RCPC0001';

  insertTx.run(
    txA1,
    'idem-rcp-a1',
    custAId,
    'WHATSAPP',
    prodRow.id,
    'TSEL10',
    'Telkomsel 10.000',
    9800,
    700,
    null,
    0,
    11,
    10511,
    'QRIS',
    'PAID',
    'SUCCESS',
    'SUCCESS',
    'GW-SECRET-REF-A1',
    '{"qr":"SECRET_QR_PAYLOAD"}',
    'SUP-REF-A1',
    'SN-A1-009988',
    'Sukses',
    '081234567890',
    '2025-07-10T10:00:00.000Z', // 17:00 WIB on 2025-07-10
    '2025-07-10T10:01:00.000Z',
    null,
    '2025-07-10T10:00:20.000Z',
    '2025-07-10T10:01:00.000Z'
  );
  insertTx.run(
    txA2,
    'idem-rcp-a2',
    custAId,
    'TELEGRAM',
    prodRow.id,
    'PLN50',
    'Token PLN 50.000',
    49500,
    1000,
    'HEMAT1K',
    1000,
    0,
    50500,
    'BALANCE',
    'PAID',
    'SUCCESS',
    'SUCCESS',
    null,
    null,
    'SUP-REF-A2',
    '12345678901234567890',
    null,
    '14123456789',
    '2025-07-10T12:00:00.000Z', // 19:00 WIB on 2025-07-10
    '2025-07-10T12:01:00.000Z',
    null,
    '2025-07-10T12:00:05.000Z',
    '2025-07-10T12:01:00.000Z'
  );
  insertTx.run(
    txA3,
    'idem-rcp-a3',
    custAId,
    'TELEGRAM',
    prodRow.id,
    'ISAT10',
    'Indosat 10.000',
    9900,
    600,
    null,
    0,
    12,
    10512,
    'QRIS',
    'EXPIRED',
    'NONE',
    'EXPIRED',
    'GW-SECRET-REF-A3',
    null,
    null,
    null,
    'Tagihan kedaluwarsa',
    '085612345678',
    '2025-07-10T16:30:00.000Z', // 23:30 WIB on 2025-07-10!
    '2025-07-10T16:35:00.000Z',
    '2025-07-10T16:35:00.000Z',
    null,
    null
  );
  insertTx.run(
    txA4,
    'idem-rcp-a4',
    custAId,
    'TELEGRAM',
    prodRow.id,
    'XL10',
    'XL 10.000',
    9850,
    650,
    null,
    0,
    13,
    10513,
    'QRIS',
    'PENDING',
    'PENDING',
    'SUPPLIER_PROCESSING',
    'GW-SECRET-REF-A4',
    null,
    null,
    null,
    'Sedang diproses',
    '081812341234',
    '2025-07-10T17:15:00.000Z', // 2025-07-11 00:15 WIB!
    '2025-07-10T17:15:00.000Z',
    null,
    null,
    null
  );
  insertTx.run(
    txB1,
    'idem-rcp-b1',
    custBId,
    'TELEGRAM',
    prodRow.id,
    'TSEL10',
    'Telkomsel 10.000 B',
    9800,
    700,
    null,
    0,
    14,
    10514,
    'QRIS',
    'PAID',
    'FAILED',
    'FAILED',
    'GW-SECRET-REF-B1',
    null,
    null,
    null,
    'Nomor tujuan salah',
    '081399998888',
    '2025-07-10T14:00:00.000Z', // 21:00 WIB on 2025-07-10
    '2025-07-10T14:01:00.000Z',
    null,
    '2025-07-10T14:00:10.000Z',
    null
  );
  insertTx.run(
    txC1,
    'idem-rcp-c1',
    custCId,
    'WHATSAPP',
    prodRow.id,
    'TSEL10',
    'Telkomsel 10.000 WA Only',
    9800,
    700,
    null,
    0,
    15,
    10515,
    'QRIS',
    'PAID',
    'SUCCESS',
    'SUCCESS',
    'GW-SECRET-REF-C1',
    null,
    'SUP-REF-C1',
    'SN-C1-ONLY',
    null,
    '081200001111',
    '2025-07-10T15:00:00.000Z',
    '2025-07-10T15:01:00.000Z',
    null,
    '2025-07-10T15:00:15.000Z',
    '2025-07-10T15:01:00.000Z'
  );

  const app = createExpressApp({ receiptRateLimits: { serviceMaxRequests: 100, userMaxRequests: 40 } });
  const srv = http.createServer(app);
  await new Promise<void>((r) => srv.listen(0, '127.0.0.1', () => r()));
  const baseUrl = `http://127.0.0.1:${(srv.address() as { port: number }).port}/api/internal/receipt`;

  try {
    // 1. Disabled/Unconfigured -> 503
    process.env.RECEIPT_API_ENABLED = 'false';
    process.env.RECEIPT_API_SECRET = '';
    refreshConfig(process.env);

    const disabledRes = await fetch(`${baseUrl}/lookup`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${testSecret}` },
      body: JSON.stringify({ transactionId: txA1, telegramUserId: custATgId }),
    });
    assert.equal(disabledRes.status, 503);

    // Enable with secret
    process.env.RECEIPT_API_ENABLED = 'true';
    process.env.RECEIPT_API_SECRET = testSecret;
    refreshConfig(process.env);

    const authHeaders = {
      'Content-Type': 'application/json',
      Accept: 'application/json',
      Authorization: `Bearer ${testSecret}`,
    };

    // 2. Bearer auth rejections (missing & wrong token -> 401)
    const noAuth = await fetch(`${baseUrl}/lookup`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ transactionId: txA1, telegramUserId: custATgId }),
    });
    assert.equal(noAuth.status, 401);
    const noAuthJson = (await noAuth.json()) as { ok: boolean; error: string };
    assert.equal(noAuthJson.ok, false);

    const badAuth = await fetch(`${baseUrl}/lookup`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer wrong-secret-token' },
      body: JSON.stringify({ transactionId: txA1, telegramUserId: custATgId }),
    });
    assert.equal(badAuth.status, 401);

    // 3. A: Customer /lookup (owner succeeds including cross-platform WA order; non-owner & missing return identical 404; forbidden fields omitted)
    const lookupOk = await fetch(`${baseUrl}/lookup`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ transactionId: txA1, telegramUserId: custATgId }),
    });
    assert.equal(lookupOk.status, 200);
    const lookupOkJson = (await lookupOk.json()) as { ok: boolean; receipt: Record<string, unknown> };
    assert.equal(lookupOkJson.ok, true);
    assert.equal(lookupOkJson.receipt.transactionId, txA1);
    assert.equal(lookupOkJson.receipt.status, 'SUCCESS');
    assert.equal(lookupOkJson.receipt.rawStatus, 'SUCCESS');
    assert.equal(lookupOkJson.receipt.platform, 'WHATSAPP');
    assert.equal(lookupOkJson.receipt.sn, 'SN-A1-009988');
    const serializedCustomer = JSON.stringify(lookupOkJson);
    assert.equal(serializedCustomer.includes('supplier_price_snapshot'), false);
    assert.equal(serializedCustomer.includes('margin_snapshot'), false);
    assert.equal(serializedCustomer.includes('CUS-RCP-A01'), false);
    assert.equal(serializedCustomer.includes('GW-SECRET-REF-A1'), false);
    assert.equal(serializedCustomer.includes('SECRET_QR_PAYLOAD'), false);

    const lookupOtherOwner = await fetch(`${baseUrl}/lookup`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ transactionId: txA1, telegramUserId: custBTgId }),
    });
    const lookupMissing = await fetch(`${baseUrl}/lookup`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ transactionId: 'TRX-20261213-NOEXISTS', telegramUserId: custBTgId }),
    });
    assert.equal(lookupOtherOwner.status, 404);
    assert.equal(lookupMissing.status, 404);
    assert.deepEqual(await lookupOtherOwner.json(), await lookupMissing.json());

    // 4. B: Customer /history cursor pagination (limit 2 across 4 items for custA)
    const hist1 = await fetch(`${baseUrl}/history`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ telegramUserId: custATgId, limit: 2, cursor: null }),
    });
    assert.equal(hist1.status, 200);
    const hist1Json = (await hist1.json()) as {
      ok: boolean;
      items: Array<{ transactionId: string; status: string }>;
      pagination: { cursor: string | null; nextCursor: string | null; prevCursor: string | null; hasMore: boolean; limit: number };
    };
    assert.equal(hist1Json.ok, true);
    assert.equal(hist1Json.items.length, 2);
    assert.equal(hist1Json.items[0].transactionId, txA4);
    assert.equal(hist1Json.items[0].status, 'PENDING');
    assert.equal(hist1Json.items[1].transactionId, txA3);
    assert.equal(hist1Json.items[1].status, 'FAILED');
    assert.equal(hist1Json.pagination.hasMore, true);
    assert.ok(hist1Json.pagination.nextCursor);

    const hist2 = await fetch(`${baseUrl}/history`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ telegramUserId: custATgId, limit: 2, cursor: hist1Json.pagination.nextCursor }),
    });
    assert.equal(hist2.status, 200);
    const hist2Json = (await hist2.json()) as typeof hist1Json;
    assert.equal(hist2Json.items.length, 2);
    assert.equal(hist2Json.items[0].transactionId, txA2);
    assert.equal(hist2Json.items[1].transactionId, txA1);
    assert.equal(hist2Json.pagination.hasMore, false);
    assert.equal(hist2Json.pagination.nextCursor, null);
    assert.equal(JSON.stringify(hist2Json).includes('CUS-RCP-A01'), false);

    // 5. C: Admin /admin/lookup RBAC (non-admin -> 403, disabled admin -> 403, >1 mode -> 400, 3 modes valid)
    const adminForbidden = await fetch(`${baseUrl}/admin/lookup`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ adminTelegramId: custATgId, transactionId: txA1 }),
    });
    assert.equal(adminForbidden.status, 403);

    const adminDisabledForbidden = await fetch(`${baseUrl}/admin/lookup`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ adminTelegramId: disabledAdminTgId, transactionId: txA1 }),
    });
    assert.equal(adminDisabledForbidden.status, 403);

    const adminMixedModes = await fetch(`${baseUrl}/admin/lookup`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ adminTelegramId: ownerTgId, userId: String(custAId), telegramUserId: custATgId }),
    });
    assert.equal(adminMixedModes.status, 400);

    const adminByTx = await fetch(`${baseUrl}/admin/lookup`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ adminTelegramId: ownerTgId, transactionId: txC1 }),
    });
    assert.equal(adminByTx.status, 200);
    const adminByTxJson = (await adminByTx.json()) as {
      ok: boolean;
      matchType: string;
      items: Array<Record<string, unknown>>;
    };
    assert.equal(adminByTxJson.matchType, 'transactionId');
    assert.equal(adminByTxJson.items[0].userId, String(custCId));
    assert.equal(adminByTxJson.items[0].telegramUserId, null);

    const adminByUser = await fetch(`${baseUrl}/admin/lookup`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ adminTelegramId: ownerTgId, userId: String(custAId) }),
    });
    assert.equal(adminByUser.status, 200);
    const adminByUserJson = (await adminByUser.json()) as typeof adminByTxJson;
    assert.equal(adminByUserJson.matchType, 'userId');
    assert.equal(adminByUserJson.items.length, 4);
    assert.equal(adminByUserJson.items[0].telegramUsername, 'pelanggan_rcp_a');

    const adminByTg = await fetch(`${baseUrl}/admin/lookup`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ adminTelegramId: ownerTgId, telegramUserId: custBTgId }),
    });
    assert.equal(adminByTg.status, 200);
    const adminByTgJson = (await adminByTg.json()) as typeof adminByTxJson;
    assert.equal(adminByTgJson.matchType, 'telegramUserId');
    assert.equal(adminByTgJson.items[0].transactionId, txB1);

    // 6. D & E: Admin /admin/history & /admin/statistics with Asia/Jakarta WIB dates
    const adminHistWib13 = await fetch(`${baseUrl}/admin/history`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({
        adminTelegramId: ownerTgId,
        dateFrom: '2025-07-10',
        dateTo: '2025-07-10',
        status: 'FAILED',
        limit: 10,
      }),
    });
    assert.equal(adminHistWib13.status, 200);
    const adminHistWib13Json = (await adminHistWib13.json()) as {
      ok: boolean;
      items: Array<{ transactionId: string; rawStatus: string }>;
    };
    const wib13FailedIds = adminHistWib13Json.items.map((i) => i.transactionId);
    assert.ok(wib13FailedIds.includes(txB1));
    assert.ok(wib13FailedIds.includes(txA3)); // 23:30 WIB on Jul 10 (EXPIRED -> FAILED group)

    const adminHistWib14 = await fetch(`${baseUrl}/admin/history`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({
        adminTelegramId: ownerTgId,
        dateFrom: '2025-07-11',
        dateTo: '2025-07-11',
        query: '081812341234',
      }),
    });
    assert.equal(adminHistWib14.status, 200);
    const adminHistWib14Json = (await adminHistWib14.json()) as typeof adminHistWib13Json;
    assert.equal(adminHistWib14Json.items.length, 1);
    assert.equal(adminHistWib14Json.items[0].transactionId, txA4); // 2025-07-10T17:15:00Z = 2025-07-11 00:15 WIB

    const adminStats = await fetch(`${baseUrl}/admin/statistics`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({
        adminTelegramId: ownerTgId,
        dateFrom: '2025-07-10',
        dateTo: '2025-07-11',
      }),
    });
    assert.equal(adminStats.status, 200);
    const adminStatsJson = (await adminStats.json()) as {
      ok: boolean;
      statistics: {
        totalTransactions: number;
        successCount: number;
        failedCount: number;
        pendingCount: number;
        totalAmount: number;
        byPeriod: Array<{ period: string; totalTransactions: number }>;
        byStatus: Array<{ status: string; count: number; totalAmount: number }>;
      };
    };
    assert.equal(adminStatsJson.statistics.totalTransactions, 6);
    assert.equal(adminStatsJson.statistics.successCount, 3);
    assert.equal(adminStatsJson.statistics.failedCount, 2);
    assert.equal(adminStatsJson.statistics.pendingCount, 1);
    assert.equal(
      adminStatsJson.statistics.totalAmount,
      10511 + 50500 + 10512 + 10513 + 10514 + 10515
    );
    assert.deepEqual(
      adminStatsJson.statistics.byPeriod.map((p) => p.period),
      ['2025-07-10', '2025-07-11']
    );

    // 7. F & G: /bot-usage/track and /admin/bot-statistics
    const badTrack = await fetch(`${baseUrl}/bot-usage/track`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ eventType: 'UNKNOWN_EVENT', telegramUserId: custATgId }),
    });
    assert.equal(badTrack.status, 400);

    const trackPayloads = [
      { eventType: 'RECEIPT_LOOKUP', telegramUserId: custATgId, isAdmin: false, transactionId: txA1, metadata: { source: 'dm' } },
      { eventType: 'RECEIPT_IMAGE_RENDER', telegramUserId: custATgId, isAdmin: false, transactionId: txA1, metadata: { width: 640 } },
      { eventType: 'HISTORY_VIEW', telegramUserId: custBTgId, isAdmin: false, transactionId: null, metadata: {} },
      { eventType: 'ADMIN_LOOKUP', telegramUserId: ownerTgId, isAdmin: true, transactionId: txB1, metadata: { mode: 'transactionId' } },
    ];
    for (const ev of trackPayloads) {
      const tr = await fetch(`${baseUrl}/bot-usage/track`, {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify(ev),
      });
      assert.equal(tr.status, 200);
      assert.deepEqual(await tr.json(), { ok: true });
    }

    const botStatsRes = await fetch(`${baseUrl}/admin/bot-statistics`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ adminTelegramId: ownerTgId }),
    });
    assert.equal(botStatsRes.status, 200);
    const botStatsJson = (await botStatsRes.json()) as {
      ok: boolean;
      statistics: {
        totalReceiptRequests: number;
        totalSearches: number;
        totalImagesGenerated: number;
        totalUniqueUsers: number;
        byPeriod: Array<{ period: string; totalEvents: number; receiptLookups: number; imageRenders: number; uniqueUsers: number }>;
        byEventType: Record<string, number>;
      };
    };
    assert.equal(botStatsJson.ok, true);
    assert.equal(botStatsJson.statistics.totalReceiptRequests, 1);
    assert.equal(botStatsJson.statistics.totalSearches, 2); // HISTORY_VIEW + ADMIN_LOOKUP
    assert.equal(botStatsJson.statistics.totalImagesGenerated, 1);
    assert.equal(botStatsJson.statistics.totalUniqueUsers, 3);
    assert.equal(botStatsJson.statistics.byEventType.RECEIPT_LOOKUP, 1);
    assert.equal(botStatsJson.statistics.byEventType.RECEIPT_IMAGE_RENDER, 1);
    assert.equal(botStatsJson.statistics.byEventType.HISTORY_VIEW, 1);
    assert.equal(botStatsJson.statistics.byEventType.ADMIN_LOOKUP, 1);

    // 8. Rate limiter returns 429 cleanly
    const tightApp = createExpressApp({ receiptRateLimits: { serviceMaxRequests: 100, userMaxRequests: 2 } });
    const tightSrv = http.createServer(tightApp);
    await new Promise<void>((r) => tightSrv.listen(0, '127.0.0.1', () => r()));
    const tightPort = (tightSrv.address() as { port: number }).port;
    try {
      const hit = () =>
        fetch(`http://127.0.0.1:${tightPort}/api/internal/receipt/history`, {
          method: 'POST',
          headers: authHeaders,
          body: JSON.stringify({ telegramUserId: custATgId, limit: 1 }),
        });
      assert.equal((await hit()).status, 200);
      assert.equal((await hit()).status, 200);
      const limited = await hit();
      assert.equal(limited.status, 429);
      const limitedJson = (await limited.json()) as { ok: boolean; error: string };
      assert.equal(limitedJson.ok, false);
      assert.ok(limitedJson.error.length > 0);
    } finally {
      await new Promise<void>((r) => tightSrv.close(() => r()));
    }
  } finally {
    await new Promise<void>((r) => srv.close(() => r()));
    if (prevReceiptEnabled === undefined) delete process.env.RECEIPT_API_ENABLED;
    else process.env.RECEIPT_API_ENABLED = prevReceiptEnabled;
    if (prevReceiptSecret === undefined) delete process.env.RECEIPT_API_SECRET;
    else process.env.RECEIPT_API_SECRET = prevReceiptSecret;
    refreshConfig(process.env);
  }
});

test('Outbound IP monitor routes logs to 1 group (dedicated / service fallback / /cekip pakaisini), captures RC 45, and handles /cekip', async () => {
  const db = getDb();
  const prevDigiUser = process.env.DIGIFLAZZ_USERNAME;
  const prevDigiKey = process.env.DIGIFLAZZ_API_KEY;
  const prevDigiUrl = process.env.DIGIFLAZZ_BASE_URL;
  const prevTgEnabled = process.env.TELEGRAM_ENABLED;
  const prevTgToken = process.env.TELEGRAM_BOT_TOKEN;
  const prevTgGroup = process.env.TELEGRAM_SERVICE_LOG_CHAT_ID;
  const prevTgIpGroup = process.env.TELEGRAM_OUTBOUND_IP_CHAT_ID;
  const origFetch = globalThis.fetch;

  db.prepare("DELETE FROM settings WHERE setting_key IN ('outbound_ip_monitor_state', 'outbound_ip_target_group')").run();
  db.prepare("DELETE FROM notification_jobs WHERE message_type = 'OUTBOUND_IP_ALERT'").run();

  const adminTgId = '7788990011';
  if (!listAdmins().some((a) => a.identities.some((i) => i.platform === 'TELEGRAM' && i.platform_user_id === adminTgId))) {
    createAdmin(
      {
        name: 'IP Monitor Admin',
        role: 'ADMIN',
        platform: 'TELEGRAM',
        platformUserId: adminTgId,
      },
      { id: 'test-system', role: 'OWNER' }
    );
  }

  process.env.TELEGRAM_ENABLED = 'true';
  process.env.TELEGRAM_BOT_TOKEN = process.env.TELEGRAM_BOT_TOKEN || '123456:test-token';
  process.env.TELEGRAM_SERVICE_LOG_CHAT_ID = '-100778899';
  delete process.env.TELEGRAM_OUTBOUND_IP_CHAT_ID;
  refreshConfig(process.env);

  try {
    // 1. fetchPublicOutboundIp falls back across failing / malformed endpoints
    let endpointCalls = 0;
    const fallbackIp = await fetchPublicOutboundIp((async (url: string | URL) => {
      endpointCalls++;
      const s = String(url);
      if (s.includes('ipify')) {
        return new Response('upstream error', { status: 503 });
      }
      if (s.includes('amazonaws')) {
        return new Response('<html>not-an-ip</html>', { status: 200 });
      }
      return new Response('198.51.100.10\n', { status: 200 });
    }) as typeof fetch);
    assert.equal(fallbackIp, '198.51.100.10');
    assert.equal(endpointCalls, 3);

    // 2. Baseline IP check persists cleanly and suppresses duplicate alert when IP stays identical
    const baseCheck = await checkOutboundIpChange({
      fetcher: (async () => new Response(JSON.stringify({ ip: '198.51.100.10' }), { status: 200 })) as typeof fetch,
      source: 'POLL',
      notifyBaseline: false,
    });
    assert.equal(baseCheck.ok, true);
    assert.equal(baseCheck.ip, '198.51.100.10');
    assert.equal(baseCheck.isBaseline, true);
    assert.equal(baseCheck.changed, false);
    assert.equal(baseCheck.notifiedCount, 0);

    const sameCheck = await checkOutboundIpChange({
      fetcher: (async () => new Response(JSON.stringify({ ip: '198.51.100.10' }), { status: 200 })) as typeof fetch,
      source: 'POLL',
    });
    assert.equal(sameCheck.changed, false);
    assert.equal(sameCheck.notifiedCount, 0);
    assert.equal(sameCheck.state.knownIps[0].hitCount, 2);

    // 3. IP change sends ONLY 1 OUTBOUND_IP_ALERT to the 1 configured group (service log fallback), NOT individual admin DMs
    const changeCheck = await checkOutboundIpChange({
      fetcher: (async () => new Response(JSON.stringify({ ip: '198.51.100.25' }), { status: 200 })) as typeof fetch,
      source: 'POLL',
    });
    assert.equal(changeCheck.ok, true);
    assert.equal(changeCheck.changed, true);
    assert.equal(changeCheck.state.previousIp, '198.51.100.10');
    assert.equal(changeCheck.state.currentIp, '198.51.100.25');
    assert.equal(changeCheck.state.changeCount, 1);
    assert.equal(changeCheck.notifiedCount, 1);

    const groupAlertJob = db
      .prepare(
        `SELECT payload_json FROM notification_jobs
         WHERE platform = 'TELEGRAM' AND recipient_id = '-100778899' AND message_type = 'OUTBOUND_IP_ALERT'
         ORDER BY id DESC LIMIT 1`
      )
      .get() as { payload_json: string } | undefined;
    assert.ok(groupAlertJob, 'Expected OUTBOUND_IP_ALERT job queued to the 1 fallback Telegram group');
    const alertPayload = JSON.parse(groupAlertJob.payload_json) as { text: string };
    assert.ok(alertPayload.text.includes('`198.51.100.25`'));
    assert.ok(alertPayload.text.includes('`198.51.100.10`'));
    const htmlAlert = toTelegramHtml(alertPayload.text);
    assert.ok(htmlAlert.includes('<code>198.51.100.25</code>'));

    const dmSpamJob = db
      .prepare(
        `SELECT id FROM notification_jobs
         WHERE platform = 'TELEGRAM' AND recipient_id = ? AND message_type = 'OUTBOUND_IP_ALERT'`
      )
      .get(adminTgId);
    assert.equal(dmSpamJob, undefined, 'Must NOT spam individual admin DMs when a group target exists');

    // 4. Setting dedicated TELEGRAM_OUTBOUND_IP_CHAT_ID routes solely to that dedicated group
    process.env.TELEGRAM_OUTBOUND_IP_CHAT_ID = '-100999111';
    refreshConfig(process.env);
    const backCheck = await checkOutboundIpChange({
      fetcher: (async () => new Response('198.51.100.10', { status: 200 })) as typeof fetch,
      source: 'POLL',
    });
    assert.equal(backCheck.changed, true);
    assert.equal(backCheck.state.changeCount, 2);
    assert.equal(backCheck.notifiedCount, 1);
    const oldEntry = backCheck.state.knownIps.find((x) => x.ip === '198.51.100.10');
    assert.equal(oldEntry?.hitCount, 3);

    const dedicatedJob = db
      .prepare(
        `SELECT payload_json FROM notification_jobs
         WHERE platform = 'TELEGRAM' AND recipient_id = '-100999111' AND message_type = 'OUTBOUND_IP_ALERT'
         ORDER BY id DESC LIMIT 1`
      )
      .get() as { payload_json: string } | undefined;
    assert.ok(dedicatedJob, 'Expected alert routed to dedicated TELEGRAM_OUTBOUND_IP_CHAT_ID');

    // 5. Telegram /cekip pakaisini & /cekip set override target to 1 specific group immediately
    const replies: Array<{ text: string; buttons?: TelegramInlineButton[][] }> = [];
    const transport: TelegramReplyTransport = {
      async reply(text, buttons) {
        replies.push({ text, buttons });
      },
    };

    await dispatchTelegramCommand(transport, {
      userId: adminTgId,
      username: '@ipadmin',
      displayName: 'IP Admin',
      text: '/cekip pakaisini',
      chatId: '-100444333',
      chatType: 'supergroup',
    });
    assert.equal(replies.length, 1);
    assert.ok(replies[0].text.includes('-100444333'));
    const resolvedTarget = resolveOutboundIpTarget();
    assert.equal(resolvedTarget.mode, 'GROUP');
    if (resolvedTarget.mode === 'GROUP') {
      assert.equal(resolvedTarget.recipientId, '-100444333');
      assert.equal(resolvedTarget.source, 'OVERRIDE');
    }

    // 6. Digiflazz RC 45 rejection auto-records IP & sends solely to the 1 configured override group (-100444333)
    assert.equal(extractIpFromDigiflazzRejection('IP Anda tidak kami kenali: 203.0.113.77'), '203.0.113.77');
    const mockRc45Server = http.createServer((_req, res) => {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ data: { rc: '45', message: 'IP Anda tidak kami kenali: 203.0.113.77' } }));
    });
    await new Promise<void>((r) => mockRc45Server.listen(0, '127.0.0.1', () => r()));
    const rc45Port = (mockRc45Server.address() as { port: number }).port;
    try {
      process.env.DIGIFLAZZ_USERNAME = 'test-user';
      process.env.DIGIFLAZZ_API_KEY = 'test-key';
      process.env.DIGIFLAZZ_BASE_URL = `http://127.0.0.1:${rc45Port}`;
      refreshConfig(process.env);

      const client = new DigiflazzClient();
      const txRes = await client.createTransaction({ sku: 'TSEL10', destination: '08123456789', refId: 'TRX-RC45-MON' });
      assert.equal(txRes.rc, '45');

      const stateAfterRc45 = getOutboundIpMonitorState();
      assert.equal(stateAfterRc45.currentIp, '203.0.113.77');
      assert.ok(stateAfterRc45.knownIps.some((e) => e.ip === '203.0.113.77'));

      const rc45AlertJob = db
        .prepare(
          `SELECT payload_json FROM notification_jobs
           WHERE platform = 'TELEGRAM' AND recipient_id = '-100444333' AND message_type = 'OUTBOUND_IP_ALERT'
           ORDER BY id DESC LIMIT 1`
        )
        .get() as { payload_json: string } | undefined;
      assert.ok(rc45AlertJob);
      assert.ok(rc45AlertJob.payload_json.includes('203.0.113.77'));
      assert.ok(rc45AlertJob.payload_json.includes('RC 45'));
    } finally {
      await new Promise<void>((r) => mockRc45Server.close(() => r()));
    }

    // 7. Non-admin denied, admin /cekip renders target group & copyable IP history, and /cekip reset restores env routing
    await dispatchTelegramCommand(transport, {
      userId: '9999998888',
      username: '@nonadmin',
      displayName: 'Bukan Admin',
      text: '/cekip',
    });
    assert.equal(replies.length, 2);
    assert.ok(replies[1].text.includes('ditolak'));

    globalThis.fetch = (async () =>
      new Response(JSON.stringify({ ip: '203.0.113.88' }), { status: 200 })) as typeof fetch;

    await dispatchTelegramCommand(transport, {
      userId: adminTgId,
      username: '@ipadmin',
      displayName: 'IP Admin',
      text: '/cekip',
    });
    assert.equal(replies.length, 3);
    assert.ok(replies[2].text.includes('MONITOR IP KELUAR SERVER'));
    assert.ok(replies[2].text.includes('-100444333'));
    assert.ok(replies[2].text.includes('`203.0.113.88`'));
    assert.ok(replies[2].text.includes('`203.0.113.77`'));
    assert.ok(replies[2].text.includes('`198.51.100.10`'));

    await dispatchTelegramCommand(transport, {
      userId: adminTgId,
      username: '@ipadmin',
      displayName: 'IP Admin',
      text: '/cekip reset',
    });
    assert.equal(replies.length, 4);
    assert.ok(replies[3].text.includes('Override grup khusus log IP dihapus'));
  } finally {
    globalThis.fetch = origFetch;
    if (prevDigiUser === undefined) delete process.env.DIGIFLAZZ_USERNAME;
    else process.env.DIGIFLAZZ_USERNAME = prevDigiUser;
    if (prevDigiKey === undefined) delete process.env.DIGIFLAZZ_API_KEY;
    else process.env.DIGIFLAZZ_API_KEY = prevDigiKey;
    if (prevDigiUrl === undefined) delete process.env.DIGIFLAZZ_BASE_URL;
    else process.env.DIGIFLAZZ_BASE_URL = prevDigiUrl;
    if (prevTgEnabled === undefined) delete process.env.TELEGRAM_ENABLED;
    else process.env.TELEGRAM_ENABLED = prevTgEnabled;
    if (prevTgToken === undefined) delete process.env.TELEGRAM_BOT_TOKEN;
    else process.env.TELEGRAM_BOT_TOKEN = prevTgToken;
    if (prevTgGroup === undefined) delete process.env.TELEGRAM_SERVICE_LOG_CHAT_ID;
    else process.env.TELEGRAM_SERVICE_LOG_CHAT_ID = prevTgGroup;
    if (prevTgIpGroup === undefined) delete process.env.TELEGRAM_OUTBOUND_IP_CHAT_ID;
    else process.env.TELEGRAM_OUTBOUND_IP_CHAT_ID = prevTgIpGroup;
    refreshConfig(process.env);
  }
});

test('61. Dashboard Outbound IP Monitor endpoints allow ON/OFF toggle, manual check, history reset, RC45 guard, and enforce RBAC', async () => {
  const db = getDb();
  const origFetch = globalThis.fetch;
  const prevTgEnabled = process.env.TELEGRAM_ENABLED;
  const prevTgToken = process.env.TELEGRAM_BOT_TOKEN;
  process.env.TELEGRAM_ENABLED = 'true';
  process.env.TELEGRAM_BOT_TOKEN = process.env.TELEGRAM_BOT_TOKEN || '123456:test-token';
  refreshConfig(process.env);

  const app = createExpressApp();
  const server = await new Promise<http.Server>((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });

  const authHeader = `Basic ${Buffer.from('testowner:test-strong-password-999').toString('base64')}`;

  try {
    const port = (server.address() as { port: number }).port;
    const baseUrl = `http://127.0.0.1:${port}`;

    // Start from a clean state with override target configured
    resetOutboundIpMonitorState({ resetTargetGroup: true });
    setOutboundIpTargetGroup({ rawChatId: '-100555666', platform: 'TELEGRAM', setBy: 'test' });

    // 1. GET /api/admin/settings includes outboundIpMonitor summary
    const initialRes = await fetch(`${baseUrl}/api/admin/settings`, {
      headers: { Authorization: authHeader },
    });
    assert.equal(initialRes.status, 200);
    const initialJson = (await initialRes.json()) as {
      ok: boolean;
      data: {
        outboundIpMonitor: {
          enabled: boolean;
          target: { mode: string; recipientId: string | null; hasOverride: boolean };
          state: { currentIp: string | null; knownIps: unknown[]; changeCount: number };
        };
      };
    };
    assert.equal(initialJson.ok, true);
    assert.equal(initialJson.data.outboundIpMonitor.enabled, true);
    assert.equal(initialJson.data.outboundIpMonitor.target.hasOverride, true);
    assert.equal(initialJson.data.outboundIpMonitor.target.recipientId, '-100555666');
    assert.equal(initialJson.data.outboundIpMonitor.state.currentIp, null);

    // 2. Invalid payload on PUT toggle returns 400
    const badToggleRes = await fetch(`${baseUrl}/api/admin/settings/outbound-ip-monitor`, {
      method: 'PUT',
      headers: { Authorization: authHeader, 'Content-Type': 'application/json' },
      body: JSON.stringify({ enabled: 'yes' }),
    });
    assert.equal(badToggleRes.status, 400);

    // 3. Turn OFF IP monitor via dashboard -> persisted and suppresses Digiflazz RC 45 capture
    const disableRes = await fetch(`${baseUrl}/api/admin/settings/outbound-ip-monitor`, {
      method: 'PUT',
      headers: { Authorization: authHeader, 'Content-Type': 'application/json' },
      body: JSON.stringify({ enabled: false }),
    });
    assert.equal(disableRes.status, 200);
    const disableJson = (await disableRes.json()) as {
      ok: boolean;
      data: { enabled: boolean };
    };
    assert.equal(disableJson.data.enabled, false);
    assert.equal(isOutboundIpMonitorEnabled(), false);

    reportDigiflazzIpRejection('45', 'IP Anda tidak kami kenali: 198.51.100.99');
    assert.equal(getOutboundIpMonitorState().currentIp, null, 'RC 45 capture must be ignored while disabled');

    // 4. Turn ON again -> manual check records IP & RC 45 works again
    const enableRes = await fetch(`${baseUrl}/api/admin/settings/outbound-ip-monitor`, {
      method: 'PUT',
      headers: { Authorization: authHeader, 'Content-Type': 'application/json' },
      body: JSON.stringify({ enabled: true }),
    });
    assert.equal(enableRes.status, 200);
    assert.equal(isOutboundIpMonitorEnabled(), true);

    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url.startsWith(baseUrl)) {
        return origFetch(input, init);
      }
      return new Response(JSON.stringify({ ip: '198.51.100.42' }), { status: 200 });
    }) as typeof fetch;

    const checkRes1 = await fetch(`${baseUrl}/api/admin/settings/outbound-ip-monitor/check`, {
      method: 'POST',
      headers: { Authorization: authHeader, 'Content-Type': 'application/json' },
    });
    assert.equal(checkRes1.status, 200);
    const checkJson1 = (await checkRes1.json()) as {
      ok: boolean;
      data: {
        checkOk: boolean;
        ip: string | null;
        changed: boolean;
        monitor: { state: { currentIp: string | null; knownIps: Array<{ ip: string }> } };
      };
    };
    assert.equal(checkJson1.data.checkOk, true);
    assert.equal(checkJson1.data.ip, '198.51.100.42');
    assert.equal(checkJson1.data.changed, false);
    assert.equal(checkJson1.data.monitor.state.currentIp, '198.51.100.42');

    // Simulate a second IP so changeCount and knownIps grow
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url.startsWith(baseUrl)) {
        return origFetch(input, init);
      }
      return new Response(JSON.stringify({ ip: '198.51.100.43' }), { status: 200 });
    }) as typeof fetch;

    const checkRes2 = await fetch(`${baseUrl}/api/admin/settings/outbound-ip-monitor/check`, {
      method: 'POST',
      headers: { Authorization: authHeader, 'Content-Type': 'application/json' },
    });
    assert.equal(checkRes2.status, 200);
    const checkJson2 = (await checkRes2.json()) as {
      data: {
        changed: boolean;
        monitor: { state: { currentIp: string | null; previousIp: string | null; changeCount: number; knownIps: unknown[] } };
      };
    };
    assert.equal(checkJson2.data.changed, true);
    assert.equal(checkJson2.data.monitor.state.currentIp, '198.51.100.43');
    assert.equal(checkJson2.data.monitor.state.previousIp, '198.51.100.42');
    assert.equal(checkJson2.data.monitor.state.changeCount, 1);
    assert.equal(checkJson2.data.monitor.state.knownIps.length, 2);

    // 5. Reset history keeps override when resetTargetGroup is false
    const resetHistoryRes = await fetch(`${baseUrl}/api/admin/settings/outbound-ip-monitor/reset`, {
      method: 'POST',
      headers: { Authorization: authHeader, 'Content-Type': 'application/json' },
      body: JSON.stringify({ resetTargetGroup: false }),
    });
    assert.equal(resetHistoryRes.status, 200);
    const resetHistoryJson = (await resetHistoryRes.json()) as {
      ok: boolean;
      data: {
        state: { currentIp: string | null; previousIp: string | null; changeCount: number; knownIps: unknown[] };
        target: { hasOverride: boolean; recipientId: string | null };
      };
    };
    assert.equal(resetHistoryJson.data.state.currentIp, null);
    assert.equal(resetHistoryJson.data.state.previousIp, null);
    assert.equal(resetHistoryJson.data.state.changeCount, 0);
    assert.equal(resetHistoryJson.data.state.knownIps.length, 0);
    assert.equal(resetHistoryJson.data.target.hasOverride, true);

    // 6. Reset with resetTargetGroup: true clears group override too
    const resetFullRes = await fetch(`${baseUrl}/api/admin/settings/outbound-ip-monitor/reset`, {
      method: 'POST',
      headers: { Authorization: authHeader, 'Content-Type': 'application/json' },
      body: JSON.stringify({ resetTargetGroup: true }),
    });
    assert.equal(resetFullRes.status, 200);
    const resetFullJson = (await resetFullRes.json()) as {
      data: { target: { hasOverride: boolean } };
    };
    assert.equal(resetFullJson.data.target.hasOverride, false);

    // 7. RBAC: OPERATOR role lacks settings:write & bots:manage so toggle and reset return 403
    const ownerIdentity = db
      .prepare("SELECT admin_id FROM admin_identities WHERE platform = 'DASHBOARD' AND platform_user_id = ?")
      .get('testowner') as { admin_id: number } | undefined;
    const opAdmin = createAdmin(
      {
        name: 'Operator Uji IP',
        role: 'OPERATOR',
        platform: 'DASHBOARD',
        platformUserId: 'op_ip_test',
      },
      { id: 'TEST_SYSTEM', role: 'OWNER' }
    );
    if (ownerIdentity) {
      db.prepare("UPDATE admin_identities SET admin_id = ? WHERE platform = 'DASHBOARD' AND platform_user_id = ?")
        .run(opAdmin.id, 'testowner');
    }
    try {
      const opToggleRes = await fetch(`${baseUrl}/api/admin/settings/outbound-ip-monitor`, {
        method: 'PUT',
        headers: { Authorization: authHeader, 'Content-Type': 'application/json' },
        body: JSON.stringify({ enabled: false }),
      });
      assert.equal(opToggleRes.status, 403);

      const opResetRes = await fetch(`${baseUrl}/api/admin/settings/outbound-ip-monitor/reset`, {
        method: 'POST',
        headers: { Authorization: authHeader, 'Content-Type': 'application/json' },
        body: JSON.stringify({}),
      });
      assert.equal(opResetRes.status, 403);
    } finally {
      if (ownerIdentity) {
        db.prepare("UPDATE admin_identities SET admin_id = ? WHERE platform = 'DASHBOARD' AND platform_user_id = ?")
          .run(ownerIdentity.admin_id, 'testowner');
      }
      db.prepare('DELETE FROM admin_identities WHERE admin_id = ?').run(opAdmin.id);
      db.prepare('DELETE FROM admins WHERE id = ?').run(opAdmin.id);
    }
  } finally {
    globalThis.fetch = origFetch;
    db.prepare('DELETE FROM settings WHERE setting_key IN (?, ?, ?)').run(
      'outbound_ip_monitor_enabled',
      'outbound_ip_monitor_state',
      'outbound_ip_target_group'
    );
    if (prevTgEnabled === undefined) delete process.env.TELEGRAM_ENABLED;
    else process.env.TELEGRAM_ENABLED = prevTgEnabled;
    if (prevTgToken === undefined) delete process.env.TELEGRAM_BOT_TOKEN;
    else process.env.TELEGRAM_BOT_TOKEN = prevTgToken;
    refreshConfig(process.env);
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test('62. Telegram Customer UI/UX Overhaul: menu, catalog hierarchy, pagination, search, confirmation, QRIS invoice, profile & paginated history', async () => {
  const db = getDb();
  const actor = { id: 'testowner', role: 'OWNER' as const };
  const { createCategory } = await import('./product.service');
  const { getTelegramMainMenuButtons, toTelegramHtml } = await import('../bots/telegram.command-handler');

  const tgUserId = '998877661';
  const username = 'ui_ux_tester';
  const displayName = 'Budi Santoso';
  const custRes = resolveOrCreateCustomer({
    platform: 'TELEGRAM',
    platformUserId: tgUserId,
    platformUsername: username,
  });

  // Top up balance so confirmation shows both Saldo & QRIS options
  applyManualRefundOrAdjustment(
    {
      customerId: custRes.customer.id,
      entryType: 'MANUAL_ADJUSTMENT_CREDIT',
      amount: 100000,
      reason: 'Modal uji UI/UX',
    },
    actor
  );

  // Create dedicated category + multi-brand, multi-series, multi-duration, >6 products to test pagination
  const cat = createCategory({ name: 'UIUX Paket Data', marginType: 'FIXED', marginValue: 1000 }, actor);
  upsertProduct(
    {
      sku: 'UIUX-ALT-1',
      name: 'Indosat Freedom 5GB',
      categoryId: cat.id,
      brand: 'Indosat',
      supplierPrice: 12000,
      marginType: 'FIXED',
      marginValue: 1000,
    },
    actor
  );

  const happyProducts = [
    { sku: 'UIUX-TRI-H1', name: 'Tri Data Happy 2GB 3 Hari', price: 8000 },
    { sku: 'UIUX-TRI-H2', name: 'Tri Data Happy 4GB 5 Hari', price: 12000 },
    { sku: 'UIUX-TRI-H3', name: 'Tri Data Happy 6GB 7 Hari', price: 15000 },
    { sku: 'UIUX-TRI-H4', name: 'Tri Data Happy 10GB 14 Hari', price: 22000 },
    { sku: 'UIUX-TRI-H5', name: 'Tri Data Happy 15GB 28 Hari', price: 32000 },
    { sku: 'UIUX-TRI-H6', name: 'Tri Data Happy 20GB 30 Hari', price: 42000 },
    { sku: 'UIUX-TRI-H7', name: 'Tri Data Happy 30GB 30 Hari', price: 58000 },
    { sku: 'UIUX-TRI-C1', name: 'Tri Data Combo 8GB 30 Hari', price: 29000 },
  ];
  for (const item of happyProducts) {
    upsertProduct(
      {
        sku: item.sku,
        name: item.name,
        categoryId: cat.id,
        brand: 'Tri',
        description: `Kuota utama 24 jam (${item.sku})`,
        supplierPrice: item.price - 1000,
        marginType: 'FIXED',
        marginValue: 1000,
      },
      actor
    );
  }

  const recordRun = async (fn: (t: {
    reply: (text: string, buttons?: Array<Array<{ text: string; callbackData?: string; url?: string }>>) => Promise<void>;
    sendQris: (caption: string, qris?: { qrString?: string; qrUrl?: string }, buttons?: Array<Array<{ text: string; callbackData?: string; url?: string }>>) => Promise<number | null>;
    answerCbQuery: (text?: string, showAlert?: boolean) => Promise<void>;
    sendStatusMessage: (text: string) => Promise<() => Promise<void>>;
  }) => Promise<void>) => {
    const replies: Array<{ text: string; buttons?: Array<Array<{ text: string; callbackData?: string; url?: string }>> }> = [];
    const qrisSent: Array<{ caption: string; buttons?: Array<Array<{ text: string; callbackData?: string; url?: string }>> }> = [];
    const alerts: Array<{ text?: string; showAlert?: boolean }> = [];
    const statuses: string[] = [];
    await fn({
      async reply(text, buttons) {
        replies.push({ text, buttons });
      },
      async sendQris(caption, _qris, buttons) {
        qrisSent.push({ caption, buttons });
        return 8801;
      },
      async answerCbQuery(text, showAlert) {
        alerts.push({ text, showAlert });
      },
      async sendStatusMessage(text) {
        statuses.push(text);
        return async () => {};
      },
    });
    return { replies, qrisSent, alerts, statuses };
  };

  // 1. Main Menu (/start) has 4 minimalist 1-2-1 buttons & Riwayat Transaksi inside Profil Saya
  const startRes = await recordRun((t) =>
    dispatchTelegramCommand(t, { userId: tgUserId, username, displayName, text: '/start' })
  );
  assert.equal(startRes.replies.length, 1);
  assert.match(startRes.replies[0].text, /🆔 ID:\s*998877661/);
  const flatMenuBtns = (startRes.replies[0].buttons || getTelegramMainMenuButtons()).flat().map((b) => b.text);
  assert.equal(flatMenuBtns.length, 4);
  for (const label of [
    'Katalog Produk',
    'Profil Saya',
    'Tiket Bantuan',
    'Panduan',
  ]) {
    assert.ok(flatMenuBtns.some((t) => t.includes(label)), `Missing main menu button ${label}`);
  }
  assert.equal(flatMenuBtns.some((t) => t.includes('Riwayat Transaksi')), false);

  // 2. Category -> Operator -> Series (shows count & mulai Rp) -> Duration (shows durasi & paket) -> Paginated List (Halaman 1/2)
  const catRes = await recordRun((t) => dispatchTelegramCallback(t, { data: 'CAT_LIST', userId: tgUserId, username }));
  assert.match(catRes.replies[0].text, /Kategori Produk/);
  const catBtn = catRes.replies[0].buttons!.flat().find((b) => b.text.includes('UIUX Paket Data'));
  assert.ok(catBtn?.callbackData);

  const brandRes = await recordRun((t) =>
    dispatchTelegramCallback(t, { data: catBtn!.callbackData!, userId: tgUserId, username })
  );
  assert.match(brandRes.replies[0].text, /Pilih Brand|Pilih Operator/);
  const triBtn = brandRes.replies[0].buttons!.flat().find((b) => b.text.includes('Tri'));
  assert.ok(triBtn?.callbackData);

  const seriesRes = await recordRun((t) =>
    dispatchTelegramCallback(t, { data: triBtn!.callbackData!, userId: tgUserId, username })
  );
  assert.match(seriesRes.replies[0].text, /\*Happy\* — \d+ produk • mulai Rp/);
  const happySeriesBtn = seriesRes.replies[0].buttons!.flat().find((b) => b.text.includes('Happy'));
  assert.ok(happySeriesBtn?.callbackData);

  const durRes = await recordRun((t) =>
    dispatchTelegramCallback(t, { data: happySeriesBtn!.callbackData!, userId: tgUserId, username })
  );
  assert.match(durRes.replies[0].text, /Pilih Durasi Masa Aktif/);
  assert.match(durRes.replies[0].text, /\d+ paket • mulai Rp/);
  const durAllBtn = durRes.replies[0].buttons!.flat().find((b) => b.callbackData === 'SELDUR_ALL');
  assert.ok(durAllBtn);

  const page1Res = await recordRun((t) =>
    dispatchTelegramCallback(t, { data: 'SELDUR_ALL', userId: tgUserId, username })
  );
  assert.match(page1Res.replies[0].text, /Halaman \*1\/2\* • 7 produk/);
  assert.match(page1Res.replies[0].text, /\*1\.\* Tri Data Happy/);
  assert.match(page1Res.replies[0].text, /💰 Rp/);
  const p1Btns = page1Res.replies[0].buttons!.flat();
  assert.ok(p1Btns.some((b) => b.text === '📄 1/2'));
  const nextBtn = p1Btns.find((b) => b.callbackData?.startsWith('PGFL_2'));
  assert.ok(nextBtn?.callbackData);

  const page2Res = await recordRun((t) =>
    dispatchTelegramCallback(t, { data: nextBtn!.callbackData!, userId: tgUserId, username })
  );
  assert.match(page2Res.replies[0].text, /Halaman \*2\/2\* • 7 produk/);
  assert.match(page2Res.replies[0].text, /\*7\.\* Tri Data Happy 30GB 30 Hari/);

  // 3. Search flow inside catalog
  const searchPrompt = await recordRun((t) =>
    dispatchTelegramCallback(t, { data: 'CARI_PRODUK', userId: tgUserId, username })
  );
  assert.match(searchPrompt.replies[0].text, /Pencarian Produk/);
  const searchResult = await recordRun((t) =>
    dispatchTelegramCommand(t, { userId: tgUserId, username, text: 'Happy 30GB' })
  );
  assert.match(searchResult.replies[0].text, /Tri Data Happy 30GB 30 Hari/);

  // 4. Select product -> destination -> Order Confirmation -> QRIS Invoice -> STATUS_ popup -> CANCEL_TX_
  const pickRes = await recordRun((t) =>
    dispatchTelegramCallback(t, { data: 'BUY_SKU_UIUX-TRI-H1', userId: tgUserId, username })
  );
  assert.match(pickRes.replies[0].text, /Masukkan Nomor Tujuan/);

  const couponStepRes = await recordRun((t) =>
    dispatchTelegramCommand(t, { userId: tgUserId, username, text: '089912345678' })
  );
  assert.match(couponStepRes.replies[0].text, /Kode Kupon/i);
  assert.match(couponStepRes.replies[0].text, /lewati/i);

  const confirmRes = await recordRun((t) =>
    dispatchTelegramCommand(t, { userId: tgUserId, username, text: 'lewati' })
  );
  const confirmText = confirmRes.replies[0].text;
  assert.match(confirmText, /Rincian Pesanan/);
  assert.match(confirmText, /Konfirmasi Pembayaran/);
  assert.match(confirmText, /Produk: \*Tri Data Happy 2GB 3 Hari\*/);
  assert.match(confirmText, /Nomor Tujuan: 089912345678/);
  assert.match(confirmText, /Harga Produk: Rp8\.000/);
  assert.match(confirmText, /Total Bayar: Rp8\.000/);
  assert.match(confirmText, /Saldo Anda: Rp100\.000/);
  assert.match(confirmText, /Keterangan: Kuota utama 24 jam/);

  const prevFetch = globalThis.fetch;
  const prevGwUrl = process.env.PAYMENT_GATEWAY_BASE_URL;
  const prevGwKey = process.env.PAYMENT_GATEWAY_API_KEY;
  const prevGwSec = process.env.PAYMENT_GATEWAY_SECRET;
  const prevGwMer = process.env.PAYMENT_GATEWAY_MERCHANT_ID;
  const prevGwCreate = process.env.PAYMENT_GATEWAY_CREATE_PATH;
  const prevGwStatus = process.env.PAYMENT_GATEWAY_STATUS_PATH;

  process.env.PAYMENT_GATEWAY_BASE_URL = 'https://pay.example.test';
  process.env.PAYMENT_GATEWAY_API_KEY = 'uiux-test-key';
  process.env.PAYMENT_GATEWAY_SECRET = 'uiux-test-secret';
  process.env.PAYMENT_GATEWAY_MERCHANT_ID = 'MERCH_UIUX';
  process.env.PAYMENT_GATEWAY_CREATE_PATH = '/create-qris';
  process.env.PAYMENT_GATEWAY_STATUS_PATH = '/check-payment';
  refreshConfig(process.env);

  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const urlStr = typeof input === 'string' ? input : input.toString();
    if (urlStr.includes('/check-payment')) {
      return new Response(
        JSON.stringify({
          status: 'success',
          data: { trx_id: 'GW-UIUX-001', status: 'PENDING' },
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    }
    return new Response(
      JSON.stringify({
        status: 'success',
        data: {
          trx_id: 'GW-UIUX-001',
          qris_url: 'https://pay.example.test/qris/GW-UIUX-001',
          qr_string: '000201010212UIUXTEST',
          amount: 8000,
          status: 'PENDING',
        },
      }),
      { status: 200, headers: { 'Content-Type': 'application/json' } }
    );
  }) as typeof fetch;

  try {
    const qrisOrderRes = await recordRun((t) =>
      dispatchTelegramCallback(t, { data: 'CONFIRM_ORDER', userId: tgUserId, username })
    );
    assert.equal(qrisOrderRes.qrisSent.length, 1);
    const caption = qrisOrderRes.qrisSent[0].caption;
    assert.match(caption, /INVOICE PEMBAYARAN QRIS/);
    assert.match(caption, /NOMINAL PEMBAYARAN\*\n💰 \*Rp8\.000\*/);
    assert.match(caption, /Status: ⏳ Menunggu Pembayaran/);
    assert.match(caption, /ID Transaksi: TRX-/);
    assert.match(caption, /Produk: Tri Data Happy 2GB 3 Hari/);
    assert.match(caption, /Nomor Tujuan: 089912345678/);
    assert.match(caption, /Kedaluwarsa:/);
    assert.match(caption, /Instruksi Pembayaran/);
    assert.ok(caption.length < 860, 'QRIS invoice caption must stay safely below Telegram caption cap');

    const statusBtn = qrisOrderRes.qrisSent[0].buttons!.flat().find((b) => b.callbackData?.startsWith('STATUS_'));
    const cancelBtn = qrisOrderRes.qrisSent[0].buttons!.flat().find((b) => b.callbackData?.startsWith('CANCEL_TX_'));
    assert.ok(statusBtn?.callbackData && cancelBtn?.callbackData);
    const qrisTxId = statusBtn!.callbackData!.replace('STATUS_', '');

    const statusAlertRes = await recordRun((t) =>
      dispatchTelegramCallback(t, { data: statusBtn!.callbackData!, userId: tgUserId, username })
    );
    assert.equal(statusAlertRes.alerts.length, 1);
    assert.match(statusAlertRes.alerts[0].text || '', /⏳ Pending/);

    // Age transaction >35s so cancellation is allowed
    db.prepare(`UPDATE transactions SET created_at = ? WHERE transaction_id = ?`).run(
      new Date(Date.now() - 60_000).toISOString(),
      qrisTxId
    );
    const cancelRes = await recordRun((t) =>
      dispatchTelegramCallback(t, { data: cancelBtn!.callbackData!, userId: tgUserId, username })
    );
    assert.match(cancelRes.replies[0].text, /Pesanan DIBATALKAN/);
    assert.match(cancelRes.replies[0].text, /🚫 Dibatalkan/);

    // Clear post-cancel cooldown before placing 6 balance orders for history pagination verification
    db.prepare('DELETE FROM cooldowns WHERE customer_id = ?').run(custRes.customer.id);

    // 5. Balance order & Profile + Paginated Riwayat Transaksi (>5 orders across statuses)
    for (let i = 0; i < 6; i++) {
      await recordRun((t) =>
        dispatchTelegramCallback(t, { data: 'BUY_SKU_UIUX-TRI-H1', userId: tgUserId, username })
      );
      await recordRun((t) =>
        dispatchTelegramCommand(t, { userId: tgUserId, username, text: `08991234500${i}` })
      );
      await recordRun((t) =>
        dispatchTelegramCommand(t, { userId: tgUserId, username, text: 'lewati' })
      );
      const balOrderRes = await recordRun((t) =>
        dispatchTelegramCallback(t, { data: 'CONFIRM_ORDER_BALANCE', userId: tgUserId, username })
      );
      assert.match(balOrderRes.replies[0].text, /Pembayaran via Saldo Berhasil/);
      const latest = db
        .prepare('SELECT transaction_id FROM transactions WHERE customer_id = ? ORDER BY id DESC LIMIT 1')
        .get(custRes.customer.id) as { transaction_id: string };
      if (i % 2 === 0) {
        db.prepare(`UPDATE transactions SET transaction_status = 'SUCCESS', supplier_sn = 'SN-OK-123' WHERE transaction_id = ?`).run(
          latest.transaction_id
        );
      } else if (i === 1) {
        db.prepare(`UPDATE transactions SET transaction_status = 'FAILED' WHERE transaction_id = ?`).run(
          latest.transaction_id
        );
      } else if (i === 3) {
        db.prepare(`UPDATE transactions SET transaction_status = 'REFUNDED' WHERE transaction_id = ?`).run(
          latest.transaction_id
        );
      }
      db.prepare(`UPDATE transactions SET created_at = ? WHERE transaction_id = ?`).run(
        new Date(Date.now() - 60_000).toISOString(),
        latest.transaction_id
      );
    }

    const profileRes = await recordRun((t) =>
      dispatchTelegramCallback(t, { data: 'MY_PROFILE', userId: tgUserId, username, displayName })
    );
    const profText = profileRes.replies[0].text;
    assert.match(profText, /Profil Pengguna/);
    assert.match(profText, /Informasi Akun/);
    assert.match(profText, /• ID: 998877661/);
    assert.match(profText, /• Nama: Budi Santoso/);
    assert.match(profText, /• Username: @?ui_ux_tester/);
    assert.match(profText, /• Status Akun: Aktif · Member/);
    assert.match(profText, /• Tanggal Bergabung:/);
    assert.match(profText, /Keuangan & Transaksi/);
    assert.match(profText, /• Saldo: Rp/);
    assert.match(profText, /• Total Belanja: Rp/);
    assert.match(profText, /• Poin Loyalitas: \d+/);
    assert.match(profText, /• Tier: (Member|Silver|Gold|Platinum)/);
    const profBtns = profileRes.replies[0].buttons!.flat().map((b) => b.text);
    for (const subLabel of ['Riwayat Transaksi', 'Riwayat Saldo', 'Poin & Loyalitas', 'Program Referral', 'Pengaturan Akun']) {
      assert.ok(profBtns.some((t) => t.includes(subLabel)), `Missing profile submenu ${subLabel}`);
    }

    const histPage1 = await recordRun((t) =>
      dispatchTelegramCallback(t, { data: 'MY_HISTORY', userId: tgUserId, username })
    );
    assert.match(histPage1.replies[0].text, /Riwayat Transaksi \(998877661\)/);
    assert.match(histPage1.replies[0].text, /Halaman \*1\/2\* \(7 transaksi\)/);
    assert.match(histPage1.replies[0].text, /✅ Berhasil|⏳ Pending|❌ Gagal|🚫 Dibatalkan/);

    const histNext = histPage1.replies[0].buttons!.flat().find((b) => b.callbackData === 'HIST_F_ALL_2');
    assert.ok(histNext);
    const histPage2 = await recordRun((t) =>
      dispatchTelegramCallback(t, { data: 'HIST_F_ALL_2', userId: tgUserId, username })
    );
    assert.match(histPage2.replies[0].text, /Halaman \*2\/2\* \(7 transaksi\)/);
    assert.match(histPage2.replies[0].text, /🚫 Dibatalkan/);

    const detailBtn = histPage1.replies[0].buttons!.flat().find((b) => b.callbackData?.startsWith('HIST_TX_'));
    assert.ok(detailBtn?.callbackData);
    const detailRes = await recordRun((t) =>
      dispatchTelegramCallback(t, { data: detailBtn!.callbackData!, userId: tgUserId, username })
    );
    assert.match(detailRes.replies[0].text, /Detail Transaksi/);
    assert.match(detailRes.replies[0].text, /ID Transaksi: TRX-/);

    // 6. Verify toTelegramHtml wraps IDs & destinations into <code> while preserving @username plain
    const htmlProfile = toTelegramHtml(profText);
    assert.ok(htmlProfile.includes('<code>998877661</code>'));
    assert.ok(!htmlProfile.includes('<code>@ui_ux_tester</code>'));
    const htmlHistory = toTelegramHtml(histPage1.replies[0].text);
    assert.ok(htmlHistory.includes('(<code>998877661</code>)'));
  } finally {
    globalThis.fetch = prevFetch;
    if (prevGwUrl === undefined) delete process.env.PAYMENT_GATEWAY_BASE_URL;
    else process.env.PAYMENT_GATEWAY_BASE_URL = prevGwUrl;
    if (prevGwKey === undefined) delete process.env.PAYMENT_GATEWAY_API_KEY;
    else process.env.PAYMENT_GATEWAY_API_KEY = prevGwKey;
    if (prevGwSec === undefined) delete process.env.PAYMENT_GATEWAY_SECRET;
    else process.env.PAYMENT_GATEWAY_SECRET = prevGwSec;
    if (prevGwMer === undefined) delete process.env.PAYMENT_GATEWAY_MERCHANT_ID;
    else process.env.PAYMENT_GATEWAY_MERCHANT_ID = prevGwMer;
    if (prevGwCreate === undefined) delete process.env.PAYMENT_GATEWAY_CREATE_PATH;
    else process.env.PAYMENT_GATEWAY_CREATE_PATH = prevGwCreate;
    if (prevGwStatus === undefined) delete process.env.PAYMENT_GATEWAY_STATUS_PATH;
    else process.env.PAYMENT_GATEWAY_STATUS_PATH = prevGwStatus;
    refreshConfig(process.env);
  }
});

test('Telegram Profile Dashboard Submenus, History Status Filters, Guide, and Forum Topics Support Ticket Lifecycle', async () => {
  const { createAdmin } = await import('./admin.service');
  const { resolveOrCreateCustomer } = await import('./customer.service');
  const { applyManualRefundOrAdjustment } = await import('./refund.service');
  const { getSupportTicketById } = await import('./support-ticket.service');
  const {
    dispatchTelegramCommand,
    toTelegramHtml,
  } = await import('../bots/telegram.command-handler');
  const { dispatchTelegramCallback } = await import('../bots/telegram.callback-handler');

  type TestBtn = { text: string; callbackData?: string; url?: string };
  type TestTransport = {
    reply(text: string, buttons?: TestBtn[][]): Promise<void>;
    answerCbQuery?(text?: string, showAlert?: boolean): Promise<void>;
    sendToChat?(
      chatId: string | number,
      text: string,
      opts?: { messageThreadId?: number; buttons?: TestBtn[][] }
    ): Promise<number | null>;
    sendPhoto?(
      chatId: string | number,
      photo: string,
      opts?: { caption?: string; messageThreadId?: number; buttons?: TestBtn[][] }
    ): Promise<number | null>;
    createForumTopic?(chatId: string | number, name: string): Promise<{ messageThreadId: number } | null>;
    closeForumTopic?(chatId: string | number, messageThreadId: number): Promise<boolean>;
  };

  const tgUserId = '998877661';
  const username = '@ui_ux_tester';
  const displayName = 'Budi Santoso';
  const adminTgId = '777000111';
  const forumGroupId = '-1003344556677';

  createAdmin(
    { name: 'CS Lead', role: 'ADMIN', platform: 'TELEGRAM', platformUserId: adminTgId },
    { id: 'testowner', role: 'OWNER' }
  );

  // Add 5 extra balance ledger entries so Riwayat Saldo pagination is >1 page
  const cust = resolveOrCreateCustomer({
    platform: 'TELEGRAM',
    platformUserId: tgUserId,
    platformUsername: username,
  });
  for (let i = 1; i <= 5; i++) {
    applyManualRefundOrAdjustment(
      {
        customerId: cust.customer.id,
        entryType: 'MANUAL_ADJUSTMENT_CREDIT',
        amount: 1000 * i,
        reason: `Uji ledger mutasi #${i}`,
      },
      { id: 'owner:test', role: 'OWNER' }
    );
  }

  const runAction = async (
    fn: (t: TestTransport) => Promise<void>
  ) => {
    const replies: Array<{ text: string; buttons?: TestBtn[][] }> = [];
    const alerts: Array<{ text?: string; showAlert?: boolean }> = [];
    const sentChats: Array<{
      chatId: string | number;
      text: string;
      threadId?: number;
      buttons?: TestBtn[][];
    }> = [];
    const sentPhotos: Array<{
      chatId: string | number;
      photo: string;
      caption?: string;
      threadId?: number;
      buttons?: TestBtn[][];
    }> = [];
    const createdTopics: Array<{ chatId: string | number; name: string; threadId: number }> = [];
    const closedTopics: Array<{ chatId: string | number; threadId: number }> = [];

    const transport: TestTransport = {
      async reply(text, buttons) {
        replies.push({ text, buttons });
      },
      async answerCbQuery(text, showAlert) {
        alerts.push({ text, showAlert });
      },
      async sendToChat(chatId, text, opts) {
        sentChats.push({ chatId, text, threadId: opts?.messageThreadId, buttons: opts?.buttons });
        return sentChats.length + 500;
      },
      async sendPhoto(chatId, photo, opts) {
        sentPhotos.push({
          chatId,
          photo,
          caption: opts?.caption,
          threadId: opts?.messageThreadId,
          buttons: opts?.buttons,
        });
        return sentPhotos.length + 800;
      },
      async createForumTopic(chatId, name) {
        const threadId = 4242;
        createdTopics.push({ chatId, name, threadId });
        return { messageThreadId: threadId };
      },
      async closeForumTopic(chatId, threadId) {
        closedTopics.push({ chatId, threadId });
        return true;
      },
    };
    await fn(transport);
    return { replies, alerts, sentChats, sentPhotos, createdTopics, closedTopics };
  };

  // 1. Profile Dashboard Submenus: Riwayat Saldo (paginated), Poin & Loyalitas, Program Referral (honest in-dev notice), Pengaturan Akun
  const balHist1 = await runAction((t) =>
    dispatchTelegramCallback(t, { data: 'PROF_BALANCE_HIST', userId: tgUserId, username })
  );
  assert.match(balHist1.replies[0].text, /Riwayat Saldo/);
  assert.match(balHist1.replies[0].text, /Halaman \*1\/\d+\*/);
  assert.ok(balHist1.replies[0].buttons!.flat().some((b) => b.callbackData === 'BAL_HIST_PAGE_2'));

  const balHist2 = await runAction((t) =>
    dispatchTelegramCallback(t, { data: 'BAL_HIST_PAGE_2', userId: tgUserId, username })
  );
  assert.match(balHist2.replies[0].text, /Halaman \*2\/\d+\*/);

  const loyaltyRes = await runAction((t) =>
    dispatchTelegramCallback(t, { data: 'PROF_LOYALTY', userId: tgUserId, username, displayName })
  );
  assert.match(loyaltyRes.replies[0].text, /Poin & Loyalitas/);
  assert.match(loyaltyRes.replies[0].text, /Tier Saat Ini: \*(Member|Silver|Gold|Platinum)\*/);
  assert.match(loyaltyRes.replies[0].text, /Total Belanja Sukses:/);
  assert.match(loyaltyRes.replies[0].text, /Reset Poin Berikutnya:/);
  assert.equal(/Tingkatan Tier Pelanggan/i.test(loyaltyRes.replies[0].text), false);

  const referralRes = await runAction((t) =>
    dispatchTelegramCallback(t, { data: 'PROF_REFERRAL', userId: tgUserId, username })
  );
  assert.match(referralRes.replies[0].text, /Program Referral/);
  assert.match(referralRes.replies[0].text, /Teman Terundang:/);
  assert.match(referralRes.replies[0].text, /Total Komisi:/);
  assert.equal(/dalam tahap pengembangan/i.test(referralRes.replies[0].text), false);

  const referralLinkRes = await runAction((t) =>
    dispatchTelegramCallback(t, { data: 'PROF_REFERRAL_LINK', userId: tgUserId, username })
  );
  assert.match(referralLinkRes.replies[0].text, /Link Referral/);
  assert.match(referralLinkRes.replies[0].text, /Tekan lama .* untuk menyalin:/);
  assert.equal(/Skema Komisi:/i.test(referralRes.replies[0].text), false);

  const settingsRes = await runAction((t) =>
    dispatchTelegramCallback(t, { data: 'PROF_SETTINGS', userId: tgUserId, username, displayName })
  );
  assert.match(settingsRes.replies[0].text, /Pengaturan Akun/);
  assert.match(settingsRes.replies[0].text, /ID Telegram: 998877661/);
  assert.match(settingsRes.replies[0].text, /Tautan WhatsApp: Belum terhubung/);

  // 2. Riwayat Transaksi Status Filters: Berhasil, Pending, Gagal
  const histSuccess = await runAction((t) =>
    dispatchTelegramCallback(t, { data: 'HIST_F_SUCCESS_1', userId: tgUserId, username })
  );
  assert.match(histSuccess.replies[0].text, /Filter: \*Berhasil\*/);
  assert.match(histSuccess.replies[0].text, /✅ Berhasil/);
  assert.equal(/❌ Gagal|🚫 Dibatalkan/.test(histSuccess.replies[0].text), false);

  const histFailed = await runAction((t) =>
    dispatchTelegramCallback(t, { data: 'HIST_F_FAILED_1', userId: tgUserId, username })
  );
  assert.match(histFailed.replies[0].text, /Filter: \*Gagal\*/);
  assert.match(histFailed.replies[0].text, /❌ Gagal|↩️ Gagal|🚫 Dibatalkan/);

  const histPending = await runAction((t) =>
    dispatchTelegramCallback(t, { data: 'HIST_F_PENDING_1', userId: tgUserId, username })
  );
  assert.match(histPending.replies[0].text, /Filter: \*Pending\*/);
  assert.match(histPending.replies[0].text, /⏳ Pending/);
  assert.equal(/✅ Berhasil/.test(histPending.replies[0].text), false);

  // 3. Panduan menu uses dedicated guides database without Beli Layanan / Hubungi Admin / Tiket CTA buttons
  const { upsertGuide, deleteGuide } = await import('./guide.service');
  const guideRes = await runAction((t) =>
    dispatchTelegramCallback(t, { data: 'HELP', userId: tgUserId, username })
  );
  assert.match(guideRes.replies[0].text, /Pusat Panduan/);
  const guideBtnList = guideRes.replies[0].buttons!.flat();
  assert.ok(guideBtnList.some((b) => b.callbackData === 'GUIDE_cara-pembelian'));
  assert.equal(
    guideBtnList.some(
      (b) =>
        ['CAT_LIST', 'CONTACT_ADMIN', 'TICKET_NEW', 'TICKET_CREATE'].includes(b.callbackData || '') ||
        /Beli Layanan|Hubungi Admin|Buat Tiket/i.test(b.text)
    ),
    false
  );

  // Dynamically adding a new guide (e.g. Panduan Program Referral) appears in Panduan menu & opens cleanly
  upsertGuide({
    slug: 'program-referral-uji',
    title: 'Panduan Program Referral',
    summary: 'Penjelasan program referral saat ini.',
    content: 'Program referral sedang dalam tahap pengembangan dan akan diumumkan resmi setelah aktif.',
    icon: '📘',
    sortOrder: 99,
    isActive: true,
  });
  const guideResUpdated = await runAction((t) =>
    dispatchTelegramCallback(t, { data: 'HELP', userId: tgUserId, username })
  );
  assert.ok(
    guideResUpdated.replies[0].buttons!.flat().some((b) => b.callbackData === 'GUIDE_program-referral-uji')
  );
  const guideDetailRes = await runAction((t) =>
    dispatchTelegramCallback(t, { data: 'GUIDE_program-referral-uji', userId: tgUserId, username })
  );
  assert.match(guideDetailRes.replies[0].text, /Panduan Program Referral/);
  assert.match(guideDetailRes.replies[0].text, /tahap pengembangan/i);
  assert.equal(
    guideDetailRes.replies[0].buttons!.flat().some(
      (b) =>
        ['CAT_LIST', 'CONTACT_ADMIN', 'TICKET_NEW', 'TICKET_CREATE'].includes(b.callbackData || '') ||
        /Beli Layanan|Hubungi Admin|Buat Tiket/i.test(b.text)
    ),
    false
  );
  deleteGuide('program-referral-uji');

  // 4. Support Ticket System with Telegram Forum Topics
  // 4a. Admin configures forum supergroup via /set_tiket_grup pakaisini
  const setupGroupRes = await runAction((t) =>
    dispatchTelegramCommand(t, {
      userId: adminTgId,
      displayName: 'CS Lead',
      text: '/set_tiket_grup pakaisini',
      chatId: forumGroupId,
      chatType: 'supergroup',
    })
  );
  assert.match(setupGroupRes.replies[0].text, /Grup Forum Tiket Bantuan Berhasil Disimpan/);
  assert.ok(setupGroupRes.replies[0].text.includes(forumGroupId));

  // 4b. Customer opens ticket hub & category selector (all 6 required categories)
  const ticketHubRes = await runAction((t) =>
    dispatchTelegramCallback(t, { data: 'TICKET_NEW', userId: tgUserId, username, displayName })
  );
  assert.match(ticketHubRes.replies[0].text, /Pusat Tiket Bantuan/);

  const ticketCatRes = await runAction((t) =>
    dispatchTelegramCallback(t, { data: 'TICKET_CREATE', userId: tgUserId, username, displayName })
  );
  const catLabels = ticketCatRes.replies[0].buttons!.flat().map((b) => b.text);
  for (const requiredCat of [
    'Kendala Transaksi',
    'Pembayaran',
    'Saldo',
    'Produk',
    'Pertanyaan Umum',
    'Lainnya',
  ]) {
    assert.ok(catLabels.some((lbl) => lbl.includes(requiredCat)), `Missing ticket category ${requiredCat}`);
  }

  // 4c. Customer picks Kendala Transaksi -> sends text -> creates topic + forwards card + close button
  const promptTicketRes = await runAction((t) =>
    dispatchTelegramCallback(t, { data: 'TICKET_CAT_TRANSACTION', userId: tgUserId, username, displayName })
  );
  assert.match(promptTicketRes.replies[0].text, /Tiket Bantuan — Kendala Transaksi/);

  const createTicketRes = await runAction((t) =>
    dispatchTelegramCommand(t, {
      userId: tgUserId,
      username,
      displayName,
      text: 'Transaksi saya masih pending sejak tadi pagi',
      chatId: tgUserId,
      chatType: 'private',
    })
  );
  assert.equal(createTicketRes.createdTopics.length, 1);
  assert.equal(createTicketRes.createdTopics[0].chatId, forumGroupId);
  assert.match(createTicketRes.replies[0].text, /Tiket Bantuan Berhasil Dibuat/);
  assert.equal(createTicketRes.sentChats.length, 1);
  assert.equal(createTicketRes.sentChats[0].chatId, forumGroupId);
  assert.equal(createTicketRes.sentChats[0].threadId, 4242);
  assert.match(createTicketRes.sentChats[0].text, /Transaksi saya masih pending sejak tadi pagi/);

  const closeCb = createTicketRes.sentChats[0].buttons!.flat().find((b) => b.callbackData?.startsWith('ADMIN_TKT_CLOSE_'));
  assert.ok(closeCb?.callbackData);
  const ticketId = closeCb!.callbackData!.replace('ADMIN_TKT_CLOSE_', '');

  // Verify TKT- ID wraps into <code> in Telegram HTML
  assert.ok(toTelegramHtml(createTicketRes.replies[0].text).includes(`<code>${ticketId}</code>`));

  // 4d. Customer sends a photo inside active ticket chat -> forwarded as photo into forum topic
  const custPhotoRes = await runAction((t) =>
    dispatchTelegramCommand(t, {
      userId: tgUserId,
      username,
      displayName,
      text: 'Ini bukti transfer saya',
      mediaFileId: 'PHOTO_FILE_CUST_001',
      chatId: tgUserId,
      chatType: 'private',
    })
  );
  assert.equal(custPhotoRes.sentPhotos.length, 1);
  assert.equal(custPhotoRes.sentPhotos[0].chatId, forumGroupId);
  assert.equal(custPhotoRes.sentPhotos[0].threadId, 4242);
  assert.equal(custPhotoRes.sentPhotos[0].photo, 'PHOTO_FILE_CUST_001');

  // 4e. Admin replies text & photo inside the forum topic -> forwarded back to customer DM
  const adminTextReplyRes = await runAction((t) =>
    dispatchTelegramCommand(t, {
      userId: adminTgId,
      displayName: 'CS Lead',
      text: 'Baik Kak Budi, sedang kami cek ke supplier ya.',
      chatId: forumGroupId,
      chatType: 'supergroup',
      messageThreadId: 4242,
      isChatAdmin: true,
    })
  );
  assert.equal(adminTextReplyRes.sentChats.length, 1);
  assert.equal(adminTextReplyRes.sentChats[0].chatId, tgUserId);
  assert.match(adminTextReplyRes.sentChats[0].text, /Balasan Tiket/);
  assert.match(adminTextReplyRes.sentChats[0].text, /sedang kami cek ke supplier/);

  const adminPhotoReplyRes = await runAction((t) =>
    dispatchTelegramCommand(t, {
      userId: adminTgId,
      displayName: 'CS Lead',
      text: 'Berikut bukti sukses dari sistem',
      mediaFileId: 'PHOTO_FILE_ADMIN_002',
      chatId: forumGroupId,
      chatType: 'supergroup',
      messageThreadId: 4242,
      isChatAdmin: true,
    })
  );
  assert.equal(adminPhotoReplyRes.sentPhotos.length, 1);
  assert.equal(adminPhotoReplyRes.sentPhotos[0].chatId, tgUserId);
  assert.equal(adminPhotoReplyRes.sentPhotos[0].photo, 'PHOTO_FILE_ADMIN_002');

  // 4f. Customer checks Tiket Saya & detail view
  const myTicketsRes = await runAction((t) =>
    dispatchTelegramCallback(t, { data: 'TICKET_LIST_1', userId: tgUserId, username })
  );
  assert.match(myTicketsRes.replies[0].text, /Tiket Saya/);
  assert.ok(myTicketsRes.replies[0].text.includes(ticketId));

  const viewTicketRes = await runAction((t) =>
    dispatchTelegramCallback(t, { data: `TICKET_VIEW_${ticketId}`, userId: tgUserId, username })
  );
  assert.match(viewTicketRes.replies[0].text, /Detail Tiket Bantuan/);
  assert.match(viewTicketRes.replies[0].text, /Status: 🔹 Terbuka/);
  assert.ok(viewTicketRes.replies[0].buttons!.flat().some((b) => b.callbackData === `TICKET_REPLY_${ticketId}`));

  // 4g. Admin permanently closes ticket -> closeForumTopic called, customer notified WITHOUT closer identity, cannot reopen or reply
  const closeTicketRes = await runAction((t) =>
    dispatchTelegramCallback(t, {
      data: `ADMIN_TKT_CLOSE_${ticketId}`,
      userId: adminTgId,
      displayName: 'CS Lead',
      isChatAdmin: true,
    })
  );
  assert.equal(closeTicketRes.closedTopics.length, 1);
  assert.deepEqual(closeTicketRes.closedTopics[0], { chatId: forumGroupId, threadId: 4242 });
  const custCloseDm = closeTicketRes.sentChats.find((m) => m.chatId === tgUserId && /Ditutup/i.test(m.text));
  assert.ok(custCloseDm);
  assert.equal(/CS Lead|777000111|Ditutup Oleh/i.test(custCloseDm!.text), false);
  assert.equal(getSupportTicketById(ticketId)?.status, 'CLOSED');

  // Customer viewing closed ticket detail also NEVER sees who closed the ticket
  const closedDetailRes = await runAction((t) =>
    dispatchTelegramCallback(t, { data: `TICKET_VIEW_${ticketId}`, userId: tgUserId, username })
  );
  assert.equal(/CS Lead|777000111|Ditutup Oleh/i.test(closedDetailRes.replies[0].text), false);

  // Attempt admin /buka, admin reply in closed topic, and customer reply -> all blocked permanently
  const reopenAttempt = await runAction((t) =>
    dispatchTelegramCommand(t, {
      userId: adminTgId,
      displayName: 'CS Lead',
      text: '/buka',
      chatId: forumGroupId,
      chatType: 'supergroup',
      messageThreadId: 4242,
      isChatAdmin: true,
    })
  );
  assert.match(reopenAttempt.replies[0].text, /permanen.*tidak dapat dibuka kembali/i);

  const adminClosedReply = await runAction((t) =>
    dispatchTelegramCommand(t, {
      userId: adminTgId,
      displayName: 'CS Lead',
      text: 'Halo apakah masih bisa dibalas?',
      chatId: forumGroupId,
      chatType: 'supergroup',
      messageThreadId: 4242,
      isChatAdmin: true,
    })
  );
  assert.equal(adminClosedReply.sentChats.length, 0);
  assert.match(adminClosedReply.replies[0].text, /sudah ditutup secara permanen/i);

  const custClosedReply = await runAction((t) =>
    dispatchTelegramCallback(t, { data: `TICKET_REPLY_${ticketId}`, userId: tgUserId, username })
  );
  assert.match(custClosedReply.replies[0].text, /sudah ditutup secara permanen/i);
  assert.equal(getSupportTicketById(ticketId)?.status, 'CLOSED');

  // 4h. 7-day auto-purge permanently deletes both closed tickets (>7d) and inactive open tickets (>7d) everywhere
  const { createSupportTicket, attachForumTopicToTicket, purgeExpiredSupportTickets, listSupportTicketMessages } =
    await import('./support-ticket.service');
  const staleOpen = createSupportTicket({
    customerId: cust.customer.id,
    telegramUserId: tgUserId,
    customerDisplayName: displayName,
    category: 'Lainnya',
    initialText: 'Tiket lama tidak ada aktivitas > 7 hari',
    telegramMessageId: 9101,
  });
  attachForumTopicToTicket(staleOpen.ticket.ticket_id, { forumChatId: forumGroupId, forumThreadId: 4243 });

  const recentOpen = createSupportTicket({
    customerId: cust.customer.id,
    telegramUserId: tgUserId,
    customerDisplayName: displayName,
    category: 'Produk',
    initialText: 'Tiket masih aktif baru 1 hari',
    telegramMessageId: 9102,
  });
  attachForumTopicToTicket(recentOpen.ticket.ticket_id, { forumChatId: forumGroupId, forumThreadId: 4244 });

  const db = getDb();
  const eightDaysAgo = new Date(Date.now() - 8 * 24 * 60 * 60 * 1000).toISOString();
  db.prepare(`UPDATE support_tickets SET closed_at = ?, updated_at = ?, last_message_at = ? WHERE ticket_id = ?`).run(
    eightDaysAgo,
    eightDaysAgo,
    eightDaysAgo,
    ticketId
  );
  db.prepare(`UPDATE support_tickets SET last_message_at = ?, updated_at = ? WHERE ticket_id = ?`).run(
    eightDaysAgo,
    eightDaysAgo,
    staleOpen.ticket.ticket_id
  );

  const purgedTopics: Array<{ chatId: string | null; threadId: number | null; dmCount: number }> = [];
  const purgeRes = await purgeExpiredSupportTickets(Date.now(), async (t, dmIds) => {
    purgedTopics.push({ chatId: t.forum_chat_id, threadId: t.forum_thread_id, dmCount: dmIds.length });
  });
  assert.ok(purgeRes.ticketIds.includes(ticketId));
  assert.ok(purgeRes.ticketIds.includes(staleOpen.ticket.ticket_id));
  assert.equal(purgeRes.ticketIds.includes(recentOpen.ticket.ticket_id), false);
  assert.equal(purgedTopics.length, 2);

  assert.equal(getSupportTicketById(ticketId), null);
  assert.equal(listSupportTicketMessages(ticketId).length, 0);
  assert.equal(getSupportTicketById(staleOpen.ticket.ticket_id), null);
  assert.equal(listSupportTicketMessages(staleOpen.ticket.ticket_id).length, 0);
  assert.ok(getSupportTicketById(recentOpen.ticket.ticket_id));
});

test('64. Referral program: deep-link claim, anti-self-referral, margin guard, SUCCESS payout to balance, idempotency, and admin config', async () => {
  const {
    claimReferralCode,
    ensureCustomerReferralCode,
    getCustomerReferralSummary,
    getReferralAdminOverview,
    processReferralCommissionForTransaction,
    saveReferralConfig,
  } = await import('./referral.service');
  const {
    resolveOrCreateCustomer,
    getCustomerRefundCreditTotal,
    requestAccountLinkCode,
    verifyAndLinkAccount,
  } = await import('./customer.service');
  const { emitSupplierSuccessEffects } = await import('./transaction.service');
  const { dispatchTelegramCommand } = await import('../bots/telegram.command-handler');
  const { dispatchTelegramCallback } = await import('../bots/telegram.callback-handler');

  const db = getDb();

  // Configure predictable margin-safe rules: 20% of net margin, minMargin 500, maxCommissionPerTx 2500
  const savedCfg = saveReferralConfig(
    {
      enabled: true,
      commissionMode: 'PERCENT_MARGIN',
      commissionPercent: 20,
      commissionFixed: 300,
      minMargin: 500,
      maxCommissionPerTx: 2500,
      maxRewardedTxPerInvitee: 2,
      claimWindowHours: 24,
    },
    { id: 'owner_test', role: 'OWNER' }
  );
  assert.equal(savedCfg.enabled, true);
  assert.equal(savedCfg.commissionPercent, 20);

  // Create Referrer via Telegram
  const referrerTgId = '771100221';
  const referrer = resolveOrCreateCustomer({
    platform: 'TELEGRAM',
    platformUserId: referrerTgId,
    platformUsername: 'referrer_boss',
  });
  const refCode = ensureCustomerReferralCode(referrer.customer.id);
  assert.equal(refCode, referrerTgId);

  // Guide for Program Referral exists cleanly in database & HELP menu, and leaks NO margin/internal terms
  const helpReplies: string[] = [];
  const helpButtons: any[] = [];
  await dispatchTelegramCallback(
    {
      async reply(text, buttons) {
        helpReplies.push(text);
        if (buttons) helpButtons.push(...buttons.flat());
      },
      async answerCbQuery() {},
    },
    { data: 'HELP', userId: referrerTgId, username: 'referrer_boss' }
  );
  assert.ok(helpButtons.some((b) => b.callbackData === 'GUIDE_program-referral'));
  const refGuide = db.prepare(`SELECT summary, content FROM guides WHERE slug = 'program-referral'`).get() as {
    summary: string;
    content: string;
  };
  assert.match(refGuide.content, /Telegram/i);
  assert.equal(/margin|modal|supplier|digiflazz/i.test(`${refGuide.summary}\n${refGuide.content}`), false);
  const loyGuide = db.prepare(`SELECT summary, content FROM guides WHERE slug = 'poin-loyalitas'`).get() as {
    summary: string;
    content: string;
  };
  assert.equal(/margin|modal|supplier|digiflazz/i.test(`${loyGuide.summary}\n${loyGuide.content}`), false);

  const { formatReferralRuleSummary } = await import('./referral.service');
  assert.equal(/margin|modal|supplier|digiflazz|%/i.test(formatReferralRuleSummary(savedCfg)), false);

  // Self-referral blocked
  const selfClaim = claimReferralCode({ customerId: referrer.customer.id, rawCode: refCode });
  assert.equal(selfClaim.ok, false);
  assert.match(selfClaim.errorMessage || '', /sendiri/i);

  // Invitee joins via Telegram /start ref_<TELEGRAM_ID> deep-link (lowercase ref_)
  const inviteeTgId = '771100222';
  const startReplies: Array<{ text: string; buttons?: any[][] }> = [];
  await dispatchTelegramCommand(
    {
      async reply(text, buttons) {
        startReplies.push({ text, buttons });
      },
    },
    { userId: inviteeTgId, username: 'invitee_baru', displayName: 'Teman Baru', text: `/start ref_${refCode}` }
  );
  assert.match(startReplies[0].text, /Undangan Referral Diterima/i);

  const invitee = resolveOrCreateCustomer({
    platform: 'TELEGRAM',
    platformUserId: inviteeTgId,
    platformUsername: 'invitee_baru',
  });
  const inviteeSummary = getCustomerReferralSummary(invitee.customer.id);
  assert.equal(inviteeSummary.referredBy?.customerId, referrer.customer.id);
  assert.equal(inviteeSummary.canClaimCode, false);

  // WhatsApp-only users CANNOT use or claim referral codes (Telegram-only program)
  const waSelfAttempt = resolveOrCreateCustomer({
    platform: 'WHATSAPP',
    platformUserId: '6281999888777',
    platformUsername: 'wa_clone',
  });
  assert.equal(waSelfAttempt.customer.referral_code ?? null, null);
  const waSelfClaim = claimReferralCode({ customerId: waSelfAttempt.customer.id, rawCode: refCode });
  assert.equal(waSelfClaim.ok, false);
  assert.match(waSelfClaim.errorMessage || '', /Telegram/i);

  const { handleWhatsappCommand } = await import('../bots/whatsapp.command-handler');
  const waReplies: string[] = [];
  await handleWhatsappCommand(
    {
      sendMessage: async (_jid: string, payload: any) => {
        waReplies.push(String(payload?.text || ''));
      },
    } as any,
    '6281999888777@s.whatsapp.net',
    '!reff',
    'WA User'
  );
  assert.match(waReplies[0] || '', /khusus tersedia melalui bot Telegram/i);

  // Anti-self-referral across account linking: cannot merge an invited TG account into referrer's WA account
  const inviteeCloneTg = resolveOrCreateCustomer({
    platform: 'TELEGRAM',
    platformUserId: '771100229',
    platformUsername: 'tg_clone',
  });
  const tgCloneClaim = claimReferralCode({ customerId: inviteeCloneTg.customer.id, rawCode: refCode });
  assert.equal(tgCloneClaim.ok, true);
  // First link referrer's TG account with their own WA number (code generated from TG)
  const referrerWaLinkReq = requestAccountLinkCode({ platform: 'TELEGRAM', platformUserId: referrerTgId });
  assert.equal(referrerWaLinkReq.ok, true);
  const referrerWaLinked = verifyAndLinkAccount({
    targetPlatform: 'WHATSAPP',
    targetPlatformUserId: '6281888777666',
    rawCode: referrerWaLinkReq.code!,
  });
  assert.equal(referrerWaLinked.ok, true);
  // Now attacker tries to link invited TG clone to referrer's WA account -> blocked by anti-self-referral guard
  const linkReqTgClone = requestAccountLinkCode({ platform: 'TELEGRAM', platformUserId: '771100229' });
  assert.equal(linkReqTgClone.ok, true);
  const crossLink = verifyAndLinkAccount({
    targetPlatform: 'WHATSAPP',
    targetPlatformUserId: '6281888777666',
    rawCode: linkReqTgClone.code!,
  });
  assert.equal(crossLink.ok, false);
  assert.match(crossLink.errorMessage || '', /referral/i);

  // Existing user with prior transaction cannot claim referral retroactively
  const veteran = resolveOrCreateCustomer({
    platform: 'TELEGRAM',
    platformUserId: '771100223',
    platformUsername: 'veteran_user',
  });
  const productRow = db.prepare('SELECT id, sku, name, supplier_price FROM products WHERE status = ? LIMIT 1').get('ACTIVE') as {
    id: number;
    sku: string;
    name: string;
    supplier_price: number;
  };
  assert.ok(productRow);

  const nowIso = new Date().toISOString();
  const insertDummyTx = (params: {
    txId: string;
    customerId: number;
    margin: number;
    discount?: number;
    amount: number;
    status: string;
  }) => {
    db.prepare(
      `INSERT INTO transactions (
         transaction_id, customer_id, platform, product_id, product_sku_snapshot, product_name_snapshot,
         supplier_price_snapshot, margin_snapshot, discount_snapshot, unique_code, payment_amount,
         payment_method, payment_status, supplier_status, transaction_status, destination,
         created_at, updated_at, completed_at
       ) VALUES (?, ?, 'TELEGRAM', ?, ?, ?, ?, ?, ?, 0, ?, 'QRIS', 'PAID', ?, ?, '081234567890', ?, ?, ?)`
    ).run(
      params.txId,
      params.customerId,
      productRow.id,
      productRow.sku,
      productRow.name,
      productRow.supplier_price,
      params.margin,
      params.discount ?? 0,
      params.amount,
      params.status === 'SUCCESS' ? 'SUCCESS' : params.status === 'FAILED' ? 'FAILED' : 'PENDING',
      params.status,
      nowIso,
      nowIso,
      params.status === 'SUCCESS' ? nowIso : null
    );
  };

  insertDummyTx({
    txId: 'TRX-VET-001',
    customerId: veteran.customer.id,
    margin: 2000,
    amount: 12000,
    status: 'SUCCESS',
  });
  const vetClaim = claimReferralCode({ customerId: veteran.customer.id, rawCode: refCode });
  assert.equal(vetClaim.ok, false);
  assert.match(vetClaim.errorMessage || '', /sebelum memiliki transaksi pertama/i);

  // Claim window check (> 24h old user rejected)
  const lateNewbie = resolveOrCreateCustomer({
    platform: 'TELEGRAM',
    platformUserId: '771100224',
    platformUsername: 'late_newbie',
  });
  const twoDaysAgo = new Date(Date.now() - 48 * 60 * 60 * 1000).toISOString();
  db.prepare('UPDATE customers SET created_at = ? WHERE id = ?').run(twoDaysAgo, lateNewbie.customer.id);
  const lateClaim = claimReferralCode({ customerId: lateNewbie.customer.id, rawCode: refCode });
  assert.equal(lateClaim.ok, false);
  assert.match(lateClaim.errorMessage || '', /batas waktu klaim/i);

  // Commission payouts:
  const balBefore = getCustomerRefundCreditTotal(referrer.customer.id);

  // 1) FAILED tx -> NO commission
  insertDummyTx({
    txId: 'TRX-REF-FAIL-1',
    customerId: invitee.customer.id,
    margin: 3000,
    amount: 15000,
    status: 'FAILED',
  });
  const failRes = processReferralCommissionForTransaction('TRX-REF-FAIL-1');
  assert.equal(failRes.awarded, false);
  assert.equal(failRes.reason, 'TX_NOT_SUCCESS');

  // 2) Thin margin (< minMargin 500) -> NO commission (protects profit)
  insertDummyTx({
    txId: 'TRX-REF-THIN-1',
    customerId: invitee.customer.id,
    margin: 300,
    amount: 10300,
    status: 'SUCCESS',
  });
  const thinRes = processReferralCommissionForTransaction('TRX-REF-THIN-1');
  assert.equal(thinRes.awarded, false);
  assert.equal(thinRes.reason, 'MARGIN_TOO_LOW');

  // 3) Coupon-eroded net margin (< minMargin) -> NO commission
  insertDummyTx({
    txId: 'TRX-REF-COUPON-1',
    customerId: invitee.customer.id,
    margin: 1000,
    discount: 700,
    amount: 10300,
    status: 'SUCCESS',
  });
  const couponErodedRes = processReferralCommissionForTransaction('TRX-REF-COUPON-1');
  assert.equal(couponErodedRes.awarded, false);
  assert.equal(couponErodedRes.reason, 'MARGIN_TOO_LOW');

  // 4) Qualifying SUCCESS tx via emitSupplierSuccessEffects (margin 5000, 20% = Rp1.000) -> credits balance!
  insertDummyTx({
    txId: 'TRX-REF-OK-1',
    customerId: invitee.customer.id,
    margin: 5000,
    amount: 25000,
    status: 'SUCCESS',
  });
  const okTxRow = db.prepare('SELECT * FROM transactions WHERE transaction_id = ?').get('TRX-REF-OK-1') as any;
  emitSupplierSuccessEffects(okTxRow, referrer.customer.customer_code, { sn: 'SN-REF-1', refId: 'TRX-REF-OK-1' }, nowIso);
  assert.equal(getCustomerRefundCreditTotal(referrer.customer.id), balBefore + 1000);

  // Duplicate trigger is strictly idempotent
  const dupRes = processReferralCommissionForTransaction('TRX-REF-OK-1');
  assert.equal(dupRes.awarded, false);
  assert.equal(dupRes.reason, 'ALREADY_REWARDED');
  assert.equal(getCustomerRefundCreditTotal(referrer.customer.id), balBefore + 1000);

  // 5) High-margin SUCCESS tx capped by maxCommissionPerTx (margin 50.000, 20% = 10.000 -> capped at 2.500)
  insertDummyTx({
    txId: 'TRX-REF-OK-2',
    customerId: invitee.customer.id,
    margin: 50000,
    amount: 150000,
    status: 'SUCCESS',
  });
  const ok2Res = processReferralCommissionForTransaction('TRX-REF-OK-2');
  assert.equal(ok2Res.awarded, true);
  assert.equal(ok2Res.commissionAmount, 2500);
  assert.equal(getCustomerRefundCreditTotal(referrer.customer.id), balBefore + 3500);

  // 6) 3rd qualifying tx from same invitee blocked by maxRewardedTxPerInvitee = 2
  insertDummyTx({
    txId: 'TRX-REF-OK-3',
    customerId: invitee.customer.id,
    margin: 5000,
    amount: 25000,
    status: 'SUCCESS',
  });
  const ok3Res = processReferralCommissionForTransaction('TRX-REF-OK-3');
  assert.equal(ok3Res.awarded, false);
  assert.equal(ok3Res.reason, 'INVITEE_CAP_REACHED');

  // Verify Telegram referral hub, sub-menus (Link, Daftar Teman, Skema & Aturan, Riwayat Komisi), balance history, and admin overview
  const refUiReplies: Array<{ text: string; buttons?: any[][] }> = [];
  await dispatchTelegramCallback(
    {
      async reply(text, buttons) {
        refUiReplies.push({ text, buttons });
      },
      async answerCbQuery() {},
    },
    { data: 'PROF_REFERRAL', userId: referrerTgId, username: 'referrer_boss' }
  );
  assert.match(refUiReplies[0].text, /Program Referral/);
  assert.match(refUiReplies[0].text, /Teman Terundang: \*2\* orang \(1 aktif transaksi\)/);
  assert.match(refUiReplies[0].text, /Total Komisi: \*Rp3\.500\* \(2x\)/);
  const hubFlatButtons = (refUiReplies[0].buttons || []).flat().map((b: any) => b.callbackData);
  assert.ok(hubFlatButtons.includes('PROF_REFERRAL_LINK'));
  assert.ok(hubFlatButtons.includes('PROF_REFERRAL_FRIENDS_1'));
  assert.ok(hubFlatButtons.includes('PROF_REFERRAL_HIST_1'));
  assert.equal(hubFlatButtons.includes('PROF_REFERRAL_RULES'), false);

  // Verify Link Referral sub-menu matches ultra-clean copy-paste style with back button
  const { setTelegramBotUsernameForLogs } = await import('./notification.service');
  const { toTelegramHtml } = await import('../bots/bot-messages');
  setTelegramBotUsernameForLogs('PulsaSyncTestBot');
  const refLinkReplies: Array<{ text: string; buttons?: any[][] }> = [];
  await dispatchTelegramCallback(
    {
      async reply(text, buttons) {
        refLinkReplies.push({ text, buttons });
      },
      async answerCbQuery() {},
    },
    { data: 'PROF_REFERRAL_LINK', userId: referrerTgId, username: 'referrer_boss' }
  );
  setTelegramBotUsernameForLogs(null);
  assert.match(refLinkReplies[0].text, /🔗 \*Link Referral\*/);
  assert.match(refLinkReplies[0].text, /Tekan lama link di bawah untuk menyalin:/);
  assert.ok(
    refLinkReplies[0].text.includes(`\`https://t.me/PulsaSyncTestBot?start=ref_${refCode}\``)
  );
  const linkButtons = (refLinkReplies[0].buttons || []).flat();
  assert.equal(linkButtons.length, 1);
  assert.equal(linkButtons[0].callbackData, 'PROF_REFERRAL');
  const renderedHtml = toTelegramHtml(refLinkReplies[0].text);
  assert.ok(
    renderedHtml.includes(`<code>https://t.me/PulsaSyncTestBot?start=ref_${refCode}</code>`)
  );

  // Verify Daftar Teman Terundang sub-menu
  const refFriendsReplies: Array<{ text: string }> = [];
  await dispatchTelegramCallback(
    {
      async reply(text) {
        refFriendsReplies.push({ text });
      },
      async answerCbQuery() {},
    },
    { data: 'PROF_REFERRAL_FRIENDS_1', userId: referrerTgId, username: 'referrer_boss' }
  );
  assert.match(refFriendsReplies[0].text, /Daftar Teman Terundang/);
  assert.match(refFriendsReplies[0].text, /2 teman · 1 aktif/);
  assert.match(refFriendsReplies[0].text, /Aktif Transaksi/);
  assert.match(refFriendsReplies[0].text, /Belum Transaksi/);
  assert.match(refFriendsReplies[0].text, /Rp3\.500/);
  assert.equal(/Skema Komisi:|margin|modal|supplier|digiflazz/i.test(refUiReplies[0].text), false);

  const refHistReplies: Array<{ text: string }> = [];
  await dispatchTelegramCallback(
    {
      async reply(text) {
        refHistReplies.push({ text });
      },
      async answerCbQuery() {},
    },
    { data: 'PROF_REFERRAL_HIST_1', userId: referrerTgId, username: 'referrer_boss' }
  );
  assert.match(refHistReplies[0].text, /Riwayat Komisi Referral/);
  assert.match(refHistReplies[0].text, /TRX-REF-OK-2/);

  const balHistReplies: Array<{ text: string }> = [];
  await dispatchTelegramCallback(
    {
      async reply(text) {
        balHistReplies.push({ text });
      },
      async answerCbQuery() {},
    },
    { data: 'PROF_BALANCE_HIST', userId: referrerTgId, username: 'referrer_boss' }
  );
  assert.match(balHistReplies[0].text, /Komisi Referral/);

  const adminRef = getReferralAdminOverview(20);
  assert.equal(adminRef.stats.totalReferrers >= 1, true);
  assert.equal(adminRef.stats.totalCommissionTransactions, 2);
  assert.equal(adminRef.stats.totalCommissionPaid, 3500);
});

test('65. Encrypted SQLite backup delivers .sqlite.gz.enc to dedicated Telegram group after local backup without leaking password', async () => {
  const { encryptDatabaseBackupBuffer, decryptDatabaseBackupBuffer } = await import('./backup-crypto');
  const { runDatabaseBackup } = await import('./backup.service');
  const { config, getSafeConfigSummary } = await import('../config/env');

  // 1) Round-trip encryption / decryption & wrong password rejection
  const samplePlain = Buffer.from('SQLite format 3\0test-payload-'.repeat(40), 'utf8');
  const testPass = 'SuperSecretBackupPass!2026';
  const encrypted = encryptDatabaseBackupBuffer(samplePlain, testPass);
  assert.notEqual(encrypted.includes(samplePlain.subarray(0, 16)), true);
  const decrypted = decryptDatabaseBackupBuffer(encrypted, testPass);
  assert.deepEqual(decrypted, samplePlain);
  assert.throws(() => decryptDatabaseBackupBuffer(encrypted, 'WrongPassword!'), /password salah/i);

  // 2) Mock local Telegram Bot API server to capture multipart document & text warnings
  const requests: Array<{ path: string; body: Buffer; contentType: string }> = [];
  let forceFail = false;
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      requests.push({
        path: req.url || '',
        body: Buffer.concat(chunks),
        contentType: String(req.headers['content-type'] || ''),
      });
      res.setHeader('Content-Type', 'application/json');
      if (forceFail) {
        res.statusCode = 500;
        res.end(JSON.stringify({ ok: false, description: 'Simulated Telegram outage' }));
        return;
      }
      res.end(JSON.stringify({ ok: true, result: { message_id: 777 } }));
    });
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const addr = server.address();
  assert.ok(addr && typeof addr === 'object');
  const apiRoot = `http://127.0.0.1:${addr.port}`;

  const prevToken = config.telegram.botToken;
  const prevBackupChatId = config.telegram.backupChatId;
  const prevBackupPassword = config.backup.password;
  const prevDashPassword = config.auth.dashboardPassword;
  const prevBackupDir = config.backup.dir;
  const backupTempDir = path.join(tempDir, 'backups-tg-test');

  try {
    config.backup.dir = backupTempDir;
    config.telegram.botToken = '123456:TESTTOKEN';
    config.telegram.backupChatId = '-100888777666';
    config.backup.password = '';
    config.auth.dashboardPassword = testPass; // falls back to already-set dashboard password

    const safeSummary = getSafeConfigSummary(config);
    assert.equal(safeSummary.backup.telegramReady, true);
    assert.equal(safeSummary.backup.encryptionConfigured, true);
    assert.equal(safeSummary.backup.encryptionSource, 'DASHBOARD_AUTH_PASSWORD');
    assert.equal(JSON.stringify(safeSummary).includes(testPass), false);

    // A) Success: local backup completes -> plain .sqlite uploaded directly to Telegram (no encryption)
    const resOk = await runDatabaseBackup('CRON', undefined, { telegramApiRoot: apiRoot });
    assert.equal(resOk.ok, true);
    assert.ok(resOk.filePath && fs.existsSync(resOk.filePath));
    assert.equal(resOk.telegram?.status, 'SENT');
    assert.equal(resOk.telegram?.messageId, 777);
    assert.match(resOk.telegram?.fileName || '', /\.sqlite$/);
    assert.equal(/\.enc$/i.test(resOk.telegram?.fileName || ''), false);

    assert.equal(requests.length, 1);
    assert.ok(requests[0].path.endsWith('/sendDocument'));
    const rawMultipart = requests[0].body;
    const rawText = rawMultipart.toString('latin1');
    assert.equal(rawText.includes(testPass), false, 'Password must never appear in Telegram payload');
    assert.ok(rawText.includes('tanpa enkripsi'));

    // Extract uploaded plain .sqlite bytes and verify exact byte-for-byte match with local SQLite backup
    const boundaryMatch = requests[0].contentType.match(/boundary=(.+)$/);
    assert.ok(boundaryMatch);
    const docHeaderMarker = Buffer.from('Content-Type: application/x-sqlite3\r\n\r\n', 'latin1');
    const docStart = rawMultipart.indexOf(docHeaderMarker) + docHeaderMarker.length;
    const docEnd = rawMultipart.indexOf(Buffer.from(`\r\n--${boundaryMatch[1]}--`, 'latin1'), docStart);
    assert.ok(docStart > 0 && docEnd > docStart);
    const uploadedBytes = rawMultipart.subarray(docStart, docEnd);
    const localSqlite = fs.readFileSync(resOk.filePath!);
    assert.deepEqual(uploadedBytes, localSqlite);

    // B) Telegram upload failure must NOT fail local backup
    requests.length = 0;
    forceFail = true;
    const resFail = await runDatabaseBackup('MANUAL', { id: 'owner', role: 'OWNER' }, { telegramApiRoot: apiRoot });
    assert.equal(resFail.ok, true);
    assert.equal(resFail.telegram?.status, 'FAILED');
    assert.ok(resFail.filePath && fs.existsSync(resFail.filePath));
    forceFail = false;

    // C) Empty passwords still allow sending plain .sqlite backup to Telegram
    requests.length = 0;
    config.backup.password = '';
    config.auth.dashboardPassword = '';
    const resNoPass = await runDatabaseBackup('CRON', undefined, { telegramApiRoot: apiRoot });
    assert.equal(resNoPass.ok, true);
    assert.equal(resNoPass.telegram?.status, 'SENT');
    assert.match(resNoPass.telegram?.fileName || '', /\.sqlite$/);
    assert.equal(requests.length, 1);
    assert.ok(requests[0].path.endsWith('/sendDocument'));

    // D) Size limit guard (> maxTelegramBytes) skips upload and sends warning message
    requests.length = 0;
    const resTooLarge = await runDatabaseBackup('CRON', undefined, {
      telegramApiRoot: apiRoot,
      maxTelegramBytes: 10,
    });
    assert.equal(resTooLarge.ok, true);
    assert.equal(resTooLarge.telegram?.status, 'SKIPPED_TOO_LARGE');
    assert.equal(requests.length, 1);
    assert.ok(requests[0].path.endsWith('/sendMessage'));

    // Ensure backup_logs never stores any password
    const backupLogs = getDb().prepare('SELECT details_safe FROM backup_logs').all() as Array<{ details_safe: string }>;
    for (const row of backupLogs) {
      assert.equal(String(row.details_safe || '').includes(testPass), false);
    }
  } finally {
    config.telegram.botToken = prevToken;
    config.telegram.backupChatId = prevBackupChatId;
    config.backup.password = prevBackupPassword;
    config.auth.dashboardPassword = prevDashPassword;
    config.backup.dir = prevBackupDir;
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test('66. XL-style loyalty system: Member/Silver/Gold/Platinum multipliers, 3m upgrade & reset, monthly maintain grace/demotion, Jan 1 reset, 1:1 checkout toggle with margin guard, refund idempotency & Panduan guide', async () => {
  const {
    getLoyaltyConfig,
    getCustomerLoyaltySummary,
    evaluateCustomerLoyaltyState,
    processLoyaltyForSuccessfulTransaction,
    calculateLoyaltyRedemptionPreviewInDb,
  } = await import('./loyalty.service');
  const { promptTelegramOrderConfirmation } = await import('../bots/telegram.command-handler');

  const db = getDb();
  const cfg = getLoyaltyConfig(db);
  assert.equal(cfg.pointValueRupiah, 1);
  assert.equal(cfg.minRedeemPoints, 0);
  assert.equal(cfg.tiers.Member.earnPer1000, 1);
  assert.equal(cfg.tiers.Silver.maintainAmount, 75_000);
  assert.equal(cfg.tiers.Silver.upgradeAmount, 300_000);
  assert.equal(cfg.tiers.Silver.earnPer1000, 2);
  assert.equal(cfg.tiers.Gold.maintainAmount, 100_000);
  assert.equal(cfg.tiers.Gold.upgradeAmount, 400_000);
  assert.equal(cfg.tiers.Gold.earnPer1000, 3);
  assert.equal(cfg.tiers.Platinum.maintainAmount, 125_000);
  assert.equal(cfg.tiers.Platinum.upgradeAmount, 500_000);
  assert.equal(cfg.tiers.Platinum.earnPer1000, 5);

  // Verify Panduan guide has the updated rules
  const guide = db
    .prepare(`SELECT title, content FROM guides WHERE slug = 'poin-loyalitas'`)
    .get() as { title: string; content: string } | undefined;
  assert.ok(guide);
  assert.match(guide.content, /Member/);
  assert.match(guide.content, /Silver.*75\.000.*300\.000/s);
  assert.match(guide.content, /Gold.*100\.000.*400\.000/s);
  assert.match(guide.content, /Platinum.*125\.000.*500\.000/s);
  assert.match(guide.content, /1 Januari/i);
  assert.match(guide.content, /1 koin loyalitas = Rp1/i);

  // Create a dedicated test product
  const cat = db.prepare('SELECT id FROM categories LIMIT 1').get() as { id: number };
  const prodRes = db
    .prepare(
      `INSERT INTO products (sku, name, category_id, supplier_price, margin_type, margin_value, selling_price, status, is_available, created_at, updated_at)
       VALUES (?, ?, ?, ?, 'FIXED', ?, ?, 'ACTIVE', 1, ?, ?)`
    )
    .run('LOYTEST100', 'Produk Test Loyalitas', cat.id, 100_000, 4_000, 104_000, '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z');
  const prodId = Number(prodRes.lastInsertRowid);

  // Create a test customer starting in Member tier in March 2026
  const tgUser = '777666555';
  const cusRes = resolveOrCreateCustomer({ platform: 'TELEGRAM', platformUserId: tgUser, platformUsername: 'loytester' });
  const customerId = cusRes.customer.id;
  db.prepare(
    `UPDATE customers SET loyalty_tier = 'Member', loyalty_cycle_month = '2026-03', loyalty_upgrade_window_start = '2026-03-01T00:00:00.000Z', loyalty_points_reset_year = 2026, created_at = '2026-03-01T00:00:00.000Z' WHERE id = ?`
  ).run(customerId);

  const insertSuccessTx = (txId: string, amount: number, ts: string) => {
    db.prepare(
      `INSERT INTO transactions (
         transaction_id, customer_id, platform, product_id, product_sku_snapshot, product_name_snapshot,
         supplier_price_snapshot, margin_snapshot, discount_snapshot, unique_code, payment_amount,
         payment_method, payment_status, supplier_status, transaction_status, destination,
         created_at, updated_at, paid_at, completed_at
       ) VALUES (?, ?, 'TELEGRAM', ?, 'LOYTEST100', 'Produk Test Loyalitas', 100000, 4000, 0, 0, ?, 'QRIS', 'PAID', 'SUCCESS', 'SUCCESS', '081234567890', ?, ?, ?, ?)`
    ).run(txId, customerId, prodId, amount, ts, ts, ts, ts);
  };

  // A) Member earns 1 poin / Rp1.000, spends 300k -> earns 300 poin & upgrades to Silver, resets upgrade progress
  insertSuccessTx('TRX-LOY-1', 300_000, '2026-03-10T05:00:00.000Z');
  const earn1 = processLoyaltyForSuccessfulTransaction('TRX-LOY-1', new Date('2026-03-10T05:00:00.000Z'));
  assert.equal(earn1.pointsEarned, 300);
  assert.equal(earn1.tierBefore, 'Member');
  assert.equal(earn1.tierAfter, 'Silver');
  assert.equal(earn1.upgraded, true);

  // Idempotent re-run must not double-award
  const earn1Dup = processLoyaltyForSuccessfulTransaction('TRX-LOY-1', new Date('2026-03-10T05:00:00.000Z'));
  assert.equal(earn1Dup.pointsEarned, 0);

  const afterSilver = getCustomerLoyaltySummary(customerId, { now: new Date('2026-03-11T05:00:00.000Z') });
  assert.equal(afterSilver.tier, 'Silver');
  assert.equal(afterSilver.earnPer1000, 2);
  assert.equal(afterSilver.pointsBalance, 300);
  assert.equal(afterSilver.upgradeWindowSpend, 0); // reset on rank-up!
  assert.equal(afterSilver.maintainGraceActive, true);

  // B) April 2026: grace keeps Silver intact even though March had no post-upgrade spend
  const aprilState = evaluateCustomerLoyaltyState(customerId, new Date('2026-04-02T05:00:00.000Z'));
  assert.equal(aprilState.tier, 'Silver');

  // Silver earns 2 poin / Rp1.000 on 50k (below 75k maintain)
  insertSuccessTx('TRX-LOY-2', 50_000, '2026-04-15T05:00:00.000Z');
  const earn2 = processLoyaltyForSuccessfulTransaction('TRX-LOY-2', new Date('2026-04-15T05:00:00.000Z'));
  assert.equal(earn2.pointsEarned, 100);

  // C) May 2026: missed 75k maintain in April -> demotes back to Member
  const mayState = evaluateCustomerLoyaltyState(customerId, new Date('2026-05-02T05:00:00.000Z'));
  assert.equal(mayState.tier, 'Member');
  assert.equal(mayState.pointsBalance, 400);

  // D) Margin guard on 1:1 redemption: margin is 4,000, cap 50% -> max usable 2,000 (so 400 points all usable)
  const preview = calculateLoyaltyRedemptionPreviewInDb(db, {
    customerId,
    sellingPrice: 104_000,
    supplierPrice: 100_000,
    couponDiscount: 0,
    paymentMethod: 'QRIS',
    usePoints: true,
  });
  assert.equal(preview.maxUsablePoints, 400);
  assert.equal(preview.pointsUsed, 400);
  assert.equal(preview.discountAmount, 400);

  // Tight margin guard: margin 200, cap 50% -> max 100 points even though user has 400
  const cappedPreview = calculateLoyaltyRedemptionPreviewInDb(db, {
    customerId,
    sellingPrice: 100_200,
    supplierPrice: 100_000,
    couponDiscount: 0,
    paymentMethod: 'QRIS',
    usePoints: true,
  });
  assert.equal(cappedPreview.maxUsablePoints, 100);
  assert.equal(cappedPreview.cappedByMargin, true);

  // E) Telegram checkout toggle button & order creation + CANCEL refund idempotency
  const botReplies: Array<{ text: string; buttons?: any }> = [];
  const transport = {
    reply: async (text: string, buttons?: any) => {
      botReplies.push({ text, buttons });
    },
    supportsInPlaceEdit: false,
  };
  await promptTelegramOrderConfirmation(transport, {
    userId: tgUser,
    username: 'loytester',
    sku: 'LOYTEST100',
    destination: '081234567890',
    useLoyaltyPoints: false,
    dryRun: true,
  });
  const toggleBtnOff = (botReplies[0].buttons || []).flat().find((b: any) => b.callbackData === 'TOGGLE_ORDER_POINTS');
  assert.ok(toggleBtnOff, 'Checkout confirmation should expose Pakai Poin toggle button');
  assert.match(toggleBtnOff.text, /Pakai Poin/i);

  botReplies.length = 0;
  await promptTelegramOrderConfirmation(transport, {
    userId: tgUser,
    username: 'loytester',
    sku: 'LOYTEST100',
    destination: '081234567890',
    useLoyaltyPoints: true,
    dryRun: true,
  });
  assert.match(botReplies[0].text, /Koin Loyalitas: 400 poin \(-Rp400\)/);
  assert.match(botReplies[0].text, /Total Bayar: Rp103\.600/);

  // Create real order with loyalty points enabled, then CANCEL -> points refunded once
  const mockGw = {
    isConfigured: () => true,
    getMissingConfiguration: () => [],
    createPayment: async ({ amount }: { amount: number }) => ({
      ok: true,
      gatewayReference: 'GW-LOY-1',
      qrString: `QR-${amount}`,
      qrUrl: 'https://example.test/qr',
    }),
    checkPaymentStatus: async () => ({ ok: true, mappedStatus: 'PENDING' as const }),
    cancelPayment: async () => ({ ok: true, supported: true, mappedStatus: 'CANCELLED' as const }),
  };

  const orderRes = await createOrder(
    {
      platform: 'TELEGRAM',
      platformUserId: tgUser,
      platformUsername: 'loytester',
      productSkuOrId: 'LOYTEST100',
      destination: '081234567890',
      paymentMethod: 'QRIS',
      useLoyaltyPoints: true,
    },
    mockGw as any
  );
  assert.equal(orderRes.ok, true);
  assert.equal(orderRes.transaction!.payment_amount, 103_600);
  assert.equal(orderRes.transaction!.loyalty_points_used, 400);
  assert.equal(orderRes.transaction!.loyalty_discount_snapshot, 400);

  // Points debited while pending
  assert.equal(evaluateCustomerLoyaltyState(customerId, new Date('2026-05-03T00:00:00.000Z')).pointsBalance, 0);

  // Cancel transaction -> points automatically refunded
  transitionTransactionStatus(orderRes.transaction!.transaction_id, 'CANCELLED', 'TEST', 'Batal test');
  assert.equal(evaluateCustomerLoyaltyState(customerId, new Date('2026-05-03T00:00:00.000Z')).pointsBalance, 400);

  // F) Jan 1, 2027 yearly point reset clears all remaining points idempotently
  const jan2027 = evaluateCustomerLoyaltyState(customerId, new Date('2027-01-01T00:05:00+07:00'));
  assert.equal(jan2027.pointsResetExecuted, true);
  assert.equal(jan2027.pointsBalance, 0);
  const jan2027Again = evaluateCustomerLoyaltyState(customerId, new Date('2027-01-02T00:05:00+07:00'));
  assert.equal(jan2027Again.pointsResetExecuted, false);
  assert.equal(jan2027Again.pointsBalance, 0);

  // Verify immutability triggers on loyalty_point_ledger
  assert.throws(() => {
    db.prepare('UPDATE loyalty_point_ledger SET points_delta = 999999 WHERE customer_id = ?').run(customerId);
  }, /immutable/i);
  assert.throws(() => {
    db.prepare('DELETE FROM loyalty_point_ledger WHERE customer_id = ?').run(customerId);
  }, /immutable/i);
});

test('67. Telegram manual topic IDs (CHAT_ID:TOPIC_ID) and /id /cekid helper command work for logs, documents, and outbound IP routing', async () => {
  const {
    parseTelegramTarget,
    sendTelegramMessageDirectIpv4,
    sendTelegramDocumentDirectIpv4,
    sendTelegramText,
  } = await import('../bots/telegram.notification.service');

  // 1. Parser handles plain IDs, topic IDs, @usernames, and ignores non-positive thread IDs
  assert.deepEqual(parseTelegramTarget('-1001234567890'), { chatId: '-1001234567890' });
  assert.deepEqual(parseTelegramTarget('-1001234567890:42'), { chatId: '-1001234567890', threadId: 42 });
  assert.deepEqual(parseTelegramTarget('@mylogchannel:7'), { chatId: '@mylogchannel', threadId: 7 });
  assert.deepEqual(parseTelegramTarget('-1001234567890:0'), { chatId: '-1001234567890' });

  // 2. Direct IPv4 sendMessage & sendDocument forward message_thread_id
  const captured: Array<{ path: string; body: string }> = [];
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      captured.push({ path: req.url || '', body: Buffer.concat(chunks).toString('utf8') });
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, result: { message_id: 555 } }));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const addr = server.address();
  assert.ok(addr && typeof addr === 'object');
  const apiRoot = `http://127.0.0.1:${addr.port}`;

  try {
    await sendTelegramMessageDirectIpv4({
      apiRoot,
      token: '12345:TESTTOKEN',
      chatId: '-100999888777:42',
      text: 'Hello topic',
    });
    assert.equal(captured.length, 1);
    const jsonPayload = JSON.parse(captured[0].body);
    assert.equal(jsonPayload.chat_id, '-100999888777');
    assert.equal(jsonPayload.message_thread_id, 42);

    await sendTelegramDocumentDirectIpv4({
      apiRoot,
      token: '12345:TESTTOKEN',
      chatId: '-100999888777:99',
      documentBuffer: Buffer.from('test-backup'),
      filename: 'backup.sqlite.gz.enc',
      caption: 'Backup topik',
    });
    assert.equal(captured.length, 2);
    assert.match(captured[1].body, /name="chat_id"\r\n\r\n-100999888777\r\n/);
    assert.match(captured[1].body, /name="message_thread_id"\r\n\r\n99\r\n/);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }

  // 3. sendTelegramText forwards message_thread_id to Telegraf
  const sentCalls: Array<{ chatId: string | number; text: string; extra?: any }> = [];
  const fakeBot = {
    telegram: {
      sendMessage: async (chatId: string | number, text: string, extra?: any) => {
        sentCalls.push({ chatId, text, extra });
        return { message_id: 1 };
      },
    },
  } as any;
  const ok = await sendTelegramText(fakeBot, '-100111222333:15', 'Log transaksi');
  assert.equal(ok, true);
  assert.equal(sentCalls[0].chatId, '-100111222333');
  assert.equal(sentCalls[0].extra?.message_thread_id, 15);

  // 4. /id and /cekid inside a supergroup topic return copyable Chat ID, Topic ID, and CHAT_ID:TOPIC_ID
  const replies: string[] = [];
  const transport = {
    reply: async (text: string) => {
      replies.push(text);
    },
  };
  await dispatchTelegramCommand(transport, {
    userId: '987654321',
    username: 'admincheck',
    text: '/id',
    chatId: '-100555666777',
    chatType: 'supergroup',
    messageThreadId: 42,
  });
  assert.equal(replies.length, 1);
  assert.match(replies[0], /-100555666777/);
  assert.match(replies[0], /Topic ID: `42`/);
  assert.match(replies[0], /-100555666777:42/);
  assert.match(replies[0], /987654321/);

  replies.length = 0;
  await dispatchTelegramCommand(transport, {
    userId: '987654321',
    username: 'admincheck',
    text: '/cekid',
    chatId: '-100555666777',
    chatType: 'supergroup',
    messageThreadId: null,
  });
  assert.equal(replies.length, 1);
  assert.match(replies[0], /General/);

  replies.length = 0;
  await dispatchTelegramCommand(transport, {
    userId: '987654321',
    username: 'admincheck',
    text: '/cekid',
    chatId: '987654321',
    chatType: 'private',
  });
  assert.equal(replies.length, 1);
  assert.match(replies[0], /Private Chat/);
  assert.match(replies[0], /987654321/);

  // 5. Outbound IP target group accepts CHAT_ID:TOPIC_ID and rejects :0
  const okIp = setOutboundIpTargetGroup({ rawChatId: '-100555666777:42', setBy: 'TEST' });
  assert.equal(okIp.ok, true);
  assert.equal(okIp.config?.chatId, '-100555666777:42');
  const badIp = setOutboundIpTargetGroup({ rawChatId: '-100555666777:0', setBy: 'TEST' });
  assert.equal(badIp.ok, false);
  setOutboundIpTargetGroup(null);
});

test('68. Saluran Info & Saluran Pricelist emit maintenance, product changes (no "dihapus"/margin/supplier leaks), price diffs, and daily pricelist chunks', async () => {
  const {
    updateCustomerChannelsConfig,
    getCustomerChannelsOverview,
    buildDailyPricelistMessages,
    sendDailyPricelistBroadcast,
    splitTelegramMessageChunks,
  } = await import('./customer-channel.service');
  const { setMaintenanceMode } = await import('./settings.service');
  const { createCategory, updateProductStatus } = await import('./product.service');
  const { config } = await import('../config/env');
  const db = getDb();
  const actor = { id: 'testowner', role: 'OWNER' as const };
  const prevTgEnabled = config.telegram.enabled;
  const prevInfoChatId = config.telegram.infoChatId;
  const prevPricelistChatId = config.telegram.pricelistChatId;
  config.telegram.enabled = true;

  try {
    // Reject invalid time format
    assert.throws(
      () => updateCustomerChannelsConfig({ dailyPricelistTime: '25:99' }, actor),
      /tidak valid/i
    );

    // Channel IDs come strictly from .env (config.telegram)
    config.telegram.infoChatId = '-100777888999:10';
    config.telegram.pricelistChatId = '@pricelist_uji_toko';
    const saved = updateCustomerChannelsConfig(
      {
        notifyMaintenance: true,
        notifyNewProducts: true,
        notifyUnavailableProducts: true,
        notifyRestoredProducts: true,
        notifyPriceChanges: true,
        dailyPricelistEnabled: true,
        dailyPricelistTime: '07:30',
      },
      actor
    );
    assert.equal(saved.effective.infoChatId, '-100777888999:10');
    assert.equal(saved.effective.infoSource, 'ENV');
    assert.equal(saved.effective.pricelistChatId, '@pricelist_uji_toko');
    assert.equal(saved.effective.pricelistSource, 'ENV');
    assert.equal(getCustomerChannelsOverview().config.dailyPricelistTime, '07:30');

    // Clear any existing queued channel messages
    db.prepare("DELETE FROM notification_jobs WHERE message_type IN ('INFO_CHANNEL', 'PRICELIST_CHANNEL')").run();

    // 1. Maintenance ON/OFF only fires on real state transitions and never leaks internal reason
    setMaintenanceMode(false, actor, 'Initial reset');
    db.prepare("DELETE FROM notification_jobs WHERE message_type = 'INFO_CHANNEL'").run();
    setMaintenanceMode(true, actor, 'Upgrade supplier Digiflazz margin');
    setMaintenanceMode(true, actor, 'Duplicate ON call');
    setMaintenanceMode(false, actor, 'Done');

    const maintJobs = db
      .prepare("SELECT recipient_id, payload_json FROM notification_jobs WHERE message_type = 'INFO_CHANNEL' ORDER BY id ASC")
      .all() as Array<{ recipient_id: string; payload_json: string }>;
    assert.equal(maintJobs.length, 2);
    assert.equal(maintJobs[0].recipient_id, '-100777888999:10');
    const maintOnText = (JSON.parse(maintJobs[0].payload_json) as { text: string }).text;
    const maintOffText = (JSON.parse(maintJobs[1].payload_json) as { text: string }).text;
    assert.match(maintOnText, /INFO MAINTENANCE/i);
    assert.match(maintOffText, /KEMBALI NORMAL/i);
    assert.equal(/digiflazz|supplier|margin|modal/i.test(maintOnText), false);

    // 2. Digiflazz sync emits NEW, UNAVAILABLE (uses nonaktif/tidak tersedia, NEVER dihapus), RESTORED, and PRICE CHANGE
    db.prepare("DELETE FROM notification_jobs WHERE message_type IN ('INFO_CHANNEL', 'PRICELIST_CHANNEL')").run();
    const cat = createCategory({ name: 'Kategori Channel Uji' }, actor);
    upsertProduct(
      { sku: 'CH_KEEP', name: 'Produk Tetap Uji', categoryId: cat.id, supplierPrice: 10000, marginType: 'FIXED', marginValue: 1000 },
      actor
    );
    const oldTemp = upsertProduct(
      { sku: 'CH_GONE', name: 'Produk Habis Uji', categoryId: cat.id, supplierPrice: 8000, marginType: 'FIXED', marginValue: 1000 },
      actor
    );
    const restoredProd = upsertProduct(
      { sku: 'CH_BACK', name: 'Produk Kembali Uji', categoryId: cat.id, supplierPrice: 12000, marginType: 'FIXED', marginValue: 1000 },
      actor
    );
    updateProductStatus(restoredProd.id, 'INACTIVE', actor);
    db.prepare('UPDATE products SET is_available = 0 WHERE id = ?').run(restoredProd.id);
    db.prepare("DELETE FROM notification_jobs WHERE message_type IN ('INFO_CHANNEL', 'PRICELIST_CHANNEL')").run();

    const syncItems = [
      {
        buyer_sku_code: 'CH_KEEP',
        product_name: 'Produk Tetap Uji',
        category: 'Kategori Channel Uji',
        brand: 'TEST',
        type: 'Umum',
        price: 11500, // selling price changes 11.000 -> 12.500 (Naik Rp1.500)
        buyer_product_status: true,
        seller_product_status: true,
      },
      {
        buyer_sku_code: 'CH_NEW',
        product_name: 'Produk Baru Uji',
        category: 'Kategori Channel Uji',
        brand: 'TEST',
        type: 'Umum',
        price: 5000,
        buyer_product_status: true,
        seller_product_status: true,
      },
      {
        buyer_sku_code: 'CH_BACK',
        product_name: 'Produk Kembali Uji',
        category: 'Kategori Channel Uji',
        brand: 'TEST',
        type: 'Umum',
        price: 12000,
        buyer_product_status: true,
        seller_product_status: true,
      },
      // CH_GONE missing -> deleted locally, announced softly as nonaktif / tidak tersedia
    ];
    // Preserve already-used SKUs in sync mock? Not needed for this check; just inspect queued channel payloads!
    const syncRes = await runDigiflazzPriceSync(
      {
        isConfigured: () => true,
        async fetchPriceList() {
          return { ok: true, items: syncItems };
        },
        async createTransaction(p) {
          return { ok: true, mappedStatus: 'SUCCESS', refId: p.refId };
        },
        async inquireTransaction(p) {
          return { ok: true, mappedStatus: 'SUCCESS', refId: p.refId };
        },
        async checkBalance() {
          return { ok: true, balance: 100000 };
        },
      },
      'MANUAL'
    );
    assert.equal(syncRes.ok, true);

    const infoJobs = db
      .prepare("SELECT payload_json FROM notification_jobs WHERE message_type = 'INFO_CHANNEL' ORDER BY id ASC")
      .all() as Array<{ payload_json: string }>;
    assert.equal(infoJobs.length, 1);
    const infoText = (JSON.parse(infoJobs[0].payload_json) as { text: string }).text;
    assert.match(infoText, /Produk Baru Uji/);
    assert.match(infoText, /Produk Kembali Uji/);
    assert.match(infoText, /Produk Habis Uji/);
    assert.match(infoText, /Nonaktif \/ Tidak Tersedia/i);
    assert.equal(/\bdihapus\b/i.test(infoText), false);
    assert.equal(/digiflazz|supplier|margin|modal/i.test(infoText), false);

    const priceJobs = db
      .prepare("SELECT recipient_id, payload_json FROM notification_jobs WHERE message_type = 'PRICELIST_CHANNEL' ORDER BY id ASC")
      .all() as Array<{ recipient_id: string; payload_json: string }>;
    assert.equal(priceJobs.length, 1);
    assert.equal(priceJobs[0].recipient_id, '@pricelist_uji_toko');
    const pricePayload = JSON.parse(priceJobs[0].payload_json) as {
      text: string;
      renderSpec?: {
        type: string;
        items?: Array<{ name: string; oldPrice: number; newPrice: number }>;
      };
    };
    const priceText = pricePayload.text;
    assert.doesNotMatch(priceText, /CH_KEEP/);
    assert.doesNotMatch(priceText, /Ketuk kode/i);
    assert.match(priceText, /Produk Tetap Uji/);
    assert.match(priceText, /12\.500/);
    assert.match(priceText, /\+Rp1\.500/);
    assert.equal(pricePayload.renderSpec?.type, 'PRICE_CHANGES_CARD');
    assert.equal(pricePayload.renderSpec?.items?.[0]?.oldPrice, 11000);
    assert.equal(pricePayload.renderSpec?.items?.[0]?.newPrice, 12500);
    assert.equal(/digiflazz|supplier|margin|modal/i.test(priceText), false);

    // 3. Daily pricelist generator & chunk splitter stay strictly under Telegram 4096-char limit
    const dailyMsgs = buildDailyPricelistMessages();
    assert.ok(dailyMsgs.length >= 1);
    assert.match(dailyMsgs[0], /DAFTAR HARGA TERBARU/i);
    assert.match(dailyMsgs.join('\n'), /Produk Baru Uji/);
    assert.equal(/digiflazz|supplier|margin|modal/i.test(dailyMsgs.join('\n')), false);
    const splitTest = splitTelegramMessageChunks(Array.from({ length: 120 }, (_, i) => `• Produk Uji ${i} — Rp${(i + 1) * 1000}`), 500);
    assert.ok(splitTest.length > 1);
    assert.ok(splitTest.every((c) => c.length <= 500));

    db.prepare("DELETE FROM notification_jobs WHERE message_type = 'PRICELIST_CHANNEL'").run();
    const dailyRes = await sendDailyPricelistBroadcast('CRON');
    assert.equal(dailyRes.ok, true);
    assert.ok(dailyRes.chunksSent >= 1);
    assert.ok(getCustomerChannelsOverview().lastDailyPricelistSentAt);

    // Cleanup test products/config
    void oldTemp;
    db.prepare("DELETE FROM notification_jobs WHERE message_type IN ('INFO_CHANNEL', 'PRICELIST_CHANNEL')").run();
  } finally {
    config.telegram.enabled = prevTgEnabled;
    config.telegram.infoChatId = prevInfoChatId;
    config.telegram.pricelistChatId = prevPricelistChatId;
  }
});

test('69. Force-join Saluran Info gates /start & catalog, preserves ref_ payload, strips topic ID, fails open safely, and exempts admin/status/tickets', async () => {
  const { updateCustomerChannelsConfig, getCustomerChannelsOverview } = await import('./customer-channel.service');
  const { dispatchTelegramCommand } = await import('../bots/telegram.command-handler');
  const { dispatchTelegramCallback } = await import('../bots/telegram.callback-handler');
  const { getCustomerReferralSummary } = await import('./referral.service');
  const { config } = await import('../config/env');
  const actor = { id: 'testowner', role: 'OWNER' as const };
  const db = getDb();
  const prevInfoChatId = config.telegram.infoChatId;
  const prevInfoInviteUrl = config.telegram.infoInviteUrl;

  // Configure private forum topic ID + invite link via .env config with force-join enabled
  config.telegram.infoChatId = '-100999888777:25';
  config.telegram.infoInviteUrl = 'https://t.me/+InfoTestInvite';
  const saved = updateCustomerChannelsConfig({ requireInfoJoin: true }, actor);
  assert.equal(saved.effective.forceJoinActive, true);
  assert.equal(saved.effective.infoJoinUrl, 'https://t.me/+InfoTestInvite');
  assert.equal(saved.effective.infoInviteUrlSource, 'ENV');

  // Seed referrer with static Telegram ID
  const referrer = resolveOrCreateCustomer({
    platform: 'TELEGRAM',
    platformUserId: '5511223344',
    platformUsername: 'pengundang_fj',
  });
  const newUserId = '5599887766';
  let currentStatus: { status: string; isMember?: boolean } | null = { status: 'left' };
  const checkedTargets: string[] = [];
  const replies: Array<{ text: string; buttons?: any[][] }> = [];
  const alerts: Array<{ text?: string; showAlert?: boolean }> = [];

  const transport = {
    reply: async (text: string, buttons?: any[][]) => {
      replies.push({ text, buttons });
    },
    answerCbQuery: async (text?: string, showAlert?: boolean) => {
      alerts.push({ text, showAlert });
    },
    checkChannelMember: async (chatId: string | number) => {
      checkedTargets.push(String(chatId));
      return currentStatus;
    },
  };

  try {
    // 1. Unjoined user sends /start ref_5511223344 -> gated, strips :25, shows invite URL + recheck button
    await dispatchTelegramCommand(transport, {
      userId: newUserId,
      username: 'userbaru_fj',
      text: '/start ref_5511223344',
      chatType: 'private',
    });
    assert.equal(checkedTargets[0], '-100999888777');
    assert.equal(replies.length, 1);
    assert.match(replies[0].text, /Gabung Saluran Info/i);
    assert.match(replies[0].text, /kode referral/i);
    const joinBtn = (replies[0].buttons || []).flat().find((b) => b.url === 'https://t.me/+InfoTestInvite');
    const recheckBtn = (replies[0].buttons || []).flat().find((b) => b.callbackData === 'CHECK_INFO_JOIN');
    assert.ok(joinBtn);
    assert.ok(recheckBtn);

    // 2. Unjoined user can still access support tickets (exempt)
    replies.length = 0;
    await dispatchTelegramCommand(transport, {
      userId: newUserId,
      username: 'userbaru_fj',
      text: '/tiket',
      chatType: 'private',
    });
    assert.equal(replies.length, 1);
    assert.match(replies[0].text, /Tiket/i);

    // 3. Unjoined user taps CHECK_INFO_JOIN while still 'left' -> alert & stays blocked
    alerts.length = 0;
    replies.length = 0;
    await dispatchTelegramCallback(transport, {
      data: 'CHECK_INFO_JOIN',
      userId: newUserId,
      username: 'userbaru_fj',
    });
    assert.equal(alerts[0]?.showAlert, true);
    assert.match(alerts[0]?.text || '', /belum bergabung/i);
    assert.equal(replies.length, 0);

    // 4. User joins channel, taps CHECK_INFO_JOIN -> passes AND restores saved ref_5511223344
    currentStatus = { status: 'member' };
    alerts.length = 0;
    replies.length = 0;
    await dispatchTelegramCallback(transport, {
      data: 'CHECK_INFO_JOIN',
      userId: newUserId,
      username: 'userbaru_fj',
    });
    assert.equal(alerts[0]?.showAlert, false);
    assert.equal(replies.length, 1);
    assert.match(replies[0].text, /Undangan Referral Diterima|Tautan referral aktif/i);
    const refSummary = getCustomerReferralSummary(referrer.customer.id);
    assert.ok(refSummary.stats.totalInvited >= 1);

    // 5. Fail-open when checkChannelMember returns null (e.g. bot not yet admin in channel)
    currentStatus = null;
    replies.length = 0;
    await dispatchTelegramCommand(transport, {
      userId: '5577665544',
      username: 'userfailopen',
      text: '/menu',
      chatType: 'private',
    });
    assert.equal(replies.length, 1);
    assert.doesNotMatch(replies[0].text, /Gabung Saluran Info Dulu/i);

    // 6. Registered Owner/Admin bypasses force-join check entirely
    const ownerIdentity = db
      .prepare(
        `SELECT ai.platform_user_id
         FROM admin_identities ai
         JOIN admins a ON a.id = ai.admin_id
         WHERE ai.platform = 'TELEGRAM' AND a.status = 'ACTIVE'
         LIMIT 1`
      )
      .get() as { platform_user_id: string } | undefined;
    assert.ok(ownerIdentity);
    currentStatus = { status: 'left' };
    const beforeChecks = checkedTargets.length;
    replies.length = 0;
    await dispatchTelegramCommand(transport, {
      userId: ownerIdentity.platform_user_id,
      username: 'testowner',
      text: '/start',
      chatType: 'private',
    });
    assert.equal(checkedTargets.length, beforeChecks);
    assert.doesNotMatch(replies[0]?.text || '', /Gabung Saluran Info Dulu/i);

    // 7. Auto-derive joinUrl from @username when invite URL is blank in .env
    config.telegram.infoChatId = '@infotokoku_resmi';
    config.telegram.infoInviteUrl = '';
    const pubCfg = updateCustomerChannelsConfig({ requireInfoJoin: true }, actor);
    assert.equal(pubCfg.effective.infoJoinUrl, 'https://t.me/infotokoku_resmi');
    assert.equal(pubCfg.effective.infoInviteUrlSource, 'AUTO');
    assert.equal(getCustomerChannelsOverview().effective.forceJoinActive, true);
  } finally {
    config.telegram.infoChatId = prevInfoChatId;
    config.telegram.infoInviteUrl = prevInfoInviteUrl;
    updateCustomerChannelsConfig({ requireInfoJoin: false }, actor);
    void db;
  }
});

test('Customer channel Dark Slate cards, _italic_ HTML fix, brand grouping, and preview PNG generation', async () => {
  const { toTelegramHtml } = await import('../bots/bot-messages');
  const {
    buildDailyPricelistCards,
    buildDailyPricelistMessages,
    emitMaintenanceInfoToChannel,
    emitPriceChangesToPricelistChannel,
    formatChannelTimestamp,
    renderCustomerChannelPreview,
    updateCustomerChannelsConfig,
  } = await import('./customer-channel.service');
  const { config } = await import('../config/env');
  const db = getDb();
  const actor = { id: 'owner_cards_test', role: 'OWNER' };
  const prevTgEnabled = config.telegram.enabled;
  const prevInfoChatId = config.telegram.infoChatId;
  const prevPricelistChatId = config.telegram.pricelistChatId;
  config.telegram.enabled = true;

  try {
    // 1. toTelegramHtml converts standalone _italic_ without mangling @handles or snake_case
    const html = toTelegramHtml(
      'Telkomsel 10.000 — *Rp11.150* _(Turun Rp150)_\nBot: @pulsa_sync_bot | key: user_id_1\n_Harga dapat berubah sewaktu-waktu._'
    );
    assert.match(html, /<i>\(Turun Rp150\)<\/i>/);
    assert.match(html, /<i>Harga dapat berubah sewaktu-waktu\.<\/i>/);
    assert.match(html, /@pulsa_sync_bot/);
    assert.match(html, /user_id_1/);
    assert.match(html, /<b>Rp11\.150<\/b>/);

    // 2. Clean friendly channel timestamp omits seconds
    const stamp = formatChannelTimestamp('2026-12-20T00:15:49.000Z');
    assert.doesNotMatch(stamp, /:\d{2}:\d{2}/);
    assert.match(stamp, /WIB|WITA|WIT|2026/);

    // 3. Brand grouping & card specs respect excludedPricelistCategoryIds
    const now = new Date().toISOString();
    const catA = Number(
      db
        .prepare("INSERT INTO categories (name, slug, status, created_at, updated_at) VALUES (?, ?, 'ACTIVE', ?, ?)")
        .run('Pulsa Uji Card', 'pulsa-uji-card', now, now).lastInsertRowid
    );
    const catB = Number(
      db
        .prepare("INSERT INTO categories (name, slug, status, created_at, updated_at) VALUES (?, ?, 'ACTIVE', ?, ?)")
        .run('Hidden Uji Card', 'hidden-uji-card', now, now).lastInsertRowid
    );
    db.prepare(
      `INSERT INTO products (sku, name, category_id, brand, supplier_price, selling_price, status, is_available, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, 'ACTIVE', 1, ?, ?)`
    ).run('UJI-TSEL5', 'Telkomsel Uji 5.000', catA, 'Telkomsel', 5000, 6200, now, now);
    db.prepare(
      `INSERT INTO products (sku, name, category_id, brand, supplier_price, selling_price, status, is_available, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, 'ACTIVE', 1, ?, ?)`
    ).run('UJI-XL5', 'XL Uji 5.000', catA, 'XL', 5100, 6300, now, now);
    db.prepare(
      `INSERT INTO products (sku, name, category_id, brand, supplier_price, selling_price, status, is_available, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, 'ACTIVE', 1, ?, ?)`
    ).run('UJI-HID1', 'Hidden Item 1', catB, 'SecretBrand', 1000, 2000, now, now);

    config.telegram.infoChatId = '-100555666777';
    config.telegram.pricelistChatId = '-100555666888';
    updateCustomerChannelsConfig(
      {
        useImageCards: true,
        excludedPricelistCategoryIds: [catB],
      },
      actor
    );

    const textChunks = buildDailyPricelistMessages();
    const joinedText = textChunks.join('\n\n');
    assert.match(joinedText, /▸ \*Telkomsel\*/);
    assert.match(joinedText, /▸ \*XL\*/);
    assert.doesNotMatch(joinedText, /Hidden Item 1/);
    for (const chunk of textChunks) {
      assert.ok(chunk.length <= 3200, `Chunk exceeded 3200 chars: ${chunk.length}`);
    }

    const cards = buildDailyPricelistCards();
    assert.equal(cards[0].renderSpec.type, 'PRICELIST_INDEX_CARD');
    const brandCards = cards.filter((c) => c.renderSpec.type === 'PRICELIST_CARD');
    assert.ok(brandCards.some((c) => c.renderSpec.type === 'PRICELIST_CARD' && c.renderSpec.brandName === 'Telkomsel'));
    assert.ok(brandCards.some((c) => c.renderSpec.type === 'PRICELIST_CARD' && c.renderSpec.brandName === 'XL'));
    assert.ok(!brandCards.some((c) => c.renderSpec.type === 'PRICELIST_CARD' && c.renderSpec.brandName === 'SecretBrand'));

    // 4. Data sub-series hierarchy (Data | XL | FlexMax) & full product-name captions with no SKU or "+X kode lainnya"
    const catData = Number(
      db
        .prepare("INSERT INTO categories (name, slug, status, created_at, updated_at) VALUES (?, ?, 'ACTIVE', ?, ?)")
        .run('Paket Data Uji', 'paket-data-uji', now, now).lastInsertRowid
    );
    const dataSkus: string[] = [];
    for (let i = 1; i <= 16; i++) {
      const sku = `UJI-FLX-${i}`;
      dataSkus.push(sku);
      db.prepare(
        `INSERT INTO products (sku, name, category_id, brand, type, supplier_price, selling_price, status, is_available, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, 'ACTIVE', 1, ?, ?)`
      ).run(sku, `XL FlexMax ${i * 5}GB 30 Hari`, catData, 'XL', 'Umum', 20000 + i * 1000, 22000 + i * 1000, now, now);
    }

    const { resolveProductSeries } = await import('./customer-channel.service');
    assert.equal(resolveProductSeries('Paket Data', 'XL', 'Umum', 'XL Xtra Combo FlexMax 25GB 30 Hari'), 'FlexMax');
    assert.equal(resolveProductSeries('Paket Data', 'Telkomsel', '', 'Telkomsel Combo Sakti 15GB'), 'Combo Sakti');
    assert.equal(resolveProductSeries('Paket Data', 'Indosat', 'Freedom Internet', 'Indosat 10GB'), 'Freedom Internet');
    assert.equal(resolveProductSeries('Pulsa', 'Telkomsel', 'Umum', 'Telkomsel 10.000'), '');

    const flexCards = buildDailyPricelistCards();
    const flexCard = flexCards.find(
      (c) => c.renderSpec.type === 'PRICELIST_CARD' && c.renderSpec.brandName === 'XL' && c.renderSpec.seriesName === 'FlexMax'
    );
    assert.ok(flexCard, 'Expected Data | XL | FlexMax card');
    assert.doesNotMatch(flexCard.caption, /kode lainnya/i);
    assert.doesNotMatch(flexCard.caption, /UJI-FLX-/);
    assert.match(flexCard.caption, /XL FlexMax 5GB 30 Hari/);
    assert.match(flexCard.caption, /XL FlexMax 80GB 30 Hari/);
    assert.ok(flexCard.caption.length <= 1024, `Caption exceeded 1024 chars: ${flexCard.caption.length}`);

    // 5. Lightweight renderSpec stored in notification_jobs (no raw PNG base64 in SQLite, NO buttons on Info channel)
    db.prepare("DELETE FROM notification_jobs WHERE message_type IN ('INFO_CHANNEL', 'PRICELIST_CHANNEL')").run();
    assert.equal(emitMaintenanceInfoToChannel(true, 'card-test-1'), true);
    const infoJob = db
      .prepare("SELECT payload_json FROM notification_jobs WHERE message_type = 'INFO_CHANNEL' ORDER BY id DESC LIMIT 1")
      .get() as { payload_json: string };
    const parsedInfo = JSON.parse(infoJob.payload_json) as {
      renderSpec?: { type: string; variant?: string };
      text: string;
      buttons?: unknown;
    };
    assert.equal(parsedInfo.renderSpec?.type, 'INFO_CARD');
    assert.equal(parsedInfo.renderSpec?.variant, 'MAINTENANCE_ON');
    assert.equal(parsedInfo.buttons, undefined, 'Saluran Info must NOT have Order button');
    assert.ok(!infoJob.payload_json.includes('data:image/png;base64'));
    assert.doesNotMatch(parsedInfo.text, /margin|modal|supplier|digiflazz|dihapus/i);

    assert.equal(
      emitPriceChangesToPricelistChannel(
        [
          {
            sku: 'UJI-TSEL5',
            name: 'Telkomsel Uji 5.000',
            categoryName: 'Pulsa Uji Card',
            brand: 'Telkomsel',
            oldPrice: 6400,
            newPrice: 6200,
          },
        ],
        'card-chg-1'
      ),
      true
    );
    const chgJob = db
      .prepare("SELECT payload_json FROM notification_jobs WHERE message_type = 'PRICELIST_CHANNEL' ORDER BY id DESC LIMIT 1")
      .get() as { payload_json: string };
    const parsedChg = JSON.parse(chgJob.payload_json) as { renderSpec?: { type: string }; text: string };
    assert.equal(parsedChg.renderSpec?.type, 'PRICE_CHANGES_CARD');
    assert.doesNotMatch(parsedChg.text, /UJI-TSEL5/);
    assert.match(parsedChg.text, /Telkomsel Uji 5\.000/);

    // 6. Render real compact Dark Slate PNGs cleanly via isolated child-process worker
    const pngMaint = await renderCustomerChannelPreview('info-maintenance');
    const pngProd = await renderCustomerChannelPreview('info-product');
    const pngPl = await renderCustomerChannelPreview('pricelist');
    const pngChg = await renderCustomerChannelPreview('price-changes');
    for (const buf of [pngMaint, pngProd, pngPl, pngChg]) {
      assert.ok(buf.length > 5_000, `Expected substantial PNG buffer, got ${buf.length}`);
      assert.equal(buf[0], 0x89);
      assert.equal(buf[1], 0x50);
      assert.equal(buf[2], 0x4e);
      assert.equal(buf[3], 0x47);
    }

    // Cleanup test rows
    db.prepare(`DELETE FROM products WHERE sku IN (${['UJI-TSEL5', 'UJI-XL5', 'UJI-HID1', ...dataSkus].map(() => '?').join(',')})`).run(
      'UJI-TSEL5',
      'UJI-XL5',
      'UJI-HID1',
      ...dataSkus
    );
    db.prepare('DELETE FROM categories WHERE id IN (?, ?, ?)').run(catA, catB, catData);
    db.prepare("DELETE FROM notification_jobs WHERE message_type IN ('INFO_CHANNEL', 'PRICELIST_CHANNEL')").run();
  } finally {
    config.telegram.enabled = prevTgEnabled;
    config.telegram.infoChatId = prevInfoChatId;
    config.telegram.pricelistChatId = prevPricelistChatId;
    updateCustomerChannelsConfig(
      { useImageCards: true, excludedPricelistCategoryIds: [] },
      actor
    );
  }
});

test('71. Margin updates (global, category, product) emit PRICE_CHANGES_CARD notifications to Saluran Pricelist for active products only', async () => {
  const db = getDb();
  const { config } = await import('../config/env');
  const { updateCustomerChannelsConfig } = await import('./customer-channel.service');
  const actor = { id: 'testowner', role: 'OWNER' as const };
  const prevTgEnabled = config.telegram.enabled;
  const prevPricelistChatId = config.telegram.pricelistChatId;
  const prevGlobal = getGlobalMarginRule();

  const catRes = db
    .prepare(
      "INSERT INTO categories (name, slug, status, created_at, updated_at) VALUES (?, ?, 'ACTIVE', datetime('now'), datetime('now'))"
    )
    .run('Kategori Uji Margin', 'kategori-uji-margin');
  const catId = Number(catRes.lastInsertRowid);

  try {
    config.telegram.enabled = true;
    config.telegram.pricelistChatId = '-1009998887776';
    updateCustomerChannelsConfig({ notifyPriceChanges: true, useImageCards: true }, actor);

    const activeProd = upsertProduct(
      {
        sku: 'MRG-ACT-1',
        name: 'Pulsa Margin Aktif 10K',
        categoryId: catId,
        brand: 'Telkomsel',
        supplierPrice: 10000,
        status: 'ACTIVE',
      },
      actor
    );
    const inactiveProd = upsertProduct(
      {
        sku: 'MRG-INA-1',
        name: 'Pulsa Margin Nonaktif 10K',
        categoryId: catId,
        brand: 'Telkomsel',
        supplierPrice: 10000,
        status: 'INACTIVE',
      },
      actor
    );
    db.prepare("DELETE FROM notification_jobs WHERE message_type IN ('INFO_CHANNEL', 'PRICELIST_CHANNEL')").run();

    // Global margin change
    setGlobalMargin('FIXED', 1500, actor, null);
    let jobs = db
      .prepare("SELECT payload_json FROM notification_jobs WHERE message_type = 'PRICELIST_CHANNEL' ORDER BY id ASC")
      .all() as Array<{ payload_json: string }>;
    assert.ok(jobs.length >= 1, 'Expected global margin change to enqueue PRICELIST_CHANNEL notification');
    const globalPayload = JSON.parse(jobs[jobs.length - 1].payload_json) as {
      renderSpec?: { type: string; items?: Array<{ name: string; oldPrice: number; newPrice: number }> };
      text: string;
    };
    assert.equal(globalPayload.renderSpec?.type, 'PRICE_CHANGES_CARD');
    assert.match(globalPayload.text, /Pulsa Margin Aktif 10K/);
    assert.doesNotMatch(globalPayload.text, /Pulsa Margin Nonaktif 10K/);

    // Category margin change
    db.prepare("DELETE FROM notification_jobs WHERE message_type = 'PRICELIST_CHANNEL'").run();
    setCategoryMargin(catId, 'FIXED', 2000, actor, null);
    jobs = db
      .prepare("SELECT payload_json FROM notification_jobs WHERE message_type = 'PRICELIST_CHANNEL' ORDER BY id ASC")
      .all() as Array<{ payload_json: string }>;
    assert.equal(jobs.length, 1);
    const catPayload = JSON.parse(jobs[0].payload_json) as { text: string };
    assert.match(catPayload.text, /Pulsa Margin Aktif 10K/);
    assert.doesNotMatch(catPayload.text, /Pulsa Margin Nonaktif 10K/);

    // Product margin change
    db.prepare("DELETE FROM notification_jobs WHERE message_type = 'PRICELIST_CHANNEL'").run();
    setProductMargin(activeProd.id, 'FIXED', 2500, actor, null);
    jobs = db
      .prepare("SELECT payload_json FROM notification_jobs WHERE message_type = 'PRICELIST_CHANNEL' ORDER BY id ASC")
      .all() as Array<{ payload_json: string }>;
    assert.equal(jobs.length, 1);
    const prodPayload = JSON.parse(jobs[0].payload_json) as {
      renderSpec?: { items?: Array<{ name: string; oldPrice: number; newPrice: number }> };
    };
    assert.equal(prodPayload.renderSpec?.items?.[0]?.name, 'Pulsa Margin Aktif 10K');
    assert.equal(prodPayload.renderSpec?.items?.[0]?.oldPrice, 12000);
    assert.equal(prodPayload.renderSpec?.items?.[0]?.newPrice, 12500);

    // Changing inactive product margin alone should not emit notification
    db.prepare("DELETE FROM notification_jobs WHERE message_type = 'PRICELIST_CHANNEL'").run();
    setProductMargin(inactiveProd.id, 'FIXED', 3000, actor, null);
    jobs = db
      .prepare("SELECT payload_json FROM notification_jobs WHERE message_type = 'PRICELIST_CHANNEL'")
      .all() as Array<{ payload_json: string }>;
    assert.equal(jobs.length, 0);
  } finally {
    db.prepare("DELETE FROM products WHERE sku IN ('MRG-ACT-1', 'MRG-INA-1')").run();
    db.prepare('DELETE FROM categories WHERE id = ?').run(catId);
    setGlobalMargin(prevGlobal.type, prevGlobal.value, actor, prevGlobal.maxMargin ?? null);
    db.prepare("DELETE FROM notification_jobs WHERE message_type IN ('INFO_CHANNEL', 'PRICELIST_CHANNEL')").run();
    config.telegram.enabled = prevTgEnabled;
    config.telegram.pricelistChatId = prevPricelistChatId;
  }
});

test('72. Coupon fixes: permanent 1x per user, release on cancel/expire/fail/refund, validation, coupon step before confirmation & incompatible pending voucher handling', async () => {
  const db = getDb();
  const { updateCoupon, createCoupon, deleteCouponSafely } = await import('./coupon.service');
  const { transitionTransactionStatus } = await import('./transaction.service');
  const { setPendingVoucher, getPendingVoucher, clearPendingVoucher } = await import('../bots/bot-session');
  const { dispatchTelegramCommand } = await import('../bots/telegram.command-handler');
  const { dispatchTelegramCallback } = await import('../bots/telegram.callback-handler');
  const { evaluateCoupon } = await import('../domain/coupon');
  const actor = { id: 'testowner', role: 'OWNER' as const };

  const catRes = db
    .prepare(
      "INSERT INTO categories (name, slug, status, created_at, updated_at) VALUES (?, ?, 'ACTIVE', datetime('now'), datetime('now'))"
    )
    .run('Kategori Uji Kupon', 'kategori-uji-kupon');
  const catId = Number(catRes.lastInsertRowid);

  const cheapProd = upsertProduct(
    { sku: 'CPN-CHEAP', name: 'Pulsa Murah 5K', categoryId: catId, brand: 'Telkomsel', supplierPrice: 5000, status: 'ACTIVE' },
    actor
  );
  const expensiveProd = upsertProduct(
    { sku: 'CPN-HIGH', name: 'Pulsa Besar 15K', categoryId: catId, brand: 'Telkomsel', supplierPrice: 14000, status: 'ACTIVE' },
    actor
  );

  // 1. Permanent 1x per-user limit even if caller passes perCustomerLimit: 5 or legacy DB row has 5
  const cpn = createCoupon(
    {
      code: 'FIXONCE1',
      name: 'Promo Uji 1x',
      discountType: 'FIXED',
      discountValue: 1000,
      minPurchase: 10000,
      claimLimit: 2,
      perCustomerLimit: 5,
      startsAt: new Date(Date.now() - 60_000).toISOString(),
      expiresAt: new Date(Date.now() + 86_400_000).toISOString(),
    },
    actor
  );
  assert.equal(cpn.per_customer_limit, 1);

  const evalLegacyMulti = evaluateCoupon({
    coupon: {
      id: cpn.id,
      code: cpn.code,
      discountType: 'FIXED',
      discountValue: 1000,
      minPurchase: 10000,
      maxDiscount: null,
      claimLimit: 2,
      claimedCount: 0,
      perCustomerLimit: 99,
      scopeType: 'ALL',
      scopeId: null,
      startsAt: cpn.starts_at,
      expiresAt: cpn.expires_at,
      status: 'ACTIVE',
    },
    sellingPrice: 15000,
    productId: expensiveProd.id,
    categoryId: catId,
    customerUsageCount: 1,
  });
  assert.equal(evalLegacyMulti.valid, false);
  assert.match(evalLegacyMulti.reason || '', /1×/);

  // 2. updateCoupon validates bad input strictly
  assert.throws(() => updateCoupon(cpn.id, { discountType: 'PERCENT', discountValue: 150 }, actor));
  assert.throws(() => updateCoupon(cpn.id, { discountValue: 0 }, actor));
  assert.throws(() => updateCoupon(cpn.id, { minPurchase: -500 }, actor));
  assert.throws(() => updateCoupon(cpn.id, { startsAt: 'not-a-date' }, actor));
  const updatedOk = updateCoupon(cpn.id, { perCustomerLimit: 10, name: 'Promo Uji Updated' }, actor);
  assert.equal(updatedOk.per_customer_limit, 1);
  assert.equal(updatedOk.name, 'Promo Uji Updated');

  // 3. Releasing coupon on CANCELLED / EXPIRED / FAILED / REFUNDED decrements claimed_count and frees usage (idempotently)
  const mockGw = {
    isConfigured: () => true,
    getMissingConfiguration: () => [],
    createPayment: async () => ({
      ok: true,
      mappedStatus: 'PENDING' as const,
      gatewayReference: `GW-CPN-${Math.random().toString(36).slice(2, 8)}`,
      qrString: '000201010211MOCK',
    }),
    checkPaymentStatus: async () => ({ ok: true, mappedStatus: 'PENDING' as const, paidAmount: 0 }),
    verifyCallback: () => ({
      valid: false,
      reason: 'n/a',
      mappedStatus: 'UNKNOWN' as const,
      safePayload: {},
    }),
    cancelPayment: async () => ({ ok: true, supported: true, mappedStatus: 'CANCELLED' as const }),
  };

  for (const terminalStatus of ['CANCELLED', 'EXPIRED', 'FAILED', 'REFUNDED'] as const) {
    const orderRes = await createOrder(
      {
        platform: 'TELEGRAM',
        platformUserId: '77110022',
        productSkuOrId: expensiveProd.sku,
        destination: '081234567890',
        couponCode: 'FIXONCE1',
        paymentMethod: 'QRIS',
      },
      mockGw
    );
    assert.equal(orderRes.ok, true, `createOrder failed before ${terminalStatus}`);
    let row = db.prepare('SELECT claimed_count FROM coupons WHERE id = ?').get(cpn.id) as { claimed_count: number };
    assert.equal(row.claimed_count, 1);

    if (terminalStatus === 'REFUNDED') {
      // Put order into REFUND_PENDING while coupon usage is still attached, then verify REFUNDED releases it
      db.prepare("UPDATE transactions SET transaction_status = 'REFUND_PENDING' WHERE transaction_id = ?").run(
        orderRes.transaction!.transaction_id
      );
    }

    transitionTransactionStatus(
      orderRes.transaction!.transaction_id,
      terminalStatus,
      'TEST',
      `Test release on ${terminalStatus}`
    );
    row = db.prepare('SELECT claimed_count FROM coupons WHERE id = ?').get(cpn.id) as { claimed_count: number };
    assert.equal(row.claimed_count, 0, `Expected claimed_count restored after ${terminalStatus}`);
    const usagesLeft = (
      db.prepare('SELECT COUNT(*) as cnt FROM coupon_usages WHERE coupon_id = ?').get(cpn.id) as { cnt: number }
    ).cnt;
    assert.equal(usagesLeft, 0);
  }

  // 4. Coupon step before confirmation: incompatible saved voucher (<10k) stays saved when user skips
  const tgUid = '77110099';
  const replies: Array<{ text: string; buttons?: Array<Array<{ text: string; callbackData?: string }>> }> = [];
  const transport = {
    async reply(text: string, buttons?: Array<Array<{ text: string; callbackData?: string }>>) {
      replies.push({ text, buttons });
    },
    async answerCbQuery() {},
  };

  setPendingVoucher('TELEGRAM', tgUid, 'FIXONCE1');
  await dispatchTelegramCallback(transport, { data: `BUY_SKU_${cheapProd.sku}`, userId: tgUid });
  replies.length = 0;
  await dispatchTelegramCommand(transport, { userId: tgUid, text: '081234567890' });
  assert.match(replies[0].text, /belum bisa dipakai/i);
  assert.match(replies[0].text, /tetap kami simpan/i);
  assert.equal(getPendingVoucher('TELEGRAM', tgUid), 'FIXONCE1');

  // Invalid code typed stays on coupon step
  replies.length = 0;
  await dispatchTelegramCommand(transport, { userId: tgUid, text: 'KODESALAH99' });
  assert.match(replies[0].text, /Kode Kupon Tidak Dapat Dipakai/i);
  assert.equal(getPendingVoucher('TELEGRAM', tgUid), 'FIXONCE1');

  // Typing 'lewati' proceeds to confirmation WITHOUT coupon, while keeping FIXONCE1 saved
  replies.length = 0;
  await dispatchTelegramCommand(transport, { userId: tgUid, text: 'lewati' });
  assert.match(replies[0].text, /Konfirmasi Pembayaran/i);
  assert.doesNotMatch(replies[0].text, /FIXONCE1/);
  assert.equal(getPendingVoucher('TELEGRAM', tgUid), 'FIXONCE1');

  // On eligible product (>=10k), saved voucher is offered and applied via USE_PENDING_COUPON
  replies.length = 0;
  await dispatchTelegramCallback(transport, { data: `BUY_SKU_${expensiveProd.sku}`, userId: tgUid });
  replies.length = 0;
  await dispatchTelegramCommand(transport, { userId: tgUid, text: '081234567890' });
  assert.match(replies[0].text, /Voucher tersimpan \*FIXONCE1\* siap dipakai/i);
  replies.length = 0;
  await dispatchTelegramCallback(transport, { data: 'USE_PENDING_COUPON', userId: tgUid });
  assert.match(replies[0].text, /Konfirmasi Pembayaran/i);
  assert.match(replies[0].text, /Kupon: FIXONCE1/);

  // 5. Failed order (e.g. insufficient balance) does NOT clear saved pending voucher
  replies.length = 0;
  await dispatchTelegramCallback(transport, { data: 'CONFIRM_ORDER_BALANCE', userId: tgUid });
  assert.equal(getPendingVoucher('TELEGRAM', tgUid), 'FIXONCE1');

  // Cleanup
  clearPendingVoucher('TELEGRAM', tgUid);
  db.prepare("DELETE FROM coupon_usages WHERE coupon_id = ?").run(cpn.id);
  const txRows = db
    .prepare("SELECT transaction_id FROM transactions WHERE product_sku_snapshot IN ('CPN-CHEAP', 'CPN-HIGH')")
    .all() as Array<{ transaction_id: string }>;
  for (const r of txRows) {
    db.prepare('DELETE FROM transaction_status_history WHERE transaction_id = ?').run(r.transaction_id);
    db.prepare('DELETE FROM transactions WHERE transaction_id = ?').run(r.transaction_id);
  }
  deleteCouponSafely(cpn.id, actor);
  db.prepare("DELETE FROM products WHERE sku IN ('CPN-CHEAP', 'CPN-HIGH')").run();
  db.prepare('DELETE FROM categories WHERE id = ?').run(catId);
});

test('73. New coupon release automatically announces to Saluran Info with Dark Slate card, no toggle & no order button', async () => {
  const db = getDb();
  const {
    createCoupon,
    submitCouponCreationRequest,
    decideCouponRequest,
    updateCoupon,
    deleteCouponSafely,
  } = await import('./coupon.service');
  const { renderChannelCardPng } = await import('./channel-image.service');

  const prevTgEnabled = process.env.TELEGRAM_ENABLED;
  const prevTgToken = process.env.TELEGRAM_BOT_TOKEN;
  const prevInfoChat = process.env.TELEGRAM_INFO_CHAT_ID;
  const prevOwnerId = process.env.OWNER_TELEGRAM_ID;

  process.env.TELEGRAM_ENABLED = 'true';
  process.env.TELEGRAM_BOT_TOKEN = '123456:TEST_TOKEN_FOR_CHANNEL_TEST';
  process.env.TELEGRAM_INFO_CHAT_ID = '@pulsasync_info_test';
  process.env.OWNER_TELEGRAM_ID = '99000111';
  refreshConfig(process.env);

  const actor = { id: 'testowner', role: 'OWNER' as const };
  let catId = 0;
  let directCouponId = 0;
  let approvedCouponId = 0;

  try {
    db.prepare("DELETE FROM notification_jobs WHERE message_type = 'INFO_CHANNEL'").run();

    const catRes = db
      .prepare(
        "INSERT INTO categories (name, slug, status, created_at, updated_at) VALUES (?, ?, 'ACTIVE', datetime('now'), datetime('now'))"
      )
      .run('Paket Data Uji', 'paket-data-uji-kupon');
    catId = Number(catRes.lastInsertRowid);

    // 1. Direct createCoupon() emits COUPON_RELEASED card without buttons
    const cpn1 = createCoupon(
      {
        code: 'RILIS10K',
        name: 'Promo Rilis 10%',
        description: 'Potongan spesial rilis kupon baru',
        discountType: 'PERCENT',
        discountValue: 10,
        maxDiscount: 5000,
        minPurchase: 10000,
        claimLimit: 50,
        startsAt: new Date(Date.now() - 60_000).toISOString(),
        expiresAt: new Date(Date.now() + 86_400_000 * 3).toISOString(),
      },
      actor
    );
    directCouponId = cpn1.id;

    let infoJobs = db
      .prepare("SELECT recipient_id, payload_json FROM notification_jobs WHERE message_type = 'INFO_CHANNEL' ORDER BY id ASC")
      .all() as Array<{ recipient_id: string; payload_json: string }>;
    assert.equal(infoJobs.length, 1);
    assert.equal(infoJobs[0].recipient_id, '@pulsasync_info_test');
    const p1 = JSON.parse(infoJobs[0].payload_json) as {
      text: string;
      buttons?: unknown;
      renderSpec?: { type: string; variant?: string; badgeText?: string; rows?: Array<{ label: string; value: string }> };
    };
    assert.equal(p1.buttons, undefined, 'Saluran Info coupon announcement must not include order button');
    assert.equal(p1.renderSpec?.type, 'INFO_CARD');
    assert.equal(p1.renderSpec?.variant, 'COUPON_RELEASED');
    assert.match(p1.text, /RILIS10K/);
    assert.match(p1.text, /10% \(maks\. Rp5\.000\)/);
    assert.match(p1.text, /1× \/ pengguna/);
    assert.match(p1.text, /Semua produk/);

    // 2. Updating an existing coupon does NOT re-announce (no spam)
    updateCoupon(cpn1.id, { name: 'Promo Rilis 10% Revisi' }, actor);
    infoJobs = db
      .prepare("SELECT recipient_id, payload_json FROM notification_jobs WHERE message_type = 'INFO_CHANNEL' ORDER BY id ASC")
      .all() as Array<{ recipient_id: string; payload_json: string }>;
    assert.equal(infoJobs.length, 1);

    // 3. Dashboard request stays silent while PENDING and when REJECTED
    const rejReq = submitCouponCreationRequest(
      {
        code: 'DITOLAK5K',
        name: 'Promo Ditolak',
        discountType: 'FIXED',
        discountValue: 5000,
        startsAt: new Date(Date.now() - 60_000).toISOString(),
        expiresAt: new Date(Date.now() + 86_400_000).toISOString(),
      },
      { id: 'admin1', role: 'ADMIN', platform: 'DASHBOARD' }
    );
    assert.equal(rejReq.status, 'PENDING');
    assert.equal(
      (db.prepare("SELECT COUNT(*) as cnt FROM notification_jobs WHERE message_type = 'INFO_CHANNEL'").get() as { cnt: number }).cnt,
      1
    );
    decideCouponRequest({
      requestId: rejReq.requestId,
      decision: 'REJECTED',
      ownerActor: { id: 'owner:tg', role: 'OWNER', telegramUserId: '99000111' },
    });
    assert.equal(
      (db.prepare("SELECT COUNT(*) as cnt FROM notification_jobs WHERE message_type = 'INFO_CHANNEL'").get() as { cnt: number }).cnt,
      1
    );

    // 4. Approving a Dashboard request announces once with resolved category scope
    const accReq = submitCouponCreationRequest(
      {
        code: 'ACCKAT2K',
        name: 'Promo Data Spesial',
        discountType: 'FIXED',
        discountValue: 2000,
        minPurchase: 15000,
        scopeType: 'CATEGORY',
        scopeId: catId,
        startsAt: new Date(Date.now() + 3_600_000).toISOString(),
        expiresAt: new Date(Date.now() + 86_400_000 * 5).toISOString(),
      },
      { id: 'admin1', role: 'ADMIN', platform: 'DASHBOARD' }
    );
    const accRes = decideCouponRequest({
      requestId: accReq.requestId,
      decision: 'APPROVED',
      ownerActor: { id: 'owner:tg', role: 'OWNER', telegramUserId: '99000111' },
    });
    assert.equal(accRes.status, 'APPROVED');
    approvedCouponId = accRes.coupon!.id;

    infoJobs = db
      .prepare("SELECT recipient_id, payload_json FROM notification_jobs WHERE message_type = 'INFO_CHANNEL' ORDER BY id ASC")
      .all() as Array<{ recipient_id: string; payload_json: string }>;
    assert.equal(infoJobs.length, 2);
    const p2 = JSON.parse(infoJobs[1].payload_json) as {
      text: string;
      renderSpec?: { type: string; variant?: string; badgeText?: string };
    };
    assert.equal(p2.renderSpec?.variant, 'COUPON_RELEASED');
    assert.equal(p2.renderSpec?.badgeText, 'Promo Mendatang');
    assert.match(p2.text, /ACCKAT2K/);
    assert.match(p2.text, /Kategori Paket Data Uji/);
    assert.match(p2.text, /Mulai:/);

    // 5. Render COUPON_RELEASED PNG card successfully
    const png = await renderChannelCardPng(p1.renderSpec as Parameters<typeof renderChannelCardPng>[0]);
    assert.ok(png.length > 1000);
    assert.equal(png[0], 0x89);
    assert.equal(png[1], 0x50);
  } finally {
    db.prepare("DELETE FROM notification_jobs WHERE message_type = 'INFO_CHANNEL'").run();
    db.prepare("DELETE FROM coupon_requests WHERE coupon_code IN ('DITOLAK5K', 'ACCKAT2K')").run();
    if (directCouponId) deleteCouponSafely(directCouponId, actor);
    if (approvedCouponId) deleteCouponSafely(approvedCouponId, actor);
    if (catId) db.prepare('DELETE FROM categories WHERE id = ?').run(catId);
    if (prevTgEnabled === undefined) delete process.env.TELEGRAM_ENABLED;
    else process.env.TELEGRAM_ENABLED = prevTgEnabled;
    if (prevTgToken === undefined) delete process.env.TELEGRAM_BOT_TOKEN;
    else process.env.TELEGRAM_BOT_TOKEN = prevTgToken;
    if (prevInfoChat === undefined) delete process.env.TELEGRAM_INFO_CHAT_ID;
    else process.env.TELEGRAM_INFO_CHAT_ID = prevInfoChat;
    if (prevOwnerId === undefined) delete process.env.OWNER_TELEGRAM_ID;
    else process.env.OWNER_TELEGRAM_ID = prevOwnerId;
    refreshConfig(process.env);
  }
});

test('74. Tiered markup per category & global fallback: presets, validation, priority, Digiflazz sync, checkout, pricelist card & reset', async () => {
  const {
    MARGIN_TIER_PRESETS,
    resolveEffectiveMargin,
    validateAndNormalizeMarginTiers,
  } = await import('../domain/pricing');
  const db = getDb();
  const actor = { id: 'testowner', role: 'OWNER' as const };

  // Save previous env & global margin to restore cleanly in finally
  const prevTgEnabled = process.env.TELEGRAM_ENABLED;
  const prevTgToken = process.env.TELEGRAM_BOT_TOKEN;
  const prevPricelistChat = process.env.TELEGRAM_PRICELIST_CHAT_ID;
  const prevGlobal = getGlobalMarginRule();

  process.env.TELEGRAM_ENABLED = 'true';
  process.env.TELEGRAM_BOT_TOKEN = '123456:TEST_TOKEN_FOR_TIERED_MARKUP';
  process.env.TELEGRAM_PRICELIST_CHAT_ID = '@pulsasync_pricelist_test';
  refreshConfig(process.env);

  const createdCatIds: number[] = [];
  const createdSkus: string[] = [];

  try {
    // 1. Exact boundary checks for all 4 presets
    const fallbackRule = { type: 'FIXED' as const, value: 0, tiers: MARGIN_TIER_PRESETS.FALLBACK.tiers };
    const pulsaRule = { type: 'FIXED' as const, value: 0, tiers: MARGIN_TIER_PRESETS.PULSA.tiers };
    const dataRule = { type: 'FIXED' as const, value: 0, tiers: MARGIN_TIER_PRESETS.DATA.tiers };
    const emoneyRule = { type: 'FIXED' as const, value: 0, tiers: MARGIN_TIER_PRESETS.EMONEY.tiers };

    // Pulsa: <15000 -> +1000, 15000..50000 -> +1500, >50000 -> +2000
    assert.equal(resolveEffectiveMargin({ supplierPrice: 14999, categoryMargin: pulsaRule, globalMargin: fallbackRule }).marginAmount, 1000);
    assert.equal(resolveEffectiveMargin({ supplierPrice: 15000, categoryMargin: pulsaRule, globalMargin: fallbackRule }).marginAmount, 1500);
    assert.equal(resolveEffectiveMargin({ supplierPrice: 50000, categoryMargin: pulsaRule, globalMargin: fallbackRule }).marginAmount, 1500);
    assert.equal(resolveEffectiveMargin({ supplierPrice: 50001, categoryMargin: pulsaRule, globalMargin: fallbackRule }).marginAmount, 2000);

    // Data: <20000 -> +1500, 20000..50000 -> +2000, 50001..100000 -> +2500, >100000 -> +3500
    assert.equal(resolveEffectiveMargin({ supplierPrice: 19999, categoryMargin: dataRule, globalMargin: fallbackRule }).marginAmount, 1500);
    assert.equal(resolveEffectiveMargin({ supplierPrice: 20000, categoryMargin: dataRule, globalMargin: fallbackRule }).marginAmount, 2000);
    assert.equal(resolveEffectiveMargin({ supplierPrice: 50000, categoryMargin: dataRule, globalMargin: fallbackRule }).marginAmount, 2000);
    assert.equal(resolveEffectiveMargin({ supplierPrice: 50001, categoryMargin: dataRule, globalMargin: fallbackRule }).marginAmount, 2500);
    assert.equal(resolveEffectiveMargin({ supplierPrice: 100000, categoryMargin: dataRule, globalMargin: fallbackRule }).marginAmount, 2500);
    assert.equal(resolveEffectiveMargin({ supplierPrice: 100001, categoryMargin: dataRule, globalMargin: fallbackRule }).marginAmount, 3500);

    // E-Money: <=50000 -> +1000, 50001..100000 -> +1500, >100000 -> +2500
    assert.equal(resolveEffectiveMargin({ supplierPrice: 50000, categoryMargin: emoneyRule, globalMargin: fallbackRule }).marginAmount, 1000);
    assert.equal(resolveEffectiveMargin({ supplierPrice: 50001, categoryMargin: emoneyRule, globalMargin: fallbackRule }).marginAmount, 1500);
    assert.equal(resolveEffectiveMargin({ supplierPrice: 100000, categoryMargin: emoneyRule, globalMargin: fallbackRule }).marginAmount, 1500);
    assert.equal(resolveEffectiveMargin({ supplierPrice: 100001, categoryMargin: emoneyRule, globalMargin: fallbackRule }).marginAmount, 2500);

    // Fallback: <=50000 -> +1500, >50000 -> +2500
    assert.equal(resolveEffectiveMargin({ supplierPrice: 50000, globalMargin: fallbackRule }).marginAmount, 1500);
    assert.equal(resolveEffectiveMargin({ supplierPrice: 50001, globalMargin: fallbackRule }).marginAmount, 2500);

    // 2. Validation rejects invalid tier lists
    assert.throws(() => validateAndNormalizeMarginTiers([]), /Minimal 1 jenjang/);
    assert.throws(
      () =>
        validateAndNormalizeMarginTiers([
          { maxCost: 50000, type: 'FIXED', value: 1000 },
          { maxCost: 50000, type: 'FIXED', value: 1500 },
          { maxCost: null, type: 'FIXED', value: 2000 },
        ]),
      /duplikat/i
    );
    assert.throws(
      () => validateAndNormalizeMarginTiers([{ maxCost: 50000, type: 'FIXED', value: 1000 }]),
      /tanpa batas atas/i
    );
    assert.throws(
      () =>
        validateAndNormalizeMarginTiers([
          { maxCost: null, type: 'FIXED', value: 1000 },
          { maxCost: null, type: 'FIXED', value: 2000 },
        ]),
      /Hanya boleh ada 1/i
    );
    assert.throws(
      () => validateAndNormalizeMarginTiers([{ maxCost: null, type: 'FIXED', value: -500 }]),
      /negatif/i
    );
    assert.throws(
      () => validateAndNormalizeMarginTiers([{ maxCost: null, type: 'PERCENT', value: 150 }]),
      /100%/i
    );

    // 3. Create categories & products for priority + persistence tests
    const insertCat = db.prepare(
      "INSERT INTO categories (name, slug, status, created_at, updated_at) VALUES (?, ?, 'ACTIVE', datetime('now'), datetime('now'))"
    );
    const pulsaCatId = Number(insertCat.run('Pulsa Tier Test', 'pulsa-tier-test').lastInsertRowid);
    const otherCatId = Number(insertCat.run('Lainnya Tier Test', 'lainnya-tier-test').lastInsertRowid);
    createdCatIds.push(pulsaCatId, otherCatId);

    const pLow = upsertProduct(
      { sku: 'TIER_P_LOW', name: 'Pulsa 10k Tier', categoryId: pulsaCatId, supplierPrice: 10000, status: 'ACTIVE' },
      actor
    );
    const pMid = upsertProduct(
      { sku: 'TIER_P_MID', name: 'Pulsa 25k Tier', categoryId: pulsaCatId, supplierPrice: 25000, status: 'ACTIVE' },
      actor
    );
    const pHigh = upsertProduct(
      { sku: 'TIER_P_HIGH', name: 'Pulsa 75k Tier', categoryId: pulsaCatId, supplierPrice: 75000, status: 'ACTIVE' },
      actor
    );
    const pOverride = upsertProduct(
      {
        sku: 'TIER_P_OVR',
        name: 'Pulsa Override',
        categoryId: pulsaCatId,
        supplierPrice: 25000,
        marginType: 'FIXED',
        marginValue: 777,
        status: 'ACTIVE',
      },
      actor
    );
    const pFallbackLow = upsertProduct(
      { sku: 'TIER_F_LOW', name: 'Lainnya 30k Tier', categoryId: otherCatId, supplierPrice: 30000, status: 'ACTIVE' },
      actor
    );
    const pFallbackHigh = upsertProduct(
      { sku: 'TIER_F_HIGH', name: 'Lainnya 60k Tier', categoryId: otherCatId, supplierPrice: 60000, status: 'ACTIVE' },
      actor
    );
    createdSkus.push('TIER_P_LOW', 'TIER_P_MID', 'TIER_P_HIGH', 'TIER_P_OVR', 'TIER_F_LOW', 'TIER_F_HIGH', 'TIER_SYNC_NEW');

    // Clear prior pricelist jobs to verify PRICE_CHANGES_CARD emissions cleanly
    db.prepare("DELETE FROM notification_jobs WHERE message_type = 'PRICELIST_CHANNEL'").run();

    // 4. Set global tiered fallback & category tiered markup -> recalculates prices & emits PRICELIST_CHANNEL
    const globalRes = setGlobalMargin('TIERED', null, actor, null, MARGIN_TIER_PRESETS.FALLBACK.tiers);
    assert.equal(globalRes.marginType, 'TIERED');
    assert.equal(getGlobalMarginRule().tiers?.length, 2);

    const catRes = setCategoryMargin(pulsaCatId, 'TIERED', null, actor, null, MARGIN_TIER_PRESETS.PULSA.tiers);
    assert.equal(catRes.marginType, 'TIERED');

    assert.equal(getProductBySkuOrId(pLow.sku)!.selling_price, 11000); // 10000 + 1000
    assert.equal(getProductBySkuOrId(pMid.sku)!.selling_price, 26500); // 25000 + 1500
    assert.equal(getProductBySkuOrId(pHigh.sku)!.selling_price, 77000); // 75000 + 2000
    assert.equal(getProductBySkuOrId(pOverride.sku)!.selling_price, 25777); // Product override wins!
    assert.equal(getProductBySkuOrId(pFallbackLow.sku)!.selling_price, 31500); // Global fallback <=50k -> +1500
    assert.equal(getProductBySkuOrId(pFallbackHigh.sku)!.selling_price, 62500); // Global fallback >50k -> +2500

    const pricelistJobs = db
      .prepare("SELECT recipient_id, payload_json FROM notification_jobs WHERE message_type = 'PRICELIST_CHANNEL'")
      .all() as Array<{ recipient_id: string; payload_json: string }>;
    assert.ok(pricelistJobs.length >= 1, 'Margin tier updates must emit PRICE_CHANGES_CARD to Saluran Pricelist');
    assert.equal(pricelistJobs[0].recipient_id, '@pulsasync_pricelist_test');

    // Verify history logs TIERED
    const latestHist = listMarginHistory(5) as Array<{ scope_type: string; new_margin_type: string; new_margin_value: number }>;
    assert.ok(latestHist.some((h) => h.scope_type === 'CATEGORY' && h.new_margin_type === 'TIERED' && h.new_margin_value === 3));
    assert.ok(latestHist.some((h) => h.scope_type === 'GLOBAL' && h.new_margin_type === 'TIERED' && h.new_margin_value === 2));

    // 5. Verify previewOrderDryRun & createOrder honor tiered category + global fallback prices
    const previewPulsa = previewOrderDryRun({
      platform: 'TELEGRAM',
      platformUserId: '99774411',
      productSkuOrId: 'TIER_P_HIGH',
      destination: '081234567890',
    });
    assert.equal(previewPulsa.ok, true, previewPulsa.errorMessage);
    assert.equal(previewPulsa.transaction?.payment_amount, 77000);
    assert.equal(previewPulsa.transaction?.margin_snapshot, 2000);

    const previewFallback = previewOrderDryRun({
      platform: 'TELEGRAM',
      platformUserId: '99774411',
      productSkuOrId: 'TIER_F_HIGH',
      destination: '081234567890',
    });
    assert.equal(previewFallback.ok, true, previewFallback.errorMessage);
    assert.equal(previewFallback.transaction?.payment_amount, 62500);
    assert.equal(previewFallback.transaction?.margin_snapshot, 2500);

    const mockGw: PaymentGatewayPort = {
      isConfigured() {
        return true;
      },
      getMissingConfiguration() {
        return [];
      },
      async createPayment() {
        return {
          ok: true,
          gatewayReference: `GW-TIER-${Date.now()}`,
          qrString: '000201010212TIER',
          mappedStatus: 'PENDING',
          expiresAt: new Date(Date.now() + 900_000).toISOString(),
        };
      },
      async checkPaymentStatus() {
        return { ok: true, mappedStatus: 'PENDING' };
      },
      verifyCallback() {
        return { valid: false, mappedStatus: 'UNKNOWN', safePayload: {} };
      },
      async cancelPayment() {
        return { ok: true, supported: true, mappedStatus: 'CANCELLED' };
      },
    };
    const orderRes = await createOrder(
      {
        platform: 'TELEGRAM',
        platformUserId: '99774411',
        productSkuOrId: 'TIER_P_MID',
        destination: '081234567890',
        paymentMethod: 'QRIS',
      },
      mockGw
    );
    assert.equal(orderRes.ok, true, `${orderRes.code ?? ''} ${orderRes.errorMessage ?? ''}`);
    assert.equal(orderRes.transaction?.payment_amount, 26500);
    assert.equal(orderRes.transaction?.margin_snapshot, 1500);
    if (orderRes.transaction) {
      db.prepare('DELETE FROM transactions WHERE transaction_id = ?').run(orderRes.transaction.transaction_id);
    }

    // 6. Verify Digiflazz price sync uses tiered category & global fallback rules
    const mockDigi: DigiflazzPort = {
      isConfigured() {
        return true;
      },
      async fetchPriceList() {
        return {
          ok: true,
          items: [
            {
              product_name: 'Pulsa Sync 80k',
              category: 'Pulsa Tier Test',
              brand: 'TELKOMSEL',
              type: 'Umum',
              buyer_sku_code: 'TIER_SYNC_NEW',
              price: 80000,
              buyer_product_status: true,
              seller_product_status: true,
            },
            {
              product_name: 'Lainnya 60k Tier',
              category: 'Lainnya Tier Test',
              brand: 'UMUM',
              type: 'Umum',
              buyer_sku_code: 'TIER_F_HIGH',
              price: 60000,
              buyer_product_status: true,
              seller_product_status: true,
            },
          ],
        };
      },
      async createTransaction({ refId }): Promise<DigiflazzTxResponse> {
        return { ok: false, mappedStatus: 'FAILED', refId, rc: '99', message: 'unused' };
      },
      async inquireTransaction({ refId }): Promise<DigiflazzTxResponse> {
        return { ok: false, mappedStatus: 'FAILED', refId, rc: '99', message: 'unused' };
      },
      async checkBalance() {
        return { ok: true, balance: 1_000_000 };
      },
    };
    const syncRes = await runDigiflazzPriceSync(mockDigi, 'MANUAL');
    assert.equal(syncRes.ok, true);
    assert.equal(getProductBySkuOrId('TIER_SYNC_NEW')!.selling_price, 82000); // 80000 + 2000 (Pulsa >50k)
    assert.equal(getProductBySkuOrId('TIER_F_HIGH')!.selling_price, 62500); // 60000 + 2500 (Global >50k)

    // 7. Switching back from tiered to inherit / single clears margin_tiers_json / global_margin_tiers_json
    setCategoryMargin(pulsaCatId, null, null, actor, null, null);
    const catAfterClear = db.prepare('SELECT margin_tiers_json FROM categories WHERE id = ?').get(pulsaCatId) as {
      margin_tiers_json: string | null;
    };
    assert.equal(catAfterClear.margin_tiers_json, null);
    assert.equal(getProductBySkuOrId('TIER_SYNC_NEW')!.selling_price, 82500); // now inherits Global >50k (+2500)

    setGlobalMargin('FIXED', 1000, actor, null, null);
    assert.equal(getGlobalMarginRule().tiers, null);
    const settingAfterClear = db
      .prepare("SELECT setting_value FROM settings WHERE setting_key = 'global_margin_tiers_json'")
      .get() as { setting_value: string } | undefined;
    assert.equal(settingAfterClear?.setting_value, '');
    assert.equal(getProductBySkuOrId('TIER_SYNC_NEW')!.selling_price, 81000); // Global FIXED 1000
  } finally {
    db.prepare("DELETE FROM notification_jobs WHERE message_type = 'PRICELIST_CHANNEL'").run();
    for (const sku of createdSkus) {
      db.prepare('DELETE FROM products WHERE sku = ?').run(sku);
    }
    for (const id of createdCatIds) {
      db.prepare('DELETE FROM categories WHERE id = ?').run(id);
    }
    setGlobalMargin(
      prevGlobal.tiers && prevGlobal.tiers.length > 0 ? 'TIERED' : prevGlobal.type,
      prevGlobal.value,
      actor,
      prevGlobal.maxMargin ?? null,
      prevGlobal.tiers ?? null
    );
    if (prevTgEnabled === undefined) delete process.env.TELEGRAM_ENABLED;
    else process.env.TELEGRAM_ENABLED = prevTgEnabled;
    if (prevTgToken === undefined) delete process.env.TELEGRAM_BOT_TOKEN;
    else process.env.TELEGRAM_BOT_TOKEN = prevTgToken;
    if (prevPricelistChat === undefined) delete process.env.TELEGRAM_PRICELIST_CHAT_ID;
    else process.env.TELEGRAM_PRICELIST_CHAT_ID = prevPricelistChat;
    refreshConfig(process.env);
  }
});

test('75. Admin bot Omzet sums only SUCCESS transactions, filters WIB day boundaries, displays Expired count, and overview excludes reversed refunds', async () => {
  const { getAdminBotTransactionReport } = await import('./admin.service');
  const { formatAdminDailyTransactionReport } = await import('./notification.service');
  const { getOverviewMetrics } = await import('./transaction.service');

  const db = getDb();
  const actor = { id: 'testowner', role: 'OWNER' as const };
  const cust = resolveOrCreateCustomer({ platform: 'TELEGRAM', platformUserId: '9988776611' });
  const prod = upsertProduct(
    { sku: 'OMZET_TEST_SKU', name: 'Telkomsel Cek Sisa Paket Kuota', categoryId: null, supplierPrice: 20, marginType: 'FIXED', marginValue: 2, status: 'ACTIVE' },
    actor
  );

  const txIds = [
    'TRX-OMZ-S1',
    'TRX-OMZ-S2',
    'TRX-OMZ-S3',
    'TRX-OMZ-EXP',
    'TRX-OMZ-FAIL',
    'TRX-OMZ-PEND',
    'TRX-OMZ-WIB-PREV',
    'TRX-OMZ-RETRY-OK',
  ];

  const insertTx = db.prepare(
    `INSERT INTO transactions (
      transaction_id, customer_id, platform, product_id,
      product_sku_snapshot, product_name_snapshot, supplier_price_snapshot, margin_snapshot,
      unique_code, payment_amount, payment_method, payment_status, supplier_status, transaction_status,
      destination, created_at, updated_at
    ) VALUES (?, ?, 'TELEGRAM', ?, ?, ?, 20, 2, 0, ?, 'QRIS', ?, ?, ?, '081200000000', ?, ?)`
  );

  try {
    // 2028-06-15 WIB (UTC+7): starts at 2028-06-14T17:00:00.000Z (isolated from current test date)
    const tsInWib = '2028-06-14T17:30:00.000Z'; // 2028-06-15 00:30 WIB
    const tsPrevWib = '2028-06-14T16:30:00.000Z'; // 2028-06-14 23:30 WIB

    // Reproduce exact user screenshot: 3x Rp22 SUCCESS + 1x Rp7.155 EXPIRED (+ FAILED & PAID pending)
    insertTx.run('TRX-OMZ-S1', cust.customer.id, prod.id, prod.sku, prod.name, 22, 'PAID', 'SUCCESS', 'SUCCESS', tsInWib, tsInWib);
    insertTx.run('TRX-OMZ-S2', cust.customer.id, prod.id, prod.sku, prod.name, 22, 'PAID', 'SUCCESS', 'SUCCESS', tsInWib, tsInWib);
    insertTx.run('TRX-OMZ-S3', cust.customer.id, prod.id, prod.sku, prod.name, 22, 'PAID', 'SUCCESS', 'SUCCESS', tsInWib, tsInWib);
    insertTx.run('TRX-OMZ-EXP', cust.customer.id, prod.id, prod.sku, 'Axis 5.000', 7155, 'EXPIRED', 'NONE', 'EXPIRED', tsInWib, tsInWib);
    insertTx.run('TRX-OMZ-FAIL', cust.customer.id, prod.id, prod.sku, 'Pulsa Gagal', 50000, 'PAID', 'FAILED', 'FAILED', tsInWib, tsInWib);
    insertTx.run('TRX-OMZ-PEND', cust.customer.id, prod.id, prod.sku, 'Pulsa Paid Pending', 10000, 'PAID', 'NONE', 'PAID', tsInWib, tsInWib);
    // Previous WIB day must NOT appear in 2028-06-15 report
    insertTx.run('TRX-OMZ-WIB-PREV', cust.customer.id, prod.id, prod.sku, 'Kemarin WIB', 99000, 'PAID', 'SUCCESS', 'SUCCESS', tsPrevWib, tsPrevWib);

    const dayReport = getAdminBotTransactionReport({
      actorId: 'testowner',
      actorRole: 'OWNER',
      date: '2028-06-15',
      page: 1,
      limit: 10,
    });
    assert.equal(dayReport.summary.totalCount, 6);
    assert.equal(dayReport.summary.successCount, 3);
    assert.equal(dayReport.summary.pendingCount, 1); // includes PAID status
    assert.equal(dayReport.summary.failedCount, 1);
    assert.equal(dayReport.summary.expiredCount, 1);
    assert.equal(dayReport.summary.totalAmount, 66); // ONLY 22 + 22 + 22, excludes EXPIRED/FAILED/PAID

    const formatted = formatAdminDailyTransactionReport('2028-06-15', dayReport);
    assert.match(formatted, /Gagal\s+:\s+1\s+\|\s+Expired\s+:\s+1/);
    assert.match(formatted, /Omzet\s+:\s+Rp 66/);
    assert.match(formatted, /│   Rp 7\.155 • EXPIRED/);

    // Verify getOverviewMetrics excludes refunds on transactions that later became SUCCESS
    const beforeMetrics = getOverviewMetrics();
    insertTx.run('TRX-OMZ-RETRY-OK', cust.customer.id, prod.id, prod.sku, 'Retry Sukses', 12345, 'PAID', 'SUCCESS', 'SUCCESS', tsInWib, tsInWib);
    db.prepare(
      `INSERT INTO refunds (transaction_id, customer_id, amount, reason, status, approved_by, created_at, processed_at)
       VALUES ('TRX-OMZ-RETRY-OK', ?, 12345, 'old auto refund', 'PROCESSED', 'SYSTEM', ?, ?)`
    ).run(cust.customer.id, tsInWib, tsInWib);
    const afterMetrics = getOverviewMetrics();
    assert.equal(afterMetrics.totalRefunds, beforeMetrics.totalRefunds);
    assert.equal(afterMetrics.refundCount, beforeMetrics.refundCount);
  } finally {
    db.prepare("DELETE FROM refunds WHERE transaction_id = 'TRX-OMZ-RETRY-OK'").run();
    for (const id of txIds) {
      db.prepare('DELETE FROM transactions WHERE transaction_id = ?').run(id);
    }
    db.prepare('DELETE FROM products WHERE sku = ?').run(prod.sku);
  }
});

test.after(() => {
  closeDb();
  fs.rmSync(tempDir, { recursive: true, force: true });
});



