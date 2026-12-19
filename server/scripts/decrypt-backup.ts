import fs from 'node:fs';
import path from 'node:path';
import {
  decryptDatabaseBackupBuffer,
  resolveEffectiveBackupPassword,
} from '../services/backup-crypto';

function main() {
  const inputArg = process.argv[2];
  const outputArg = process.argv[3];

  if (!inputArg) {
    console.error(
      'Penggunaan: npm run decrypt-backup -- <file.sqlite.gz.enc> [output.sqlite]\n' +
        'Password otomatis dibaca dari DECRYPT_PASSWORD, BACKUP_PASSWORD, atau DASHBOARD_AUTH_PASSWORD di .env.'
    );
    process.exit(1);
  }

  const inputPath = path.resolve(process.cwd(), inputArg);
  if (!fs.existsSync(inputPath)) {
    console.error(`File tidak ditemukan: ${inputPath}`);
    process.exit(1);
  }

  const defaultOutput = inputPath.replace(/\.gz\.enc$/i, '').replace(/\.enc$/i, '');
  const outputPath = path.resolve(
    process.cwd(),
    outputArg || (defaultOutput !== inputPath ? defaultOutput : `${inputPath}.sqlite`)
  );

  const overridePassword = (process.env.DECRYPT_PASSWORD || '').trim();
  const password = overridePassword || resolveEffectiveBackupPassword().password;
  if (!password) {
    console.error(
      'Password tidak ditemukan. Set DECRYPT_PASSWORD atau isi BACKUP_PASSWORD / DASHBOARD_AUTH_PASSWORD di .env.'
    );
    process.exit(1);
  }

  try {
    const encryptedBuffer = fs.readFileSync(inputPath);
    const plainSqlite = decryptDatabaseBackupBuffer(encryptedBuffer, password);
    fs.writeFileSync(outputPath, plainSqlite);
    console.log(`Backup berhasil didekripsi: ${outputPath} (${plainSqlite.length} bytes)`);
  } catch (err) {
    console.error('Dekripsi gagal:', err instanceof Error ? err.message : err);
    process.exit(1);
  }
}

main();
