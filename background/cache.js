/* Bounded translation cache. Each flush writes only the changed storage buckets. */
(() => {
  'use strict';

  const LEGACY_KEY = 'lf:cache';
  const KEYS = Array.from({ length: 32 }, (_, i) => 'lf:cache:' + i);
  const MAX_BYTES = 2 * 1024 * 1024;
  const SAVE_DELAY = 1000;
  const MAX_RETRY_DELAY = 30000;
  const encoder = new TextEncoder();
  let current;
  let loading;
  let writes = Promise.resolve();

  function queueWrite(task) {
    const operation = writes.then(task);
    writes = operation.catch(() => {});
    return operation;
  }

  function cancelSave(cache) {
    clearTimeout(cache.timer);
    cache.timer = undefined;
  }

  function flush(cache = current) {
    if (!cache) return Promise.resolve();
    cancelSave(cache);
    return queueWrite(async () => {
      if (cache !== current) return;
      cache.flushing = true;
      const dirty = [...cache.dirty];
      cache.dirty.clear();
      try {
        if (dirty.length) {
          const payload = Object.fromEntries(dirty.map((key) => [key, [...cache.buckets.get(key).values()].map((entry) => entry.record.slice())]));
          await chrome.storage.local.set(payload);
        }
        if (cache.legacy) {
          await chrome.storage.local.remove(LEGACY_KEY);
          cache.legacy = false;
        }
        cache.retryDelay = 0;
      } catch (error) {
        dirty.forEach((key) => cache.dirty.add(key));
        cache.retryDelay = Math.min(MAX_RETRY_DELAY, cache.retryDelay * 2 || SAVE_DELAY);
        console.warn('[LF-BG] 缓存暂未写入');
      } finally {
        cache.flushing = false;
        scheduleSave(cache);
      }
    });
  }

  function scheduleSave(cache) {
    if (cache === current && !cache.flushing && cache.timer === undefined && (cache.legacy || cache.dirty.size)) {
      cache.timer = setTimeout(() => flush(cache), cache.retryDelay || SAVE_DELAY);
    }
  }

  class TranslationCache {
    constructor() {
      this.entries = new Map();
      this.buckets = new Map(KEYS.map((key) => [key, new Map()]));
      this.dirty = new Set();
      this.bytes = 0;
      this.access = 0;
      this.legacy = false;
      this.retryDelay = 0;
      this.timer = undefined;
      this.flushing = false;
    }

    get size() { return this.entries.size; }

    get(key) {
      const entry = this.entries.get(key);
      if (!entry) return undefined;
      this.entries.delete(key);
      this.entries.set(key, entry);
      entry.record[2] = ++this.access;
      this.dirty.add(entry.bucket);
      scheduleSave(this);
      return entry.record[1];
    }

    remove(key, markDirty) {
      const entry = this.entries.get(key);
      if (!entry) return;
      this.bytes -= entry.bytes;
      this.entries.delete(key);
      this.buckets.get(entry.bucket).delete(key);
      if (markDirty) this.dirty.add(entry.bucket);
    }

    insert(record, markDirty) {
      const [key, value, access] = record;
      if (typeof key !== 'string' || !/^[a-z0-9]+\.[a-z0-9]+_[a-z0-9]+$/.test(key)
        || typeof value !== 'string' || !value.trim() || !Number.isSafeInteger(access)) return;
      // Reserve room for the delimiter and later changes to the access counter.
      const bytes = encoder.encode(JSON.stringify([key, value])).length + 20;
      if (bytes > MAX_BYTES) return;
      const bucket = KEYS[parseInt(key.split('.')[0], 36) % KEYS.length];
      const entry = { record: [key, value, access], bucket, bytes };
      this.remove(key, markDirty);
      this.entries.set(key, entry);
      this.buckets.get(bucket).set(key, entry);
      this.access = Math.max(this.access, access);
      this.bytes += bytes;
      if (markDirty) this.dirty.add(bucket);
    }

    trim(maxEntries) {
      while (this.entries.size > maxEntries || this.bytes > MAX_BYTES) this.remove(this.entries.keys().next().value, true);
      scheduleSave(this);
    }

    set(key, value, maxEntries) {
      if (this !== current) return;
      this.insert([key, value, this.access + 1], true);
      this.trim(maxEntries);
    }
  }

  async function readCache() {
    const cache = new TranslationCache();
    const stored = await chrome.storage.local.get([LEGACY_KEY, ...KEYS]);
    cache.legacy = Object.hasOwn(stored, LEGACY_KEY) && stored[LEGACY_KEY] !== undefined;
    const legacy = Array.isArray(stored[LEGACY_KEY]) ? stored[LEGACY_KEY] : [];
    legacy.forEach((entry, i) => { if (Array.isArray(entry)) cache.insert([entry[0], entry[1], i], true); });
    const records = KEYS.flatMap((key) => Array.isArray(stored[key]) ? stored[key] : []);
    records.filter((record) => Array.isArray(record) && Number.isSafeInteger(record[2]))
      .sort((a, b) => a[2] - b[2]).forEach((record) => cache.insert(record, false));
    return cache;
  }

  function load(maxEntries) {
    if (!loading) {
      const operation = writes.then(readCache).then((cache) => {
        if (operation === loading) current = cache;
        return cache;
      }, (error) => {
        if (operation === loading) loading = undefined;
        console.warn('[LF-BG] 缓存暂无法读取');
        return new TranslationCache();
      });
      loading = operation;
    }
    return loading.then((cache) => { cache.trim(maxEntries); return cache; });
  }

  function clear() {
    if (current) cancelSave(current);
    current = undefined;
    loading = undefined;
    return queueWrite(() => chrome.storage.local.remove([LEGACY_KEY, ...KEYS]));
  }

  globalThis.LF_CACHE = { load, clear, flush };
})();
