export function createEmitter() {
  const listeners = new Map();

  function on(event, fn) {
    if (!listeners.has(event)) {
      listeners.set(event, []);
    }
    listeners.get(event).push(fn);
  }

  function emit(event, ...args) {
    const list = listeners.get(event);
    if (!list) return;
    for (const fn of list) {
      fn(...args);
    }
  }

  return { on, emit };
}
