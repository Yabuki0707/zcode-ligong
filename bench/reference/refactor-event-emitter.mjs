export const files = {
  "src/emitter.mjs": `export function createEmitter() {
  const listeners = new Map();

  function getList(event) {
    let list = listeners.get(event);
    if (!list) {
      list = [];
      listeners.set(event, list);
    }
    return list;
  }

  function on(event, fn) {
    getList(event).push({ fn, original: fn });
  }

  function off(event, fn) {
    const list = listeners.get(event);
    if (!list) return;
    const next = list.filter((entry) => entry.fn !== fn && entry.original !== fn);
    if (next.length === 0) {
      listeners.delete(event);
    } else {
      listeners.set(event, next);
    }
  }

  function once(event, fn) {
    const wrapper = (...args) => {
      off(event, wrapper);
      fn(...args);
    };
    getList(event).push({ fn: wrapper, original: fn });
  }

  function listenerCount(event) {
    const list = listeners.get(event);
    return list ? list.length : 0;
  }

  function emit(event, ...args) {
    const list = listeners.get(event);
    if (!list || list.length === 0) return 0;
    const snapshot = [...list];
    for (const entry of snapshot) {
      entry.fn(...args);
    }
    return snapshot.length;
  }

  return { on, off, once, emit, listenerCount };
}
`,
};
