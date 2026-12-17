import type { ServerResponse } from 'node:http';

import type { MediaDatabase } from '../db.ts';
import { sendJson } from '../http-utils.ts';
import type { StorageAdapter } from '../storage.ts';

export interface HealthHandlerDeps {
  readonly db: MediaDatabase;
  readonly storage: StorageAdapter;
}

export async function handleHealth(
  res: ServerResponse,
  deps: HealthHandlerDeps,
): Promise<void> {
  try {
    deps.db.checkHealth();
    await deps.storage.checkHealth();
    sendJson(res, 200, { status: 'ok' });
  } catch {
    sendJson(res, 503, { status: 'unhealthy' });
  }
}
