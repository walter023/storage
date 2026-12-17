import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, stat, utimes, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';

import { parseConfig } from '../src/config.ts';
import {
  createPublicUrlBuilder,
  LocalStorageAdapter,
  PrivateVisibilityNotImplementedError,
} from '../src/storage.ts';

const VALID_ID = '0123456789abcdef0123456789abcdef';
const SECOND_ID = 'fedcba9876543210fedcba9876543210';

describe('createPublicUrlBuilder', () => {
  const cfg = parseConfig({
    publicBaseUrl: 'https://media.sinverguenza.tech',
    projects: {
      'return-earn': {
        tokenSha256s: ['a'.repeat(64)],
        quotaBytes: 200_000,
        visibility: 'public',
      },
      'private-app': {
        tokenSha256s: ['b'.repeat(64)],
        quotaBytes: 200_000,
        visibility: 'private',
      },
    },
  });

  const urlBuilder = createPublicUrlBuilder(cfg.publicBaseUrl);

  it('builds public URLs for public projects', () => {
    const publicProject = cfg.projects[0]!;
    const urls = urlBuilder.buildUrls(publicProject, VALID_ID);
    assert.deepEqual(urls, {
      url: `https://media.sinverguenza.tech/m/return-earn/full/${VALID_ID}.webp`,
      thumbnailUrl: `https://media.sinverguenza.tech/m/return-earn/thumb/${VALID_ID}.webp`,
    });
  });

  it('fails closed when building URLs for a private project', () => {
    const privateProject = cfg.projects[1]!;
    assert.throws(
      () => urlBuilder.buildUrls(privateProject, VALID_ID),
      PrivateVisibilityNotImplementedError,
    );
  });

  it('rejects non-hex or path-traversal media IDs', () => {
    const publicProject = cfg.projects[0]!;
    assert.throws(() => urlBuilder.buildUrls(publicProject, '../etc/passwd'), /Invalid media identifier/);
    assert.throws(() => urlBuilder.buildUrls(publicProject, 'short'), /Invalid media identifier/);
  });
});

describe('LocalStorageAdapter', () => {
  it('writes pairs atomically with 0644 permissions, passes health check, and deletes cleanly', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'media-api-storage-'));
    try {
      const storage = new LocalStorageAdapter(path.join(root, 'media'));
      await storage.ensureProjectDirs('return-earn');
      await storage.checkHealth();

      const fullSrc = path.join(root, 'full.webp');
      const thumbSrc = path.join(root, 'thumb.webp');
      await writeFile(fullSrc, Buffer.from('full-image-bytes'));
      await writeFile(thumbSrc, Buffer.from('thumb-bytes'));

      await storage.putPair('return-earn', VALID_ID, fullSrc, thumbSrc);

      const fullDest = path.join(root, 'media', 'return-earn', 'full', `${VALID_ID}.webp`);
      const thumbDest = path.join(root, 'media', 'return-earn', 'thumb', `${VALID_ID}.webp`);

      assert.equal((await readFile(fullDest)).toString(), 'full-image-bytes');
      assert.equal((await readFile(thumbDest)).toString(), 'thumb-bytes');
      assert.equal((await stat(fullDest)).mode & 0o777, 0o644);
      assert.equal((await stat(thumbDest)).mode & 0o777, 0o644);

      // Delete is idempotent (deleting twice does not throw ENOENT).
      await storage.deletePair('return-earn', VALID_ID);
      await storage.deletePair('return-earn', VALID_ID);

      await assert.rejects(() => stat(fullDest), { code: 'ENOENT' });
      await assert.rejects(() => stat(thumbDest), { code: 'ENOENT' });
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('rolls back full file if writing thumbnail fails', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'media-api-rollback-'));
    try {
      const storage = new LocalStorageAdapter(path.join(root, 'media'));
      await storage.ensureProjectDirs('return-earn');

      const fullSrc = path.join(root, 'full.webp');
      await writeFile(fullSrc, Buffer.from('full-bytes'));

      await assert.rejects(() =>
        storage.putPair('return-earn', VALID_ID, fullSrc, path.join(root, 'missing-thumb.webp')),
      );

      const fullDest = path.join(root, 'media', 'return-earn', 'full', `${VALID_ID}.webp`);
      await assert.rejects(() => stat(fullDest), { code: 'ENOENT' });
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('blocks path traversal in project names and media IDs', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'media-api-guard-'));
    try {
      const storage = new LocalStorageAdapter(path.join(root, 'media'));
      await assert.rejects(() => storage.ensureProjectDirs('../outside'), /Invalid project identifier/);
      await assert.rejects(() => storage.deletePair('return-earn', '../secret'), /Invalid media identifier/);
      await assert.rejects(() => storage.deleteFile('/etc/passwd'), /outside storage base directory/);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('scans complete pairs, unpaired half-files, and stale temp files accurately', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'media-api-scan-'));
    try {
      const storage = new LocalStorageAdapter(path.join(root, 'media'));
      await storage.ensureProjectDirs('return-earn');

      const fullSrc = path.join(root, 'full.webp');
      const thumbSrc = path.join(root, 'thumb.webp');
      await writeFile(fullSrc, Buffer.from('1234567890'));
      await writeFile(thumbSrc, Buffer.from('12345'));
      await storage.putPair('return-earn', VALID_ID, fullSrc, thumbSrc);

      // Half-pair (full only, missing thumb)
      const orphanFull = path.join(root, 'media', 'return-earn', 'full', `${SECOND_ID}.webp`);
      await writeFile(orphanFull, Buffer.from('orphan'));

      // Stale .tmp file (older than 5 min) vs fresh .tmp file (in-flight upload)
      const staleTmp = path.join(root, 'media', 'return-earn', 'full', `.${SECOND_ID}.tmp`);
      const freshTmp = path.join(root, 'media', 'return-earn', 'thumb', `.${SECOND_ID}.tmp`);
      await writeFile(staleTmp, Buffer.from('stale'));
      await writeFile(freshTmp, Buffer.from('in-flight'));
      const oldDate = new Date(Date.now() - 10 * 60 * 1000);
      await utimes(staleTmp, oldDate, oldDate);

      const scan = await storage.scanProject('return-earn');
      assert.equal(scan.completePairs.length, 1);
      assert.equal(scan.completePairs[0]?.id, VALID_ID);
      assert.equal(scan.completePairs[0]?.fullBytes, 10);
      assert.equal(scan.completePairs[0]?.thumbBytes, 5);
      assert.ok(scan.danglingPaths.includes(orphanFull));
      assert.ok(scan.danglingPaths.includes(staleTmp));
      assert.ok(!scan.danglingPaths.includes(freshTmp));
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});
