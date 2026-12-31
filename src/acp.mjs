import crypto from "node:crypto";
import readline from "node:readline";
import { Writable } from "node:stream";
import { StringDecoder } from "node:string_decoder";
import { APP_NAME, APP_VERSION, VALID_MODES } from "./constants.mjs";
import { runPrompt } from "./runner.mjs";
import { assertSafeSessionId, redactSecrets } from "./trace.mjs";

const PROTOCOL_VERSION = 1;
const AUXILIARY_NOTE =
  "Thin optional ACP bridge for ACP clients (e.g. acpx). Direct CLI invocation (zcl / zcode-ligong) with JSONL output and SKILL.md is the recommended approach.";

const JSONRPC_PARSE_ERROR = -32700;
const JSONRPC_INVALID_REQUEST = -32600;
const JSONRPC_METHOD_NOT_FOUND = -32601;
const JSONRPC_INVALID_PARAMS = -32602;
const JSONRPC_INTERNAL_ERROR = -32603;

function isPlainObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function createRpcError(code, message) {
  const err = new Error(message);
  err.rpcCode = code;
  return err;
}

function writeMessage(output, msg) {
  if (!output || output.destroyed || !output.writable) return;
  try {
    output.write(JSON.stringify(msg) + "\n");
  } catch {
    return;
  }
}

function requireNonEmptyString(obj, key) {
  const value = obj[key];
  if (typeof value !== "string" || !value.trim()) {
    throw createRpcError(JSONRPC_INVALID_PARAMS, `Parameter "${key}" must be a non-empty string.`);
  }
  return value;
}

function readOptionalCwd(params) {
  if (params.cwd === undefined) return process.cwd();
  if (typeof params.cwd !== "string" || !params.cwd.trim()) {
    throw createRpcError(JSONRPC_INVALID_PARAMS, 'Parameter "cwd" must be a non-empty string.');
  }
  return params.cwd;
}

function extractPromptText(prompt) {
  if (!Array.isArray(prompt)) {
    throw createRpcError(JSONRPC_INVALID_PARAMS, 'Parameter "prompt" must be an array of content blocks.');
  }
  const parts = [];
  for (const block of prompt) {
    if (!isPlainObject(block) || typeof block.type !== "string") {
      throw createRpcError(JSONRPC_INVALID_PARAMS, "Each prompt block must be an object with a string type.");
    }
    if (block.type === "text") {
      if (typeof block.text !== "string") {
        throw createRpcError(JSONRPC_INVALID_PARAMS, 'Text prompt block must include string "text".');
      }
      parts.push(block.text);
      continue;
    }
    if (block.type === "resource") {
      if (!isPlainObject(block.resource) || typeof block.resource.text !== "string") {
        throw createRpcError(
          JSONRPC_INVALID_PARAMS,
          'Resource prompt block must include "resource.text" as a string.'
        );
      }
      const uri = typeof block.resource.uri === "string" && block.resource.uri.trim() ? block.resource.uri : null;
      parts.push(uri ? `[Resource: ${uri}]\n${block.resource.text}` : block.resource.text);
      continue;
    }
    throw createRpcError(JSONRPC_INVALID_PARAMS, `Unsupported prompt block type: ${block.type}`);
  }
  const combined = parts.join("\n\n");
  if (!combined.trim()) {
    throw createRpcError(JSONRPC_INVALID_PARAMS, 'Parameter "prompt" must contain non-empty text.');
  }
  return combined;
}

function createJsonlSink(onEvent) {
  const decoder = new StringDecoder("utf8");
  let buffer = "";

  const emitLine = (rawLine) => {
    const line = rawLine.trim();
    if (!line) return;
    let parsed;
    try {
      parsed = JSON.parse(line);
    } catch {
      return;
    }
    onEvent(parsed);
  };

  const sink = new Writable({
    write(chunk, encoding, callback) {
      const text = typeof chunk === "string" ? chunk : decoder.write(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, encoding));
      buffer += text;
      let idx = buffer.indexOf("\n");
      while (idx !== -1) {
        emitLine(buffer.slice(0, idx));
        buffer = buffer.slice(idx + 1);
        idx = buffer.indexOf("\n");
      }
      callback();
    },
    final(callback) {
      buffer += decoder.end();
      if (buffer.length > 0) {
        emitLine(buffer);
        buffer = "";
      }
      callback();
    },
  });

  sink.flush = () => {
    buffer += decoder.end();
    if (buffer.length > 0) {
      const lines = buffer.split(/\r?\n/);
      buffer = "";
      for (const line of lines) emitLine(line);
    }
  };

  return sink;
}

function mapEventToUpdate(ev, redactFn) {
  if (ev.type === "thinking") {
    const text = String(ev.delta ?? ev.text ?? "");
    if (!text) return null;
    return {
      sessionUpdate: "agent_thought_chunk",
      content: { type: "text", text: redactFn(text) },
    };
  }
  if (ev.type === "text_delta") {
    const text = String(ev.delta ?? ev.text ?? "");
    if (!text) return null;
    return {
      sessionUpdate: "agent_message_chunk",
      content: { type: "text", text: redactFn(text) },
    };
  }
  if (ev.type === "tool_start") {
    return {
      sessionUpdate: "tool_call",
      toolCallId: String(ev.callId || "unknown"),
      title: redactFn(String(ev.name || "unknown")),
      status: "in_progress",
      rawInput: redactFn(ev.input ?? null),
    };
  }
  if (ev.type === "tool_end") {
    const failed = ev.status === "error" || ev.status === "failed";
    return {
      sessionUpdate: "tool_call_update",
      toolCallId: String(ev.callId || "unknown"),
      title: redactFn(String(ev.name || "unknown")),
      status: failed ? "failed" : "completed",
      rawOutput: redactFn(ev.output ?? null),
    };
  }
  return null;
}

function mapOutcomeToStopReason(outcome, cancelled) {
  if (cancelled) return "cancelled";
  const result = outcome && typeof outcome === "object" && outcome.result ? outcome.result : outcome;
  const rawStop = String(result?.stopReason ?? "").toLowerCase();
  const errCode = String(result?.error?.code ?? "").toUpperCase();
  if (rawStop.includes("cancel") || errCode.includes("CANCEL")) {
    return "cancelled";
  }
  if (
    rawStop === "max_tokens" ||
    rawStop === "max-tokens" ||
    rawStop === "length" ||
    errCode === "MAX_TOKENS_EXCEEDED"
  ) {
    return "max_tokens";
  }
  if (
    rawStop === "refusal" ||
    errCode === "REFUSAL" ||
    errCode === "PERMISSION_DENIED" ||
    errCode === "PROJECT_CONFIG_REFUSED" ||
    errCode === "DIFF_AUDIT_FAILED"
  ) {
    return "refusal";
  }
  if (result?.ok === false || (typeof outcome?.exitCode === "number" && outcome.exitCode !== 0)) {
    const code = result?.error?.code;
    const message = result?.error?.message || "Turn failed";
    throw createRpcError(JSONRPC_INTERNAL_ERROR, code ? `[${code}] ${message}` : message);
  }
  return "end_turn";
}

export function startAcpServer({
  input = process.stdin,
  output = process.stdout,
  env = process.env,
  deps = {},
} = {}) {
  const resolvedDeps = {
    runPrompt,
    redactSecrets,
    ...deps,
  };

  const sessions = new Map();

  const sendResult = (id, result) => {
    writeMessage(output, { jsonrpc: "2.0", id, result });
  };

  const sendNotification = (method, params) => {
    writeMessage(output, { jsonrpc: "2.0", method, params });
  };

  const sendError = (id, code, message) => {
    const safeMessage = resolvedDeps.redactSecrets(String(message || "Unknown error"));
    writeMessage(output, { jsonrpc: "2.0", id, error: { code, message: safeMessage } });
  };

  const requireSession = (sessionId) => {
    const session = sessions.get(sessionId);
    if (!session) {
      throw createRpcError(JSONRPC_INVALID_PARAMS, `Unknown sessionId: ${sessionId}`);
    }
    return session;
  };

  const handleCancel = (msg) => {
    const hasId = Object.hasOwn(msg, "id") && msg.id !== undefined;
    if (!isPlainObject(msg.params) || typeof msg.params.sessionId !== "string" || !msg.params.sessionId.trim()) {
      if (hasId) {
        sendError(msg.id, JSONRPC_INVALID_PARAMS, 'Parameter "sessionId" must be a non-empty string.');
      }
      return;
    }
    const session = sessions.get(msg.params.sessionId);
    if (session && session.activeTurn) {
      session.activeTurn.cancelled = true;
    }
    if (hasId) {
      sendResult(msg.id, {});
    }
  };

  const handleRequest = async (msg) => {
    const { method, params } = msg;

    if (method === "initialize") {
      return {
        protocolVersion: PROTOCOL_VERSION,
        agentCapabilities: {
          loadSession: true,
          promptCapabilities: {
            image: false,
            audio: false,
            embeddedContext: true,
          },
        },
        agentInfo: {
          name: APP_NAME,
          version: APP_VERSION,
        },
        _meta: {
          role: "auxiliary",
          note: AUXILIARY_NOTE,
        },
      };
    }

    if (method === "session/new") {
      const args = params === undefined ? {} : params;
      if (!isPlainObject(args)) {
        throw createRpcError(JSONRPC_INVALID_PARAMS, "Parameters must be an object.");
      }
      const cwd = readOptionalCwd(args);
      const sessionId = `acp_${crypto.randomBytes(8).toString("hex")}`;
      sessions.set(sessionId, {
        cwd,
        mode: "plan",
        resumeSessionId: null,
        activeTurn: null,
      });
      return { sessionId };
    }

    if (method === "session/load") {
      if (!isPlainObject(params)) {
        throw createRpcError(JSONRPC_INVALID_PARAMS, "Parameters must be an object.");
      }
      const rawSessionId = requireNonEmptyString(params, "sessionId");
      let safeSessionId;
      try {
        safeSessionId = assertSafeSessionId(rawSessionId);
      } catch (err) {
        throw createRpcError(JSONRPC_INVALID_PARAMS, err.message);
      }
      const cwd = readOptionalCwd(params);
      sessions.set(safeSessionId, {
        cwd,
        mode: "plan",
        resumeSessionId: safeSessionId,
        activeTurn: null,
      });
      return { sessionId: safeSessionId };
    }

    if (method === "session/set_mode") {
      if (!isPlainObject(params)) {
        throw createRpcError(JSONRPC_INVALID_PARAMS, "Parameters must be an object.");
      }
      const sessionId = requireNonEmptyString(params, "sessionId");
      const modeId = requireNonEmptyString(params, "modeId");
      const session = requireSession(sessionId);
      if (!VALID_MODES.includes(modeId)) {
        throw createRpcError(
          JSONRPC_INVALID_PARAMS,
          `Parameter "modeId" must be one of: ${VALID_MODES.join(", ")}.`
        );
      }
      session.mode = modeId;
      return {};
    }

    if (method === "session/prompt") {
      if (!isPlainObject(params)) {
        throw createRpcError(JSONRPC_INVALID_PARAMS, "Parameters must be an object.");
      }
      const sessionId = requireNonEmptyString(params, "sessionId");
      const session = requireSession(sessionId);
      const promptText = extractPromptText(params.prompt);
      if (session.activeTurn) {
        throw createRpcError(JSONRPC_INVALID_REQUEST, `Session already has an active turn: ${sessionId}`);
      }

      const turnState = { cancelled: false };
      session.activeTurn = turnState;

      const jsonlSink = createJsonlSink((ev) => {
        if (!isPlainObject(ev)) return;
        if (ev.type === "turn_end") {
          if (typeof ev.sessionId === "string" && ev.sessionId.trim()) {
            session.resumeSessionId = ev.sessionId;
          }
          return;
        }
        if (turnState.cancelled) return;
        const update = mapEventToUpdate(ev, resolvedDeps.redactSecrets);
        if (update) {
          sendNotification("session/update", { sessionId, update });
        }
      });

      try {
        const outcome = await resolvedDeps.runPrompt({
          prompt: promptText,
          cwd: session.cwd,
          resume: session.resumeSessionId,
          cli: {
            output: "jsonl",
            mode: session.mode,
            showThinking: false,
          },
          env,
          stream: jsonlSink,
        });
        jsonlSink.flush();
        const result = outcome && typeof outcome === "object" && outcome.result ? outcome.result : outcome;
        if (typeof result?.sessionId === "string" && result.sessionId.trim()) {
          session.resumeSessionId = result.sessionId;
        }
        return { stopReason: mapOutcomeToStopReason(outcome, turnState.cancelled) };
      } catch (err) {
        if (turnState.cancelled) {
          return { stopReason: "cancelled" };
        }
        throw err;
      } finally {
        if (session.activeTurn === turnState) {
          session.activeTurn = null;
        }
      }
    }

    throw createRpcError(JSONRPC_METHOD_NOT_FOUND, `Method not found: ${method}`);
  };

  const processParsed = async (msg) => {
    if (!isPlainObject(msg) || msg.jsonrpc !== "2.0" || typeof msg.method !== "string") {
      const id = isPlainObject(msg) && Object.hasOwn(msg, "id") && msg.id !== undefined ? msg.id : null;
      sendError(id, JSONRPC_INVALID_REQUEST, "Invalid Request");
      return;
    }

    const hasId = Object.hasOwn(msg, "id") && msg.id !== undefined;
    if (!hasId) {
      return;
    }

    try {
      const result = await handleRequest(msg);
      sendResult(msg.id, result);
    } catch (err) {
      if (err && typeof err.rpcCode === "number") {
        sendError(msg.id, err.rpcCode, err.message);
        return;
      }
      sendError(msg.id, JSONRPC_INTERNAL_ERROR, err?.message || "Internal error");
    }
  };

  const enqueueLine = (line) => {
    if (!line.trim()) return;
    let parsed;
    try {
      parsed = JSON.parse(line);
    } catch {
      queue = queue.then(() => sendError(null, JSONRPC_PARSE_ERROR, "Parse error")).catch(() => {});
      return;
    }
    if (isPlainObject(parsed) && parsed.jsonrpc === "2.0" && parsed.method === "session/cancel") {
      handleCancel(parsed);
      return;
    }
    queue = queue.then(() => processParsed(parsed)).catch(() => {});
  };

  const rl = readline.createInterface({ input, crlfDelay: Infinity });
  let queue = Promise.resolve();
  let settled = false;

  return new Promise((resolve) => {
    const finish = () => {
      if (settled) return;
      settled = true;
      queue.then(() => resolve(), () => resolve());
    };
    const onInputError = () => {
      rl.close();
      finish();
    };
    input.once("error", onInputError);
    rl.once("error", onInputError);
    rl.on("line", (line) => {
      enqueueLine(line);
    });
    rl.once("close", () => {
      input.removeListener("error", onInputError);
      rl.removeListener("error", onInputError);
      finish();
    });
  });
}
