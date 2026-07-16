export function defaultDelay(ms, timers = globalThis) {
  return new Promise((resolve) => timers.setTimeout(resolve, Math.max(0, ms)));
}

export class RequestScheduler {
  constructor({ now = Date.now, delay = defaultDelay } = {}) {
    this.now = now;
    this.delay = delay;
    this.routeTails = new Map();
    this.globalBlockedUntil = 0;
  }

  pauseGlobal(ms) {
    this.globalBlockedUntil = Math.max(this.globalBlockedUntil, this.now() + Math.max(0, ms));
  }

  async waitForGlobalLimit() {
    const remaining = this.globalBlockedUntil - this.now();
    if (remaining > 0) await this.delay(remaining);
  }

  schedule(route, operation) {
    const previous = this.routeTails.get(route) || Promise.resolve();
    const current = previous
      .then(async () => {
        await this.waitForGlobalLimit();
        return operation(this);
      });

    const tail = current.then(
      () => undefined,
      () => undefined,
    ).finally(() => {
      if (this.routeTails.get(route) === tail) this.routeTails.delete(route);
    });
    this.routeTails.set(route, tail);
    return current;
  }
}
