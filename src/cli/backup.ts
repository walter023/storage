import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { MediaDatabase } from '../db.ts';

export function runHotBackup(dbPath: string, destPath: string): void {
  const resolvedDest = path.resolve(destPath);
  if (!path.isAbsolute(resolvedDest)) {
    throw new Error('Destination backup path must be absolute');
  }
  const db = new MediaDatabase(dbPath);
  try {
    db.backupTo(resolvedDest);
  } finally {
    db.close();
  }
}

const isDirectExecution =
  typeof process.argv[1] === 'string' &&
  path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isDirectExecution) {
  const destPath = process.argv[2];
  if (!destPath) {
    console.error('Usage: node src/cli/backup.ts <absolute-destination-path>');
    process.exit(1);
  }
  const dbPath = process.env['DB_PATH'] ?? '/app/data/media.db';
  try {
    runHotBackup(dbPath, destPath);
    console.log(JSON.stringify({ event: 'backup_created', destPath: path.resolve(destPath) }));
  } catch (err: unknown) {
    const message = err instanceof Error ? err.message : String(err);
    console.error(JSON.stringify({ event: 'backup_failed', message }));
    process.exit(1);
  }
}
