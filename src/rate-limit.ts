export interface RateLimiterOptions {
  readonly capacity: number;
  readonly refillPerSecond: number;
  readonly maxTrackedIps?: number;
  readonly now?: () => number;
}

export interface RateLimitResult {
  readonly allowed: boolean;
  readonly remaining: number;
  readonly retryAfterSeconds: number;
}

interface BucketState {
  tokens: number;
  lastRefillMs: number;
}

const DEFAULT_MAX_TRACKED_IPS = 10_000;
const MAX_IP_LENGTH = 64;

export function extractClientIp(
  headers: Readonly<Record<string, string | string[] | undefined>>,
  remoteAddress: string | undefined,
): string {
  // Trust only X-Real-IP injected by Caddy (header_up X-Real-IP {remote_host}),
  // never raw client-spoofable X-Forwarded-For chains.
  const rawRealIp = headers['x-real-ip'];
  if (typeof rawRealIp === 'string') {
    const trimmed = rawRealIp.trim();
    if (trimmed.length > 0 && trimmed.length <= MAX_IP_LENGTH && !/\s/.test(trimmed)) {
      return normalizeIp(trimmed);
    }
  }
  if (typeof remoteAddress === 'string' && remoteAddress.length > 0) {
    return normalizeIp(remoteAddress.slice(0, MAX_IP_LENGTH));
  }
  return 'unknown';
}

function normalizeIp(ip: string): string {
  return ip.startsWith('::ffff:') ? ip.slice(7) : ip;
}

export class RateLimiter {
  private readonly capacity: number;
  private readonly refillPerSecond: number;
  private readonly maxTrackedIps: number;
  private readonly now: () => number;
  private readonly buckets = new Map<string, BucketState>();

  constructor(options: RateLimiterOptions) {
    if (options.capacity <= 0 || !Number.isFinite(options.capacity)) {
      throw new Error('RateLimiter capacity must be a positive finite number');
    }
    if (options.refillPerSecond <= 0 || !Number.isFinite(options.refillPerSecond)) {
      throw new Error('RateLimiter refillPerSecond must be a positive finite number');
    }
    const maxTrackedIps = options.maxTrackedIps ?? DEFAULT_MAX_TRACKED_IPS;
    if (!Number.isSafeInteger(maxTrackedIps) || maxTrackedIps < 1) {
      throw new Error('RateLimiter maxTrackedIps must be a positive integer');
    }

    this.capacity = options.capacity;
    this.refillPerSecond = options.refillPerSecond;
    this.maxTrackedIps = maxTrackedIps;
    this.now = options.now ?? (() => Date.now());
  }

  get trackedCount(): number {
    return this.buckets.size;
  }

  consume(ip: string, cost = 1): RateLimitResult {
    const nowMs = this.now();
    let bucket = this.buckets.get(ip);

    if (bucket === undefined) {
      if (this.buckets.size >= this.maxTrackedIps) {
        this.evictIfNeeded(nowMs);
      }
      bucket = { tokens: this.capacity, lastRefillMs: nowMs };
    } else {
      const elapsedSec = Math.max(0, (nowMs - bucket.lastRefillMs) / 1000);
      bucket.tokens = Math.min(this.capacity, bucket.tokens + elapsedSec * this.refillPerSecond);
      bucket.lastRefillMs = nowMs;
      // Refresh Map insertion order for LRU eviction.
      this.buckets.delete(ip);
    }

    this.buckets.set(ip, bucket);

    if (bucket.tokens >= cost) {
      bucket.tokens -= cost;
      return {
        allowed: true,
        remaining: Math.floor(bucket.tokens),
        retryAfterSeconds: 0,
      };
    }

    const deficit = cost - bucket.tokens;
    const retryAfterSeconds = Math.max(1, Math.ceil(deficit / this.refillPerSecond));
    return {
      allowed: false,
      remaining: 0,
      retryAfterSeconds,
    };
  }

  private evictIfNeeded(nowMs: number): void {
    // First prune idle entries that have already refilled to full capacity.
    for (const [key, state] of this.buckets) {
      const elapsedSec = Math.max(0, (nowMs - state.lastRefillMs) / 1000);
      if (state.tokens + elapsedSec * this.refillPerSecond >= this.capacity) {
        this.buckets.delete(key);
      }
      if (this.buckets.size < this.maxTrackedIps) {
        return;
      }
    }

    // If still at capacity under flood, evict the least-recently-seen entry.
    const oldestKey = this.buckets.keys().next().value;
    if (oldestKey !== undefined) {
      this.buckets.delete(oldestKey);
    }
  }
}
