// Process-local state only: not backed by funds or enforceable against anyone.
export class Rejection extends Error {
  constructor(status, code) { super(code); this.status = status; }
}

export const DEFAULT_CONCURRENCY = 4;
export const MAX_CONCURRENCY = 1024;
// Memory bound only (a record is ~100 bytes): at 100k a seller sustains ~3,300 jobs/s with 30 s job lifetimes.
export const DEFAULT_MAX_SEEN = 100_000;

export class Simulation {
  #seen = new Map();
  #heap = []; // [expiry, id] min-heap; a record leaves only once it is past expiry and no longer pending
  #pending = 0;
  #capacity;
  #maxSeen;

  constructor({ concurrency = DEFAULT_CONCURRENCY, maxSeen = DEFAULT_MAX_SEEN } = {}) {
    this.#capacity = concurrency;
    this.#maxSeen = maxSeen;
  }

  get size() { return this.#seen.size; }
  get concurrency() { return this.#capacity; }
  // Seller capacity can change while running (#286); jobs already running keep going.
  set concurrency(n) { this.#capacity = n; }
  get pending() { return this.#pending; }

  reserve(id, expiry, price, cap, now) {
    this.#evict(now);
    if (this.#seen.has(id)) throw new Rejection(409, 'replay');
    if (price > cap) throw new Rejection(400, 'price_above_cap');
    if (this.#pending >= this.#capacity || this.#seen.size >= this.#maxSeen) {
      throw new Rejection(429, 'busy');
    }
    const record = { state: 'pending', price, expiry, queued: true };
    this.#seen.set(id, record);
    this.#pending += 1;
    this.#push([expiry, id]);
  }

  complete(id) {
    const v = this.#seen.get(id);
    if (v?.state !== 'pending') throw new Rejection(409, 'not_pending');
    this.#settle(id, v, 'completed');
    return v.price;
  }

  cancel(id) {
    const v = this.#seen.get(id);
    if (v?.state === 'pending') this.#settle(id, v, 'canceled');
  }

  #settle(id, v, state) {
    v.state = state;
    this.#pending -= 1;
    // A job that outlived its expiry while pending was dropped from the heap; requeue it for eviction.
    if (!v.queued) { v.queued = true; this.#push([v.expiry, id]); }
  }

  #evict(now) {
    const heap = this.#heap;
    while (heap.length > 0 && heap[0][0] <= now) {
      const [, id] = this.#pop();
      const v = this.#seen.get(id);
      if (!v) continue;
      if (v.state === 'pending') v.queued = false;
      else this.#seen.delete(id);
    }
  }

  #push(item) {
    const heap = this.#heap;
    heap.push(item);
    let i = heap.length - 1;
    while (i > 0) {
      const parent = (i - 1) >> 1;
      if (heap[parent][0] <= item[0]) break;
      heap[i] = heap[parent];
      i = parent;
    }
    heap[i] = item;
  }

  #pop() {
    const heap = this.#heap;
    const top = heap[0];
    const last = heap.pop();
    if (heap.length > 0) {
      let i = 0;
      for (;;) {
        const l = 2 * i + 1;
        if (l >= heap.length) break;
        const r = l + 1;
        const c = r < heap.length && heap[r][0] < heap[l][0] ? r : l;
        if (heap[c][0] >= last[0]) break;
        heap[i] = heap[c];
        i = c;
      }
      heap[i] = last;
    }
    return top;
  }
}

// Token buckets keyed by buyer key or client IP: `rate` tokens per second, bursts up to `rate`.
// Memory is bounded: idle (full) buckets are dropped first; if every bucket is busy, new keys wait.
export const DEFAULT_KEY_RATE = 10;
export const DEFAULT_IP_RATE = 200;
export const MAX_RATE = 100_000;
export const MAX_BUCKETS = 50_000;

export class RateLimiter {
  #buckets = new Map(); // key -> { tokens, at }
  #rate;
  #max;

  constructor(rate, maxBuckets = MAX_BUCKETS) {
    this.#rate = rate;
    this.#max = maxBuckets;
  }

  get size() { return this.#buckets.size; }

  take(key, now = Date.now()) {
    let bucket = this.#buckets.get(key);
    if (bucket) {
      bucket.tokens = Math.min(this.#rate, bucket.tokens + (now - bucket.at) * this.#rate / 1000);
      bucket.at = now;
    } else {
      if (this.#buckets.size >= this.#max) this.#prune(now);
      if (this.#buckets.size >= this.#max) return false;
      bucket = { tokens: this.#rate, at: now };
      this.#buckets.set(key, bucket);
    }
    if (bucket.tokens < 1) return false;
    bucket.tokens -= 1;
    return true;
  }

  #prune(now) {
    // A bucket that has refilled is indistinguishable from a new one, so forgetting it is free.
    for (const [key, bucket] of this.#buckets) {
      if (bucket.tokens + (now - bucket.at) * this.#rate / 1000 >= this.#rate) this.#buckets.delete(key);
    }
  }
}
