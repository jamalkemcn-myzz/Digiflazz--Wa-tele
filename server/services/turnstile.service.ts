import { isIP } from 'node:net';
import type { Request } from 'express';
import { config } from '../config/env';
import { logger } from '../logging/logger';

export interface TurnstileVerificationResult {
  ok: boolean;
  skipped?: boolean;
  errorCodes?: string[];
  errorMessage?: string;
}

const TURNSTILE_VERIFY_URL = 'https://challenges.cloudflare.com/turnstile/v0/siteverify';

export function resolveTurnstileRemoteIp(req: Request): string | undefined {
  if (config.security.trustProxy) {
    const cfIp = req.headers['cf-connecting-ip'];
    const rawCfIp = (Array.isArray(cfIp) ? cfIp[0] : cfIp || '').trim();
    if (rawCfIp && isIP(rawCfIp) !== 0) {
      return rawCfIp;
    }
  }
  const reqIp = (req.ip || '').trim();
  if (reqIp && isIP(reqIp) !== 0) {
    return reqIp;
  }
  return undefined;
}

export async function verifyTurnstileToken(params: {
  token: string;
  remoteIp?: string;
}): Promise<TurnstileVerificationResult> {
  if (!config.auth.turnstile.enabled) {
    return { ok: true, skipped: true };
  }

  const cleanToken = (params.token || '').trim();
  if (!cleanToken || cleanToken.length > 4096) {
    return {
      ok: false,
      errorCodes: ['missing-input-response'],
      errorMessage: 'Silakan selesaikan verifikasi manusia Cloudflare terlebih dahulu.',
    };
  }

  try {
    const form = new URLSearchParams({
      secret: config.auth.turnstile.secretKey,
      response: cleanToken,
    });
    if (params.remoteIp) {
      form.set('remoteip', params.remoteIp);
    }

    const res = await fetch(TURNSTILE_VERIFY_URL, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
      },
      body: form.toString(),
      signal: AbortSignal.timeout(8000),
    });

    if (!res.ok) {
      logger.warn('Cloudflare Turnstile siteverify HTTP error', {
        service: 'auth',
        details: { status: res.status },
      });
      return {
        ok: false,
        errorCodes: [`http-${res.status}`],
        errorMessage: 'Gagal memverifikasi keamanan Cloudflare. Silakan coba lagi.',
      };
    }

    const body = (await res.json().catch(() => null)) as
      | { success?: boolean; 'error-codes'?: string[]; hostname?: string; action?: string }
      | null;

    if (!body || body.success !== true) {
      const errorCodes = Array.isArray(body?.['error-codes']) ? body['error-codes'] : ['verification-failed'];
      logger.warn('Cloudflare Turnstile verification rejected', {
        service: 'auth',
        details: { errorCodes },
      });
      return {
        ok: false,
        errorCodes,
        errorMessage: 'Verifikasi manusia Cloudflare gagal atau kedaluwarsa. Silakan ulangi verifikasi.',
      };
    }

    return { ok: true };
  } catch (err) {
    logger.error('Cloudflare Turnstile verification error', {
      service: 'auth',
      details: { message: err instanceof Error ? err.message : 'Unknown error' },
    });
    return {
      ok: false,
      errorCodes: ['network-error'],
      errorMessage: 'Koneksi verifikasi Cloudflare gagal. Periksa jaringan server dan coba lagi.',
    };
  }
}
