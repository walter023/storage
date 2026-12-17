import http from 'node:http';
import type { IncomingMessage, ServerResponse } from 'node:http';

import { authenticateBearer } from './auth.ts';
import { ProjectLockManager, Semaphore } from './concurrency.ts';
import type { AppConfig, ProjectConfig } from './config.ts';
import type { MediaDatabase } from './db.ts';
import { handleDelete } from './handlers/delete.ts';
import { handleHealth } from './handlers/health.ts';
import { handleStats } from './handlers/stats.ts';
import { handleUpload } from './handlers/upload.ts';
import { HttpError, sendJson } from './http-utils.ts';
import type { ImageTranscoder } from './image.ts';
import { extractClientIp, RateLimiter } from './rate-limit.ts';
import { createPublicUrlBuilder } from './storage.ts';
import type { StorageAdapter, UrlBuilder } from './storage.ts';

export interface AppDependencies {
  readonly config: AppConfig;
  readonly db: MediaDatabase;
  readonly storage: StorageAdapter;
  readonly transcoder: ImageTranscoder;
  readonly urlBuilder?: UrlBuilder;
  readonly encodeLimiter?: Semaphore;
  readonly projectLocks?: ProjectLockManager;
  readonly requestLimiter?: RateLimiter;
  readonly authFailLimiter?: RateLimiter;
  readonly tmpDir?: string;
  readonly now?: () => number;
  readonly log?: (entry: Record<string, unknown>) => void;
}

const DEFAULT_HEADERS_TIMEOUT_MS = 10_000;
const DEFAULT_REQUEST_TIMEOUT_MS = 30_000;
const DEFAULT_KEEP_ALIVE_TIMEOUT_MS = 5_000;

export function createApp(deps: AppDependencies): http.Server {
  const urlBuilder = deps.urlBuilder ?? createPublicUrlBuilder(deps.config.publicBaseUrl);
  const encodeLimiter = deps.encodeLimiter ?? new Semaphore(2, 10);
  const projectLocks = deps.projectLocks ?? new ProjectLockManager();
  const now = deps.now ?? (() => Date.now());
  const requestLimiter =
    deps.requestLimiter ?? new RateLimiter({ capacity: 60, refillPerSecond: 1, now });
  const authFailLimiter =
    deps.authFailLimiter ?? new RateLimiter({ capacity: 10, refillPerSecond: 10 / 60, now });
  const tmpDir = deps.tmpDir ?? '/tmp';
  const log =
    deps.log ??
    ((entry: Record<string, unknown>) => {
      console.log(JSON.stringify(entry));
    });

  function requireProjectAuth(req: IncomingMessage, clientIp: string): ProjectConfig {
    const project = authenticateBearer(req.headers.authorization, deps.config.projects);
    if (project !== null) {
      return project;
    }

    const failLimit = authFailLimiter.consume(clientIp);
    if (!failLimit.allowed) {
      throw new HttpError(429, 'Too many failed authentication attempts', {
        'Retry-After': String(failLimit.retryAfterSeconds),
      });
    }
    throw new HttpError(401, 'Unauthorized');
  }

  async function dispatch(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const clientIp = extractClientIp(req.headers, req.socket.remoteAddress);
    const rate = requestLimiter.consume(clientIp);
    if (!rate.allowed) {
      throw new HttpError(429, 'Rate limit exceeded', {
        'Retry-After': String(rate.retryAfterSeconds),
      });
    }

    const url = new URL(req.url ?? '/', 'http://localhost');

    if (url.pathname === '/health') {
      if (req.method !== 'GET') {
        throw new HttpError(405, 'Method not allowed', { Allow: 'GET' });
      }
      await handleHealth(res, { db: deps.db, storage: deps.storage });
      return;
    }

    if (url.pathname === '/v1/upload') {
      if (req.method !== 'POST') {
        throw new HttpError(405, 'Method not allowed', { Allow: 'POST' });
      }
      const project = requireProjectAuth(req, clientIp);
      await handleUpload(req, res, project, {
        config: deps.config,
        db: deps.db,
        storage: deps.storage,
        urlBuilder,
        transcoder: deps.transcoder,
        encodeLimiter,
        projectLocks,
        tmpDir,
        now,
        log,
      });
      return;
    }

    if (url.pathname === '/v1/stats') {
      if (req.method !== 'GET') {
        throw new HttpError(405, 'Method not allowed', { Allow: 'GET' });
      }
      const project = requireProjectAuth(req, clientIp);
      handleStats(res, project, deps.db);
      return;
    }

    if (url.pathname.startsWith('/v1/media/')) {
      if (req.method !== 'DELETE') {
        throw new HttpError(405, 'Method not allowed', { Allow: 'DELETE' });
      }
      const project = requireProjectAuth(req, clientIp);
      const mediaId = url.pathname.slice('/v1/media/'.length);
      await handleDelete(res, project, mediaId, {
        db: deps.db,
        storage: deps.storage,
        projectLocks,
      });
      return;
    }

    throw new HttpError(404, 'Not found');
  }

  const server = http.createServer((req, res) => {
    void dispatch(req, res).catch((err: unknown) => {
      if (res.headersSent) {
        res.destroy();
        return;
      }
      if (err instanceof HttpError) {
        sendJson(res, err.status, { error: err.message }, err.extraHeaders);
        return;
      }
      const message = err instanceof Error ? err.message : 'Unknown error';
      console.error(JSON.stringify({ event: 'unhandled_error', message }));
      sendJson(res, 500, { error: 'Internal server error' });
    });
  });

  server.headersTimeout = DEFAULT_HEADERS_TIMEOUT_MS;
  server.requestTimeout = DEFAULT_REQUEST_TIMEOUT_MS;
  server.keepAliveTimeout = DEFAULT_KEEP_ALIVE_TIMEOUT_MS;

  return server;
}
