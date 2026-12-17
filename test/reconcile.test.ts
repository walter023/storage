import assert from 'node:assert/strict';
import { mkdtemp, rm, stat, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';

import { reconcileProject } from '../src/cli/reconcile.ts';
import { MediaDatabase } from '../src/db.ts';
import { LocalStorageAdapter } from '../src/storage.ts';

const ID_SYNCED = '11111111111111111111111111111111';
const ID_UNTRACKED = '22222222222222222222222222222222';
const ID_STALE_DB = '33333333333333333333333333333333';
const ID_HALF_PAIR = '44444444444444444444444444444444';

describe('reconcileProject', () => {
  it('detects drift in dry-run without mutating state, then repairs disk and SQLite on apply', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'media-api-reconcile-'));
    try {
      const storage = new LocalStorageAdapter(path.join(root, 'media'));
      const db = new MediaDatabase(path.join(root, 'media.db'));
      await storage.ensureProjectDirs('return-earn');

      const fullSrc = path.join(root, 'full.webp');
      const thumbSrc = path.join(root, 'thumb.webp');
      await writeFile(fullSrc, Buffer.from('0123456789'));
      await writeFile(thumbSrc, Buffer.from('01234'));

      // 1. Healthy synced pair
      await storage.putPair('return-earn', ID_SYNCED, fullSrc, thumbSrc);
      db.insertMedia({ id: ID_SYNCED, project: 'return-earn', fullBytes: 10, thumbBytes: 5, createdAt: 100 });

      // 2. Untracked pair on disk (e.g. after restoring older SQLite backup)
      await storage.putPair('return-earn', ID_UNTRACKED, fullSrc, thumbSrc);

      // 3. Stale DB row missing from disk
      db.insertMedia({ id: ID_STALE_DB, project: 'return-earn', fullBytes: 99, thumbBytes: 11, createdAt: 200 });

      // 4. Dangling half-pair on disk (full without thumb)
      const halfFile = path.join(root, 'media', 'return-earn', 'full', `${ID_HALF_PAIR}.webp`);
      await writeFile(halfFile, Buffer.from('half'));

      // Dry-run reports all drift without changing DB or disk.
      const dryRun = await reconcileProject('return-earn', storage, db, { apply: false });
      assert.equal(dryRun.applied, false);
      assert.deepEqual(dryRun.staleDbIds, [ID_STALE_DB]);
      assert.deepEqual(dryRun.untrackedDiskIds, [ID_UNTRACKED]);
      assert.deepEqual(dryRun.danglingPaths, [halfFile]);
      assert.equal(db.getProjectStats('return-earn').fileCount, 2);

      // Apply repairs everything cleanly.
      const applied = await reconcileProject('return-earn', storage, db, { apply: true });
      assert.equal(applied.applied, true);
      assert.deepEqual(db.getProjectStats('return-earn'), { fileCount: 2, usedBytes: 30 });
      assert.deepEqual(db.listProjectIds('return-earn').slice().sort(), [ID_SYNCED, ID_UNTRACKED]);
      await assert.rejects(() => stat(halfFile), { code: 'ENOENT' });

      // Re-running dry-run now reports zero drift.
      const clean = await reconcileProject('return-earn', storage, db, { apply: false });
      assert.equal(clean.staleDbIds.length, 0);
      assert.equal(clean.untrackedDiskIds.length, 0);
      assert.equal(clean.danglingPaths.length, 0);

      db.close();
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});
