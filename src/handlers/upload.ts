import crypto from 'node:crypto';
import { rename, unlink } from 'node:fs/promises';
import type { IncomingMessage, ServerResponse } from 'node:http';
import path from 'node:path';

import { QueueOverflowError } from '../concurrency.ts';
import type { ProjectLockManager, Semaphore } from '../concurrency.ts';
import type { AppConfig, ProjectConfig } from '../config.ts';
import type { MediaDatabase } from '../db.ts';
import { HttpError, sendJson, streamRequestBodyToTempFile } from '../http-utils.ts';
import {
  detectImageExtension,
  ImageProcessingError,
  ImageValidationError,
} from '../image.ts';
import type { ImageTranscoder } from '../image.ts';
import { PrivateVisibilityNotImplementedError } from '../storage.ts';
import type { MediaUrls, StorageAdapter, UrlBuilder } from '../storage.ts';

export interface UploadHandlerDeps {
  readonly config: AppConfig;
  readonly db: MediaDatabase;
  readonly storage: StorageAdapter;
  readonly urlBuilder: UrlBuilder;
  readonly transcoder: ImageTranscoder;
  readonly encodeLimiter: Semaphore;
  readonly projectLocks: ProjectLockManager;
  readonly tmpDir: string;
  readonly now: () => number;
  readonly log: (entry: Record<string, unknown>) => void;
}

export async function handleUpload(
  req: IncomingMessage,
  res: ServerResponse,
  project: ProjectConfig,
  deps: UploadHandlerDeps,
): Promise<void> {
  const id = crypto.randomBytes(16).toString('hex');

  // Fail closed before reading or writing any bytes if the project's visibility mode is unsupported.
  let urls: MediaUrls;
  try {
    urls = deps.urlBuilder.buildUrls(project, id);
  } catch (err) {
    if (err instanceof PrivateVisibilityNotImplementedError) {
      throw new HttpError(501, 'Private project delivery is not enabled yet');
    }
    throw err;
  }

  const rawTmp = path.join(deps.tmpDir, `in-${id}.bin`);
  let typedTmp: string | null = null;
  const fullTmp = path.join(deps.tmpDir, `out-${id}-full.webp`);
  const thumbTmp = path.join(deps.tmpDir, `out-${id}-thumb.webp`);

  let semaphoreAcquired = false;

  try {
    const { headerBuf } = await streamRequestBodyToTempFile(
      req,
      rawTmp,
      deps.config.maxUploadBytes,
    );

    const ext = detectImageExtension(headerBuf);
    if (ext === null) {
      throw new HttpError(415, 'Unsupported media type (allowed: JPEG, PNG, WebP)');
    }

    typedTmp = path.join(deps.tmpDir, `in-${id}.${ext}`);
    await rename(rawTmp, typedTmp);

    try {
      await deps.encodeLimiter.acquire();
      semaphoreAcquired = true;
    } catch (err) {
      if (err instanceof QueueOverflowError) {
        throw new HttpError(429, err.message, { 'Retry-After': '2' });
      }
      throw err;
    }

    let transcoded;
    try {
      transcoded = await deps.transcoder.transcodePair(typedTmp, fullTmp, thumbTmp);
    } catch (err) {
      if (err instanceof ImageValidationError) {
        throw new HttpError(422, err.message);
      }
      if (err instanceof ImageProcessingError) {
        throw new HttpError(422, 'Invalid or corrupted image');
      }
      throw err;
    }

    await deps.storage.putPair(project.name, id, fullTmp, thumbTmp);

    const createdAt = deps.now();
    let prunedCount = 0;

    try {
      prunedCount = await deps.projectLocks.withLock(project.name, async () => {
        deps.db.insertMedia({
          id,
          project: project.name,
          fullBytes: transcoded.fullBytes,
          thumbBytes: transcoded.thumbBytes,
          createdAt,
        });

        const stats = deps.db.getProjectStats(project.name);
        if (stats.usedBytes <= project.quotaBytes) {
          return 0;
        }

        const targetBytes = Math.floor(project.quotaBytes / 2);
        const victimIds = deps.db.selectOldestToPrune(
          project.name,
          id,
          stats.usedBytes,
          targetBytes,
        );
        if (victimIds.length === 0) {
          return 0;
        }

        for (const victimId of victimIds) {
          await deps.storage.deletePair(project.name, victimId);
        }
        deps.db.deleteMany(project.name, victimIds);

        deps.log({
          event: 'quota_prune',
          project: project.name,
          prunedCount: victimIds.length,
          previousUsedBytes: stats.usedBytes,
          quotaBytes: project.quotaBytes,
        });

        return victimIds.length;
      });
    } catch (err) {
      await deps.storage.deletePair(project.name, id).catch(() => {});
      throw err;
    }

    sendJson(res, 201, {
      id,
      project: project.name,
      url: urls.url,
      thumbnailUrl: urls.thumbnailUrl,
      fullBytes: transcoded.fullBytes,
      thumbBytes: transcoded.thumbBytes,
      createdAt,
      prunedCount,
    });
  } finally {
    if (semaphoreAcquired) {
      deps.encodeLimiter.release();
    }
    await Promise.all([
      unlink(rawTmp).catch(() => {}),
      typedTmp !== null ? unlink(typedTmp).catch(() => {}) : Promise.resolve(),
      unlink(fullTmp).catch(() => {}),
      unlink(thumbTmp).catch(() => {}),
    ]);
  }
}
