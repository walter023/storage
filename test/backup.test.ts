import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';

import { runHotBackup } from '../src/cli/backup.ts';
import { MediaDatabase } from '../src/db.ts';

describe('runHotBackup', () => {
  it('writes a standalone SQLite snapshot readable independently from the live WAL DB', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'media-api-cli-backup-'));
    try {
      const livePath = path.join(root, 'media.db');
      const liveDb = new MediaDatabase(livePath);
      liveDb.insertMedia({
        id: 'a'.repeat(32),
        project: 'return-earn',
        fullBytes: 12_345,
        thumbBytes: 2_345,
        createdAt: 1_700_000_000_000,
      });

      const snapshotPath = path.join(root, 'snapshot.db');
      // Run hot backup while live WAL connection is still open.
      runHotBackup(livePath, snapshotPath);
      liveDb.close();

      const snapshotDb = new MediaDatabase(snapshotPath);
      assert.deepEqual(snapshotDb.getProjectStats('return-earn'), {
        fileCount: 1,
        usedBytes: 14_690,
      });
      snapshotDb.close();
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});
