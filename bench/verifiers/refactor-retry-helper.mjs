import assert from "node:assert/strict";
import path from "node:path";
import { pathToFileURL } from "node:url";

const workspaceDir = process.argv[2] || process.cwd();
const mod = await import(pathToFileURL(path.join(workspaceDir, "src", "retry.mjs")).href);

const delays = [];
let attempt = 0;
const result = await mod.withRetry(
  async () => {
    attempt += 1;
    if (attempt < 3) throw new Error(`fail-${attempt}`);
    return "ok";
  },
  {
    maxRetries: 3,
    delayMs: 5,
    factor: 2,
    sleep: async (ms) => {
      delays.push(ms);
    },
  }
);
assert.equal(result, "ok");
assert.equal(attempt, 3);
assert.deepEqual(delays, [5, 10]);

let fatalCalls = 0;
await assert.rejects(
  () =>
    mod.withRetry(
      async () => {
        fatalCalls += 1;
        const err = new Error("fatal");
        err.fatal = true;
        throw err;
      },
      {
        maxRetries: 3,
        shouldRetry: (err) => !err.fatal,
        sleep: async () => {},
      }
    ),
  /fatal/
);
assert.equal(fatalCalls, 1);

const controller = new AbortController();
let abortCalls = 0;
await assert.rejects(
  () =>
    mod.withRetry(
      async () => {
        abortCalls += 1;
        controller.abort(new Error("cancelled"));
        throw new Error("boom");
      },
      {
        maxRetries: 3,
        signal: controller.signal,
        sleep: async () => {},
      }
    ),
  /cancelled/
);
assert.equal(abortCalls, 1);
