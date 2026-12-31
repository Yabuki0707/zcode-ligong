export const files = {
  "src/cache.mjs": `export function createAsyncCache(loader) {
  const store = new Map();

  function get(key) {
    if (store.has(key)) {
      return store.get(key);
    }
    const pending = Promise.resolve()
      .then(() => loader(key))
      .catch((err) => {
        if (store.get(key) === pending) {
          store.delete(key);
        }
        throw err;
      });
    store.set(key, pending);
    return pending;
  }

  function clear() {
    store.clear();
  }

  return { get, clear };
}
`,
};
