import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { ProjectLockManager, QueueOverflowError, Semaphore } from '../src/concurrency.ts';

describe('Semaphore', () => {
  it('caps concurrent holders, queues within limit, and rejects overflow', async () => {
    const sem = new Semaphore(2, 1);
    await sem.acquire();
    await sem.acquire();

    let thirdAcquired = false;
    const thirdPromise = sem.acquire().then(() => {
      thirdAcquired = true;
    });

    // Queue is now full (maxQueued = 1); fourth must fail fast.
    await assert.rejects(() => sem.acquire(), QueueOverflowError);
    assert.equal(thirdAcquired, false);

    sem.release();
    await thirdPromise;
    assert.equal(thirdAcquired, true);

    sem.release();
    sem.release();
  });
});

describe('ProjectLockManager', () => {
  it('serializes work within the same project while cleaning up idle keys', async () => {
    const locks = new ProjectLockManager();
    const trace: string[] = [];

    const first = locks.withLock('proj-a', async () => {
      trace.push('a1-start');
      await new Promise((resolve) => setTimeout(resolve, 25));
      trace.push('a1-end');
      return 1;
    });

    const second = locks.withLock('proj-a', async () => {
      trace.push('a2-start');
      trace.push('a2-end');
      return 2;
    });

    const other = locks.withLock('proj-b', async () => {
      trace.push('b1');
      return 3;
    });

    const results = await Promise.all([first, second, other]);
    assert.deepEqual(results, [1, 2, 3]);
    assert.equal(trace.indexOf('a1-end') < trace.indexOf('a2-start'), true);
    assert.equal(locks.activeKeyCount, 0);
  });
});
