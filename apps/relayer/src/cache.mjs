// Short-lived read cache. Callers that ask for the same key while a read is under way
// share that read, so a burst of requests costs one chain query. Failures are not kept.
export function makeCache(max = 2000) {
  const cache = new Map();
  return function cached(key, ms, f) {
    const c = cache.get(key);
    if (c && (c.pending || Date.now() - c.at < ms)) return c.value;
    if (cache.size >= max) cache.clear();
    const entry = { pending: true, at: 0, value: null };
    entry.value = Promise.resolve().then(f).then(
      (v) => { entry.pending = false; entry.at = Date.now(); return v; },
      (e) => { if (cache.get(key) === entry) cache.delete(key); throw e; },
    );
    cache.set(key, entry);
    return entry.value;
  };
}
