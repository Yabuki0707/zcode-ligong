export function createAsyncCache(loader) {
  const store = new Map();

  async function get(key) {
    if (store.has(key)) {
      return store.get(key);
    }
    const value = await loader(key);
    store.set(key, value);
    return value;
  }

  function clear() {
    store.clear();
  }

  return { get, clear };
}
