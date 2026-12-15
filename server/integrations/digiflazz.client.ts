import crypto from 'node:crypto';
import { config } from '../config/env';
import { logger } from '../logging/logger';
import { reportDigiflazzIpRejection } from '../services/outbound-ip-monitor.service';

export interface DigiflazzPriceItem {
  buyer_sku_code: string;
  product_name: string;
  category: string;
  brand: string;
  type: string;
  price: number;
  buyer_product_status: boolean;
  seller_product_status: boolean;
  unlimited_stock?: boolean;
  stock?: number;
  desc?: string | null;
}

export type DigiflazzMappedStatus = 'SUCCESS' | 'PENDING' | 'FAILED' | 'UNKNOWN';

export interface DigiflazzTxResponse {
  ok: boolean;
  mappedStatus: DigiflazzMappedStatus;
  refId: string;
  rc?: string;
  rawStatus?: string;
  sn?: string;
  message?: string;
  price?: number;
  errorMessage?: string;
}

export interface DigiflazzDepositResult {
  ok: boolean;
  rc?: string;
  bank?: string;
  paymentMethod?: string;
  accountNo?: string;
  notes?: string;
  amount?: number;
  errorMessage?: string;
}

export interface DigiflazzPort {
  isConfigured(): boolean;
  fetchPriceList(): Promise<{ ok: boolean; items: DigiflazzPriceItem[]; errorMessage?: string }>;
  createTransaction(params: {
    sku: string;
    destination: string;
    refId: string;
  }): Promise<DigiflazzTxResponse>;
  inquireTransaction(params: {
    sku: string;
    destination: string;
    refId: string;
  }): Promise<DigiflazzTxResponse>;
  checkBalance(): Promise<{ ok: boolean; balance?: number; errorMessage?: string }>;
  createDeposit?(params: {
    amount: number;
    bank: string;
    ownerName: string;
  }): Promise<DigiflazzDepositResult>;
}

export function mapDigiflazzStatus(rawStatus?: string): DigiflazzMappedStatus {
  const normalized = (rawStatus || '').trim().toLowerCase();
  if (normalized === 'sukses' || normalized === 'success') return 'SUCCESS';
  if (normalized === 'pending') return 'PENDING';
  if (normalized === 'gagal' || normalized === 'failed') return 'FAILED';
  return 'UNKNOWN';
}

// Digiflazz definitive pre-execution / validation rejection response codes (never 03=Pending, 47=Duplicate/Exists, 99=Router Issue)
const DEFINITIVE_DIGIFLAZZ_REJECTION_RCS = new Set([
  '40', '41', '42', '43', '44', '45', '46', '49',
  '50', '51', '52', '53', '54', '55', '56', '57', '58', '59',
  '60', '61', '62', '63', '64', '65', '66', '67', '68', '69',
  '70', '71', '72', '73', '74',
  '80', '81', '82', '83', '84', '85', '86',
]);

function formatDigiflazzErrorMessage(params: {
  httpStatus: number;
  rc?: string;
  message?: string;
}): string {
  const rcPart = params.rc ? `RC ${params.rc}` : '';
  const msgPart = (params.message || '').trim();
  if (rcPart && msgPart) {
    return `[${rcPart}] ${msgPart}`;
  }
  if (msgPart) {
    return params.httpStatus >= 400 ? `Digiflazz HTTP ${params.httpStatus}: ${msgPart}` : msgPart;
  }
  if (rcPart) {
    return `Digiflazz HTTP ${params.httpStatus} [${rcPart}]`;
  }
  return `Digiflazz HTTP ${params.httpStatus}`;
}

export class DigiflazzClient implements DigiflazzPort {
  isConfigured(): boolean {
    return Boolean(config.digiflazz.username && config.digiflazz.apiKey);
  }

  private sign(suffix: string): string {
    return crypto
      .createHash('md5')
      .update(`${config.digiflazz.username}${config.digiflazz.apiKey}${suffix}`)
      .digest('hex');
  }

  private async postJsonRaw<T>(
    endpointPath: string,
    payload: Record<string, unknown>
  ): Promise<{ httpOk: boolean; httpStatus: number; body: T | null; rawText?: string }> {
    const url = `${config.digiflazz.baseUrl}${endpointPath}`;
    const response = await fetch(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(config.digiflazz.timeoutMs),
    });

    const rawText = await response.text().catch(() => '');
    let parsed: T | null = null;
    if (rawText) {
      try {
        parsed = JSON.parse(rawText) as T;
      } catch {
        parsed = null;
      }
    }

    return {
      httpOk: response.ok,
      httpStatus: response.status,
      body: parsed,
      rawText: rawText ? rawText.slice(0, 300) : undefined,
    };
  }

  async fetchPriceList(): Promise<{ ok: boolean; items: DigiflazzPriceItem[]; errorMessage?: string }> {
    if (!this.isConfigured()) {
      return {
        ok: false,
        items: [],
        errorMessage: 'Kredensial Digiflazz (DIGIFLAZZ_USERNAME / DIGIFLAZZ_API_KEY) belum dikonfigurasi',
      };
    }

    try {
      const res = await this.postJsonRaw<{
        message?: string;
        data?: DigiflazzPriceItem[] | { message?: string; rc?: string };
      }>('/price-list', {
        cmd: 'prepaid',
        username: config.digiflazz.username,
        sign: this.sign('pricelist'),
      });

      if (!res.httpOk || !res.body || !Array.isArray(res.body.data)) {
        const dataObj =
          res.body?.data && !Array.isArray(res.body.data) ? res.body.data : undefined;
        reportDigiflazzIpRejection(dataObj?.rc, dataObj?.message || res.body?.message || res.rawText);
        const msg = formatDigiflazzErrorMessage({
          httpStatus: res.httpStatus,
          rc: dataObj?.rc,
          message: dataObj?.message || res.body?.message || res.rawText || 'Format respons price-list Digiflazz tidak valid',
        });
        logger.warn('Digiflazz fetchPriceList failed', {
          service: 'digiflazz',
          details: { httpStatus: res.httpStatus, error: msg },
        });
        return { ok: false, items: [], errorMessage: msg };
      }

      return { ok: true, items: res.body.data };
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Gagal mengambil price list Digiflazz';
      logger.error('Digiflazz fetchPriceList failed', {
        service: 'digiflazz',
        details: { error: msg },
      });
      return { ok: false, items: [], errorMessage: msg };
    }
  }

  private async sendTxRequest(params: {
    sku: string;
    destination: string;
    refId: string;
  }): Promise<DigiflazzTxResponse> {
    if (!this.isConfigured()) {
      return {
        ok: false,
        mappedStatus: 'UNKNOWN',
        refId: params.refId,
        errorMessage: 'Kredensial Digiflazz belum dikonfigurasi',
      };
    }

    try {
      const res = await this.postJsonRaw<{
        message?: string;
        rc?: string;
        status?: string;
        data?: {
          ref_id?: string;
          status?: string;
          rc?: string;
          sn?: string;
          message?: string;
          price?: number;
        };
      }>('/transaction', {
        username: config.digiflazz.username,
        buyer_sku_code: params.sku,
        customer_no: params.destination,
        ref_id: params.refId,
        sign: this.sign(params.refId),
      });

      const d = res.body?.data && typeof res.body.data === 'object' ? res.body.data : undefined;
      const rc = d?.rc ?? res.body?.rc;
      const rawStatus = d?.status ?? res.body?.status;
      const rawMessage = d?.message ?? res.body?.message ?? (!res.body ? res.rawText : undefined);

      if (!d && !res.body) {
        const msg = formatDigiflazzErrorMessage({ httpStatus: res.httpStatus, message: rawMessage });
        logger.warn('Digiflazz empty/non-JSON response; marking UNKNOWN', {
          service: 'digiflazz',
          transactionId: params.refId,
          details: { httpStatus: res.httpStatus, error: msg },
        });
        return {
          ok: false,
          mappedStatus: 'UNKNOWN',
          refId: params.refId,
          errorMessage: msg,
        };
      }

      let mappedStatus = mapDigiflazzStatus(rawStatus);
      // Guard: RC 99 = Digiflazz router/server issue (never treat as definitive FAILED); RC 03 = Pending
      if (rc === '99') {
        mappedStatus = 'UNKNOWN';
      } else if (rc === '03' && mappedStatus === 'UNKNOWN') {
        mappedStatus = 'PENDING';
      } else if (
        mappedStatus === 'UNKNOWN' &&
        res.httpStatus >= 400 &&
        res.httpStatus < 500 &&
        rc &&
        DEFINITIVE_DIGIFLAZZ_REJECTION_RCS.has(String(rc).trim())
      ) {
        mappedStatus = 'FAILED';
      }

      const formattedMsg = formatDigiflazzErrorMessage({
        httpStatus: res.httpStatus,
        rc,
        message: rawMessage,
      });

      if (!res.httpOk || mappedStatus !== 'SUCCESS') {
        reportDigiflazzIpRejection(rc, rawMessage);
        logger.warn('Digiflazz transaction/inquiry response', {
          service: 'digiflazz',
          transactionId: params.refId,
          details: {
            httpStatus: res.httpStatus,
            mappedStatus,
            rawStatus: rawStatus || null,
            rc: rc || null,
            message: formattedMsg,
          },
        });
      }

      return {
        ok: mappedStatus !== 'UNKNOWN',
        mappedStatus,
        refId: d?.ref_id || params.refId,
        rc,
        rawStatus,
        sn: d?.sn ? String(d.sn).slice(0, 200) : undefined,
        message: (mappedStatus === 'FAILED' || mappedStatus === 'UNKNOWN'
          ? formattedMsg
          : rawMessage || 'Sukses'
        ).slice(0, 250),
        price: typeof d?.price === 'number' ? d.price : undefined,
        errorMessage: mappedStatus === 'UNKNOWN' ? formattedMsg.slice(0, 250) : undefined,
      };
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Digiflazz request error';
      logger.warn('Digiflazz transaction/inquiry error; marking UNKNOWN', {
        service: 'digiflazz',
        transactionId: params.refId,
        details: { error: msg },
      });
      return {
        ok: false,
        mappedStatus: 'UNKNOWN',
        refId: params.refId,
        errorMessage: msg,
      };
    }
  }

  async createTransaction(params: {
    sku: string;
    destination: string;
    refId: string;
  }): Promise<DigiflazzTxResponse> {
    return this.sendTxRequest(params);
  }

  async inquireTransaction(params: {
    sku: string;
    destination: string;
    refId: string;
  }): Promise<DigiflazzTxResponse> {
    // Per official Digiflazz v1 docs, calling /transaction with the same ref_id performs an idempotent status inquiry
    return this.sendTxRequest(params);
  }

  async checkBalance(): Promise<{ ok: boolean; balance?: number; errorMessage?: string }> {
    if (!this.isConfigured()) {
      return { ok: false, errorMessage: 'Kredensial Digiflazz belum dikonfigurasi' };
    }
    try {
      const res = await this.postJsonRaw<{
        message?: string;
        data?: { deposit?: number; message?: string; rc?: string };
      }>('/cek-saldo', {
        cmd: 'deposit',
        username: config.digiflazz.username,
        sign: this.sign('depo'),
      });
      if (res.httpOk && typeof res.body?.data?.deposit === 'number') {
        return { ok: true, balance: res.body.data.deposit };
      }
      reportDigiflazzIpRejection(
        res.body?.data?.rc,
        res.body?.data?.message || res.body?.message || res.rawText
      );
      return {
        ok: false,
        errorMessage: formatDigiflazzErrorMessage({
          httpStatus: res.httpStatus,
          rc: res.body?.data?.rc,
          message: res.body?.data?.message || res.body?.message || res.rawText || 'Saldo tidak tersedia',
        }),
      };
    } catch (err) {
      return { ok: false, errorMessage: err instanceof Error ? err.message : 'Cek saldo gagal' };
    }
  }

  async createDeposit(params: {
    amount: number;
    bank: string;
    ownerName: string;
  }): Promise<DigiflazzDepositResult> {
    if (!this.isConfigured()) {
      return { ok: false, errorMessage: 'Kredensial Digiflazz belum dikonfigurasi' };
    }

    try {
      const res = await this.postJsonRaw<{
        message?: string;
        rc?: string;
        data?: {
          rc?: string;
          bank?: string;
          payment_method?: string;
          account_no?: string;
          notes?: string;
          amount?: number;
          message?: string;
        };
      }>('/deposit', {
        username: config.digiflazz.username,
        amount: Math.round(params.amount),
        Bank: params.bank,
        owner_name: params.ownerName,
        sign: this.sign('deposit'),
      });

      const d = res.body?.data;
      const rc = d?.rc ?? res.body?.rc;
      const transferAmount = Number(d?.amount);

      if (res.httpOk && d && (!rc || rc === '00') && Number.isFinite(transferAmount) && transferAmount > 0) {
        return {
          ok: true,
          rc: rc || '00',
          bank: d.bank || params.bank,
          paymentMethod: d.payment_method || 'Bank Transfer',
          accountNo: d.account_no ? String(d.account_no).trim() : undefined,
          notes: d.notes ? String(d.notes).trim() : undefined,
          amount: Math.round(transferAmount),
        };
      }

      reportDigiflazzIpRejection(
        rc,
        d?.message || res.body?.message || res.rawText
      );
      const errorMessage = formatDigiflazzErrorMessage({
        httpStatus: res.httpStatus,
        rc,
        message: d?.message || res.body?.message || res.rawText || 'Permintaan tiket deposit Digiflazz gagal',
      });
      logger.warn('Digiflazz createDeposit failed', {
        service: 'digiflazz',
        details: { httpStatus: res.httpStatus, rc: rc || null, bank: params.bank, error: errorMessage },
      });
      return {
        ok: false,
        rc,
        errorMessage,
      };
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Gagal menghubungi API deposit Digiflazz';
      logger.warn('Digiflazz createDeposit network error', {
        service: 'digiflazz',
        details: { bank: params.bank, error: msg },
      });
      return { ok: false, errorMessage: msg };
    }
  }
}

export const defaultDigiflazzClient = new DigiflazzClient();

export interface ParsedDigiflazzWebhook {
  event: string;
  isPing: boolean;
  refId?: string;
  customerNo?: string;
  sku?: string;
  mappedStatus: DigiflazzMappedStatus;
  rawStatus?: string;
  rc?: string;
  sn?: string;
  message?: string;
  price?: number;
}

export function verifyDigiflazzWebhookSignature(
  rawBody: string,
  signatureHeader: string | string[] | undefined,
  secret: string
): boolean {
  const cleanSecret = secret.trim();
  if (!cleanSecret) return false;

  const rawHeader = Array.isArray(signatureHeader) ? signatureHeader[0] : signatureHeader;
  const candidateHex = (rawHeader || '')
    .trim()
    .replace(/^sha1=/i, '')
    .toLowerCase();
  if (!/^[a-f0-9]{40}$/.test(candidateHex)) {
    return false;
  }

  const expectedHex = crypto
    .createHmac('sha1', cleanSecret)
    .update(rawBody, 'utf8')
    .digest('hex')
    .toLowerCase();

  const a = Buffer.from(candidateHex, 'hex');
  const b = Buffer.from(expectedHex, 'hex');
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

export function parseDigiflazzWebhookPayload(
  headers: Record<string, string | string[] | undefined>,
  parsedBody: unknown
): ParsedDigiflazzWebhook {
  const rawEventHeader = headers['x-digiflazz-event'] ?? headers['X-Digiflazz-Event'];
  const event = (Array.isArray(rawEventHeader) ? rawEventHeader[0] : rawEventHeader || 'update')
    .trim()
    .toLowerCase();

  const obj =
    parsedBody && typeof parsedBody === 'object' && !Array.isArray(parsedBody)
      ? (parsedBody as Record<string, unknown>)
      : {};
  const data =
    obj.data && typeof obj.data === 'object' && !Array.isArray(obj.data)
      ? (obj.data as Record<string, unknown>)
      : obj;

  const pickStr = (val: unknown, maxLen = 250): string | undefined => {
    if (typeof val === 'string' && val.trim()) return val.trim().slice(0, maxLen);
    if (typeof val === 'number' && Number.isFinite(val)) return String(val);
    return undefined;
  };

  const refId = pickStr(data.ref_id, 100);
  if (event === 'ping' || (!refId && ('hook_id' in obj || 'zen' in obj || 'hook' in obj))) {
    return {
      event: event || 'ping',
      isPing: true,
      mappedStatus: 'UNKNOWN',
    };
  }

  const rawStatus = pickStr(data.status, 50);
  const rc = pickStr(data.rc, 20);
  const rawMessage = pickStr(data.message, 250);
  const sn = pickStr(data.sn, 200);
  const sku = pickStr(data.buyer_sku_code, 80);
  const customerNo = pickStr(data.customer_no, 80);
  const price =
    typeof data.price === 'number' && Number.isFinite(data.price) ? data.price : undefined;

  let mappedStatus = mapDigiflazzStatus(rawStatus);
  if (rc === '99') {
    mappedStatus = 'UNKNOWN';
  } else if (rc === '03' && mappedStatus === 'UNKNOWN') {
    mappedStatus = 'PENDING';
  } else if (
    mappedStatus === 'UNKNOWN' &&
    rc &&
    DEFINITIVE_DIGIFLAZZ_REJECTION_RCS.has(String(rc).trim())
  ) {
    mappedStatus = 'FAILED';
  }

  const formattedMsg =
    mappedStatus === 'FAILED' || mappedStatus === 'UNKNOWN'
      ? formatDigiflazzErrorMessage({ httpStatus: 200, rc, message: rawMessage })
      : rawMessage || 'Sukses';

  return {
    event: event || 'update',
    isPing: false,
    refId,
    customerNo,
    sku,
    mappedStatus,
    rawStatus,
    rc,
    sn,
    message: formattedMsg.slice(0, 250),
    price,
  };
}
