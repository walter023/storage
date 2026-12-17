import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { extractClientIp, RateLimiter } from '../src/rate-limit.ts';

describe('extractClientIp', () => {
  it('prefers X-Real-IP from Caddy and ignores X-Forwarded-For spoofing', () => {
    const ip = extractClientIp(
      {
        'x-forwarded-for': '1.1.1.1, 2.2.2.2',
        'x-real-ip': '203.0.113.42',
      },
      '172.18.0.2',
    );
    assert.equal(ip, '203.0.113.42');
  });

  it('normalizes IPv4-mapped IPv6 addresses and falls back safely', () => {
    assert.equal(extractClientIp({}, '::ffff:198.51.100.7'), '198.51.100.7');
    assert.equal(extractClientIp({ 'x-real-ip': 'bad ip with spaces' }, '127.0.0.1'), '127.0.0.1');
    assert.equal(extractClientIp({}, undefined), 'unknown');
  });
});

describe('RateLimiter', () => {
  it('allows burst up to capacity, rejects overflow with retryAfterSeconds, and refills over time', () => {
    let nowMs = 1_000_000;
    const limiter = new RateLimiter({
      capacity: 3,
      refillPerSecond: 0.5,
      now: () => nowMs,
    });

    assert.equal(limiter.consume('203.0.113.1').allowed, true);
    assert.equal(limiter.consume('203.0.113.1').allowed, true);
    assert.equal(limiter.consume('203.0.113.1').allowed, true);

    const blocked = limiter.consume('203.0.113.1');
    assert.equal(blocked.allowed, false);
    assert.equal(blocked.retryAfterSeconds, 2);

    // Independent IP is unaffected.
    assert.equal(limiter.consume('203.0.113.2').allowed, true);

    // Advance clock 2 seconds -> refills 1 token.
    nowMs += 2000;
    const afterRefill = limiter.consume('203.0.113.1');
    assert.equal(afterRefill.allowed, true);
  });

  it('bounds tracked IP count under distributed flood to prevent OOM', () => {
    let nowMs = 1_000_000;
    const limiter = new RateLimiter({
      capacity: 2,
      refillPerSecond: 1,
      maxTrackedIps: 3,
      now: () => nowMs,
    });

    limiter.consume('192.0.2.1');
    limiter.consume('192.0.2.2');
    limiter.consume('192.0.2.3');
    assert.equal(limiter.trackedCount, 3);

    limiter.consume('192.0.2.4');
    assert.equal(limiter.trackedCount, 3);

    // Advance time so idle entries are pruned before active ones.
    nowMs += 10_000;
    limiter.consume('192.0.2.5');
    assert.ok(limiter.trackedCount <= 3);
  });
});
