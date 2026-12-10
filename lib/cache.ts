/**
 * A map that keeps the `limit` keys used last: a hit makes a key the newest,
 * and adding a key to a full cache drops the oldest. A Map keeps its keys in
 * the order they were set, so the oldest is always its first.
 */
export class LruCache<K, V> {
  readonly #limit: number;
  readonly #entries = new Map<K, V>();

  constructor(limit: number) {
    if (!Number.isInteger(limit) || limit < 1) {
      throw new RangeError(`An LRU cache holds 1 key or more, not ${limit}`);
    }
    this.#limit = limit;
  }

  get size(): number {
    return this.#entries.size;
  }

  /** The keys, oldest first. */
  keys(): K[] {
    return [...this.#entries.keys()];
  }

  get(key: K): V | undefined {
    const entries = this.#entries;
    if (!entries.has(key)) {
      return undefined;
    }

    const value = entries.get(key) as V;
    entries.delete(key);
    entries.set(key, value);
    return value;
  }

  set(key: K, value: V): void {
    const entries = this.#entries;
    entries.delete(key);
    if (entries.size >= this.#limit) {
      // the first key is the one used longest ago
      const oldest = entries.keys().next();
      if (oldest.done !== true) {
        entries.delete(oldest.value);
      }
    }
    entries.set(key, value);
  }
}
