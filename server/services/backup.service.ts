import fs from 'node:fs';
import path from 'node:path';
import { getDb } from '../database/connection';
import { config } from '../config/env';
import { logger } from '../logging/logger';
import { recordAuditLog } from './audit.service';
import { emitServiceLogToGroups } from './notification.service';
import {
  encryptDatabaseBackupBuffer,
  resolveEffectiveBackupPassword,
} from './backup-crypto';
import {
  sendTelegramDocumentDirectIpv4,
  sendTelegramMessageDirectIpv4,
} from '../bots/telegram.notification.service';

export const TELEGRAM_BACKUP_MAX_BYTES = 50 * 1024 * 1024;

export type BackupTelegramStatus =
  | 'SENT'
  | 'SKIPPED_NOT_CONFIGURED'
  | 'SKIPPED_NO_PASSWORD'
  | 'SKIPPED_TOO_LARGE'
  | 'FAILED';

export interface BackupTelegramResult {
  status: BackupTelegramStatus;
  fileName?: string;
  sizeBytes?: number;
  messageId?: number;
  errorMessage?: string;
}

export interface RunDatabaseBackupOptions {
  /** Override Telegram API base URL (used by automated tests). */
  telegramApiRoot?: string;
  /** Override max Telegram upload size in bytes (used by automated tests). */
  maxTelegramBytes?: number;
}

let backupRunning = false;

export function ensureBackupDir(): string {
  if (!fs.existsSync(config.backup.dir)) {
    fs.mkdirSync(config.backup.dir, { recursive: true });
  }
  return config.backup.dir;
}

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

function formatBackupTimestamp(iso: string): string {
  try {
    return new Intl.DateTimeFormat('id-ID', {
      timeZone: config.timezone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      hour12: false,
    }).format(new Date(iso));
  } catch {
    return iso;
  }
}

async function deliverEncryptedBackupToTelegram(params: {
  sourcePath: string;
  sourceFileName: string;
  sourceSizeBytes: number;
  trigger: 'CRON' | 'MANUAL' | 'CLI';
  createdAt: string;
  telegramApiRoot?: string;
  maxTelegramBytes?: number;
}): Promise<BackupTelegramResult> {
  const chatId = config.telegram.backupChatId;
  const token = config.telegram.botToken;
  if (!chatId || !token) {
    return { status: 'SKIPPED_NOT_CONFIGURED' };
  }

  const maxBytes = params.maxTelegramBytes ?? TELEGRAM_BACKUP_MAX_BYTES;
  const { password } = resolveEffectiveBackupPassword();
  const triggerLabel =
    params.trigger === 'CRON' ? 'Otomatis' : params.trigger === 'MANUAL' ? 'Manual' : 'CLI';
  const timeLabel = formatBackupTimestamp(params.createdAt);

  if (!password) {
    try {
      await sendTelegramMessageDirectIpv4({
        apiRoot: params.telegramApiRoot,
        token,
        chatId,
        parseMode: 'HTML',
        text:
          `<b>Backup Database Lokal Berhasil</b>\n` +
          `File: <code>${escapeHtml(params.sourceFileName)}</code>\n` +
          `Pemicu: ${triggerLabel} · ${escapeHtml(timeLabel)}\n\n` +
          `Pengiriman file ke Telegram dilewati karena password enkripsi belum diatur. Isi <code>BACKUP_PASSWORD</code> atau <code>DASHBOARD_AUTH_PASSWORD</code> di <code>.env</code>.`,
      });
    } catch {
      // Non-fatal warning failure
    }
    return {
      status: 'SKIPPED_NO_PASSWORD',
      errorMessage: 'Password enkripsi belum diatur di .env',
    };
  }

  try {
    const plainBuffer = fs.readFileSync(params.sourcePath);
    const encryptedBuffer = encryptDatabaseBackupBuffer(plainBuffer, password);
    const encryptedFileName = `${params.sourceFileName}.gz.enc`;

    if (encryptedBuffer.length > maxBytes) {
      try {
        await sendTelegramMessageDirectIpv4({
          apiRoot: params.telegramApiRoot,
          token,
          chatId,
          parseMode: 'HTML',
          text:
            `<b>Backup Database Lokal Berhasil</b>\n` +
            `File: <code>${escapeHtml(encryptedFileName)}</code>\n` +
            `Ukuran: ${(encryptedBuffer.length / (1024 * 1024)).toFixed(2)} MB\n` +
            `Pemicu: ${triggerLabel} · ${escapeHtml(timeLabel)}\n\n` +
            `File tidak dikirim karena melewati batas upload Telegram (50 MB). Backup lokal tetap tersimpan aman.`,
        });
      } catch {
        // Non-fatal warning failure
      }
      return {
        status: 'SKIPPED_TOO_LARGE',
        fileName: encryptedFileName,
        sizeBytes: encryptedBuffer.length,
        errorMessage: 'Ukuran backup terenkripsi melewati batas upload Telegram',
      };
    }

    const caption =
      `<b>Backup Database — ${escapeHtml(config.shopName)}</b>\n` +
      `• Pemicu: ${triggerLabel}\n` +
      `• Waktu: ${escapeHtml(timeLabel)}\n` +
      `• File: <code>${escapeHtml(encryptedFileName)}</code>\n` +
      `• Ukuran: ${(params.sourceSizeBytes / 1024).toFixed(1)} KB → ${(encryptedBuffer.length / 1024).toFixed(1)} KB\n` +
      `• Enkripsi: AES-256-GCM (terkunci password server)`;

    const messageId = await sendTelegramDocumentDirectIpv4({
      apiRoot: params.telegramApiRoot,
      token,
      chatId,
      caption,
      parseMode: 'HTML',
      documentBuffer: encryptedBuffer,
      filename: encryptedFileName,
      mimeType: 'application/octet-stream',
    });

    logger.info('Encrypted backup sent to Telegram group', {
      service: 'backup',
      details: {
        fileName: encryptedFileName,
        sizeBytes: encryptedBuffer.length,
        messageId,
        trigger: params.trigger,
      },
    });

    return {
      status: 'SENT',
      fileName: encryptedFileName,
      sizeBytes: encryptedBuffer.length,
      messageId,
    };
  } catch (err) {
    const safeMsg = (err instanceof Error ? err.message : 'Gagal mengirim backup ke Telegram').replace(
      /\/(bot|user)(\d+):[^/]+\//g,
      '/$1$2:[REDACTED]/'
    );
    logger.warn('Failed to send encrypted backup to Telegram', {
      service: 'backup',
      details: { error: safeMsg, trigger: params.trigger },
    });
    return {
      status: 'FAILED',
      errorMessage: safeMsg,
    };
  }
}

export async function runDatabaseBackup(
  trigger: 'CRON' | 'MANUAL' | 'CLI',
  actor?: { id: string; role: string },
  options?: RunDatabaseBackupOptions
): Promise<{
  ok: boolean;
  fileName?: string;
  filePath?: string;
  sizeBytes?: number;
  telegram?: BackupTelegramResult;
  errorMessage?: string;
}> {
  if (backupRunning) {
    return { ok: false, errorMessage: 'Backup sedang berjalan' };
  }

  backupRunning = true;
  const db = getDb();
  const createdAt = new Date().toISOString();

  try {
    const dir = ensureBackupDir();
    const stamp = createdAt.replace(/[:.]/g, '-').replace('T', '_').slice(0, 19);
    const fileName = `database-${stamp}.sqlite`;
    const destPath = path.join(dir, fileName);

    // SQLite online backup API ensures consistent snapshot even during active WAL writes
    await db.backup(destPath);

    const stat = fs.statSync(destPath);
    const completedAt = new Date().toISOString();

    const insertRes = db
      .prepare(
        `INSERT INTO backup_logs (file_name, file_size_bytes, status, created_at, completed_at, details_safe)
         VALUES (?, ?, 'SUCCESS', ?, ?, ?)`
      )
      .run(fileName, stat.size, createdAt, completedAt, JSON.stringify({ trigger }));

    // Retention cleanup (never delete the latest backup)
    const deletedCount = pruneOldBackups(dir, fileName);

    // Send encrypted copy to dedicated Telegram group immediately after local backup completes
    const telegram = await deliverEncryptedBackupToTelegram({
      sourcePath: destPath,
      sourceFileName: fileName,
      sourceSizeBytes: stat.size,
      trigger,
      createdAt,
      telegramApiRoot: options?.telegramApiRoot,
      maxTelegramBytes: options?.maxTelegramBytes,
    });

    db.prepare('UPDATE backup_logs SET details_safe = ? WHERE id = ?').run(
      JSON.stringify({
        trigger,
        telegramStatus: telegram.status,
        ...(telegram.fileName ? { encryptedFileName: telegram.fileName } : {}),
        ...(telegram.sizeBytes !== undefined ? { encryptedSizeBytes: telegram.sizeBytes } : {}),
        ...(telegram.messageId !== undefined ? { telegramMessageId: telegram.messageId } : {}),
        ...(telegram.errorMessage ? { telegramError: telegram.errorMessage } : {}),
      }),
      Number(insertRes.lastInsertRowid)
    );

    if (actor) {
      recordAuditLog({
        actorId: actor.id,
        actorRole: actor.role,
        action: 'MANUAL_DATABASE_BACKUP',
        targetType: 'BACKUP',
        targetId: fileName,
        details: {
          sizeBytes: stat.size,
          prunedOldCount: deletedCount,
          telegramStatus: telegram.status,
        },
      });
    }

    const tgSuffix =
      telegram.status === 'SENT'
        ? ' · Terkirim terenkripsi ke Telegram'
        : telegram.status === 'FAILED'
          ? ' · Gagal kirim ke Telegram'
          : telegram.status === 'SKIPPED_NO_PASSWORD'
            ? ' · Lewati Telegram (password belum diset)'
            : telegram.status === 'SKIPPED_TOO_LARGE'
              ? ' · Lewati Telegram (>50 MB)'
              : '';

    emitServiceLogToGroups(
      `backup-${stamp}`,
      'Database Backup',
      `Backup SQLite berhasil (${fileName}, ${(stat.size / 1024).toFixed(1)} KB)${tgSuffix}`
    );

    logger.info('SQLite database backup completed', {
      service: 'backup',
      details: { fileName, sizeBytes: stat.size, trigger, telegramStatus: telegram.status },
    });

    return { ok: true, fileName, filePath: destPath, sizeBytes: stat.size, telegram };
  } catch (err) {
    const msg = err instanceof Error ? err.message : 'Backup gagal';
    db.prepare(
      `INSERT INTO backup_logs (file_name, file_size_bytes, status, created_at, completed_at, details_safe)
       VALUES (?, 0, 'FAILED', ?, ?, ?)`
    ).run('failed', createdAt, new Date().toISOString(), JSON.stringify({ trigger, error: msg }));

    logger.error('SQLite database backup failed', {
      service: 'backup',
      details: { error: msg },
    });

    return { ok: false, errorMessage: msg };
  } finally {
    backupRunning = false;
  }
}

function pruneOldBackups(dir: string, protectFileName: string): number {
  const retentionMs = config.backup.retentionDays * 24 * 60 * 60 * 1000;
  const cutoff = Date.now() - retentionMs;
  let removed = 0;

  try {
    const files = fs
      .readdirSync(dir)
      .filter((f) => f.startsWith('database-') && f.endsWith('.sqlite'))
      .map((f) => {
        const full = path.join(dir, f);
        return { name: f, full, mtimeMs: fs.statSync(full).mtimeMs };
      })
      .sort((a, b) => b.mtimeMs - a.mtimeMs);

    // Always retain at least the newest valid backup
    for (let i = 1; i < files.length; i++) {
      const f = files[i];
      if (f.name !== protectFileName && f.mtimeMs < cutoff) {
        fs.unlinkSync(f.full);
        removed++;
      }
    }
  } catch {
    // Non-fatal retention cleanup failure
  }
  return removed;
}

export function listBackupLogs(limit = 30) {
  const db = getDb();
  return db.prepare('SELECT * FROM backup_logs ORDER BY id DESC LIMIT ?').all(limit);
}

export function listBackupFiles() {
  const dir = ensureBackupDir();
  return fs
    .readdirSync(dir)
    .filter((f) => f.endsWith('.sqlite'))
    .map((f) => {
      const st = fs.statSync(path.join(dir, f));
      return {
        fileName: f,
        sizeBytes: st.size,
        createdAt: st.mtime.toISOString(),
      };
    })
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
}
