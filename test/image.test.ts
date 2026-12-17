import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import {
  createVipsTranscoder,
  detectImageExtension,
  ImageProcessingError,
  ImageValidationError,
  MAX_IMAGE_DIMENSION,
  validateImageDimensions,
} from '../src/image.ts';
import type { ExecRunner } from '../src/image.ts';

describe('detectImageExtension', () => {
  it('recognizes JPEG, PNG, and WebP magic bytes', () => {
    const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01]);
    const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d]);
    const webp = Buffer.from('RIFF\x24\x00\x00\x00WEBPVP8 ', 'latin1');

    assert.equal(detectImageExtension(jpeg), 'jpg');
    assert.equal(detectImageExtension(png), 'png');
    assert.equal(detectImageExtension(webp), 'webp');
  });

  it('rejects HTML, SVG, PDF, GIF, scripts, truncated buffers, and malformed headers', () => {
    const disallowed = [
      Buffer.from(''),
      Buffer.from([0xff, 0xd8, 0xff]), // truncated < 12 bytes
      Buffer.from([0xff, 0xd8, 0xff, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00]),
      Buffer.from('<!DOCTYPE html><html><script>alert(1)</script></html>'),
      Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"></svg>'),
      Buffer.from('%PDF-1.7\n1 0 obj'),
      Buffer.from('GIF89a\x01\x00\x01\x00\x80\x00\x00'),
      Buffer.from('#!/bin/sh\nrm -rf /'),
      Buffer.from('RIFF\x24\x00\x00\x00AVI LIST', 'latin1'),
    ];
    for (const payload of disallowed) {
      assert.equal(detectImageExtension(payload), null);
    }
  });
});

describe('validateImageDimensions', () => {
  it('accepts realistic phone and high-res photo dimensions', () => {
    assert.deepEqual(validateImageDimensions(4032, 3024), { width: 4032, height: 3024 });
    assert.deepEqual(validateImageDimensions(1, 1), { width: 1, height: 1 });
  });

  it('rejects pixel bombs exceeding side limit or 100 MP total', () => {
    assert.throws(
      () => validateImageDimensions(MAX_IMAGE_DIMENSION + 1, 100),
      ImageValidationError,
    );
    assert.throws(
      () => validateImageDimensions(100, MAX_IMAGE_DIMENSION + 1),
      ImageValidationError,
    );
    // 12000 x 12000 = 144 MP > 100 MP even though each side <= 16384
    assert.throws(() => validateImageDimensions(12_000, 12_000), ImageValidationError);
    assert.throws(() => validateImageDimensions(0, 100), ImageValidationError);
    assert.throws(() => validateImageDimensions(-10, 100), ImageValidationError);
  });
});

describe('createVipsTranscoder', () => {
  it('probes dimensions first, then invokes vipsthumbnail with WhatsApp WebP strip flags and sanitized env', async () => {
    const calls: Array<{ file: string; args: readonly string[]; env: Readonly<Record<string, string>> }> = [];

    const fakeRunner: ExecRunner = async (file, args, options) => {
      calls.push({ file, args, env: options.env });
      if (file === 'vipsheader' && args[1] === 'width') return { stdout: '4032\n', stderr: '' };
      if (file === 'vipsheader' && args[1] === 'height') return { stdout: '3024\n', stderr: '' };
      return { stdout: '', stderr: '' };
    };

    const fakeStat = async (filePath: string) => (filePath.includes('full') ? 145_000 : 18_500);
    const transcoder = createVipsTranscoder(fakeRunner, fakeStat);

    const result = await transcoder.transcodePair(
      '/tmp/in-abc123.jpg',
      '/tmp/out-abc123-full.webp',
      '/tmp/out-abc123-thumb.webp',
    );

    assert.deepEqual(result, {
      fullBytes: 145_000,
      thumbBytes: 18_500,
      sourceWidth: 4032,
      sourceHeight: 3024,
    });

    assert.equal(calls.length, 4);
    assert.equal(calls[0]?.file, 'vipsheader');
    assert.deepEqual(calls[0]?.args, ['-f', 'width', '/tmp/in-abc123.jpg']);
    assert.equal(calls[1]?.file, 'vipsheader');
    assert.deepEqual(calls[1]?.args, ['-f', 'height', '/tmp/in-abc123.jpg']);

    assert.equal(calls[2]?.file, 'vipsthumbnail');
    assert.deepEqual(calls[2]?.args, [
      '/tmp/in-abc123.jpg',
      '--size',
      '1600x1600>',
      '-o',
      '/tmp/out-abc123-full.webp[Q=78,strip]',
    ]);
    assert.equal(calls[2]?.env['VIPS_CONCURRENCY'], '1');
    assert.equal(calls[2]?.env['VIPS_DISC_THRESHOLD'], '20m');

    assert.equal(calls[3]?.file, 'vipsthumbnail');
    assert.deepEqual(calls[3]?.args, [
      '/tmp/in-abc123.jpg',
      '--size',
      '360x360>',
      '-o',
      '/tmp/out-abc123-thumb.webp[Q=72,strip]',
    ]);
  });

  it('aborts pixel bombs before invoking vipsthumbnail', async () => {
    const invokedFiles: string[] = [];
    const fakeRunner: ExecRunner = async (file, args) => {
      invokedFiles.push(file);
      if (file === 'vipsheader' && args[1] === 'width') return { stdout: '15000\n', stderr: '' };
      if (file === 'vipsheader' && args[1] === 'height') return { stdout: '15000\n', stderr: '' };
      return { stdout: '', stderr: '' };
    };

    const transcoder = createVipsTranscoder(fakeRunner, async () => 1000);
    await assert.rejects(
      () =>
        transcoder.transcodePair(
          '/tmp/in-bomb.png',
          '/tmp/out-full.webp',
          '/tmp/out-thumb.webp',
        ),
      ImageValidationError,
    );
    assert.deepEqual(invokedFiles, ['vipsheader', 'vipsheader']);
  });

  it('rejects unsafe paths containing libvips option brackets, traversal, or relative paths', async () => {
    const transcoder = createVipsTranscoder(
      async () => ({ stdout: '100', stderr: '' }),
      async () => 1000,
    );

    const badPaths = [
      'relative/in.jpg',
      '/tmp/in[n=-1].jpg',
      '/tmp/../etc/passwd',
      '/tmp/in%s.jpg',
    ];
    for (const bad of badPaths) {
      await assert.rejects(
        () => transcoder.transcodePair(bad, '/tmp/out-full.webp', '/tmp/out-thumb.webp'),
        ImageProcessingError,
      );
    }
  });

  it('maps corrupted image errors and empty output files to ImageProcessingError', async () => {
    const failingRunner: ExecRunner = async () => {
      throw new Error('vips: corrupted jpeg stream');
    };
    const transcoder = createVipsTranscoder(failingRunner, async () => 1000);
    await assert.rejects(
      () =>
        transcoder.transcodePair(
          '/tmp/in-corrupt.jpg',
          '/tmp/out-full.webp',
          '/tmp/out-thumb.webp',
        ),
      ImageProcessingError,
    );

    const emptyOutputTranscoder = createVipsTranscoder(
      async (_file, args) => ({ stdout: args[1] ? '800\n' : '', stderr: '' }),
      async () => 0,
    );
    await assert.rejects(
      () =>
        emptyOutputTranscoder.transcodePair(
          '/tmp/in-ok.jpg',
          '/tmp/out-full.webp',
          '/tmp/out-thumb.webp',
        ),
      ImageProcessingError,
    );
  });
});
