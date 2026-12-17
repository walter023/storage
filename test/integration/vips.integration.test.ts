import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { promisify } from 'node:util';
import { deflateSync } from 'node:zlib';

import {
  createVipsTranscoder,
  detectImageExtension,
  ImageProcessingError,
} from '../../src/image.ts';

const execFileAsync = promisify(execFile);

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) {
      c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(buf: Uint8Array): number {
  let crc = 0xffffffff;
  for (let i = 0; i < buf.length; i += 1) {
    crc = CRC_TABLE[(crc ^ buf[i]!) & 0xff]! ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function makePngChunk(type: string, data: Uint8Array): Buffer {
  const typeBuf = Buffer.from(type, 'ascii');
  const lenBuf = Buffer.alloc(4);
  lenBuf.writeUInt32BE(data.length, 0);

  const crcInput = Buffer.concat([typeBuf, data]);
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32(crcInput), 0);

  return Buffer.concat([lenBuf, typeBuf, data, crcBuf]);
}

function buildValidTestPng(width: number, height: number, commentMetadata: string): Buffer {
  const signature = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 2; // RGB color type
  ihdr[10] = 0; // compression
  ihdr[11] = 0; // filter
  ihdr[12] = 0; // interlace

  const textPayload = Buffer.from(`Comment\0${commentMetadata}`, 'latin1');

  const rowStride = 1 + width * 3;
  const raw = Buffer.alloc(rowStride * height, 0x55);
  for (let y = 0; y < height; y += 1) {
    raw[y * rowStride] = 0; // PNG filter type 0 (None)
  }
  const compressed = deflateSync(raw, { level: 1 });

  return Buffer.concat([
    signature,
    makePngChunk('IHDR', ihdr),
    makePngChunk('tEXt', textPayload),
    makePngChunk('IDAT', compressed),
    makePngChunk('IEND', Buffer.alloc(0)),
  ]);
}

async function readVipsDimension(filePath: string, field: 'width' | 'height'): Promise<number> {
  const { stdout } = await execFileAsync('vipsheader', ['-f', field, filePath], {
    encoding: 'utf8',
  });
  return Number.parseInt(stdout.trim(), 10);
}

describe('libvips real integration', () => {
  it('downscales large images to WhatsApp WebP dimensions, generates thumbnails, and strips metadata', async () => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'media-api-vips-int-'));
    try {
      const secretMarker = 'GPSLatitude=33.8688S_SECRET_EXIF_MARKER';
      const pngBytes = buildValidTestPng(2400, 1800, secretMarker);
      assert.equal(detectImageExtension(pngBytes), 'png');
      assert.ok(pngBytes.includes(Buffer.from(secretMarker)));

      const inputPath = path.join(tmpDir, 'in-large.png');
      const fullOutPath = path.join(tmpDir, 'out-full.webp');
      const thumbOutPath = path.join(tmpDir, 'out-thumb.webp');
      await writeFile(inputPath, pngBytes);

      const transcoder = createVipsTranscoder();
      const result = await transcoder.transcodePair(inputPath, fullOutPath, thumbOutPath);

      assert.equal(result.sourceWidth, 2400);
      assert.equal(result.sourceHeight, 1800);
      assert.ok(result.fullBytes > 0);
      assert.ok(result.thumbBytes > 0);

      const [fullBuf, thumbBuf] = await Promise.all([readFile(fullOutPath), readFile(thumbOutPath)]);
      assert.equal(detectImageExtension(fullBuf), 'webp');
      assert.equal(detectImageExtension(thumbBuf), 'webp');

      // Metadata marker must be completely stripped from both outputs.
      assert.equal(fullBuf.includes(Buffer.from(secretMarker)), false);
      assert.equal(thumbBuf.includes(Buffer.from(secretMarker)), false);

      // Aspect ratio 4:3 preserved: 2400x1800 -> 1600x1200 (full) and 360x270 (thumb).
      assert.equal(await readVipsDimension(fullOutPath, 'width'), 1600);
      assert.equal(await readVipsDimension(fullOutPath, 'height'), 1200);
      assert.equal(await readVipsDimension(thumbOutPath, 'width'), 360);
      assert.equal(await readVipsDimension(thumbOutPath, 'height'), 270);
    } finally {
      await rm(tmpDir, { recursive: true, force: true });
    }
  });

  it('never upscales images smaller than target bounds', async () => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'media-api-vips-small-'));
    try {
      const inputPath = path.join(tmpDir, 'in-small.png');
      const fullOutPath = path.join(tmpDir, 'out-full.webp');
      const thumbOutPath = path.join(tmpDir, 'out-thumb.webp');
      await writeFile(inputPath, buildValidTestPng(200, 150, 'small-photo'));

      const transcoder = createVipsTranscoder();
      await transcoder.transcodePair(inputPath, fullOutPath, thumbOutPath);

      assert.equal(await readVipsDimension(fullOutPath, 'width'), 200);
      assert.equal(await readVipsDimension(fullOutPath, 'height'), 150);
      assert.equal(await readVipsDimension(thumbOutPath, 'width'), 200);
      assert.equal(await readVipsDimension(thumbOutPath, 'height'), 150);
    } finally {
      await rm(tmpDir, { recursive: true, force: true });
    }
  });

  it('rejects corrupted JPEG files with ImageProcessingError', async () => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'media-api-vips-corrupt-'));
    try {
      const inputPath = path.join(tmpDir, 'in-corrupt.jpg');
      const fullOutPath = path.join(tmpDir, 'out-full.webp');
      const thumbOutPath = path.join(tmpDir, 'out-thumb.webp');
      // Valid JPEG magic header followed by garbage bytes.
      const corrupt = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0xde, 0xad, 0xbe, 0xef, 0x00, 0x00]);
      await writeFile(inputPath, corrupt);

      const transcoder = createVipsTranscoder();
      await assert.rejects(
        () => transcoder.transcodePair(inputPath, fullOutPath, thumbOutPath),
        ImageProcessingError,
      );
    } finally {
      await rm(tmpDir, { recursive: true, force: true });
    }
  });
});
