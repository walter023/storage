export class QueueOverflowError extends Error {
  constructor(message = 'Server busy, retry shortly') {
    super(message);
    this.name = 'QueueOverflowError';
  }
}

export class Semaphore {
  private readonly maxConcurrent: number;
  private readonly maxQueued: number;
  private active = 0;
  private readonly queue: Array<() => void> = [];

  constructor(maxConcurrent: number, maxQueued: number) {
    if (!Number.isSafeInteger(maxConcurrent) || maxConcurrent < 1) {
      throw new Error('Semaphore maxConcurrent must be a positive integer');
    }
    if (!Number.isSafeInteger(maxQueued) || maxQueued < 0) {
      throw new Error('Semaphore maxQueued must be a non-negative integer');
    }
    this.maxConcurrent = maxConcurrent;
    this.maxQueued = maxQueued;
  }

  acquire(): Promise<void> {
    if (this.active < this.maxConcurrent) {
      this.active += 1;
      return Promise.resolve();
    }
    if (this.queue.length >= this.maxQueued) {
      return Promise.reject(new QueueOverflowError());
    }
    return new Promise((resolve) => {
      this.queue.push(resolve);
    });
  }

  release(): void {
    const next = this.queue.shift();
    if (next !== undefined) {
      next();
    } else {
      this.active = Math.max(0, this.active - 1);
    }
  }
}

export class ProjectLockManager {
  private readonly locks = new Map<string, Promise<void>>();

  get activeKeyCount(): number {
    return this.locks.size;
  }

  async withLock<T>(projectName: string, fn: () => Promise<T>): Promise<T> {
    const previous = this.locks.get(projectName) ?? Promise.resolve();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const tail = previous.then(() => gate);
    this.locks.set(projectName, tail);

    await previous;
    try {
      return await fn();
    } finally {
      release();
      if (this.locks.get(projectName) === tail) {
        this.locks.delete(projectName);
      }
    }
  }
}
