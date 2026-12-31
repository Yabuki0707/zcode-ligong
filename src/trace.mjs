import fs from "node:fs";
import path from "node:path";
import { runNativeJson } from "./native.mjs";
import { redactSecrets } from "./shared/redact.mjs";
import {
  BILLABLE_INPUT_TOKEN_KEYS,
  BILLABLE_OUTPUT_TOKEN_KEYS,
  CACHE_READ_TOKEN_KEYS,
  extractTokenCount,
} from "./shared/usage.mjs";
import { classifyExecutionStatus, VALID_GROUP_BY } from "./shared/values.mjs";

export { redactSecrets };

const SESSION_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

export function assertSafeSessionId(sessionId) {
  const value = String(sessionId ?? "").trim();
  if (!value || value.includes("..") || !SESSION_ID_RE.test(value)) {
    const err = new Error(`Invalid sessionId "${sessionId}". Only alphanumeric, ".", "_", "-" are allowed.`);
    err.code = "INVALID_SESSION_ID";
    throw err;
  }
  return value;
}

function assertWithinDir(baseDir, targetPath, { rejectSymlink = false } = {}) {
  const resolvedBase = fs.existsSync(baseDir) ? fs.realpathSync(baseDir) : path.resolve(baseDir);
  if (rejectSymlink) {
    try {
      const targetStat = fs.lstatSync(targetPath);
      if (targetStat.isSymbolicLink()) {
        const err = new Error(`Refusing symlink trace path: ${targetPath}`);
        err.code = "PATH_TRAVERSAL";
        throw err;
      }
    } catch (err) {
      if (err?.code === "PATH_TRAVERSAL") throw err;
    }
  }
  const parentDir = path.dirname(targetPath);
  const resolvedParent = fs.existsSync(parentDir) ? fs.realpathSync(parentDir) : path.resolve(parentDir);
  const candidate = path.join(resolvedParent, path.basename(targetPath));
  const resolvedTarget = !rejectSymlink && fs.existsSync(targetPath) ? fs.realpathSync(targetPath) : candidate;
  const rel = path.relative(resolvedBase, resolvedTarget);
  if (!rel || rel.startsWith("..") || path.isAbsolute(rel)) {
    const err = new Error(`Resolved trace path escapes traces directory: ${targetPath}`);
    err.code = "PATH_TRAVERSAL";
    throw err;
  }
  return resolvedTarget;
}

export class ToolCallTracker {
  constructor() {
    this.list = [];
    this.byId = new Map();
  }

  handle(event) {
    if (event.type === "tool_start") {
      const rec = {
        callId: event.callId || `tool_${this.list.length + 1}`,
        name: event.name || "unknown",
        input: event.input ?? null,
        output: null,
        status: "running",
        startedAt: event.ts ?? null,
        endedAt: null,
        durationMs: null,
      };
      this.list.push(rec);
      this.byId.set(rec.callId, rec);
      return;
    }
    if (event.type === "tool_end") {
      const rec =
        (event.callId && this.byId.get(event.callId)) ||
        this.list.find((t) => t.name === event.name && t.status === "running");
      if (rec) {
        rec.output = event.output ?? null;
        rec.status = event.status || "completed";
        rec.endedAt = event.ts ?? null;
        rec.durationMs = event.durationMs ?? null;
      } else {
        this.list.push({
          callId: event.callId || `tool_${this.list.length + 1}`,
          name: event.name || "unknown",
          input: null,
          output: event.output ?? null,
          status: event.status || "completed",
          startedAt: null,
          endedAt: event.ts ?? null,
          durationMs: event.durationMs ?? null,
        });
      }
    }
  }
}

export class TraceRecorder {
  constructor(tracesDir, sessionId) {
    this.tracesDir = path.resolve(tracesDir);
    this.sessionId = assertSafeSessionId(sessionId);
    fs.mkdirSync(this.tracesDir, { recursive: true, mode: 0o700 });
    const candidate = path.join(this.tracesDir, `${this.sessionId}.jsonl`);
    this.filePath = assertWithinDir(this.tracesDir, candidate, { rejectSymlink: true });
    this.lastError = null;
    const openFlags =
      fs.constants.O_WRONLY |
      fs.constants.O_CREAT |
      fs.constants.O_APPEND |
      (fs.constants.O_NOFOLLOW || 0);
    const fd = fs.openSync(this.filePath, openFlags, 0o600);
    const fstat = fs.fstatSync(fd);
    if (!fstat.isFile()) {
      fs.closeSync(fd);
      const err = new Error(`Trace path is not a regular file: ${this.filePath}`);
      err.code = "PATH_TRAVERSAL";
      throw err;
    }
    this.stream = fs.createWriteStream(null, {
      fd,
      encoding: "utf8",
      autoClose: true,
    });
    this.stream.on("error", (err) => {
      this.lastError = err;
    });
  }

  record(event) {
    if (this.lastError || !this.stream || this.stream.closed || this.stream.destroyed) return;
    const entry = redactSecrets({
      ts: new Date().toISOString(),
      ...event,
    });
    this.stream.write(JSON.stringify(entry) + "\n");
  }

  close() {
    return new Promise((resolve) => {
      if (!this.stream || this.stream.closed || this.stream.destroyed) return resolve();
      this.stream.end(() => resolve());
    });
  }
}

export function redactSecretsBatch(value, env = process.env) {
  let serialized;
  try {
    serialized = JSON.stringify(value);
  } catch {
    return redactSecrets(value);
  }
  const native = runNativeJson(["trace", "redact"], {
    input: serialized,
    env,
  });
  if (native.ok) return native.data;
  return redactSecrets(value);
}

export function listTraces(tracesDir, env = process.env) {
  if (!fs.existsSync(tracesDir)) return [];
  const files = listJsonlFiles(tracesDir);
  if (shouldUseNativeForTraces(files, env)) {
    const native = runNativeJson(["trace", "list", "--dir", path.resolve(tracesDir)], { env });
    if (native.ok && Array.isArray(native.data)) {
      return native.data;
    }
  }

  const items = [];
  for (const file of files) {
    try {
      const stat = fs.statSync(file);
      const events = readTraceEvents(file);
      const sessionEv = events.find((e) => e.type === "session");
      const endEv = [...events].reverse().find((e) => e.type === "turn_end");
      const errEv = [...events].reverse().find((e) => e.type === "error");
      const toolCount = events.filter((e) => e.type === "tool_start").length;
      const thinkingChars = events
        .filter((e) => e.type === "thinking")
        .reduce((sum, e) => sum + String(e.delta || e.text || "").length, 0);

      items.push({
        sessionId: sessionEv?.sessionId || path.basename(file, ".jsonl"),
        file,
        mtime: stat.mtime.toISOString(),
        sizeBytes: stat.size,
        mode: sessionEv?.mode || null,
        model: sessionEv?.model || null,
        profile: sessionEv?.profile || null,
        status: endEv ? (endEv.stopReason || "completed") : errEv ? "error" : "incomplete",
        durationMs: endEv?.durationMs ?? null,
        usage: endEv?.usage ?? null,
        toolCount,
        thinkingChars,
        promptPreview: sessionEv?.prompt ? String(sessionEv.prompt).slice(0, 80) : null,
      });
    } catch {
      continue;
    }
  }

  items.sort((a, b) => (a.mtime < b.mtime ? 1 : -1));
  return items;
}

function readFirstSessionEvent(filePath) {
  const CHUNK_BYTES = 16 * 1024;
  const openFlags = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0);
  const fd = fs.openSync(filePath, openFlags);
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || stat.size === 0) return null;
    const readLen = Math.min(stat.size, CHUNK_BYTES);
    const buf = Buffer.allocUnsafe(readLen);
    const bytesRead = fs.readSync(fd, buf, 0, readLen, 0);
    const text = buf.subarray(0, bytesRead).toString("utf8");
    for (const line of text.split(/\r?\n/)) {
      if (!line.trim()) continue;
      try {
        const parsed = JSON.parse(line);
        if (parsed?.type === "session") return parsed;
      } catch {
        continue;
      }
    }
    return null;
  } finally {
    fs.closeSync(fd);
  }
}

function normalizeCwdKey(cwd) {
  if (typeof cwd !== "string" || !cwd.trim()) return null;
  const resolved = path.resolve(cwd);
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

export function resolveLatestSessionId(tracesDir, { slot = null, cwd = null } = {}) {
  if (!tracesDir || !fs.existsSync(tracesDir)) return null;
  const targetCwdKey = cwd !== null && cwd !== undefined ? normalizeCwdKey(cwd) : null;
  const files = listJsonlFiles(tracesDir);
  const dated = [];
  for (const file of files) {
    try {
      const stat = fs.lstatSync(file);
      if (stat.isSymbolicLink() || !stat.isFile()) continue;
      dated.push({ file, mtimeMs: stat.mtimeMs });
    } catch {
      continue;
    }
  }
  dated.sort((a, b) => b.mtimeMs - a.mtimeMs);
  for (const entry of dated) {
    try {
      const sessionEv = readFirstSessionEvent(entry.file);
      if (!sessionEv?.sessionId) continue;
      if (slot !== null && slot !== undefined && (sessionEv.slot || null) !== slot) continue;
      if (targetCwdKey !== null && normalizeCwdKey(sessionEv.cwd) !== targetCwdKey) continue;
      return assertSafeSessionId(sessionEv.sessionId);
    } catch {
      continue;
    }
  }
  return null;
}

export function resolveTraceFile(tracesDir, sessionIdOrPrefix) {
  if (!sessionIdOrPrefix || !fs.existsSync(tracesDir)) return null;
  const safe = assertSafeSessionId(sessionIdOrPrefix);
  const direct = path.join(tracesDir, `${safe}.jsonl`);
  if (fs.existsSync(direct)) {
    return assertWithinDir(tracesDir, direct);
  }
  const matches = fs
    .readdirSync(tracesDir)
    .filter((f) => f.endsWith(".jsonl") && f.startsWith(safe))
    .sort();
  if (matches.length === 0) return null;
  if (matches.length > 1) {
    const err = new Error(
      `Ambiguous session prefix "${safe}". Matched: ${matches.map((f) => path.basename(f, ".jsonl")).join(", ")}`
    );
    err.code = "AMBIGUOUS_SESSION";
    throw err;
  }
  return assertWithinDir(tracesDir, path.join(tracesDir, matches[0]));
}

export function readTraceEvents(filePath) {
  const raw = fs.readFileSync(filePath, "utf8");
  const events = [];
  for (const line of raw.split(/\r?\n/)) {
    if (!line.trim()) continue;
    if (Buffer.byteLength(line, "utf8") > MAX_LINE_BYTES) continue;
    try {
      events.push(JSON.parse(line));
    } catch {
      continue;
    }
  }
  return events;
}

export function summarizeTraceFromFile(filePath, env = process.env) {
  if (shouldUseNativeForTraces([filePath], env)) {
    const native = runNativeJson(["trace", "summarize", "--file", path.resolve(filePath)], { env });
    if (native.ok && native.data && typeof native.data === "object") {
      return native.data;
    }
  }
  return summarizeTrace(readTraceEvents(filePath));
}

export function summarizeTrace(events) {
  const session = events.find((e) => e.type === "session") || {};
  const end = [...events].reverse().find((e) => e.type === "turn_end") || null;
  const errors = events.filter((e) => e.type === "error");
  const permissionEvents = events.filter((e) => e.type === "permission");

  let reasoning = "";
  for (const e of events) {
    if (e.type === "thinking") reasoning += e.delta ?? e.text ?? "";
  }
  if (!reasoning && end?.reasoning) reasoning = end.reasoning;

  let response = "";
  for (const e of events) {
    if (e.type === "text_delta") response += e.delta ?? "";
  }
  if (!response && end?.response) response = end.response;

  const tracker = new ToolCallTracker();
  for (const e of events) tracker.handle(e);

  return {
    sessionId: session.sessionId || null,
    mode: session.mode || null,
    model: session.model || null,
    profile: session.profile || null,
    cwd: session.cwd || null,
    isolatedDb: session.isolatedDb ?? null,
    prompt: session.prompt || null,
    reasoning,
    response,
    toolCalls: tracker.list,
    permissionDecisions: permissionEvents,
    errors,
    usage: end?.usage ?? null,
    durationMs: end?.durationMs ?? null,
    stopReason: end?.stopReason ?? (errors.length > 0 ? "error" : "incomplete"),
  };
}

const DEFAULT_RUST_TRACE_THRESHOLD_BYTES = 8 * 1024 * 1024;
const MAX_LINE_BYTES = 16 * 1024 * 1024;

function resolveRustTraceThreshold(env = process.env) {
  const raw = env?.ZCODE_LIGONG_RUST_THRESHOLD_BYTES;
  if (raw === undefined || String(raw).trim() === "") {
    return DEFAULT_RUST_TRACE_THRESHOLD_BYTES;
  }
  const parsed = Number(raw);
  if (Number.isFinite(parsed) && parsed >= 0) {
    return Math.floor(parsed);
  }
  return DEFAULT_RUST_TRACE_THRESHOLD_BYTES;
}

function shouldUseNativeForTraces(files, env = process.env) {
  const threshold = resolveRustTraceThreshold(env);
  if (threshold === 0) return true;
  let totalBytes = 0;
  for (const file of files) {
    try {
      totalBytes += fs.statSync(file).size;
      if (totalBytes >= threshold) return true;
    } catch {
      continue;
    }
  }
  return false;
}

function listJsonlFiles(tracesDir) {
  return fs
    .readdirSync(tracesDir)
    .filter((f) => f.endsWith(".jsonl"))
    .map((f) => path.join(tracesDir, f))
    .filter((f) => {
      try {
        return fs.lstatSync(f).isFile();
      } catch {
        return false;
      }
    });
}

function calcCacheHitRate(cacheRead, input) {
  return input > 0 ? Math.round((cacheRead / input) * 10000) / 10000 : 0;
}

function calcAvgDuration(sum, count) {
  return count > 0 ? Math.round(sum / count) : null;
}

function utf16Prefix(str, maxUnits) {
  if (str.length <= maxUnits) return str;
  const code = str.charCodeAt(maxUnits - 1);
  if (code >= 0xd800 && code <= 0xdbff) {
    return str.slice(0, maxUnits - 1);
  }
  return str.slice(0, maxUnits);
}

function scanTraceRecord(file, sinceMs, captureText) {
  const stat = fs.statSync(file);
  const mtimeMs = stat.mtime.getTime();
  if (sinceMs !== null && mtimeMs < sinceMs) return null;
  const events = readTraceEvents(file);
  const sessionEv = events.find((e) => e.type === "session");
  const endEv = [...events].reverse().find((e) => e.type === "turn_end");
  const errEv = [...events].reverse().find((e) => e.type === "error");
  let toolCount = 0;
  let deniedCount = 0;
  let thinkingChars = 0;
  const tools = [];
  const seenTools = new Set();
  let reasoning = "";
  let response = "";
  for (const e of events) {
    if (e.type === "tool_start") {
      toolCount += 1;
      const name = typeof e.name === "string" && e.name ? e.name : "unknown";
      if (!seenTools.has(name)) {
        seenTools.add(name);
        tools.push(name);
      }
    } else if (e.type === "permission" && e.decision === "deny") {
      deniedCount += 1;
    } else if (e.type === "thinking") {
      thinkingChars += String(e.delta || e.text || "").length;
      if (captureText) reasoning += e.delta ?? e.text ?? "";
    } else if (captureText && e.type === "text_delta") {
      response += e.delta ?? "";
    }
  }
  if (captureText) {
    if (!reasoning && endEv?.reasoning) reasoning = String(endEv.reasoning);
    if (!response && endEv?.response) response = String(endEv.response);
  }
  const sessionId =
    typeof sessionEv?.sessionId === "string" && sessionEv.sessionId
      ? sessionEv.sessionId
      : path.basename(file, ".jsonl");
  const prompt = typeof sessionEv?.prompt === "string" && sessionEv.prompt ? sessionEv.prompt : "";
  return {
    item: {
      sessionId,
      file,
      mtime: stat.mtime.toISOString(),
      sizeBytes: stat.size,
      mode: typeof sessionEv?.mode === "string" && sessionEv.mode ? sessionEv.mode : null,
      model: typeof sessionEv?.model === "string" && sessionEv.model ? sessionEv.model : null,
      profile: typeof sessionEv?.profile === "string" && sessionEv.profile ? sessionEv.profile : null,
      status: endEv ? (typeof endEv.stopReason === "string" && endEv.stopReason ? endEv.stopReason : "completed") : errEv ? "error" : "incomplete",
      durationMs: endEv?.durationMs ?? null,
      usage: endEv?.usage ?? null,
      toolCount,
      deniedCount,
      thinkingChars,
      promptPreview: prompt ? utf16Prefix(prompt, 80) : null,
      tools,
    },
    prompt,
    reasoning,
    response,
  };
}

export function searchTraces(tracesDir, filters = {}, env = process.env) {
  if (!fs.existsSync(tracesDir)) return [];
  const opts = filters && typeof filters === "object" ? filters : {};
  const denied = opts.denied === true;
  const tool = typeof opts.tool === "string" && opts.tool.length > 0 ? opts.tool : null;
  const model = typeof opts.model === "string" && opts.model.length > 0 ? opts.model : null;
  const status = typeof opts.status === "string" && opts.status.length > 0 ? opts.status : null;
  const query = typeof opts.query === "string" && opts.query.length > 0 ? opts.query : null;
  const sinceMs = typeof opts.sinceMs === "number" && Number.isFinite(opts.sinceMs) ? opts.sinceMs : null;
  const limit = typeof opts.limit === "number" && Number.isFinite(opts.limit) && opts.limit > 0 ? Math.floor(opts.limit) : null;

  const files = listJsonlFiles(tracesDir);
  if (shouldUseNativeForTraces(files, env)) {
    const args = ["trace", "search", "--dir", path.resolve(tracesDir)];
    if (denied) args.push("--denied");
    if (tool !== null) args.push(`--tool=${tool}`);
    if (model !== null) args.push(`--model=${model}`);
    if (status !== null) args.push(`--status=${status}`);
    if (query !== null) args.push(`--query=${query}`);
    if (sinceMs !== null) args.push(`--since-ms=${sinceMs}`);
    if (limit !== null) args.push(`--limit=${limit}`);

    const native = runNativeJson(args, { env });
    if (native.ok && Array.isArray(native.data)) {
      return native.data;
    }
  }

  const toolLower = tool !== null ? tool.toLowerCase() : null;
  const modelLower = model !== null ? model.toLowerCase() : null;
  const statusLower = status !== null ? status.toLowerCase() : null;
  const queryLower = query !== null ? query.toLowerCase() : null;
  const captureText = queryLower !== null;

  const items = [];
  for (const file of files) {
    try {
      const scanned = scanTraceRecord(file, sinceMs, captureText);
      if (!scanned) continue;
      const { item } = scanned;
      if (denied && item.deniedCount === 0) continue;
      if (toolLower !== null && !item.tools.some((t) => t.toLowerCase() === toolLower)) continue;
      if (modelLower !== null && !(item.model && item.model.toLowerCase().includes(modelLower))) continue;
      if (statusLower !== null && item.status.toLowerCase() !== statusLower) continue;
      if (queryLower !== null) {
        const matched =
          scanned.prompt.toLowerCase().includes(queryLower) ||
          scanned.response.toLowerCase().includes(queryLower) ||
          scanned.reasoning.toLowerCase().includes(queryLower) ||
          item.sessionId.toLowerCase().includes(queryLower);
        if (!matched) continue;
      }
      items.push(item);
    } catch {
      continue;
    }
  }

  items.sort((a, b) =>
    a.mtime < b.mtime ? 1 : a.mtime > b.mtime ? -1 : a.sessionId < b.sessionId ? -1 : a.sessionId > b.sessionId ? 1 : 0
  );
  return limit !== null ? items.slice(0, limit) : items;
}

export function computeTraceStats(tracesDir, options = {}, env = process.env) {
  const opts = options && typeof options === "object" ? options : {};
  const groupBy = opts.groupBy === undefined || opts.groupBy === null ? "model" : String(opts.groupBy);
  if (!VALID_GROUP_BY.has(groupBy)) {
    throw new Error(`Invalid groupBy "${groupBy}". Use: model | profile | mode`);
  }
  if (!fs.existsSync(tracesDir)) {
    return {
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
  }
  const sinceMs = typeof opts.sinceMs === "number" && Number.isFinite(opts.sinceMs) ? opts.sinceMs : null;

  const files = listJsonlFiles(tracesDir);
  if (shouldUseNativeForTraces(files, env)) {
    const args = ["trace", "stats", "--dir", path.resolve(tracesDir), `--group-by=${groupBy}`];
    if (sinceMs !== null) args.push(`--since-ms=${sinceMs}`);

    const native = runNativeJson(args, { env });
    if (native.ok && native.data && typeof native.data === "object") {
      return native.data;
    }
  }

  let totalRuns = 0;
  let succeeded = 0;
  let failed = 0;
  let incomplete = 0;
  let totalInputTokens = 0;
  let totalOutputTokens = 0;
  let totalCacheReadTokens = 0;
  let totalDurationSum = 0;
  let totalDurationCount = 0;
  let totalToolCalls = 0;
  let totalDenied = 0;
  const groupMap = new Map();

  for (const file of files) {
    let scanned;
    try {
      scanned = scanTraceRecord(file, sinceMs, false);
    } catch {
      continue;
    }
    if (!scanned) continue;
    const { item } = scanned;
    totalRuns += 1;
    const bucket = classifyExecutionStatus(item.status);
    if (bucket === 1) succeeded += 1;
    else if (bucket === 2) failed += 1;
    else incomplete += 1;

    const input = extractTokenCount(item.usage, BILLABLE_INPUT_TOKEN_KEYS);
    const output = extractTokenCount(item.usage, BILLABLE_OUTPUT_TOKEN_KEYS);
    const cacheRead = extractTokenCount(item.usage, CACHE_READ_TOKEN_KEYS);
    totalInputTokens += input;
    totalOutputTokens += output;
    totalCacheReadTokens += cacheRead;
    totalToolCalls += item.toolCount;
    totalDenied += item.deniedCount;

    const dur = typeof item.durationMs === "number" && Number.isFinite(item.durationMs) ? item.durationMs : null;
    if (dur !== null) {
      totalDurationSum += dur;
      totalDurationCount += 1;
    }

    const rawKey = item[groupBy];
    const key = typeof rawKey === "string" && rawKey.length > 0 ? rawKey : "unset";
    let entry = groupMap.get(key);
    if (!entry) {
      entry = {
        key,
        runs: 0,
        succeeded: 0,
        failed: 0,
        inputTokens: 0,
        outputTokens: 0,
        cacheReadTokens: 0,
        durationSum: 0,
        durationCount: 0,
      };
      groupMap.set(key, entry);
    }
    entry.runs += 1;
    if (bucket === 1) entry.succeeded += 1;
    else if (bucket === 2) entry.failed += 1;
    entry.inputTokens += input;
    entry.outputTokens += output;
    entry.cacheReadTokens += cacheRead;
    if (dur !== null) {
      entry.durationSum += dur;
      entry.durationCount += 1;
    }
  }

  const groups = [...groupMap.values()]
    .map((g) => ({
      key: g.key,
      runs: g.runs,
      succeeded: g.succeeded,
      failed: g.failed,
      inputTokens: g.inputTokens,
      outputTokens: g.outputTokens,
      cacheReadTokens: g.cacheReadTokens,
      cacheHitRate: calcCacheHitRate(g.cacheReadTokens, g.inputTokens),
      avgDurationMs: calcAvgDuration(g.durationSum, g.durationCount),
    }))
    .sort((a, b) => (b.runs !== a.runs ? b.runs - a.runs : a.key < b.key ? -1 : a.key > b.key ? 1 : 0));

  return {
    totalRuns,
    succeeded,
    failed,
    incomplete,
    totalInputTokens,
    totalOutputTokens,
    totalCacheReadTokens,
    cacheHitRate: calcCacheHitRate(totalCacheReadTokens, totalInputTokens),
    avgDurationMs: calcAvgDuration(totalDurationSum, totalDurationCount),
    totalToolCalls,
    totalDenied,
    groups,
  };
}
