import { getDb, closeDb } from '../database/connection';
import { runMigrations } from '../database/migrate';
import { runDatabaseBackup } from '../services/backup.service';

async function main() {
  getDb();
  runMigrations();
  const res = await runDatabaseBackup('CLI');
  if (!res.ok) {
    console.error('Backup failed:', res.errorMessage);
    closeDb();
    process.exit(1);
  }
  console.log(`Backup created: ${res.filePath} (${res.sizeBytes} bytes)`);
  if (res.telegram) {
    console.log(
      `Telegram delivery: ${res.telegram.status}` +
        (res.telegram.fileName ? ` (${res.telegram.fileName}, ${res.telegram.sizeBytes} bytes)` : '') +
        (res.telegram.errorMessage ? ` — ${res.telegram.errorMessage}` : '')
    );
  }
  closeDb();
}

void main();
