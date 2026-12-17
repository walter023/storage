import { execFile } from 'node:child_process';
import { stat } from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

export type ImageExtension = 'jpg' | 'png' | 'webp';

export interface ImageDimensions {
  readonly width: number;
  readonly height: number;
}

export interface TranscodeResult {
  readonly fullBytes: number;
  readonly thumbBytes: number;
  readonly sourceWidth: number;
  readonly sourceHeight: number;
}

export interface ImageTranscoder {
  transcodePair(
    inputPath: string,
    fullOutPath: string,
    thumbOutPath: string,
  ): Promise<TranscodeResult>;
}

export interface ExecRunnerOptions {
  readonly timeout: number;
  readonly maxBuffer: number;
  readonly env: Readonly<Record<string, string>>;
}

export type ExecRunner = (
  file: string,
  args: readonly string[],
  options: ExecRunnerOptions,
) => Promise<{ readonly stdout: string; readonly stderr: string }>;

export interface StatSizeFn {
  (filePath: string): Promise<number>;
}

export const MAX_IMAGE_DIMENSION = 16_384;
export const MAX_IMAGE_PIXELS = 100_000_000;

export const FULL_MAX_DIMENSION = 1600;
export const FULL_WEBP_QUALITY = 78;
export const THUMB_MAX_DIMENSION = 360;
export const THUMB_WEBP_QUALITY = 72;

const HEADER_TIMEOUT_MS = 5_000;
const TRANSCODE_TIMEOUT_MS = 15_000;
const MAX_EXEC_BUFFER = 256 * 1024;
const SAFE_ABSOLUTE_PATH_RE = /^\/[a-zA-Z0-9/_.-]+$/;

const SANITIZED_VIPS_ENV: Readonly<Record<string, string>> = Object.freeze({
  PATH: '/usr/local/bin:/usr/bin:/bin',
  VIPS_CONCURRENCY: '1',
  VIPS_DISC_THRESHOLD: '20m',
  TMPDIR: '/tmp',
});

export class ImageValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ImageValidationError';
  }
}

export class ImageProcessingError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ImageProcessingError';
  }
}

export function detectImageExtension(headerBuf: Uint8Array): ImageExtension | null {
  if (headerBuf.length < 12) {
    return null;
  }

  // JPEG: FF D8 FF followed by a valid JPEG marker byte (0xC0..0xFE)
  if (
    headerBuf[0] === 0xff &&
    headerBuf[1] === 0xd8 &&
    headerBuf[2] === 0xff &&
    headerBuf[3] !== undefined &&
    headerBuf[3] >= 0xc0 &&
    headerBuf[3] <= 0xfe
  ) {
    return 'jpg';
  }

  // PNG: 89 50 4E 47 0D 0A 1A 0A
  if (
    headerBuf[0] === 0x89 &&
    headerBuf[1] === 0x50 &&
    headerBuf[2] === 0x4e &&
    headerBuf[3] === 0x47 &&
    headerBuf[4] === 0x0d &&
    headerBuf[5] === 0x0a &&
    headerBuf[6] === 0x1a &&
    headerBuf[7] === 0x0a
  ) {
    return 'png';
  }

  // WebP: RIFF....WEBP
  if (
    headerBuf[0] === 0x52 &&
    headerBuf[1] === 0x49 &&
    headerBuf[2] === 0x46 &&
    headerBuf[3] === 0x46 &&
    headerBuf[8] === 0x57 &&
    headerBuf[9] === 0x45 &&
    headerBuf[10] === 0x42 &&
    headerBuf[11] === 0x50
  ) {
    return 'webp';
  }

  return null;
}

export function validateImageDimensions(width: number, height: number): ImageDimensions {
  if (
    !Number.isSafeInteger(width) ||
    !Number.isSafeInteger(height) ||
    width < 1 ||
    height < 1
  ) {
    throw new ImageValidationError('Invalid image dimensions');
  }
  if (width > MAX_IMAGE_DIMENSION || height > MAX_IMAGE_DIMENSION) {
    throw new ImageValidationError(
      `Image dimensions exceed maximum allowed side (${MAX_IMAGE_DIMENSION}px)`,
    );
  }
  if (width * height > MAX_IMAGE_PIXELS) {
    throw new ImageValidationError(
      `Image pixel count exceeds maximum allowed (${MAX_IMAGE_PIXELS} pixels)`,
    );
  }
  return Object.freeze({ width, height });
}

function assertSafeTempPath(filePath: string): void {
  if (!path.isAbsolute(filePath) || !SAFE_ABSOLUTE_PATH_RE.test(filePath) || filePath.includes('..')) {
    throw new ImageProcessingError('Unsafe temporary file path');
  }
}

function parsePositiveIntHeader(raw: string): number {
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) {
    throw new ImageProcessingError('Invalid dimension header from image probe');
  }
  const value = Number.parseInt(trimmed, 10);
  if (!Number.isSafeInteger(value) || value < 1) {
    throw new ImageProcessingError('Invalid dimension value from image probe');
  }
  return value;
}

const defaultExecRunner: ExecRunner = async (file, args, options) => {
  const result = await execFileAsync(file, [...args], {
    timeout: options.timeout,
    maxBuffer: options.maxBuffer,
    env: { ...options.env },
    encoding: 'utf8',
  });
  return { stdout: result.stdout, stderr: result.stderr };
};

const defaultStatSize: StatSizeFn = async (filePath) => {
  const info = await stat(filePath);
  return info.size;
};

export function createVipsTranscoder(
  runner: ExecRunner = defaultExecRunner,
  getFileSize: StatSizeFn = defaultStatSize,
): ImageTranscoder {
  async function probeDimensions(inputPath: string): Promise<ImageDimensions> {
    let widthRaw: string;
    let heightRaw: string;
    try {
      const widthOut = await runner('vipsheader', ['-f', 'width', inputPath], {
        timeout: HEADER_TIMEOUT_MS,
        maxBuffer: MAX_EXEC_BUFFER,
        env: SANITIZED_VIPS_ENV,
      });
      const heightOut = await runner('vipsheader', ['-f', 'height', inputPath], {
        timeout: HEADER_TIMEOUT_MS,
        maxBuffer: MAX_EXEC_BUFFER,
        env: SANITIZED_VIPS_ENV,
      });
      widthRaw = widthOut.stdout;
      heightRaw = heightOut.stdout;
    } catch {
      throw new ImageProcessingError('Invalid or corrupted image');
    }

    const width = parsePositiveIntHeader(widthRaw);
    const height = parsePositiveIntHeader(heightRaw);
    return validateImageDimensions(width, height);
  }

  async function runThumbnail(
    inputPath: string,
    outputPath: string,
    maxDimension: number,
    quality: number,
  ): Promise<void> {
    try {
      await runner(
        'vipsthumbnail',
        [
          inputPath,
          '--size',
          `${maxDimension}x${maxDimension}>`,
          '-o',
          `${outputPath}[Q=${quality},strip]`,
        ],
        {
          timeout: TRANSCODE_TIMEOUT_MS,
          maxBuffer: MAX_EXEC_BUFFER,
          env: SANITIZED_VIPS_ENV,
        },
      );
    } catch {
      throw new ImageProcessingError('Failed to transcode image');
    }
  }

  return {
    async transcodePair(inputPath, fullOutPath, thumbOutPath): Promise<TranscodeResult> {
      assertSafeTempPath(inputPath);
      assertSafeTempPath(fullOutPath);
      assertSafeTempPath(thumbOutPath);

      const dims = await probeDimensions(inputPath);

      await runThumbnail(inputPath, fullOutPath, FULL_MAX_DIMENSION, FULL_WEBP_QUALITY);
      await runThumbnail(inputPath, thumbOutPath, THUMB_MAX_DIMENSION, THUMB_WEBP_QUALITY);

      const [fullBytes, thumbBytes] = await Promise.all([
        getFileSize(fullOutPath),
        getFileSize(thumbOutPath),
      ]);

      if (fullBytes <= 0 || thumbBytes <= 0) {
        throw new ImageProcessingError('Generated empty output image');
      }

      return Object.freeze({
        fullBytes,
        thumbBytes,
        sourceWidth: dims.width,
        sourceHeight: dims.height,
      });
    },
  };
}
