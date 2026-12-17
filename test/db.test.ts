import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';

import { MediaDatabase } from '../src/db.ts';

function hexId(index: number): string {
  return index.toString(16).padStart(32, '0');
}

describe('MediaDatabase', () => {
  it('tracks project stats, isolates deletes across projects, and passes health check', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'media-api-db-'));
    try {
      const db = new MediaDatabase(path.join(root, 'media.db'));
      db.checkHealth();

      db.insertMedia({ id: hexId(1), project: 'proj-a', fullBytes: 1000, thumbBytes: 200, createdAt: 100 });
      db.insertMedia({ id: hexId(2), project: 'proj-a', fullBytes: 2000, thumbBytes: 300, createdAt: 200 });
      db.insertMedia({ id: hexId(3), project: 'proj-b', fullBytes: 5000, thumbBytes: 500, createdAt: 150 });

      assert.deepEqual(db.getProjectStats('proj-a'), { fileCount: 2, usedBytes: 3500 });
      assert.deepEqual(db.getProjectStats('proj-b'), { fileCount: 1, usedBytes: 5500 });

      // Cross-project delete must fail (zero IDOR).
      assert.equal(db.deleteOne('proj-a', hexId(3)), false);
      assert.equal(db.getProjectStats('proj-b').fileCount, 1);

      // Own-project delete succeeds.
      assert.equal(db.deleteOne('proj-a', hexId(1)), true);
      assert.deepEqual(db.getProjectStats('proj-a'), { fileCount: 1, usedBytes: 2300 });

      db.close();
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('selects oldest records until usage drops to 50% target without ever deleting the newest upload', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'media-api-prune-'));
    try {
      const db = new MediaDatabase(path.join(root, 'media.db'));

      // Insert 4 records of 1000 bytes each (total = 4000 bytes) + unrelated project record.
      db.insertMedia({ id: hexId(10), project: 'return-earn', fullBytes: 800, thumbBytes: 200, createdAt: 1000 });
      db.insertMedia({ id: hexId(11), project: 'return-earn', fullBytes: 800, thumbBytes: 200, createdAt: 2000 });
      db.insertMedia({ id: hexId(12), project: 'return-earn', fullBytes: 800, thumbBytes: 200, createdAt: 3000 });
      db.insertMedia({ id: hexId(13), project: 'return-earn', fullBytes: 800, thumbBytes: 200, createdAt: 4000 });
      db.insertMedia({ id: hexId(99), project: 'other-proj', fullBytes: 9000, thumbBytes: 1000, createdAt: 500 });

      // Quota is 3500 -> current 4000 > 3500 -> target 50% = 1750 -> must select oldest 3 (drops to 1000 <= 1750).
      const victims = db.selectOldestToPrune('return-earn', hexId(13), 4000, 1750);
      assert.deepEqual(victims, [hexId(10), hexId(11), hexId(12)]);
      assert.ok(!victims.includes(hexId(13)));
      assert.ok(!victims.includes(hexId(99)));

      db.deleteMany('return-earn', victims);
      assert.deepEqual(db.getProjectStats('return-earn'), { fileCount: 1, usedBytes: 1000 });
      assert.deepEqual(db.getProjectStats('other-proj'), { fileCount: 1, usedBytes: 10_000 });

      db.close();
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('creates a consistent hot backup via VACUUM INTO while WAL mode is active', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'media-api-backup-'));
    try {
      const db = new MediaDatabase(path.join(root, 'media.db'));
      db.insertMedia({ id: hexId(1), project: 'return-earn', fullBytes: 4000, thumbBytes: 500, createdAt: 1000 });

      const backupPath = path.join(root, 'snapshot.db');
      db.backupTo(backupPath);
      db.close();

      const restored = new MediaDatabase(backupPath);
      assert.deepEqual(restored.getProjectStats('return-earn'), { fileCount: 1, usedBytes: 4500 });
      restored.close();
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});
