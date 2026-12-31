export const files = {
  "src/retry.mjs": `function defaultSleep(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(signal.reason instanceof Error ? signal.reason : new Error("Aborted"));
      return;
    }
    const timer = setTimeout(() => {
      if (signal) signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal.reason instanceof Error ? signal.reason : new Error("Aborted"));
    };
    if (signal) signal.addEventListener("abort", onAbort, { once: true });
  });
}

function getAbortError(signal) {
  return signal.reason instanceof Error ? signal.reason : new Error("Aborted");
}

export async function withRetry(fn, options = {}) {
  const maxRetries = options.maxRetries ?? 2;
  const delayMs = options.delayMs ?? 10;
  const factor = options.factor ?? 2;
  const sleep = options.sleep ?? ((ms) => defaultSleep(ms, options.signal));
  const shouldRetry = options.shouldRetry ?? (() => true);
  const signal = options.signal;

  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    if (signal?.aborted) {
      throw getAbortError(signal);
    }
    try {
      return await fn(attempt);
    } catch (err) {
      if (signal?.aborted) {
        throw getAbortError(signal);
      }
      if (attempt >= maxRetries || !shouldRetry(err, attempt)) {
        throw err;
      }
      const waitMs = delayMs * factor ** attempt;
      await sleep(waitMs);
    }
  }
}
`,
};
