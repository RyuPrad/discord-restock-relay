export class RecentMessageCache {
  constructor({ maxEntries = 100, maxAgeMs = 5 * 60_000, now = Date.now } = {}) {
    this.maxEntries = maxEntries;
    this.maxAgeMs = maxAgeMs;
    this.now = now;
    this.entries = new Map();
    this.inFlight = new Map();
    this.generation = 0;
  }

  prune() {
    const cutoff = this.now() - this.maxAgeMs;
    for (const [key, entry] of this.entries) {
      if (entry.createdAt <= cutoff) this.entries.delete(key);
    }
    while (this.entries.size > this.maxEntries) {
      this.entries.delete(this.entries.keys().next().value);
    }
  }

  set(key, value) {
    this.prune();
    this.entries.delete(key);
    this.entries.set(key, { value, createdAt: this.now() });
    this.prune();
  }

  get(key) {
    this.prune();
    return this.entries.get(key)?.value;
  }

  clear() {
    this.entries.clear();
    this.generation += 1;
  }

  snapshot() {
    return this.generation;
  }

  isCurrent(snapshot) {
    return snapshot === this.generation;
  }

  get size() {
    this.prune();
    return this.entries.size;
  }

  runOnce(key, loader) {
    const existing = this.inFlight.get(key);
    if (existing) return existing;
    const promise = Promise.resolve()
      .then(loader)
      .finally(() => {
        if (this.inFlight.get(key) === promise) this.inFlight.delete(key);
      });
    this.inFlight.set(key, promise);
    return promise;
  }
}
