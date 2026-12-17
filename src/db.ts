import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

export interface MediaRecordInput {
  readonly id: string;
  readonly project: string;
  readonly fullBytes: number;
  readonly thumbBytes: number;
  readonly createdAt: number;
}

export interface ProjectStats {
  readonly fileCount: number;
  readonly usedBytes: number;
}

export class MediaDatabase {
  private readonly db: DatabaseSync;
  private readonly stmtInsert: ReturnType<DatabaseSync['prepare']>;
  private readonly stmtInsertIgnore: ReturnType<DatabaseSync['prepare']>;
  private readonly stmtStats: ReturnType<DatabaseSync['prepare']>;
  private readonly stmtListIds: ReturnType<DatabaseSync['prepare']>;
  private readonly stmtOldest: ReturnType<DatabaseSync['prepare']>;
  private readonly stmtDeleteOne: ReturnType<DatabaseSync['prepare']>;
  private readonly stmtHealth: ReturnType<DatabaseSync['prepare']>;

  constructor(dbPath: string) {
    this.db = new DatabaseSync(dbPath);
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA synchronous = NORMAL;
      PRAGMA busy_timeout = 5000;

      CREATE TABLE IF NOT EXISTS media_objects (
        id TEXT PRIMARY KEY,
        project TEXT NOT NULL,
        full_bytes INTEGER NOT NULL,
        thumb_bytes INTEGER NOT NULL,
        total_bytes INTEGER NOT NULL,
        created_at INTEGER NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_media_project_created
        ON media_objects (project, created_at ASC, id ASC);
    `);

    this.stmtInsert = this.db.prepare(`
      INSERT INTO media_objects (id, project, full_bytes, thumb_bytes, total_bytes, created_at)
      VALUES (?, ?, ?, ?, ?, ?)
    `);

    this.stmtInsertIgnore = this.db.prepare(`
      INSERT OR IGNORE INTO media_objects (id, project, full_bytes, thumb_bytes, total_bytes, created_at)
      VALUES (?, ?, ?, ?, ?, ?)
    `);

    this.stmtStats = this.db.prepare(`
      SELECT COUNT(*) AS file_count, COALESCE(SUM(total_bytes), 0) AS used_bytes
      FROM media_objects
      WHERE project = ?
    `);

    this.stmtListIds = this.db.prepare(`
      SELECT id
      FROM media_objects
      WHERE project = ?
      ORDER BY created_at ASC, id ASC
    `);

    this.stmtOldest = this.db.prepare(`
      SELECT id, total_bytes
      FROM media_objects
      WHERE project = ? AND id != ?
      ORDER BY created_at ASC, id ASC
    `);

    this.stmtDeleteOne = this.db.prepare(`
      DELETE FROM media_objects
      WHERE project = ? AND id = ?
    `);

    this.stmtHealth = this.db.prepare('SELECT 1 AS ok');
  }

  insertMedia(record: MediaRecordInput): void {
    const totalBytes = record.fullBytes + record.thumbBytes;
    this.stmtInsert.run(
      record.id,
      record.project,
      record.fullBytes,
      record.thumbBytes,
      totalBytes,
      record.createdAt,
    );
  }

  insertMediaIfMissing(record: MediaRecordInput): boolean {
    const totalBytes = record.fullBytes + record.thumbBytes;
    const res = this.stmtInsertIgnore.run(
      record.id,
      record.project,
      record.fullBytes,
      record.thumbBytes,
      totalBytes,
      record.createdAt,
    );
    return Number(res.changes) > 0;
  }

  getProjectStats(project: string): ProjectStats {
    const row = this.stmtStats.get(project) as { file_count: number; used_bytes: number } | undefined;
    return Object.freeze({
      fileCount: Number(row?.file_count ?? 0),
      usedBytes: Number(row?.used_bytes ?? 0),
    });
  }

  listProjectIds(project: string): readonly string[] {
    const rows = this.stmtListIds.all(project) as Array<{ id: string }>;
    return rows.map((row) => row.id);
  }

  selectOldestToPrune(
    project: string,
    excludeId: string,
    currentUsedBytes: number,
    targetBytes: number,
  ): readonly string[] {
    const victims: string[] = [];
    let projected = currentUsedBytes;

    for (const row of this.stmtOldest.iterate(project, excludeId) as Iterable<{
      id: string;
      total_bytes: number;
    }>) {
      if (projected <= targetBytes) {
        break;
      }
      victims.push(row.id);
      projected -= Number(row.total_bytes);
    }

    return victims;
  }

  deleteOne(project: string, id: string): boolean {
    const res = this.stmtDeleteOne.run(project, id);
    return Number(res.changes) > 0;
  }

  deleteMany(project: string, ids: readonly string[]): void {
    if (ids.length === 0) return;
    this.db.exec('BEGIN');
    try {
      for (const id of ids) {
        this.stmtDeleteOne.run(project, id);
      }
      this.db.exec('COMMIT');
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
  }

  checkHealth(): void {
    const row = this.stmtHealth.get() as { ok: number } | undefined;
    if (row?.ok !== 1) {
      throw new Error('SQLite health probe failed');
    }
  }

  backupTo(destPath: string): void {
    const resolved = path.resolve(destPath);
    if (!path.isAbsolute(resolved)) {
      throw new Error('Backup path must be absolute');
    }
    this.db.prepare('VACUUM INTO ?').run(resolved);
  }

  close(): void {
    this.db.close();
  }
}
