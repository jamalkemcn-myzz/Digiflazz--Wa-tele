import crypto from 'node:crypto';
import zlib from 'node:zlib';
import { config, type AppConfig } from '../config/env';

// Binary envelope format:
// [6B magic "PSBK01"][16B salt][12B IV][16B GCM authTag][AES-256-GCM ciphertext of gzip(sqlite)]
export const BACKUP_CRYPTO_MAGIC = Buffer.from('PSBK01', 'ascii');
const SALT_LENGTH = 16;
const IV_LENGTH = 12;
const AUTH_TAG_LENGTH = 16;
const KEY_LENGTH = 32;
const HEADER_LENGTH = BACKUP_CRYPTO_MAGIC.length + SALT_LENGTH + IV_LENGTH + AUTH_TAG_LENGTH;
const SCRYPT_PARAMS: crypto.ScryptOptions = { N: 16384, r: 8, p: 1 };

export type BackupPasswordSource = 'BACKUP_PASSWORD' | 'DASHBOARD_AUTH_PASSWORD' | 'NONE';

export function resolveEffectiveBackupPassword(cfg: AppConfig = config): {
  password: string;
  source: BackupPasswordSource;
} {
  if (cfg.backup.password) {
    return { password: cfg.backup.password, source: 'BACKUP_PASSWORD' };
  }
  if (cfg.auth.dashboardPassword) {
    return { password: cfg.auth.dashboardPassword, source: 'DASHBOARD_AUTH_PASSWORD' };
  }
  return { password: '', source: 'NONE' };
}

export function encryptDatabaseBackupBuffer(plainSqliteBuffer: Buffer, password: string): Buffer {
  if (!password) {
    throw new Error('Password enkripsi backup tidak boleh kosong');
  }
  const compressed = zlib.gzipSync(plainSqliteBuffer, { level: zlib.constants.Z_BEST_COMPRESSION });
  const salt = crypto.randomBytes(SALT_LENGTH);
  const iv = crypto.randomBytes(IV_LENGTH);
  const key = crypto.scryptSync(password, salt, KEY_LENGTH, SCRYPT_PARAMS);

  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  const ciphertext = Buffer.concat([cipher.update(compressed), cipher.final()]);
  const authTag = cipher.getAuthTag();

  return Buffer.concat([BACKUP_CRYPTO_MAGIC, salt, iv, authTag, ciphertext]);
}

export function decryptDatabaseBackupBuffer(encryptedBuffer: Buffer, password: string): Buffer {
  if (!password) {
    throw new Error('Password dekripsi backup tidak boleh kosong');
  }
  if (encryptedBuffer.length <= HEADER_LENGTH) {
    throw new Error('Format file backup terenkripsi tidak valid (ukuran terlalu kecil)');
  }
  const magic = encryptedBuffer.subarray(0, BACKUP_CRYPTO_MAGIC.length);
  if (!magic.equals(BACKUP_CRYPTO_MAGIC)) {
    throw new Error('Format file backup terenkripsi tidak dikenali (header tidak cocok)');
  }

  let offset = BACKUP_CRYPTO_MAGIC.length;
  const salt = encryptedBuffer.subarray(offset, offset + SALT_LENGTH);
  offset += SALT_LENGTH;
  const iv = encryptedBuffer.subarray(offset, offset + IV_LENGTH);
  offset += IV_LENGTH;
  const authTag = encryptedBuffer.subarray(offset, offset + AUTH_TAG_LENGTH);
  offset += AUTH_TAG_LENGTH;
  const ciphertext = encryptedBuffer.subarray(offset);

  const key = crypto.scryptSync(password, salt, KEY_LENGTH, SCRYPT_PARAMS);
  const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv);
  decipher.setAuthTag(authTag);

  let compressed: Buffer;
  try {
    compressed = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
  } catch {
    throw new Error('Gagal mendekripsi backup: password salah atau file rusak');
  }

  return zlib.gunzipSync(compressed);
}
