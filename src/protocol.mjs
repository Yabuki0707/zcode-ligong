import { spawn } from "node:child_process";
import readline from "node:readline";
import { resolveNativeBinary } from "./native.mjs";
import { evaluatePermissionRequest } from "./policy.mjs";
import { killChildProcessTree } from "./shared/process.mjs";
import { redactSecrets } from "./shared/redact.mjs";
import { extractUsageTotalTokens } from "./shared/usage.mjs";

const MAX_STDERR_BYTES = 64 * 1024;
const MAX_TIMEOUT_MS = 2147483647;
const ALLOWED_DELIVERY_MODES = new Set(["auto", "startNow", "queue", "guide"]);

function extractBlockText(content) {
  if (typeof content === "string") return { text: content, reasoning: "" };
  if (!Array.isArray(content)) return { text: "", reasoning: "" };
  let text = "";
  let reasoning = "";
  for (const block of content) {
    if (typeof block === "string") {
      text += block;
      continue;
    }
    if (!block || typeof block !== "object") continue;
    const chunk = block.text ?? block.delta ?? block.content ?? "";
    if (typeof chunk !== "string" || !chunk) continue;
    if (/reason|thought|think/i.test(String(block.type || ""))) {
      reasoning += chunk;
    } else {
      text += chunk;
    }
  }
  return { text, reasoning };
}

function checkTokenLimit(state, usage) {
  if (!usage) return false;
  state.usage = usage;
  if (state.maxTokens !== null && state.maxTokens !== undefined) {
    const total = extractUsageTotalTokens(usage);
    if (total > state.maxTokens) {
      state.abort("MAX_TOKENS_EXCEEDED", `Token limit exceeded (${total} > max=${state.maxTokens}).`);
      return true;
    }
  }
  return false;
}

function handleSessionEvent(params, state, emit) {
  if (state.aborted) return;
  const eventType = String(params?.type ?? "");
  const p = params?.payload ?? {};

  if (eventType === "model.streaming") {
    if (checkTokenLimit(state, p.usage)) return;
    const kind = String(p.kind || p.chunkType || p.partType || "");
    const rawDelta = p.delta ?? p.text ?? p.content;
    if (typeof rawDelta === "string" && rawDelta.length > 0) {
      if (/reason|thought|think/i.test(kind) || p.reasoning === true || p.channel === "reasoning") {
        state.reasoning += rawDelta;
        emit({ type: "thinking", delta: rawDelta });
      } else if (/text|output|answer|content/i.test(kind) || kind === "") {
        state.response += rawDelta;
        emit({ type: "text_delta", delta: rawDelta });
      }
    } else if (Array.isArray(p.content)) {
      const extracted = extractBlockText(p.content);
      if (extracted.reasoning) {
        state.reasoning += extracted.reasoning;
        emit({ type: "thinking", delta: extracted.reasoning });
      }
      if (extracted.text) {
        state.response += extracted.text;
        emit({ type: "text_delta", delta: extracted.text });
      }
    }
    const rDelta = p.reasoningDelta ?? p.reasoning_content ?? p.thinkingDelta ?? p.thinking;
    if (typeof rDelta === "string" && rDelta.length > 0 && rDelta !== rawDelta) {
      state.reasoning += rDelta;
      emit({ type: "thinking", delta: rDelta });
    }
    if (typeof p.textDelta === "string" && p.textDelta.length > 0 && p.textDelta !== rawDelta) {
      state.response += p.textDelta;
      emit({ type: "text_delta", delta: p.textDelta });
    }
    return;
  }

  const combinedKind = `${eventType} ${p.kind ?? ""}`.trim();
  if (/tool[._-]?(call[._-]?)?(start|begin|invoked|requested)/i.test(combinedKind)) {
    if (state.maxToolCalls !== null && state.maxToolCalls !== undefined && state.toolCallCount >= state.maxToolCalls) {
      state.abort("MAX_TOOL_CALLS_EXCEEDED", `Tool call limit exceeded (max=${state.maxToolCalls}).`);
      return;
    }
    state.toolCallCount += 1;
    const callId = p.toolCallId || p.callId || p.id || `tool_${++state.toolSeq}`;
    const name = p.toolName || p.tool_name || p.name || p.tool || "unknown";
    const input = p.input ?? p.args ?? p.arguments ?? null;
    const rec = { callId, name, input, startedAt: Date.now() };
    state.toolCalls.set(callId, rec);
    state.openToolQueue.push(callId);
    emit({ type: "tool_start", callId, name, input });
    return;
  }
  if (/tool[._-]?(call[._-]?)?(end|done|finish|completed|result|error|failed)/i.test(combinedKind)) {
    let callId = p.toolCallId || p.callId || p.id || null;
    if (!callId && state.openToolQueue.length > 0) {
      callId = state.openToolQueue.shift();
    } else if (callId) {
      const idx = state.openToolQueue.indexOf(callId);
      if (idx !== -1) state.openToolQueue.splice(idx, 1);
    }
    const prev = callId ? state.toolCalls.get(callId) : null;
    const name = p.toolName || p.tool_name || p.name || prev?.name || "unknown";
    const output = p.output ?? p.result ?? p.error ?? null;
    const status = /error|fail/i.test(combinedKind) || p.isError ? "error" : "completed";
    const durationMs = prev ? Date.now() - prev.startedAt : p.durationMs ?? null;
    const finalCallId = callId || `tool_${++state.toolSeq}`;
    emit({ type: "tool_end", callId: finalCallId, name, output, status, durationMs });
    return;
  }

  if (eventType === "session.updated") {
    if (typeof p.content === "string" && p.content && !state.response) {
      state.response = p.content;
    }
    if (typeof p.reasoning === "string" && p.reasoning && !state.reasoning) {
      state.reasoning = p.reasoning;
    }
    if (checkTokenLimit(state, p.usage)) return;
    if (p.stopReason) state.stopReason = p.stopReason;
    if (p.modelSelection && !state.resolvedModel) {
      state.resolvedModel = p.modelSelection;
    }
    return;
  }

  if (eventType === "turn.completed") {
    if (typeof p.response === "string" && p.response && !state.response) {
      state.response = p.response;
    } else if (typeof p.response === "string" && p.response && p.response.length >= state.response.length) {
      state.response = p.response;
    }
    if (typeof p.reasoning === "string" && p.reasoning && !state.reasoning) {
      state.reasoning = p.reasoning;
    }
    if (checkTokenLimit(state, p.usage)) return;
    if (p.duration !== undefined) state.turnDurationMs = p.duration;
    state.stopReason = p.resultType || state.stopReason || "success";
    if (/fail|error|cancel/i.test(String(p.resultType || ""))) {
      state.finish({
        ok: false,
        error: {
          code: "TURN_FAILED",
          message: `Turn ended with resultType=${p.resultType}`,
        },
      });
    } else {
      state.finish({ ok: true });
    }
    return;
  }

  if (eventType === "turn.failed") {
    const errObj = p.error || {};
    const msg = errObj.message || errObj.underlyingErrorMessage || "Turn failed";
    state.finish({
      ok: false,
      error: {
        code: errObj.code || "TURN_FAILED",
        message: msg,
        detail: errObj.detail || null,
      },
    });
  }
}

export class ZCodeAppServerClient {
  constructor({
    enginePath,
    nodeExecutable = process.execPath,
    cwd,
    env,
    nativeEnv = env,
    mode = "plan",
    allowTools = [],
    denyTools = [],
    allowPaths = [],
    denyPaths = [],
    denyCommandPatterns = [],
    nativeSearchEnhancementsEnabled = false,
    onEvent = () => {},
  }) {
    this.enginePath = enginePath;
    this.nodeExecutable = nodeExecutable;
    this.cwd = cwd;
    this.env = env;
    this.nativeEnv = nativeEnv;
    this.mode = mode;
    this.allowTools = allowTools;
    this.denyTools = denyTools;
    this.allowPaths = allowPaths;
    this.denyPaths = denyPaths;
    this.denyCommandPatterns = denyCommandPatterns;
    this.nativeSearchEnhancementsEnabled = nativeSearchEnhancementsEnabled;
    this.onEvent = onEvent;

    this.child = null;
    this.rl = null;
    this.pending = new Map();
    this.nextId = 1;
    this.stderrText = "";
    this.storageReadyResolve = null;
    this.storageReadyReject = null;
    this.storageReadyPromise = new Promise((resolve, reject) => {
      this.storageReadyResolve = resolve;
      this.storageReadyReject = reject;
    });
    this.storageReadyPromise.catch(() => {});
    this.turnState = null;
    this.closed = false;
    this.supervised = false;
  }

  start() {
    const nativeBin = resolveNativeBinary(this.nativeEnv);
    this.supervised = Boolean(nativeBin);
    const command = nativeBin || this.nodeExecutable;
    const args = nativeBin
      ? ["supervise", "--cwd", this.cwd, "--", this.nodeExecutable, this.enginePath, "app-server", "--stdio"]
      : [this.enginePath, "app-server", "--stdio"];

    this.child = spawn(command, args, {
      cwd: this.cwd,
      env: this.env,
      stdio: ["pipe", "pipe", "pipe"],
      detached: process.platform !== "win32",
      windowsHide: true,
    });

    this.child.stdin.on("error", () => {});

    this.child.stderr.on("data", (chunk) => {
      if (this.stderrText.length >= MAX_STDERR_BYTES) return;
      const text = chunk.toString();
      const remaining = MAX_STDERR_BYTES - this.stderrText.length;
      this.stderrText += text.slice(0, remaining);
    });

    this.child.on("error", (err) => {
      this._rejectAll(err);
      if (!this.closed) {
        this.storageReadyReject?.(err);
        this.turnState?.finish({ ok: false, error: { code: "ENGINE_EXIT", message: err.message } });
      }
    });

    this.child.on("close", (code, signal) => {
      const stderrSummary = redactSecrets(this.stderrText.trim());
      const err = new Error(
        `ZCode app-server exited unexpectedly (code=${code}, signal=${signal})` +
          (stderrSummary ? `: ${stderrSummary.slice(0, 600)}` : "")
      );
      err.code = "ENGINE_EXIT";
      this._rejectAll(err);
      if (!this.closed) {
        this.storageReadyReject?.(err);
        this.turnState?.finish({ ok: false, error: { code: "ENGINE_EXIT", message: err.message } });
      }
    });

    this.rl = readline.createInterface({ input: this.child.stdout });
    this.rl.on("line", (line) => this._handleLine(line));
  }

  _send(obj) {
    if (!this.child || this.child.exitCode !== null || !this.child.stdin.writable) return;
    try {
      this.child.stdin.write(JSON.stringify(obj) + "\n");
    } catch {
      return;
    }
  }

  _rejectAll(err) {
    for (const { reject } of this.pending.values()) reject(err);
    this.pending.clear();
  }

  call(method, params, { timeoutMs = 30000 } = {}) {
    const clampedMs = Math.min(Math.max(1, Math.floor(timeoutMs)), MAX_TIMEOUT_MS);
    const id = String(this.nextId++);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        if (this.pending.has(id)) {
          this.pending.delete(id);
          const err = new Error(`RPC timeout calling ${method} after ${clampedMs}ms`);
          err.code = "RPC_TIMEOUT";
          reject(err);
        }
      }, clampedMs);

      this.pending.set(id, {
        resolve: (val) => {
          clearTimeout(timer);
          resolve(val);
        },
        reject: (err) => {
          clearTimeout(timer);
          reject(err);
        },
      });
      this._send({ id, method, params });
    });
  }

  _handleLine(line) {
    if (!line.trim()) return;
    let msg;
    try {
      msg = JSON.parse(line);
    } catch {
      this.onEvent({ type: "protocol_warning", message: `Non-JSON stdout frame: ${line.slice(0, 200)}` });
      return;
    }

    if (msg.id !== undefined && msg.method === undefined) {
      const key = String(msg.id);
      const entry = this.pending.get(key);
      if (!entry) return;
      this.pending.delete(key);
      if (msg.error) {
        const err = new Error(msg.error.message || JSON.stringify(msg.error));
        err.code = msg.error.data?.code || msg.error.code || "RPC_ERROR";
        err.rpcError = msg.error;
        entry.reject(err);
      } else {
        entry.resolve(msg.result);
      }
      return;
    }

    if (msg.id !== undefined && msg.method !== undefined) {
      this._handleServerRequest(msg);
      return;
    }

    if (msg.method === "startup/storageState" && msg.params?.phase === "ready") {
      this.storageReadyResolve?.();
      return;
    }

    if (msg.method === "session/event" && this.turnState) {
      handleSessionEvent(msg.params, this.turnState, this.onEvent);
    }
  }

  _handleServerRequest(msg) {
    const method = msg.method;
    const params = msg.params || {};

    if (method === "session/requestRuntimePreferences") {
      this._send({
        id: msg.id,
        result: {
          nativeSearchEnhancementsEnabled: Boolean(this.nativeSearchEnhancementsEnabled),
        },
      });
      return;
    }

    if (method === "session/readReplyLanguage") {
      this._send({ id: msg.id, result: { language: null } });
      return;
    }

    if (method === "interaction/requestPermission") {
      const decision = evaluatePermissionRequest({
        mode: this.mode,
        allowTools: this.allowTools,
        denyTools: this.denyTools,
        allowPaths: this.allowPaths,
        denyPaths: this.denyPaths,
        denyCommandPatterns: this.denyCommandPatterns,
        cwd: this.cwd,
        request: params,
      });
      const toolName =
        params.toolName ?? params.tool_name ?? params.tool ?? params.name ?? params.action ?? "unknown";
      this.onEvent({
        type: "permission",
        toolName: typeof toolName === "string" ? toolName : "unknown",
        decision: decision.allow ? "allow" : "deny",
        reason: decision.reason,
      });
      this._send({
        id: msg.id,
        result: {
          decision: decision.allow ? "allow" : "deny",
          reason: decision.reason,
        },
      });
      return;
    }

    if (method === "interaction/requestUserInput") {
      this._send({
        id: msg.id,
        result: { action: "cancel", reason: "Non-interactive headless mode" },
      });
      return;
    }

    if (String(method).startsWith("interaction/")) {
      this.onEvent({
        type: "permission",
        toolName: method,
        decision: "deny",
        reason: `Unhandled interaction method "${method}" (fail closed).`,
      });
      this._send({
        id: msg.id,
        result: {
          decision: "deny",
          reason: "Unhandled interaction in headless mode",
        },
      });
      return;
    }

    this._send({ id: msg.id, result: {} });
  }

  async waitForStorageReady(timeoutMs = 20000) {
    let timer;
    try {
      await Promise.race([
        this.storageReadyPromise,
        new Promise((_, reject) => {
          timer = setTimeout(() => {
            const err = new Error(`Timed out waiting for ZCode storage startup (${timeoutMs}ms)`);
            err.code = "STARTUP_TIMEOUT";
            reject(err);
          }, Math.min(Math.max(1, Math.floor(timeoutMs)), MAX_TIMEOUT_MS));
        }),
      ]);
    } finally {
      clearTimeout(timer);
    }
  }

  async createSession({ workspacePath, mode, model, persistence = "deferred" }) {
    const params = {
      workspace: { workspacePath, workspaceKey: workspacePath },
      mode,
      persistence,
      titleGenerationEnabled: false,
    };
    if (model) params.model = model;
    if (this.allowTools?.length > 0) params.toolAllowlist = this.allowTools;
    if (this.denyTools?.length > 0) params.toolDenylist = this.denyTools;

    const created = await this.call("session/create", params);
    const snap = created?.value ?? created;
    const sessionId = snap?.sessionId ?? snap?.session?.sessionId ?? created?.sessionId;
    if (!sessionId) {
      throw new Error(`session/create returned no sessionId: ${JSON.stringify(created).slice(0, 300)}`);
    }
    return { sessionId, snapshot: snap };
  }

  async resumeSession({ sessionId, workspacePath }) {
    const params = {
      sessionId,
      workspace: { workspacePath, workspaceKey: workspacePath },
    };
    const resumed = await this.call("session/resume", params);
    const snap = resumed?.value ?? resumed;
    return { sessionId: snap?.sessionId ?? snap?.session?.sessionId ?? sessionId, snapshot: snap };
  }

  async subscribe(sessionId) {
    await this.call("session/subscribe", {
      sessionId,
      deliveryKind: "desktop-continuous",
      includeSnapshot: false,
    });
  }

  async sendTurn({
    sessionId,
    content,
    modelSelection,
    attachments = [],
    delivery = undefined,
    timeoutMs = 300000,
    maxToolCalls = null,
    maxTokens = null,
    signal = undefined,
  }) {
    if (delivery !== undefined && !ALLOWED_DELIVERY_MODES.has(delivery)) {
      const err = new Error(`Invalid delivery mode: ${String(delivery)}`);
      err.code = "INVALID_DELIVERY_MODE";
      throw err;
    }

    if (signal?.aborted) {
      return {
        ok: false,
        error: { code: "TURN_CANCELLED", message: "Turn cancelled before start." },
        reasoning: "",
        response: "",
        usage: null,
        toolCallCount: 0,
        stopReason: "cancelled",
        turnDurationMs: 0,
        modelSelection: modelSelection || null,
      };
    }

    const clampedMs = Math.min(Math.max(1, Math.floor(timeoutMs)), MAX_TIMEOUT_MS);
    const deadline = Date.now() + clampedMs;
    let finishResolve;
    let settled = false;
    const donePromise = new Promise((resolve) => {
      finishResolve = (result) => {
        if (settled) return;
        settled = true;
        resolve(result);
      };
    });

    const abort = (code, message) => {
      if (settled || this.turnState?.aborted) return;
      if (this.turnState) this.turnState.aborted = true;
      this.call("session/stop", { sessionId }, { timeoutMs: 3000 }).catch(() => {});
      finishResolve({
        ok: false,
        error: { code, message },
      });
    };

    const onAbortSignal = () => {
      abort("TURN_CANCELLED", "Turn cancelled by caller.");
    };
    if (signal && typeof signal.addEventListener === "function") {
      signal.addEventListener("abort", onAbortSignal, { once: true });
    }

    this.turnState = {
      reasoning: "",
      response: "",
      usage: null,
      stopReason: null,
      turnDurationMs: null,
      resolvedModel: modelSelection || null,
      toolCalls: new Map(),
      openToolQueue: [],
      toolSeq: 0,
      toolCallCount: 0,
      maxToolCalls: typeof maxToolCalls === "number" && Number.isFinite(maxToolCalls) ? maxToolCalls : null,
      maxTokens: typeof maxTokens === "number" && Number.isFinite(maxTokens) ? maxTokens : null,
      aborted: false,
      abort,
      finish: finishResolve,
    };

    const payload = { sessionId, content };
    if (modelSelection) payload.modelSelection = modelSelection;
    if (Array.isArray(attachments) && attachments.length > 0) payload.attachments = attachments;
    if (delivery !== undefined) payload.delivery = delivery;
    if (this.allowTools?.length > 0) payload.toolAllowlist = this.allowTools;
    if (this.denyTools?.length > 0) payload.toolDenylist = this.denyTools;

    let timer;
    try {
      const sendTimeout = Math.max(1, Math.min(30000, deadline - Date.now()));
      await this.call("session/send", payload, { timeoutMs: sendTimeout });

      const remaining = Math.max(1, deadline - Date.now());
      const outcome = await Promise.race([
        donePromise,
        new Promise((resolve) => {
          timer = setTimeout(() => {
            this.call("session/stop", { sessionId }, { timeoutMs: 3000 }).catch(() => {});
            resolve({
              ok: false,
              error: {
                code: "TURN_TIMEOUT",
                message: `Turn timed out after ${Math.round(clampedMs / 1000)}s`,
              },
            });
          }, remaining);
        }),
      ]);

      return {
        ...outcome,
        reasoning: this.turnState.reasoning,
        response: this.turnState.response,
        usage: this.turnState.usage,
        toolCallCount: this.turnState.toolCallCount,
        stopReason: outcome.ok ? this.turnState.stopReason : outcome.error?.code === "TURN_CANCELLED" ? "cancelled" : "error",
        turnDurationMs: this.turnState.turnDurationMs,
        modelSelection: this.turnState.resolvedModel,
      };
    } finally {
      clearTimeout(timer);
      if (signal && typeof signal.removeEventListener === "function") {
        signal.removeEventListener("abort", onAbortSignal);
      }
      this.turnState = null;
    }
  }

  async listSessions({ workspacePath, limit = 50, sessionIds } = {}) {
    const params = {};
    if (workspacePath) {
      params.workspace = { workspacePath, workspaceKey: workspacePath };
    }
    if (Number.isInteger(limit) && limit > 0) {
      params.limit = limit;
    }
    if (Array.isArray(sessionIds) && sessionIds.length > 0) {
      params.sessionIds = sessionIds;
    }
    const res = await this.call("session/list", params);
    const value = res?.value ?? res;
    if (Array.isArray(value)) return value;
    return Array.isArray(value?.sessions) ? value.sessions : [];
  }

  async getSessionUsage({ sessionId } = {}) {
    if (!sessionId) {
      const err = new Error("sessionId is required for getSessionUsage");
      err.code = "INVALID_SESSION_ID";
      throw err;
    }
    const res = await this.call("session/usage", { sessionId });
    return res?.value ?? res;
  }

  async cancelBackgroundTask({ sessionId, taskId } = {}) {
    if (!sessionId) {
      const err = new Error("sessionId is required for cancelBackgroundTask");
      err.code = "INVALID_SESSION_ID";
      throw err;
    }
    if (!taskId) {
      const err = new Error("taskId is required for cancelBackgroundTask");
      err.code = "INVALID_TASK_ID";
      throw err;
    }
    const res = await this.call("session/cancelBackgroundTask", { sessionId, taskId });
    return res?.value ?? res;
  }

  async forkSession({ sessionId, target = { kind: "latestCheckpoint" }, expectedRevision } = {}) {
    if (!sessionId) {
      const err = new Error("sessionId is required for forkSession");
      err.code = "INVALID_SESSION_ID";
      throw err;
    }
    const params = { sessionId };
    if (target !== undefined) params.target = target;
    if (expectedRevision !== undefined) params.expectedRevision = expectedRevision;
    return this.call("session/fork", params);
  }

  async compactSession({ sessionId, inputId, instructions, expectedRevision } = {}) {
    if (!sessionId) {
      const err = new Error("sessionId is required for compactSession");
      err.code = "INVALID_SESSION_ID";
      throw err;
    }
    const params = { sessionId };
    if (inputId !== undefined) params.inputId = inputId;
    if (instructions !== undefined) params.instructions = instructions;
    if (expectedRevision !== undefined) params.expectedRevision = expectedRevision;
    return this.call("session/compact", params);
  }

  async closeSession(sessionId) {
    if (!sessionId) return;
    await this.call("session/close", { sessionId }, { timeoutMs: 5000 }).catch(() => {});
  }

  async stop() {
    this.closed = true;
    const stopErr = new Error("Client stopped");
    stopErr.code = "CLIENT_STOPPED";
    this._rejectAll(stopErr);
    try {
      this.rl?.close();
    } catch {
      this.rl = null;
    }
    try {
      this.child?.stdin?.end();
    } catch {
      this.child?.stdin?.destroy?.();
    }
    const jobHealthy = !/failed to (?:create Windows|assign child process to) Job Object/i.test(this.stderrText);
    await killChildProcessTree(this.child, { supervised: this.supervised, jobHealthy });
  }
}
