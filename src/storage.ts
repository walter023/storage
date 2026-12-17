import { constants } from 'node:fs';
import { access, chmod, copyFile, mkdir, readdir, rename, stat, unlink } from 'node:fs/promises';
import path from 'node:path';

import { PROJECT_NAME_RE } from './config.ts';
import type { ProjectConfig } from './config.ts';

export const MEDIA_ID_RE = /^[0-9a-f]{32}$/;

const WEBP_SUFFIX = '.webp';
const STALE_TMP_AGE_MS = 5 * 60 * 1000;

export interface MediaUrls {
  readonly url: string;
  readonly thumbnailUrl: string;
}

export interface UrlBuilder {
  buildUrls(project: ProjectConfig, id: string): MediaUrls;
}

export interface DiskMediaPair {
  readonly id: string;
  readonly fullBytes: number;
  readonly thumbBytes: number;
  readonly createdAtMs: number;
}

export interface ProjectDiskScan {
  readonly completePairs: readonly DiskMediaPair[];
  readonly danglingPaths: readonly string[];
}

export interface StorageAdapter {
  ensureProjectDirs(project: string): Promise<void>;
  putPair(project: string, id: string, fullSrcPath: string, thumbSrcPath: string): Promise<void>;
  deletePair(project: string, id: string): Promise<void>;
  checkHealth(): Promise<void>;
  scanProject(project: string, nowMs?: number): Promise<ProjectDiskScan>;
}

export class PrivateVisibilityNotImplementedError extends Error {
  constructor(projectName: string) {
    super(`Project "${projectName}" is configured as private; signed URL delivery is not enabled yet`);
    this.name = 'PrivateVisibilityNotImplementedError';
  }
}

export function assertValidProjectName(project: string): void {
  if (!PROJECT_NAME_RE.test(project)) {
    throw new Error(`Invalid project identifier: "${project}"`);
  }
}

export function assertValidMediaId(id: string): void {
  if (!MEDIA_ID_RE.test(id)) {
    throw new Error(`Invalid media identifier: "${id}"`);
  }
}

export function createPublicUrlBuilder(publicBaseUrl: string): UrlBuilder {
  const normalizedBase = publicBaseUrl.replace(/\/+$/, '');
  return {
    buildUrls(project: ProjectConfig, id: string): MediaUrls {
      assertValidProjectName(project.name);
      assertValidMediaId(id);

      // Fail closed: never generate public URLs for a project marked private.
      if (project.visibility !== 'public') {
        throw new PrivateVisibilityNotImplementedError(project.name);
      }

      const prefix = `${normalizedBase}/m/${project.name}`;
      return Object.freeze({
        url: `${prefix}/full/${id}${WEBP_SUFFIX}`,
        thumbnailUrl: `${prefix}/thumb/${id}${WEBP_SUFFIX}`,
      });
    },
  };
}

async function saveAtomic(
  srcPath: string,
  destDir: string,
  finalName: string,
  id: string,
): Promise<void> {
  const tmpDest = path.join(destDir, `.${id}.tmp`);
  const finalDest = path.join(destDir, finalName);
  try {
    await copyFile(srcPath, tmpDest);
    // Ensure Caddy (:ro mount) can always read published WebP files regardless of umask.
    await chmod(tmpDest, 0o644);
    await rename(tmpDest, finalDest);
  } catch (err) {
    await unlink(tmpDest).catch(() => {});
    throw err;
  }
}

async function listDirSafe(dirPath: string): Promise<string[]> {
  try {
    return await readdir(dirPath);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
      return [];
    }
    throw err;
  }
}

export class LocalStorageAdapter implements StorageAdapter {
  private readonly baseDir: string;

  constructor(baseDir: string) {
    this.baseDir = path.resolve(baseDir);
  }

  private resolveSafePath(...segments: string[]): string {
    const resolved = path.resolve(this.baseDir, ...segments);
    if (resolved !== this.baseDir && !resolved.startsWith(`${this.baseDir}${path.sep}`)) {
      throw new Error('Path traversal attempt blocked');
    }
    return resolved;
  }

  async ensureProjectDirs(project: string): Promise<void> {
    assertValidProjectName(project);
    const fullDir = this.resolveSafePath(project, 'full');
    const thumbDir = this.resolveSafePath(project, 'thumb');
    await mkdir(fullDir, { recursive: true, mode: 0o755 });
    await mkdir(thumbDir, { recursive: true, mode: 0o755 });
  }

  async putPair(
    project: string,
    id: string,
    fullSrcPath: string,
    thumbSrcPath: string,
  ): Promise<void> {
    assertValidProjectName(project);
    assertValidMediaId(id);

    const fullDir = this.resolveSafePath(project, 'full');
    const thumbDir = this.resolveSafePath(project, 'thumb');
    const fileName = `${id}${WEBP_SUFFIX}`;

    await saveAtomic(fullSrcPath, fullDir, fileName, id);
    try {
      await saveAtomic(thumbSrcPath, thumbDir, fileName, id);
    } catch (err) {
      await unlink(path.join(fullDir, fileName)).catch(() => {});
      throw err;
    }
  }

  async deletePair(project: string, id: string): Promise<void> {
    assertValidProjectName(project);
    assertValidMediaId(id);

    const fileName = `${id}${WEBP_SUFFIX}`;
    const targets = [
      this.resolveSafePath(project, 'full', fileName),
      this.resolveSafePath(project, 'thumb', fileName),
    ];

    for (const target of targets) {
      try {
        await unlink(target);
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
          throw err;
        }
      }
    }
  }

  async deleteFile(absolutePath: string): Promise<void> {
    const resolved = path.resolve(absolutePath);
    if (!resolved.startsWith(`${this.baseDir}${path.sep}`)) {
      throw new Error('Refusing to delete file outside storage base directory');
    }
    try {
      await unlink(resolved);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
        throw err;
      }
    }
  }

  async checkHealth(): Promise<void> {
    await access(this.baseDir, constants.R_OK | constants.W_OK);
  }

  async scanProject(project: string, nowMs: number = Date.now()): Promise<ProjectDiskScan> {
    assertValidProjectName(project);
    const fullDir = this.resolveSafePath(project, 'full');
    const thumbDir = this.resolveSafePath(project, 'thumb');

    const [fullNames, thumbNames] = await Promise.all([
      listDirSafe(fullDir),
      listDirSafe(thumbDir),
    ]);

    const fullMap = new Map<string, { path: string; size: number; mtimeMs: number }>();
    const thumbMap = new Map<string, { path: string; size: number; mtimeMs: number }>();
    const danglingPaths: string[] = [];

    async function classify(
      dir: string,
      names: string[],
      targetMap: Map<string, { path: string; size: number; mtimeMs: number }>,
    ): Promise<void> {
      for (const name of names) {
        const filePath = path.join(dir, name);
        const info = await stat(filePath);
        if (!info.isFile()) continue;

        if (name.endsWith('.tmp')) {
          if (nowMs - info.mtimeMs >= STALE_TMP_AGE_MS) {
            danglingPaths.push(filePath);
          }
          continue;
        }

        if (name.endsWith(WEBP_SUFFIX)) {
          const id = name.slice(0, -WEBP_SUFFIX.length);
          if (MEDIA_ID_RE.test(id)) {
            targetMap.set(id, { path: filePath, size: info.size, mtimeMs: Math.floor(info.mtimeMs) });
            continue;
          }
        }

        danglingPaths.push(filePath);
      }
    }

    await classify(fullDir, fullNames, fullMap);
    await classify(thumbDir, thumbNames, thumbMap);

    const completePairs: DiskMediaPair[] = [];
    for (const [id, fullInfo] of fullMap) {
      const thumbInfo = thumbMap.get(id);
      if (thumbInfo !== undefined) {
        completePairs.push(
          Object.freeze({
            id,
            fullBytes: fullInfo.size,
            thumbBytes: thumbInfo.size,
            createdAtMs: Math.min(fullInfo.mtimeMs, thumbInfo.mtimeMs),
          }),
        );
      } else {
        danglingPaths.push(fullInfo.path);
      }
    }

    for (const [id, thumbInfo] of thumbMap) {
      if (!fullMap.has(id)) {
        danglingPaths.push(thumbInfo.path);
      }
    }

    return Object.freeze({
      completePairs: Object.freeze(completePairs),
      danglingPaths: Object.freeze(danglingPaths),
    });
  }
}
