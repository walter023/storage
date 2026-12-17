import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { loadConfig } from '../config.ts';
import { MediaDatabase } from '../db.ts';
import { LocalStorageAdapter } from '../storage.ts';

export interface ReconcileReport {
  readonly project: string;
  readonly applied: boolean;
  readonly staleDbIds: readonly string[];
  readonly untrackedDiskIds: readonly string[];
  readonly danglingPaths: readonly string[];
}

export interface ReconcileOptions {
  readonly apply: boolean;
  readonly nowMs?: number;
}

export async function reconcileProject(
  project: string,
  storage: LocalStorageAdapter,
  db: MediaDatabase,
  options: ReconcileOptions,
): Promise<ReconcileReport> {
  const scan = await storage.scanProject(project, options.nowMs);
  const dbIds = db.listProjectIds(project);

  const diskIdSet = new Set(scan.completePairs.map((pair) => pair.id));
  const dbIdSet = new Set(dbIds);

  const staleDbIds = dbIds.filter((id) => !diskIdSet.has(id));
  const untrackedPairs = scan.completePairs.filter((pair) => !dbIdSet.has(pair.id));

  if (options.apply) {
    for (const pair of untrackedPairs) {
      db.insertMediaIfMissing({
        id: pair.id,
        project,
        fullBytes: pair.fullBytes,
        thumbBytes: pair.thumbBytes,
        createdAt: pair.createdAtMs,
      });
    }

    if (staleDbIds.length > 0) {
      db.deleteMany(project, staleDbIds);
    }

    for (const danglingPath of scan.danglingPaths) {
      await storage.deleteFile(danglingPath);
    }
  }

  return Object.freeze({
    project,
    applied: options.apply,
    staleDbIds: Object.freeze(staleDbIds),
    untrackedDiskIds: Object.freeze(untrackedPairs.map((pair) => pair.id)),
    danglingPaths: scan.danglingPaths,
  });
}

async function runCli(): Promise<void> {
  const apply = process.argv.includes('--apply');
  const configPath = process.env['CONFIG_PATH'] ?? '/app/config/projects.json';
  const mediaDir = process.env['MEDIA_DIR'] ?? '/srv/media';
  const dbPath = process.env['DB_PATH'] ?? '/app/data/media.db';

  const config = await loadConfig(configPath);
  const storage = new LocalStorageAdapter(mediaDir);
  const db = new MediaDatabase(dbPath);

  try {
    const reports: ReconcileReport[] = [];
    for (const project of config.projects) {
      reports.push(await reconcileProject(project.name, storage, db, { apply }));
    }
    console.log(JSON.stringify({ mode: apply ? 'apply' : 'dry-run', reports }, null, 2));
  } finally {
    db.close();
  }
}

const isDirectExecution =
  typeof process.argv[1] === 'string' &&
  path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isDirectExecution) {
  runCli().catch((err: unknown) => {
    const message = err instanceof Error ? err.message : String(err);
    console.error(JSON.stringify({ event: 'reconcile_failed', message }));
    process.exit(1);
  });
}
