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
