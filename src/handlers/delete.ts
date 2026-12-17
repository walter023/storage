import type { ServerResponse } from 'node:http';

import type { ProjectLockManager } from '../concurrency.ts';
import type { ProjectConfig } from '../config.ts';
import type { MediaDatabase } from '../db.ts';
import { HttpError, sendJson } from '../http-utils.ts';
import { MEDIA_ID_RE } from '../storage.ts';
import type { StorageAdapter } from '../storage.ts';

export interface DeleteHandlerDeps {
  readonly db: MediaDatabase;
  readonly storage: StorageAdapter;
  readonly projectLocks: ProjectLockManager;
}

export async function handleDelete(
  res: ServerResponse,
  project: ProjectConfig,
  mediaId: string,
  deps: DeleteHandlerDeps,
): Promise<void> {
  if (!MEDIA_ID_RE.test(mediaId)) {
    throw new HttpError(400, 'Invalid media id');
  }

  const deleted = await deps.projectLocks.withLock(project.name, async () => {
    const existed = deps.db.deleteOne(project.name, mediaId);
    if (!existed) {
      return false;
    }
    await deps.storage.deletePair(project.name, mediaId);
    return true;
  });

  if (!deleted) {
    throw new HttpError(404, 'Not found');
  }

  sendJson(res, 200, { deleted: true, id: mediaId });
}
