import crypto from 'node:crypto';
import http from 'node:http';
import https from 'node:https';
import type { Telegraf } from 'telegraf';
import QRCode from 'qrcode';
import { logger } from '../logging/logger';
import { appendRawFormatToQrisUrl, fetchQrisImageBuffer } from '../integrations/qris-image';
import { toTelegramHtml } from './bot-messages';

export interface ParsedTelegramTarget {
  chatId: string;
  threadId?: number;
}

/**
 * Parses a Telegram target in either plain `chatId` form (e.g. `-1001234567890` or `@channel`)
 * or topic form `chatId:threadId` (e.g. `-1001234567890:42`).
 */
export function parseTelegramTarget(raw: string | number): ParsedTelegramTarget {
  const clean = String(raw ?? '').trim();
  const match = /^(-?\d+|@[A-Za-z0-9_]+):(\d+)$/.exec(clean);
  if (match) {
    const parsedThread = Number(match[2]);
    if (Number.isInteger(parsedThread) && parsedThread > 0) {
      return { chatId: match[1], threadId: parsedThread };
    }
    return { chatId: match[1] };
  }
  return { chatId: clean };
}

function detectImageMeta(buf: Buffer, defaultBase = 'image'): { filename: string; mimeType: string } {
  if (buf.length >= 8 && buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) {
    return { filename: `${defaultBase}.png`, mimeType: 'image/png' };
  }
  if (buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) {
    return { filename: `${defaultBase}.jpg`, mimeType: 'image/jpeg' };
  }
  if (
    buf.length >= 12 &&
    buf.subarray(0, 4).toString('ascii') === 'RIFF' &&
    buf.subarray(8, 12).toString('ascii') === 'WEBP'
  ) {
    return { filename: `${defaultBase}.webp`, mimeType: 'image/webp' };
  }
  if (buf.length >= 6 && buf.subarray(0, 3).toString('ascii') === 'GIF') {
    return { filename: `${defaultBase}.gif`, mimeType: 'image/gif' };
  }
  return { filename: `${defaultBase}.png`, mimeType: 'image/png' };
}

function buildTelegramMultipartBody(params: {
  chatId: string | number;
  messageThreadId?: number;
  caption: string;
  parseMode?: 'HTML';
  imageBuffer: Buffer;
  filename: string;
  mimeType: string;
  inlineReplyMarkup?: unknown;
}): { boundary: string; body: Buffer } {
  const boundary = `----PPOBTelegramQRIS${crypto.randomBytes(16).toString('hex')}`;
  const chunks: Buffer[] = [];

  const pushTextField = (name: string, value: string) => {
    chunks.push(
      Buffer.from(
        `--${boundary}\r\nContent-Disposition: form-data; name="${name}"\r\n\r\n${value}\r\n`,
        'utf8'
      )
    );
  };

  pushTextField('chat_id', String(params.chatId));
  if (params.messageThreadId && params.messageThreadId > 0) {
    pushTextField('message_thread_id', String(params.messageThreadId));
  }
  if (params.caption) {
    pushTextField('caption', params.caption);
    if (params.parseMode) {
      pushTextField('parse_mode', params.parseMode);
    }
  }
  if (params.inlineReplyMarkup !== undefined) {
    pushTextField(
      'reply_markup',
      typeof params.inlineReplyMarkup === 'string'
        ? params.inlineReplyMarkup
        : JSON.stringify(params.inlineReplyMarkup)
    );
  }

  chunks.push(
    Buffer.from(
      `--${boundary}\r\nContent-Disposition: form-data; name="photo"; filename="${params.filename}"\r\nContent-Type: ${params.mimeType}\r\n\r\n`,
      'utf8'
    )
  );
  chunks.push(params.imageBuffer);
  chunks.push(Buffer.from(`\r\n--${boundary}--\r\n`, 'utf8'));

  return { boundary, body: Buffer.concat(chunks) };
}

export async function sendTelegramPhotoDirectIpv4(params: {
  apiRoot?: string;
  token: string;
  chatId: string | number;
  messageThreadId?: number;
  caption: string;
  parseMode?: 'HTML';
  imageBuffer: Buffer;
  filename: string;
  mimeType: string;
  inlineReplyMarkup?: unknown;
  family?: 4 | 6;
}): Promise<number> {
  const baseRoot = (params.apiRoot || 'https://api.telegram.org').replace(/\/+$/, '');
  const endpointUrl = new URL(`${baseRoot}/bot${params.token}/sendPhoto`);
  const parsedTarget = parseTelegramTarget(params.chatId);
  const resolvedThreadId = params.messageThreadId ?? parsedTarget.threadId;
  const { boundary, body } = buildTelegramMultipartBody({
    chatId: parsedTarget.chatId,
    messageThreadId: resolvedThreadId,
    caption: params.caption,
    parseMode: params.parseMode,
    imageBuffer: params.imageBuffer,
    filename: params.filename,
    mimeType: params.mimeType,
    inlineReplyMarkup: params.inlineReplyMarkup,
  });

  return new Promise<number>((resolve, reject) => {
    const isHttp = endpointUrl.protocol === 'http:';
    const requestFn = isHttp ? http.request : https.request;
    const req = requestFn(
      {
        protocol: endpointUrl.protocol,
        hostname: endpointUrl.hostname,
        port: endpointUrl.port || (isHttp ? 80 : 443),
        path: `${endpointUrl.pathname}${endpointUrl.search}`,
        method: 'POST',
        agent: false,
        family: params.family ?? 4,
        timeout: 30_000,
        headers: {
          'Content-Type': `multipart/form-data; boundary=${boundary}`,
          'Content-Length': body.length,
          Connection: 'close',
        },
      },
      (res) => {
        const resChunks: Buffer[] = [];
        res.on('data', (chunk: Buffer) => resChunks.push(chunk));
        res.on('end', () => {
          const raw = Buffer.concat(resChunks).toString('utf8');
          try {
            const parsed = JSON.parse(raw) as {
              ok?: boolean;
              description?: string;
              result?: { message_id?: number };
            };
            if (!res.statusCode || res.statusCode >= 400 || !parsed.ok || !parsed.result?.message_id) {
              reject(new Error(parsed.description || `Telegram HTTP ${res.statusCode || 500}`));
              return;
            }
            resolve(parsed.result.message_id);
          } catch {
            reject(new Error(`Invalid Telegram sendPhoto response (HTTP ${res.statusCode || 500})`));
          }
        });
      }
    );

    req.on('timeout', () => {
      req.destroy(new Error('Telegram sendPhoto IPv4 timeout'));
    });
    req.on('error', (err) => {
      err.message = err.message.replace(/\/(bot|user)(\d+):[^/]+\//g, '/$1$2:[REDACTED]/');
      reject(err);
    });
    req.write(body);
    req.end();
  });
}

function buildTelegramDocumentMultipartBody(params: {
  chatId: string | number;
  messageThreadId?: number;
  caption?: string;
  parseMode?: 'HTML';
  documentBuffer: Buffer;
  filename: string;
  mimeType: string;
}): { boundary: string; body: Buffer } {
  const boundary = `----PPOBTelegramDoc${crypto.randomBytes(16).toString('hex')}`;
  const chunks: Buffer[] = [];

  const pushTextField = (name: string, value: string) => {
    chunks.push(
      Buffer.from(
        `--${boundary}\r\nContent-Disposition: form-data; name="${name}"\r\n\r\n${value}\r\n`,
        'utf8'
      )
    );
  };

  pushTextField('chat_id', String(params.chatId));
  if (params.messageThreadId && params.messageThreadId > 0) {
    pushTextField('message_thread_id', String(params.messageThreadId));
  }
  if (params.caption) {
    pushTextField('caption', params.caption);
    if (params.parseMode) {
      pushTextField('parse_mode', params.parseMode);
    }
  }

  const safeFilename = params.filename.replace(/["\r\n\\]/g, '_');
  chunks.push(
    Buffer.from(
      `--${boundary}\r\nContent-Disposition: form-data; name="document"; filename="${safeFilename}"\r\nContent-Type: ${params.mimeType}\r\n\r\n`,
      'utf8'
    )
  );
  chunks.push(params.documentBuffer);
  chunks.push(Buffer.from(`\r\n--${boundary}--\r\n`, 'utf8'));

  return { boundary, body: Buffer.concat(chunks) };
}

export async function sendTelegramDocumentDirectIpv4(params: {
  apiRoot?: string;
  token: string;
  chatId: string | number;
  messageThreadId?: number;
  caption?: string;
  parseMode?: 'HTML';
  documentBuffer: Buffer;
  filename: string;
  mimeType?: string;
  family?: 4 | 6;
  timeoutMs?: number;
}): Promise<number> {
  const baseRoot = (params.apiRoot || 'https://api.telegram.org').replace(/\/+$/, '');
  const endpointUrl = new URL(`${baseRoot}/bot${params.token}/sendDocument`);
  const parsedTarget = parseTelegramTarget(params.chatId);
  const resolvedThreadId = params.messageThreadId ?? parsedTarget.threadId;
  const { boundary, body } = buildTelegramDocumentMultipartBody({
    chatId: parsedTarget.chatId,
    messageThreadId: resolvedThreadId,
    caption: params.caption,
    parseMode: params.parseMode,
    documentBuffer: params.documentBuffer,
    filename: params.filename,
    mimeType: params.mimeType || 'application/octet-stream',
  });

  return new Promise<number>((resolve, reject) => {
    const isHttp = endpointUrl.protocol === 'http:';
    const requestFn = isHttp ? http.request : https.request;
    const req = requestFn(
      {
        protocol: endpointUrl.protocol,
        hostname: endpointUrl.hostname,
        port: endpointUrl.port || (isHttp ? 80 : 443),
        path: `${endpointUrl.pathname}${endpointUrl.search}`,
        method: 'POST',
        agent: false,
        family: params.family ?? 4,
        timeout: params.timeoutMs ?? 60_000,
        headers: {
          'Content-Type': `multipart/form-data; boundary=${boundary}`,
          'Content-Length': body.length,
          Connection: 'close',
        },
      },
      (res) => {
        const resChunks: Buffer[] = [];
        res.on('data', (chunk: Buffer) => resChunks.push(chunk));
        res.on('end', () => {
          const raw = Buffer.concat(resChunks).toString('utf8');
          try {
            const parsed = JSON.parse(raw) as {
              ok?: boolean;
              description?: string;
              result?: { message_id?: number };
            };
            if (!res.statusCode || res.statusCode >= 400 || !parsed.ok || !parsed.result?.message_id) {
              reject(new Error(parsed.description || `Telegram HTTP ${res.statusCode || 500}`));
              return;
            }
            resolve(parsed.result.message_id);
          } catch {
            reject(new Error(`Invalid Telegram sendDocument response (HTTP ${res.statusCode || 500})`));
          }
        });
      }
    );

    req.on('timeout', () => {
      req.destroy(new Error('Telegram sendDocument IPv4 timeout'));
    });
    req.on('error', (err) => {
      err.message = err.message.replace(/\/(bot|user)(\d+):[^/]+\//g, '/$1$2:[REDACTED]/');
      reject(err);
    });
    req.write(body);
    req.end();
  });
}

export async function sendTelegramMessageDirectIpv4(params: {
  apiRoot?: string;
  token: string;
  chatId: string | number;
  messageThreadId?: number;
  text: string;
  parseMode?: 'HTML';
  family?: 4 | 6;
  timeoutMs?: number;
}): Promise<number> {
  const baseRoot = (params.apiRoot || 'https://api.telegram.org').replace(/\/+$/, '');
  const endpointUrl = new URL(`${baseRoot}/bot${params.token}/sendMessage`);
  const parsedTarget = parseTelegramTarget(params.chatId);
  const resolvedThreadId = params.messageThreadId ?? parsedTarget.threadId;
  const payload = JSON.stringify({
    chat_id: parsedTarget.chatId,
    ...(resolvedThreadId && resolvedThreadId > 0 ? { message_thread_id: resolvedThreadId } : {}),
    text: params.text,
    ...(params.parseMode ? { parse_mode: params.parseMode } : {}),
  });
  const body = Buffer.from(payload, 'utf8');

  return new Promise<number>((resolve, reject) => {
    const isHttp = endpointUrl.protocol === 'http:';
    const requestFn = isHttp ? http.request : https.request;
    const req = requestFn(
      {
        protocol: endpointUrl.protocol,
        hostname: endpointUrl.hostname,
        port: endpointUrl.port || (isHttp ? 80 : 443),
        path: `${endpointUrl.pathname}${endpointUrl.search}`,
        method: 'POST',
        agent: false,
        family: params.family ?? 4,
        timeout: params.timeoutMs ?? 20_000,
        headers: {
          'Content-Type': 'application/json',
          'Content-Length': body.length,
          Connection: 'close',
        },
      },
      (res) => {
        const resChunks: Buffer[] = [];
        res.on('data', (chunk: Buffer) => resChunks.push(chunk));
        res.on('end', () => {
          const raw = Buffer.concat(resChunks).toString('utf8');
          try {
            const parsed = JSON.parse(raw) as {
              ok?: boolean;
              description?: string;
              result?: { message_id?: number };
            };
            if (!res.statusCode || res.statusCode >= 400 || !parsed.ok || !parsed.result?.message_id) {
              reject(new Error(parsed.description || `Telegram HTTP ${res.statusCode || 500}`));
              return;
            }
            resolve(parsed.result.message_id);
          } catch {
            reject(new Error(`Invalid Telegram sendMessage response (HTTP ${res.statusCode || 500})`));
          }
        });
      }
    );

    req.on('timeout', () => {
      req.destroy(new Error('Telegram sendMessage IPv4 timeout'));
    });
    req.on('error', (err) => {
      err.message = err.message.replace(/\/(bot|user)(\d+):[^/]+\//g, '/$1$2:[REDACTED]/');
      reject(err);
    });
    req.write(body);
    req.end();
  });
}

export async function uploadPhotoResilient(
  bot: Telegraf,
  chatId: string | number,
  imageBuffer: Buffer,
  caption: string,
  replyMarkup?: Parameters<Telegraf['telegram']['sendMessage']>[2],
  defaultBase = 'qris'
): Promise<number> {
  const { filename, mimeType } = detectImageMeta(imageBuffer, defaultBase);
  // Truncate raw text BEFORE HTML conversion so <code>/<b>/<i> tags are never cut mid-tag
  const rawSafeCaption = caption.length > 860 ? `${caption.slice(0, 857)}...` : caption;
  const htmlCaptionCandidate = toTelegramHtml(rawSafeCaption);
  const useHtml = htmlCaptionCandidate.length <= 1020;
  const finalCaption = useHtml
    ? htmlCaptionCandidate
    : caption.length > 1000
      ? `${caption.slice(0, 997)}...`
      : caption;
  const parseMode: 'HTML' | undefined = useHtml ? 'HTML' : undefined;
  const inlineReplyMarkup =
    replyMarkup && typeof replyMarkup === 'object' && 'reply_markup' in replyMarkup
      ? (replyMarkup as { reply_markup?: unknown }).reply_markup
      : undefined;

  const token = bot.telegram.token;
  const apiRoot = bot.telegram.options?.apiRoot;

  if (token) {
    try {
      // Direct IPv4 Connection:close with exact Content-Length avoids keepAlive/chunked upload hangs on Docker/Pterodactyl
      return await sendTelegramPhotoDirectIpv4({
        apiRoot,
        token,
        chatId,
        caption: finalCaption,
        parseMode,
        imageBuffer,
        filename,
        mimeType,
        inlineReplyMarkup,
        family: 4,
      });
    } catch (directErr) {
      logger.warn('Direct IPv4 sendPhoto failed, falling back to Telegraf sendPhoto', {
        service: 'telegram-notify',
        details: { error: directErr instanceof Error ? directErr.message : 'unknown' },
      });
    }
  }

  try {
    const msg = await bot.telegram.sendPhoto(
      chatId,
      { source: imageBuffer, filename },
      {
        caption: finalCaption,
        ...(parseMode ? { parse_mode: parseMode } : {}),
        ...replyMarkup,
      }
    );
    return msg.message_id;
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (parseMode && /can't parse entities/i.test(msg)) {
      const plainFallback = caption.length > 1000 ? `${caption.slice(0, 997)}...` : caption;
      const sentPlain = await bot.telegram.sendPhoto(
        chatId,
        { source: imageBuffer, filename },
        { caption: plainFallback, ...replyMarkup }
      );
      return sentPlain.message_id;
    }
    throw err;
  }
}

export function splitTelegramTextChunks(text: string, maxLength = 4000): string[] {
  const clean = text.trim();
  if (!clean) return [''];
  if (clean.length <= maxLength) return [clean];

  const chunks: string[] = [];
  let remaining = clean;
  while (remaining.length > maxLength) {
    let splitIdx = remaining.lastIndexOf('\n', maxLength);
    if (splitIdx < Math.floor(maxLength * 0.4)) {
      splitIdx = remaining.lastIndexOf(' ', maxLength);
    }
    if (splitIdx < Math.floor(maxLength * 0.4)) {
      splitIdx = maxLength;
    }
    chunks.push(remaining.slice(0, splitIdx).trimEnd());
    remaining = remaining.slice(splitIdx).trimStart();
  }
  if (remaining.length > 0) {
    chunks.push(remaining);
  }
  return chunks;
}

export async function sendTelegramText(
  bot: Telegraf,
  chatId: string,
  text: string,
  buttons?: Array<Array<{ text: string; callbackData?: string; url?: string }>>
): Promise<boolean> {
  try {
    const parsedTarget = parseTelegramTarget(chatId);
    const threadExtra =
      parsedTarget.threadId && parsedTarget.threadId > 0
        ? { message_thread_id: parsedTarget.threadId }
        : {};
    const extra =
      buttons && buttons.length > 0
        ? {
            reply_markup: {
              inline_keyboard: buttons.map((row) =>
                row.map((btn) =>
                  btn.url
                    ? { text: btn.text, url: btn.url }
                    : { text: btn.text, callback_data: btn.callbackData || btn.text }
                )
              ),
            },
          }
        : undefined;
    // Split raw text BEFORE HTML conversion so tags are never split across chunks
    const chunks = splitTelegramTextChunks(text, 3200);
    for (let i = 0; i < chunks.length; i++) {
      if (i > 0) {
        await new Promise((r) => setTimeout(r, 450));
      }
      const isLast = i === chunks.length - 1;
      const htmlChunk = toTelegramHtml(chunks[i]);
      try {
        await bot.telegram.sendMessage(parsedTarget.chatId, htmlChunk, {
          parse_mode: 'HTML',
          ...threadExtra,
          ...(isLast && extra ? extra : {}),
        });
      } catch (chunkErr) {
        const msg = chunkErr instanceof Error ? chunkErr.message : String(chunkErr);
        if (/can't parse entities/i.test(msg)) {
          await bot.telegram.sendMessage(parsedTarget.chatId, chunks[i], {
            ...threadExtra,
            ...(isLast && extra ? extra : {}),
          });
        } else {
          throw chunkErr;
        }
      }
    }
    return true;
  } catch (err) {
    logger.warn('Telegram sendMessage failed', {
      service: 'telegram-notify',
      details: { error: err instanceof Error ? err.message : 'unknown' },
    });
    return false;
  }
}

export async function sendTelegramPhotoCard(
  bot: Telegraf,
  chatId: string,
  imageBuffer: Buffer,
  caption: string,
  buttons?: Array<Array<{ text: string; callbackData?: string; url?: string }>>,
  options?: { disableNotification?: boolean }
): Promise<boolean> {
  try {
    const parsedTarget = parseTelegramTarget(chatId);
    const extra: Record<string, unknown> = {};
    if (parsedTarget.threadId && parsedTarget.threadId > 0) {
      extra.message_thread_id = parsedTarget.threadId;
    }
    if (options?.disableNotification) {
      extra.disable_notification = true;
    }
    if (buttons && buttons.length > 0) {
      extra.reply_markup = {
        inline_keyboard: buttons.map((row) =>
          row.map((btn) =>
            btn.url
              ? { text: btn.text, url: btn.url }
              : { text: btn.text, callback_data: btn.callbackData || btn.text }
          )
        ),
      };
    }

    await uploadPhotoResilient(
      bot,
      parsedTarget.threadId ? `${parsedTarget.chatId}:${parsedTarget.threadId}` : parsedTarget.chatId,
      imageBuffer,
      caption,
      Object.keys(extra).length > 0
        ? (extra as Parameters<Telegraf['telegram']['sendMessage']>[2])
        : undefined,
      'pulsa-sync-card'
    );
    return true;
  } catch (err) {
    logger.warn('Telegram sendTelegramPhotoCard failed', {
      service: 'telegram-notify',
      details: { error: err instanceof Error ? err.message : 'unknown' },
    });
    return false;
  }
}

export async function sendTelegramQrisInvoice(
  bot: Telegraf,
  chatId: string | number,
  caption: string,
  qris?: { qrString?: string; qrUrl?: string },
  replyMarkup?: Parameters<Telegraf['telegram']['sendMessage']>[2]
): Promise<number | null> {
  const sendTextFallback = async (): Promise<number> => {
    try {
      const msg = await bot.telegram.sendMessage(chatId, toTelegramHtml(caption), {
        parse_mode: 'HTML',
        ...replyMarkup,
      });
      return msg.message_id;
    } catch (htmlErr) {
      const errMsg = htmlErr instanceof Error ? htmlErr.message : String(htmlErr);
      if (/can't parse entities/i.test(errMsg)) {
        const msg = await bot.telegram.sendMessage(chatId, caption, replyMarkup);
        return msg.message_id;
      }
      throw htmlErr;
    }
  };

  try {
    if (qris?.qrString) {
      const pngBuffer = await QRCode.toBuffer(qris.qrString, { width: 360, margin: 2 });
      return await uploadPhotoResilient(bot, chatId, pngBuffer, caption, replyMarkup);
    }
    if (qris?.qrUrl) {
      const rawQrUrl = appendRawFormatToQrisUrl(qris.qrUrl);
      const imageBuffer = await fetchQrisImageBuffer(rawQrUrl);
      return await uploadPhotoResilient(bot, chatId, imageBuffer, caption, replyMarkup);
    }
    return await sendTextFallback();
  } catch (err) {
    logger.warn('Telegram sendTelegramQrisInvoice fallback to text', {
      service: 'telegram-notify',
      details: { error: err instanceof Error ? err.message : 'unknown' },
    });
    return await sendTextFallback();
  }
}

export async function deleteTelegramMessageSafely(
  bot: Telegraf,
  chatId: string | number,
  messageId: number
): Promise<void> {
  try {
    await bot.telegram.deleteMessage(chatId, messageId);
  } catch {
    // Message may already be deleted or past Telegram delete window
  }
}
