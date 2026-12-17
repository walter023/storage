import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { mkdir, mkdtemp, readdir, rm, stat, writeFile } from 'node:fs/promises';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';

import { createApp } from '../src/app.ts';
import { parseConfig } from '../src/config.ts';
import { MediaDatabase } from '../src/db.ts';
import { ImageProcessingError, ImageValidationError } from '../src/image.ts';
import type { ImageTranscoder } from '../src/image.ts';
import { RateLimiter } from '../src/rate-limit.ts';
import { LocalStorageAdapter } from '../src/storage.ts';

const TOKEN_A = '1'.repeat(64);
const TOKEN_B = '2'.repeat(64);
const TOKEN_PRIV = '3'.repeat(64);

const FAKE_JPEG = Buffer.from([
  0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01, 0x01, 0x01, 0x00, 0x48,
]);

function sha256Hex(token: string): string {
  return crypto.createHash('sha256').update(token, 'utf8').digest('hex');
}

function createFakeTranscoder(fullSize = 35_000, thumbSize = 5_000): ImageTranscoder {
  return {
    async transcodePair(_inputPath, fullOutPath, thumbOutPath) {
      await writeFile(fullOutPath, Buffer.alloc(fullSize, 0x41));
      await writeFile(thumbOutPath, Buffer.alloc(thumbSize, 0x42));
      return {
        fullBytes: fullSize,
        thumbBytes: thumbSize,
        sourceWidth: 1600,
        sourceHeight: 1200,
      };
    },
  };
}

async function startTestApp(options?: {
  transcoder?: ImageTranscoder;
  maxUploadBytes?: number;
  quotaBytesA?: number;
  authFailCapacity?: number;
}) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'media-api-e2e-'));
  const mediaDir = path.join(root, 'media');
  const tmpDir = path.join(root, 'tmp');
  await mkdir(tmpDir, { recursive: true });

  let clockMs = 1_700_000_000_000;
  const config = parseConfig({
    publicBaseUrl: 'https://media.sinverguenza.tech',
    maxUploadBytes: options?.maxUploadBytes ?? 2048,
    projects: {
      'return-earn': {
        tokenSha256s: [sha256Hex(TOKEN_A)],
        quotaBytes: options?.quotaBytesA ?? 120_000,
        visibility: 'public',
      },
      'other-app': {
        tokenSha256s: [sha256Hex(TOKEN_B)],
        quotaBytes: 500_000,
        visibility: 'public',
      },
      'private-app': {
        tokenSha256s: [sha256Hex(TOKEN_PRIV)],
        quotaBytes: 500_000,
        visibility: 'private',
      },
    },
  });

  const storage = new LocalStorageAdapter(mediaDir);
  for (const project of config.projects) {
    await storage.ensureProjectDirs(project.name);
  }
  const db = new MediaDatabase(path.join(root, 'media.db'));
  const logs: Array<Record<string, unknown>> = [];

  const server = createApp({
    config,
    db,
    storage,
    transcoder: options?.transcoder ?? createFakeTranscoder(),
    tmpDir,
    now: () => {
      clockMs += 1000;
      return clockMs;
    },
    requestLimiter: new RateLimiter({ capacity: 100, refillPerSecond: 100 }),
    authFailLimiter: new RateLimiter({
      capacity: options?.authFailCapacity ?? 3,
      refillPerSecond: 0.01,
    }),
    log: (entry) => logs.push(entry),
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  const baseUrl = `http://127.0.0.1:${port}`;

  return {
    baseUrl,
    root,
    mediaDir,
    tmpDir,
    db,
    storage,
    logs,
    async close() {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      db.close();
      await rm(root, { recursive: true, force: true });
    },
  };
}

describe('HTTP API end-to-end', () => {
  it('serves /health 200 when healthy and 503 when storage becomes unavailable', async () => {
    const ctx = await startTestApp();
    try {
      const okRes = await fetch(`${ctx.baseUrl}/health`);
      assert.equal(okRes.status, 200);
      assert.deepEqual(await okRes.json(), { status: 'ok' });

      // Remove media directory -> healthcheck must fail closed with 503.
      await rm(ctx.mediaDir, { recursive: true, force: true });
      const failRes = await fetch(`${ctx.baseUrl}/health`);
      assert.equal(failRes.status, 503);
      assert.deepEqual(await failRes.json(), { status: 'unhealthy' });
    } finally {
      await ctx.close();
    }
  });

  it('enforces auth (401), rate-limits repeated bad tokens (429), and rejects wrong methods/paths', async () => {
    const ctx = await startTestApp({ authFailCapacity: 2 });
    try {
      const r1 = await fetch(`${ctx.baseUrl}/v1/upload`, {
        method: 'POST',
        headers: { 'X-Real-IP': '198.51.100.10' },
        body: FAKE_JPEG,
      });
      assert.equal(r1.status, 401);

      const r2 = await fetch(`${ctx.baseUrl}/v1/stats`, {
        headers: { Authorization: `Bearer ${'f'.repeat(64)}`, 'X-Real-IP': '198.51.100.10' },
      });
      assert.equal(r2.status, 401);

      // 3rd failed attempt from same IP hits authFailLimiter -> 429 with Retry-After
      const r3 = await fetch(`${ctx.baseUrl}/v1/stats`, {
        headers: { Authorization: `Bearer ${'f'.repeat(64)}`, 'X-Real-IP': '198.51.100.10' },
      });
      assert.equal(r3.status, 429);
      assert.ok(Number(r3.headers.get('retry-after')) >= 1);

      // Method guards and unknown routes
      const r405 = await fetch(`${ctx.baseUrl}/v1/upload`, { method: 'GET' });
      assert.equal(r405.status, 405);
      const r404 = await fetch(`${ctx.baseUrl}/does-not-exist`);
      assert.equal(r404.status, 404);
    } finally {
      await ctx.close();
    }
  });

  it('rejects empty (400), oversized (413), disallowed MIME (415), pixel-bomb/corrupt (422), and private project (501)', async () => {
    const bombTranscoder: ImageTranscoder = {
      async transcodePair() {
        throw new ImageValidationError('Image dimensions exceed maximum allowed side (16384px)');
      },
    };

    const ctx = await startTestApp({ maxUploadBytes: 1024, transcoder: bombTranscoder });
    try {
      const authA = { Authorization: `Bearer ${TOKEN_A}` };

      // 400 Empty body
      const r400 = await fetch(`${ctx.baseUrl}/v1/upload`, { method: 'POST', headers: authA, body: Buffer.alloc(0) });
      assert.equal(r400.status, 400);

      // 413 Oversized payload
      const r413 = await fetch(`${ctx.baseUrl}/v1/upload`, { method: 'POST', headers: authA, body: Buffer.alloc(1500, 0xff) });
      assert.equal(r413.status, 413);

      // 415 Disguised HTML/SVG payload
      const r415 = await fetch(`${ctx.baseUrl}/v1/upload`, {
        method: 'POST',
        headers: authA,
        body: Buffer.from('<!DOCTYPE html><script>alert(1)</script>'),
      });
      assert.equal(r415.status, 415);

      // 422 Pixel bomb rejected by transcoder
      const r422 = await fetch(`${ctx.baseUrl}/v1/upload`, { method: 'POST', headers: authA, body: FAKE_JPEG });
      assert.equal(r422.status, 422);

      // 501 Fail-closed for private project
      const r501 = await fetch(`${ctx.baseUrl}/v1/upload`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${TOKEN_PRIV}` },
        body: FAKE_JPEG,
      });
      assert.equal(r501.status, 501);

      // Temp directory must be completely clean after all rejections.
      assert.deepEqual(await readdir(ctx.tmpDir), []);
    } finally {
      await ctx.close();
    }
  });

  it('maps generic transcoder failures to 422 without leaking internal error details', async () => {
    const failingTranscoder: ImageTranscoder = {
      async transcodePair() {
        throw new ImageProcessingError('internal /tmp/secret stderr detail');
      },
    };
    const ctx = await startTestApp({ transcoder: failingTranscoder });
    try {
      const res = await fetch(`${ctx.baseUrl}/v1/upload`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${TOKEN_A}` },
        body: FAKE_JPEG,
      });
      assert.equal(res.status, 422);
      assert.deepEqual(await res.json(), { error: 'Invalid or corrupted image' });
    } finally {
      await ctx.close();
    }
  });

  it('uploads photos, isolates stats/deletes across projects, and prunes oldest 50% upon quota overflow', async () => {
    // Each upload produces 35_000 + 5_000 = 40_000 bytes. Quota for return-earn is 120_000 bytes.
    // Uploads 1..3 -> 40k, 80k, 120k (within quota).
    // Upload 4 -> 160k > 120k -> target = 60k -> prunes oldest 3 (drops to 40k <= 60k), preserving upload 4.
    const ctx = await startTestApp({ quotaBytesA: 120_000 });
    try {
      const authA = { Authorization: `Bearer ${TOKEN_A}` };
      const authB = { Authorization: `Bearer ${TOKEN_B}` };

      // Upload 1 file to other-app first (must never be touched by return-earn's prune or delete).
      const otherRes = await fetch(`${ctx.baseUrl}/v1/upload`, { method: 'POST', headers: authB, body: FAKE_JPEG });
      assert.equal(otherRes.status, 201);
      const otherBody = (await otherRes.json()) as { id: string; project: string };
      assert.equal(otherBody.project, 'other-app');

      // Project A cannot delete Project B's media (404, zero IDOR).
      const crossDel = await fetch(`${ctx.baseUrl}/v1/media/${otherBody.id}`, {
        method: 'DELETE',
        headers: authA,
      });
      assert.equal(crossDel.status, 404);

      const uploadedIds: string[] = [];
      for (let i = 1; i <= 3; i += 1) {
        const res = await fetch(`${ctx.baseUrl}/v1/upload`, { method: 'POST', headers: authA, body: FAKE_JPEG });
        assert.equal(res.status, 201);
        const body = (await res.json()) as {
          id: string;
          url: string;
          thumbnailUrl: string;
          prunedCount: number;
        };
        assert.equal(body.prunedCount, 0);
        assert.equal(body.url, `https://media.sinverguenza.tech/m/return-earn/full/${body.id}.webp`);
        assert.equal(body.thumbnailUrl, `https://media.sinverguenza.tech/m/return-earn/thumb/${body.id}.webp`);
        uploadedIds.push(body.id);
      }

      // 4th upload crosses 120_000 -> triggers 50% prune of oldest 3.
      const res4 = await fetch(`${ctx.baseUrl}/v1/upload`, { method: 'POST', headers: authA, body: FAKE_JPEG });
      assert.equal(res4.status, 201);
      const body4 = (await res4.json()) as { id: string; prunedCount: number };
      assert.equal(body4.prunedCount, 3);

      // Oldest 3 are gone from disk; 4th survives with 0644 permissions.
      for (const oldId of uploadedIds) {
        await assert.rejects(
          () => stat(path.join(ctx.mediaDir, 'return-earn', 'full', `${oldId}.webp`)),
          { code: 'ENOENT' },
        );
      }
      const survivedStat = await stat(path.join(ctx.mediaDir, 'return-earn', 'full', `${body4.id}.webp`));
      assert.equal(survivedStat.mode & 0o777, 0o644);

      // Stats reflect post-prune usage for return-earn and intact usage for other-app.
      const statsA = (await (await fetch(`${ctx.baseUrl}/v1/stats`, { headers: authA })).json()) as {
        fileCount: number;
        usedBytes: number;
      };
      assert.equal(statsA.fileCount, 1);
      assert.equal(statsA.usedBytes, 40_000);

      const statsB = (await (await fetch(`${ctx.baseUrl}/v1/stats`, { headers: authB })).json()) as {
        fileCount: number;
        usedBytes: number;
      };
      assert.equal(statsB.fileCount, 1);
      assert.equal(statsB.usedBytes, 40_000);

      // Own project delete removes the surviving photo.
      const delOk = await fetch(`${ctx.baseUrl}/v1/media/${body4.id}`, {
        method: 'DELETE',
        headers: authA,
      });
      assert.equal(delOk.status, 200);
      assert.deepEqual(await delOk.json(), { deleted: true, id: body4.id });

      // Invalid ID returns 400.
      const delBad = await fetch(`${ctx.baseUrl}/v1/media/not-a-hex-id`, {
        method: 'DELETE',
        headers: authA,
      });
      assert.equal(delBad.status, 400);

      // Zero temp files left behind.
      assert.deepEqual(await readdir(ctx.tmpDir), []);
    } finally {
      await ctx.close();
    }
  });
});
