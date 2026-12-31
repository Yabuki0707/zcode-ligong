import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, describe, test } from "node:test";
import { getNativeBackendInfo, isNativeDisabled } from "../src/native.mjs";
import { computeTraceStats, searchTraces } from "../src/trace.mjs";

const JS_ENV = { ...process.env, ZCODE_LIGONG_NO_RUST: "1" };
const FORCE_RUST_ENV = { ...process.env, ZCODE_LIGONG_NO_RUST: "", ZCODE_LIGONG_RUST_THRESHOLD_BYTES: "0" };
const MISSING_BIN_ENV = {
  ...process.env,
  ZCODE_LIGONG_NO_RUST: "",
  ZCODE_LIGONG_RUST_THRESHOLD_BYTES: "0",
  ZCODE_LIGONG_NATIVE_BIN: path.join(os.tmpdir(), "nonexistent-zcl-core-bin"),
};

function writeTrace(dir, filename, events, mtimeMs, extraLines = []) {
  const filePath = path.join(dir, filename);
  const lines = [...events.map((e) => JSON.stringify(e)), ...extraLines];
  fs.writeFileSync(filePath, lines.join("\n") + "\n", "utf8");
  const t = new Date(mtimeMs);
  fs.utimesSync(filePath, t, t);
  return filePath;
}

function assertParitySearch(dir, filters) {
  const jsResult = searchTraces(dir, filters, JS_ENV);
  const activeResult = searchTraces(dir, filters, FORCE_RUST_ENV);
  assert.deepEqual(activeResult, jsResult);
  return activeResult;
}

function assertParityStats(dir, options) {
  const jsResult = computeTraceStats(dir, options, JS_ENV);
  const activeResult = computeTraceStats(dir, options, FORCE_RUST_ENV);
  assert.deepEqual(activeResult, jsResult);
  return activeResult;
}

describe("trace search and stats analytics", () => {
  let root;
  let tracesDir;
  let emptyDir;
  let missingDir;
  const baseMs = Date.UTC(2026, 0, 10, 12, 0, 0, 0);

  before(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "zcl-trace-analytics-"));
    tracesDir = path.join(root, "traces");
    emptyDir = path.join(root, "empty");
    missingDir = path.join(root, "does-not-exist");
    fs.mkdirSync(tracesDir, { recursive: true });
    fs.mkdirSync(emptyDir, { recursive: true });

    const longPrompt = "A".repeat(79) + "😀" + "tail-needle";
    writeTrace(
      tracesDir,
      "s1.jsonl",
      [
        { type: "session", sessionId: "s1", mode: "plan", model: "acme/alpha-1", profile: "work", prompt: longPrompt },
        { type: "thinking", delta: "analyze " },
        { type: "thinking", text: "quantum-leap" },
        { type: "permission", decision: "deny", tool: "Bash" },
        { type: "permission", decision: "allow", tool: "Read" },
        { type: "permission", decision: "ask", tool: "Write" },
        { type: "tool_start", callId: "c1", name: "Read" },
        { type: "tool_start", callId: "c2", name: "Bash" },
        { type: "tool_start", callId: "c3", name: "Read" },
        { type: "text_delta", delta: "result " },
        { type: "text_delta", delta: "--flag-match done" },
        {
          type: "turn_end",
          stopReason: "success",
          durationMs: 100,
          usage: { inputTokens: 200, outputTokens: 50, cacheReadTokens: 50 },
        },
      ],
      baseMs + 5000,
      ["{corrupt json line"]
    );

    writeTrace(
      tracesDir,
      "s2.jsonl",
      [
        { type: "session", sessionId: "s2", mode: "build", model: "acme/beta-2", profile: "work", prompt: "refactor auth" },
        { type: "tool_start", callId: "c1", name: "ReadFile" },
        { type: "tool_start", callId: "c2" },
        {
          type: "turn_end",
          stopReason: "max_tokens",
          durationMs: 201,
          usage: { input_tokens: 100, output_tokens: 20, cachedInputTokens: 33 },
          reasoning: "fallback-reason",
          response: "fallback-resp",
        },
      ],
      baseMs + 4000
    );

    writeTrace(
      tracesDir,
      "s3.jsonl",
      [
        { type: "session", sessionId: "s3", mode: "plan", model: "acme/alpha-1", prompt: "check cache" },
        { type: "permission", decision: "deny", tool: "Bash" },
        { type: "permission", decision: "deny", tool: "Write" },
        {
          type: "turn_end",
          stopReason: "end_turn",
          durationMs: 300,
          usage: { input_tokens: 0, output_tokens: 10, cache_read_tokens: 5 },
        },
      ],
      baseMs + 3000
    );

    writeTrace(
      tracesDir,
      "s4.jsonl",
      [
        { type: "session", sessionId: "s4", mode: "build", model: "other/gamma", profile: "personal", prompt: "broken run" },
        { type: "error", message: "boom" },
      ],
      baseMs + 2000
    );

    writeTrace(
      tracesDir,
      "s5.jsonl",
      [
        { type: "session", mode: "build", prompt: "unfinished run" },
        { type: "thinking", delta: "still thinking" },
      ],
      baseMs + 1000
    );

    writeTrace(
      tracesDir,
      "s6.jsonl",
      [
        { type: "session", sessionId: "s6", mode: "review", model: "acme/beta-2", profile: "work", prompt: "cancelled job" },
        {
          type: "turn_end",
          stopReason: "user_cancelled",
          durationMs: "not-a-number",
          usage: { inputTokens: 0, output_tokens: 5, cache_read_tokens: 0 },
        },
      ],
      baseMs + 1000
    );

    writeTrace(
      tracesDir,
      "s7.jsonl",
      [
        { type: "session", sessionId: "s7", mode: "review", model: "acme/alpha-1", profile: "personal", prompt: "plain stop" },
        { type: "turn_end", stopReason: "stop", durationMs: 0, usage: { inputTokens: 100, outputTokens: 0, cache_read_tokens: 25 } },
      ],
      baseMs + 500
    );

    writeTrace(
      tracesDir,
      "s8.jsonl",
      [
        { type: "session", sessionId: "s8", mode: "plan", model: "other/gamma", profile: "work", prompt: "default completed" },
        { type: "turn_end" },
      ],
      baseMs + 250
    );

    writeTrace(
      tracesDir,
      "s9.jsonl",
      [
        { type: "session", sessionId: "s9", mode: "build", model: "other/gamma", prompt: "custom status" },
        { type: "turn_end", stopReason: "paused" },
      ],
      baseMs + 100
    );

    writeTrace(
      tracesDir,
      "s10.jsonl",
      [
        { type: "session", sessionId: "s10", mode: "build", model: "other/gamma", prompt: "tool failed" },
        { type: "turn_end", stopReason: "tool_failed", durationMs: 50, usage: { inputTokens: 50, outputTokens: 15, cacheReadTokens: 10 } },
      ],
      baseMs
    );

    fs.writeFileSync(path.join(tracesDir, "ignore.txt"), "not a trace\n", "utf8");
    const targetFile = path.join(root, "outside.jsonl");
    fs.writeFileSync(targetFile, JSON.stringify({ type: "session", sessionId: "symlinked" }) + "\n", "utf8");
    try {
      fs.symlinkSync(targetFile, path.join(tracesDir, "symlinked.jsonl"));
    } catch {
      void 0;
    }
  });

  after(() => {
    if (root) fs.rmSync(root, { recursive: true, force: true });
  });

  test("native backend status is reported cleanly", () => {
    if (!isNativeDisabled(process.env)) {
      const info = getNativeBackendInfo(process.env);
      if (info.reason === "not_built") return;
      assert.equal(info.enabled, true, `Expected zcl-core to be built and runnable, got: ${JSON.stringify(info)}`);
    }
  });

  test("empty and missing directories match between Rust and JS", () => {
    assert.deepEqual(assertParitySearch(emptyDir, {}), []);
    assert.deepEqual(assertParitySearch(missingDir, {}), []);
    const emptyStats = {
      totalRuns: 0,
      succeeded: 0,
      failed: 0,
      incomplete: 0,
      totalInputTokens: 0,
      totalOutputTokens: 0,
      totalCacheReadTokens: 0,
      cacheHitRate: 0,
      avgDurationMs: null,
      totalToolCalls: 0,
      totalDenied: 0,
      groups: [],
    };
    assert.deepEqual(assertParityStats(emptyDir, {}), emptyStats);
    assert.deepEqual(assertParityStats(missingDir, {}), emptyStats);
  });

  test("searchTraces lists newest-first, skips symlinks/non-jsonl, and preserves tool order", () => {
    const all = assertParitySearch(tracesDir, {});
    assert.equal(all.length, 10);
    assert.deepEqual(
      all.map((r) => r.sessionId),
      ["s1", "s2", "s3", "s4", "s5", "s6", "s7", "s8", "s9", "s10"]
    );
    assert.deepEqual(all[0].tools, ["Read", "Bash"]);
    assert.equal(all[0].toolCount, 3);
    assert.equal(all[0].deniedCount, 1);
    assert.equal(all[0].thinkingChars, "analyze quantum-leap".length);
    assert.equal(all[0].promptPreview.length, 79);
    assert.deepEqual(all[1].tools, ["ReadFile", "unknown"]);
    assert.equal(all[4].sessionId, "s5");
  });

  test("searchTraces applies every filter with Rust/JS parity", () => {
    const denied = assertParitySearch(tracesDir, { denied: true });
    assert.deepEqual(denied.map((r) => r.sessionId), ["s1", "s3"]);

    const notFilteredDenied = assertParitySearch(tracesDir, { denied: false });
    assert.equal(notFilteredDenied.length, 10);

    const toolRead = assertParitySearch(tracesDir, { tool: "read" });
    assert.deepEqual(toolRead.map((r) => r.sessionId), ["s1"]);

    const toolReadFile = assertParitySearch(tracesDir, { tool: "READFILE" });
    assert.deepEqual(toolReadFile.map((r) => r.sessionId), ["s2"]);

    const modelSub = assertParitySearch(tracesDir, { model: "ALPHA" });
    assert.deepEqual(modelSub.map((r) => r.sessionId), ["s1", "s3", "s7"]);

    const statusExact = assertParitySearch(tracesDir, { status: "ERROR" });
    assert.deepEqual(statusExact.map((r) => r.sessionId), ["s4"]);

    assert.deepEqual(
      assertParitySearch(tracesDir, { query: "TAIL-NEEDLE" }).map((r) => r.sessionId),
      ["s1"]
    );
    assert.deepEqual(
      assertParitySearch(tracesDir, { query: "QUANTUM-LEAP" }).map((r) => r.sessionId),
      ["s1"]
    );
    assert.deepEqual(
      assertParitySearch(tracesDir, { query: "--flag-match" }).map((r) => r.sessionId),
      ["s1"]
    );
    assert.deepEqual(
      assertParitySearch(tracesDir, { query: "FALLBACK-REASON" }).map((r) => r.sessionId),
      ["s2"]
    );
    assert.deepEqual(
      assertParitySearch(tracesDir, { query: "FALLBACK-RESP" }).map((r) => r.sessionId),
      ["s2"]
    );
    assert.deepEqual(
      assertParitySearch(tracesDir, { query: "S5" }).map((r) => r.sessionId),
      ["s5"]
    );

    const sinceExact = assertParitySearch(tracesDir, { sinceMs: baseMs + 3000 });
    assert.deepEqual(sinceExact.map((r) => r.sessionId), ["s1", "s2", "s3"]);

    assert.equal(assertParitySearch(tracesDir, { sinceMs: 0 }).length, 10);
    assert.equal(assertParitySearch(tracesDir, { limit: 0 }).length, 10);
    assert.deepEqual(
      assertParitySearch(tracesDir, { limit: 3 }).map((r) => r.sessionId),
      ["s1", "s2", "s3"]
    );

    const combined = assertParitySearch(tracesDir, {
      denied: true,
      tool: "bash",
      model: "alpha",
      status: "success",
      query: "quantum",
      sinceMs: baseMs + 4000,
      limit: 5,
    });
    assert.deepEqual(combined.map((r) => r.sessionId), ["s1"]);
  });

  test("computeTraceStats aggregates totals, classifications, tokens, rates, and groups identically", () => {
    const byModel = assertParityStats(tracesDir, {});
    assert.equal(byModel.totalRuns, 10);
    assert.equal(byModel.succeeded, 4);
    assert.equal(byModel.failed, 4);
    assert.equal(byModel.incomplete, 2);
    assert.equal(byModel.totalInputTokens, 450);
    assert.equal(byModel.totalOutputTokens, 100);
    assert.equal(byModel.totalCacheReadTokens, 123);
    assert.equal(byModel.cacheHitRate, 0.2733);
    assert.equal(byModel.avgDurationMs, 130);
    assert.equal(byModel.totalToolCalls, 5);
    assert.equal(byModel.totalDenied, 3);
    assert.deepEqual(
      byModel.groups.map((g) => [g.key, g.runs]),
      [
        ["other/gamma", 4],
        ["acme/alpha-1", 3],
        ["acme/beta-2", 2],
        ["unset", 1],
      ]
    );
    assert.deepEqual(byModel.groups[3], {
      key: "unset",
      runs: 1,
      succeeded: 0,
      failed: 0,
      inputTokens: 0,
      outputTokens: 0,
      cacheReadTokens: 0,
      cacheHitRate: 0,
      avgDurationMs: null,
    });

    const byProfile = assertParityStats(tracesDir, { groupBy: "profile" });
    assert.deepEqual(
      byProfile.groups.map((g) => [g.key, g.runs]),
      [
        ["unset", 4],
        ["work", 4],
        ["personal", 2],
      ]
    );

    const byMode = assertParityStats(tracesDir, { groupBy: "mode", sinceMs: baseMs + 2000 });
    assert.equal(byMode.totalRuns, 4);
    assert.deepEqual(
      byMode.groups.map((g) => [g.key, g.runs]),
      [
        ["build", 2],
        ["plan", 2],
      ]
    );
  });

  test("computeTraceStats rejects invalid groupBy and falls back when native binary is absent", () => {
    assert.throws(() => computeTraceStats(tracesDir, { groupBy: "invalid" }, JS_ENV));
    assert.throws(() => computeTraceStats(tracesDir, { groupBy: "invalid" }, process.env));

    const searchFallback = searchTraces(tracesDir, { denied: true }, MISSING_BIN_ENV);
    assert.deepEqual(searchFallback, searchTraces(tracesDir, { denied: true }, JS_ENV));

    const statsFallback = computeTraceStats(tracesDir, { groupBy: "mode" }, MISSING_BIN_ENV);
    assert.deepEqual(statsFallback, computeTraceStats(tracesDir, { groupBy: "mode" }, JS_ENV));
  });

  test("default small trace threshold matches JS and explicit zero threshold matches Rust", () => {
    const defaultEnv = { ...process.env, ZCODE_LIGONG_NO_RUST: "" };
    delete defaultEnv.ZCODE_LIGONG_RUST_THRESHOLD_BYTES;
    const largeThresholdEnv = {
      ...process.env,
      ZCODE_LIGONG_NO_RUST: "",
      ZCODE_LIGONG_RUST_THRESHOLD_BYTES: "999999999",
      ZCODE_LIGONG_NATIVE_BIN: path.join(os.tmpdir(), "nonexistent-zcl-core-bin"),
    };

    assert.deepEqual(
      searchTraces(tracesDir, { query: "quantum-leap" }, defaultEnv),
      searchTraces(tracesDir, { query: "quantum-leap" }, JS_ENV)
    );
    assert.deepEqual(
      computeTraceStats(tracesDir, { groupBy: "model" }, largeThresholdEnv),
      computeTraceStats(tracesDir, { groupBy: "model" }, JS_ENV)
    );
    assert.deepEqual(
      computeTraceStats(tracesDir, { groupBy: "model" }, FORCE_RUST_ENV),
      computeTraceStats(tracesDir, { groupBy: "model" }, JS_ENV)
    );
  });
});
