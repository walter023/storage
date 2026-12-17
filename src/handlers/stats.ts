import type { ServerResponse } from 'node:http';

import type { ProjectConfig } from '../config.ts';
import type { MediaDatabase } from '../db.ts';
import { sendJson } from '../http-utils.ts';

export function handleStats(
  res: ServerResponse,
  project: ProjectConfig,
  db: MediaDatabase,
): void {
  const stats = db.getProjectStats(project.name);
  const usagePercent = Number(((stats.usedBytes / project.quotaBytes) * 100).toFixed(2));
  sendJson(res, 200, {
    project: project.name,
    visibility: project.visibility,
    fileCount: stats.fileCount,
    usedBytes: stats.usedBytes,
    quotaBytes: project.quotaBytes,
    usagePercent,
  });
}
