import fs from "node:fs";
import path from "node:path";
import { runNativeJson } from "./native.mjs";

const SESSION_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

const SECRET_VALUE_PATTERNS = [
  [/sk-[a-zA-Z0-9_-]{16,}/g, "[REDACTED_KEY]"],
  [/\bsk_live_[a-zA-Z0-9]{16,}/g, "[REDACTED_KEY]"],
  [/\b(?:ghp|gho|ghu|ghs|ghr)_[a-zA-Z0-9]{20,}/g, "[REDACTED_TOKEN]"],
  [/\bgithub_pat_[a-zA-Z0-9_]{20,}/g, "[REDACTED_TOKEN]"],
  [/\b(?:hf_|glpat-|npm_)[a-zA-Z0-9_-]{16,}/g, "[REDACTED_TOKEN]"],
  [/\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g, "[REDACTED_KEY]"],
  [/\bAIza[0-9A-Za-z_-]{30,}\b/g, "[REDACTED_KEY]"],
  [/\bxox[baprs]-[0-9A-Za-z-]{10,}\b/g, "[REDACTED_TOKEN]"],
  [/\beyJ[a-zA-Z0-9_-]{10,}\.[a-zA-Z0-9_-]{10,}\.[a-zA-Z0-9_-]{10,}\b/g, "[REDACTED_JWT]"],
  [/-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g, "[REDACTED_PRIVATE_KEY]"],
  [/\bBearer\s+[a-zA-Z0-9._+/=-]{8,}/gi, "Bearer [REDACTED_TOKEN]"],
  [/\bBasic\s+[a-zA-Z0-9+/=]{8,}/gi, "Basic [REDACTED_TOKEN]"],
  [/((?:https?|postgres(?:ql)?|mysql|redis|mongodb(?:\+srv)?|amqps?):\/\/[^/\s:@]+:)([^/\s@]+)(@)/gi, "$1[REDACTED]$3"],
  [/((?:api[_-]?key|x-api-key|api[_-]?secret|access[_-]?token|refresh[_-]?token|auth[_-]?token|session[_-]?token|id[_-]?token|client[_-]?secret|secret[_-]?access[_-]?key|private[_-]?key|token|secret|password|passwd|passphrase)(?:\\?["'])?[ \t]*[:=][ \t]*(?:\\?["'])?)([^"'\s,\\}]{6,})/gi, "$1[REDACTED]"],
];

const SENSITIVE_KEY_RE = /^(?:api[_-]?key|x-api-key|api[_-]?secret|authorization|proxy-authorization|access[_-]?token|refresh[_-]?token|auth[_-]?token|session[_-]?token|id[_-]?token|client[_-]?secret|secret[_-]?access[_-]?key|private[_-]?key|token|secret|password|passwd|passphrase|credentials|cookie|set-cookie)$/i;

export function assertSafeSessionId(sessionId) {
  const value = String(sessionId ?? "").trim();
  if (!value || value.includes("..") || !SESSION_ID_RE.test(value)) {
    const err = new Error(`Invalid sessionId "${sessionId}". Only alphanumeric, ".", "_", "-" are allowed.`);
    err.code = "INVALID_SESSION_ID";
    throw err;
  }
  return value;
}

function assertWithinDir(baseDir, targetPath) {
  const resolvedBase = fs.existsSync(baseDir) ? fs.realpathSync(baseDir) : path.resolve(baseDir);
  const resolvedTarget = fs.existsSync(targetPath) ? fs.realpathSync(targetPath) : path.resolve(targetPath);
  const rel = path.relative(resolvedBase, resolvedTarget);
  if (!rel || rel.startsWith("..") || path.isAbsolute(rel)) {
    const err = new Error(`Resolved trace path escapes traces directory: ${targetPath}`);
    err.code = "PATH_TRAVERSAL";
    throw err;
  }
  return resolvedTarget;
}

export function redactSecrets(value, seen = new WeakSet()) {
  if (typeof value === "string") {
    let out = value;
    for (const [pattern, replacement] of SECRET_VALUE_PATTERNS) {
      out = out.replace(pattern, replacement);
    }
    return out;
  }
  if (value === null || typeof value !== "object") return value;
  if (seen.has(value)) return "[CIRCULAR]";
  seen.add(value);
  if (Array.isArray(value)) return value.map((item) => redactSecrets(item, seen));
  const out = {};
  for (const [k, v] of Object.entries(value)) {
    out[k] = SENSITIVE_KEY_RE.test(k) ? "[REDACTED]" : redactSecrets(v, seen);
  }
  return out;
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
    this.filePath = assertWithinDir(this.tracesDir, candidate);
    this.lastError = null;
    this.stream = fs.createWriteStream(this.filePath, {
      flags: "a",
      encoding: "utf8",
      mode: 0o600,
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
  const native = runNativeJson(["trace", "list", "--dir", path.resolve(tracesDir)], { env });
  if (native.ok && Array.isArray(native.data)) {
    return native.data;
  }
  const files = fs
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
    try {
      events.push(JSON.parse(line));
    } catch {
      continue;
    }
  }
  return events;
}

export function summarizeTraceFromFile(filePath, env = process.env) {
  const native = runNativeJson(["trace", "summarize", "--file", path.resolve(filePath)], { env });
  if (native.ok && native.data && typeof native.data === "object") {
    return native.data;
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

const SUCCEEDED_STATUSES = new Set(["success", "completed", "end_turn", "stop"]);
const VALID_GROUP_BY = new Set(["model", "profile", "mode"]);
const DEFAULT_RUST_TRACE_THRESHOLD_BYTES = 8 * 1024 * 1024;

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

function classifyTraceStatus(status) {
  const lower = String(status ?? "").toLowerCase();
  if (SUCCEEDED_STATUSES.has(lower)) return 1;
  if (lower === "error" || lower.startsWith("max_") || lower.includes("fail") || lower.includes("cancel")) {
    return 2;
  }
  return 0;
}

function extractTokenCount(usage, keys) {
  if (!usage || typeof usage !== "object") return 0;
  for (const key of keys) {
    const val = usage[key];
    if (typeof val === "number" && Number.isFinite(val) && val >= 0) {
      return Math.trunc(val);
    }
  }
  return 0;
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
    const bucket = classifyTraceStatus(item.status);
    if (bucket === 1) succeeded += 1;
    else if (bucket === 2) failed += 1;
    else incomplete += 1;

    const input = extractTokenCount(item.usage, ["inputTokens", "input_tokens"]);
    const output = extractTokenCount(item.usage, ["outputTokens", "output_tokens"]);
    const cacheRead = extractTokenCount(item.usage, ["cacheReadTokens", "cache_read_tokens", "cachedInputTokens"]);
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
