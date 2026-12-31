import readline from "node:readline";
import { Writable } from "node:stream";
import { APP_NAME, APP_VERSION, VALID_MODES, VALID_REASONING_LEVELS } from "./constants.mjs";
import { resolveRuntimeContext, runPrompt } from "./runner.mjs";
import { listTraces, redactSecrets, resolveTraceFile, summarizeTraceFromFile } from "./trace.mjs";

const PROTOCOL_VERSION = "2024-11-05";
const MCP_INSTRUCTIONS =
  "Auxiliary optional MCP bridge for special clients that cannot run CLI commands directly. Direct CLI invocation (zcl / zcode-ligong) with JSONL output and SKILL.md is the recommended approach.";

const JSONRPC_PARSE_ERROR = -32700;
const JSONRPC_INVALID_REQUEST = -32600;
const JSONRPC_METHOD_NOT_FOUND = -32601;
const JSONRPC_INVALID_PARAMS = -32602;
const JSONRPC_INTERNAL_ERROR = -32603;

const TOOLS = [
  {
    name: "zcode_run",
    description: "Run a headless ZCode prompt in an isolated session.",
    inputSchema: {
      type: "object",
      required: ["prompt"],
      properties: {
        prompt: { type: "string", description: "Prompt text to execute." },
        cwd: { type: "string", description: "Working directory for the session." },
        mode: { type: "string", enum: VALID_MODES, description: "Execution permission mode." },
        model: { type: "string", description: "Model spec (<providerId>/<modelId>[#<reasoningLevel>])." },
        reasoning: { type: "string", enum: VALID_REASONING_LEVELS, description: "Reasoning level." },
        profile: { type: "string", description: "Named preset profile from config.json." },
        slot: { type: "string", description: "Optional slot identifier." },
        maxToolCalls: { type: "number", description: "Optional maximum number of tool calls." },
        maxTokens: { type: "number", description: "Optional maximum token budget." },
        allowTools: { type: "array", items: { type: "string" }, description: "Allowed tool names." },
        denyTools: { type: "array", items: { type: "string" }, description: "Denied tool names." },
        allowPaths: { type: "array", items: { type: "string" }, description: "Allowed filesystem paths." },
        denyPaths: { type: "array", items: { type: "string" }, description: "Denied filesystem paths." },
        expectJson: { type: "boolean", description: "Whether structured JSON output is expected." },
        timeout: { type: "number", description: "Turn timeout in seconds." },
      },
    },
  },
  {
    name: "zcode_resume",
    description: "Resume an existing ZCode session with a follow-up prompt.",
    inputSchema: {
      type: "object",
      required: ["sessionId", "prompt"],
      properties: {
        sessionId: { type: "string", description: "Existing session ID to resume." },
        prompt: { type: "string", description: "Follow-up prompt text." },
        cwd: { type: "string", description: "Working directory for the session." },
        slot: { type: "string", description: "Optional slot identifier." },
        maxToolCalls: { type: "number", description: "Optional maximum number of tool calls." },
        maxTokens: { type: "number", description: "Optional maximum token budget." },
        timeout: { type: "number", description: "Turn timeout in seconds." },
      },
    },
  },
  {
    name: "zcode_inspect",
    description: "Inspect a recorded session trace by session ID or unique prefix.",
    inputSchema: {
      type: "object",
      required: ["sessionId"],
      properties: {
        sessionId: { type: "string", description: "Session ID or unique prefix." },
        thinkingOnly: { type: "boolean", description: "Return only captured reasoning text." },
        toolsOnly: { type: "boolean", description: "Return only captured tool calls." },
      },
    },
  },
  {
    name: "zcode_trace_list",
    description: "List recorded session traces.",
    inputSchema: {
      type: "object",
      properties: {
        limit: { type: "number", description: "Maximum number of traces to return." },
      },
    },
  },
];

function isPlainObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function createSilentSink() {
  return new Writable({
    write(_chunk, _encoding, callback) {
      callback();
    },
  });
}

function createRpcError(code, message) {
  const err = new Error(message);
  err.rpcCode = code;
  return err;
}

function requireNonEmptyString(args, key) {
  const value = args[key];
  if (typeof value !== "string" || !value.trim()) {
    throw createRpcError(JSONRPC_INVALID_PARAMS, `Argument "${key}" must be a non-empty string.`);
  }
  return value;
}

function readOptionalString(args, key) {
  const value = args[key];
  if (value === undefined) return undefined;
  if (typeof value !== "string") {
    throw createRpcError(JSONRPC_INVALID_PARAMS, `Argument "${key}" must be a string.`);
  }
  return value;
}

function readOptionalBoolean(args, key) {
  const value = args[key];
  if (value === undefined) return undefined;
  if (typeof value !== "boolean") {
    throw createRpcError(JSONRPC_INVALID_PARAMS, `Argument "${key}" must be a boolean.`);
  }
  return value;
}

function readOptionalPositiveNumber(args, key) {
  const value = args[key];
  if (value === undefined) return undefined;
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) {
    throw createRpcError(JSONRPC_INVALID_PARAMS, `Argument "${key}" must be a positive number.`);
  }
  return value;
}

function readOptionalStringArray(args, key) {
  const value = args[key];
  if (value === undefined) return undefined;
  if (!Array.isArray(value) || value.some((item) => typeof item !== "string")) {
    throw createRpcError(JSONRPC_INVALID_PARAMS, `Argument "${key}" must be an array of strings.`);
  }
  return value;
}

function assignIfDefined(target, key, value) {
  if (value !== undefined) {
    target[key] = value;
  }
}

function formatToolResult(payload, ok, redactFn) {
  const safe = redactFn(payload);
  return {
    content: [{ type: "text", text: JSON.stringify(safe) }],
    isError: !ok,
  };
}

function buildRunCli(args) {
  const cli = {
    output: "json",
    showThinking: false,
  };
  const mode = readOptionalString(args, "mode");
  if (mode !== undefined) {
    if (!VALID_MODES.includes(mode)) {
      throw createRpcError(
        JSONRPC_INVALID_PARAMS,
        `Argument "mode" must be one of: ${VALID_MODES.join(", ")}.`
      );
    }
    cli.mode = mode;
  }
  const reasoning = readOptionalString(args, "reasoning");
  if (reasoning !== undefined) {
    if (!VALID_REASONING_LEVELS.includes(reasoning)) {
      throw createRpcError(
        JSONRPC_INVALID_PARAMS,
        `Argument "reasoning" must be one of: ${VALID_REASONING_LEVELS.join(", ")}.`
      );
    }
    cli.reasoning = reasoning;
  }
  assignIfDefined(cli, "model", readOptionalString(args, "model"));
  assignIfDefined(cli, "profile", readOptionalString(args, "profile"));
  assignIfDefined(cli, "slot", readOptionalString(args, "slot"));
  assignIfDefined(cli, "maxToolCalls", readOptionalPositiveNumber(args, "maxToolCalls"));
  assignIfDefined(cli, "maxTokens", readOptionalPositiveNumber(args, "maxTokens"));
  assignIfDefined(cli, "allowTools", readOptionalStringArray(args, "allowTools"));
  assignIfDefined(cli, "denyTools", readOptionalStringArray(args, "denyTools"));
  assignIfDefined(cli, "allowPaths", readOptionalStringArray(args, "allowPaths"));
  assignIfDefined(cli, "denyPaths", readOptionalStringArray(args, "denyPaths"));
  assignIfDefined(cli, "expectJson", readOptionalBoolean(args, "expectJson"));
  assignIfDefined(cli, "timeout", readOptionalPositiveNumber(args, "timeout"));
  return cli;
}

function buildResumeCli(args) {
  const cli = {
    output: "json",
    showThinking: false,
  };
  assignIfDefined(cli, "slot", readOptionalString(args, "slot"));
  assignIfDefined(cli, "maxToolCalls", readOptionalPositiveNumber(args, "maxToolCalls"));
  assignIfDefined(cli, "maxTokens", readOptionalPositiveNumber(args, "maxTokens"));
  assignIfDefined(cli, "timeout", readOptionalPositiveNumber(args, "timeout"));
  return cli;
}

async function callRunPrompt({ prompt, cwd, resume, cli, env, resolvedDeps }) {
  const outcome = await resolvedDeps.runPrompt({
    prompt,
    cwd: cwd ?? process.cwd(),
    resume: resume ?? null,
    cli,
    env,
    stream: createSilentSink(),
  });
  const payload = outcome && typeof outcome === "object" && outcome.result ? outcome.result : outcome;
  const ok = Boolean(payload?.ok ?? outcome?.exitCode === 0);
  return formatToolResult(payload, ok, resolvedDeps.redactSecrets);
}

async function dispatchToolCall(name, rawArgs, env, resolvedDeps) {
  const args = rawArgs === undefined ? {} : rawArgs;
  if (!isPlainObject(args)) {
    throw createRpcError(JSONRPC_INVALID_PARAMS, "Tool arguments must be an object.");
  }

  if (name === "zcode_run") {
    const prompt = requireNonEmptyString(args, "prompt");
    const cwd = readOptionalString(args, "cwd");
    const cli = buildRunCli(args);
    return callRunPrompt({ prompt, cwd, resume: null, cli, env, resolvedDeps });
  }

  if (name === "zcode_resume") {
    const sessionId = requireNonEmptyString(args, "sessionId");
    const prompt = requireNonEmptyString(args, "prompt");
    const cwd = readOptionalString(args, "cwd");
    const cli = buildResumeCli(args);
    return callRunPrompt({ prompt, cwd, resume: sessionId, cli, env, resolvedDeps });
  }

  if (name === "zcode_inspect") {
    const sessionId = requireNonEmptyString(args, "sessionId");
    const thinkingOnly = readOptionalBoolean(args, "thinkingOnly") ?? false;
    const toolsOnly = readOptionalBoolean(args, "toolsOnly") ?? false;
    const ctx = resolvedDeps.resolveRuntimeContext({ cli: {}, env });
    const tracesDir = ctx.cfg.ligongPaths.tracesDir;
    const file = resolvedDeps.resolveTraceFile(tracesDir, sessionId);
    if (!file) {
      return formatToolResult(
        {
          ok: false,
          error: {
            code: "TRACE_NOT_FOUND",
            message: `Trace not found for session: ${sessionId}`,
          },
        },
        false,
        resolvedDeps.redactSecrets
      );
    }
    const summary = resolvedDeps.summarizeTraceFromFile(file, env);
    if (thinkingOnly) {
      return formatToolResult(
        { ok: true, sessionId: summary.sessionId, reasoning: summary.reasoning },
        true,
        resolvedDeps.redactSecrets
      );
    }
    if (toolsOnly) {
      return formatToolResult(
        { ok: true, sessionId: summary.sessionId, toolCalls: summary.toolCalls },
        true,
        resolvedDeps.redactSecrets
      );
    }
    return formatToolResult({ ok: true, ...summary }, true, resolvedDeps.redactSecrets);
  }

  if (name === "zcode_trace_list") {
    const limit = readOptionalPositiveNumber(args, "limit");
    const ctx = resolvedDeps.resolveRuntimeContext({ cli: {}, env });
    const tracesDir = ctx.cfg.ligongPaths.tracesDir;
    const items = resolvedDeps.listTraces(tracesDir, env);
    const traces = limit !== undefined ? items.slice(0, Math.floor(limit)) : items;
    return formatToolResult({ ok: true, traces, total: items.length }, true, resolvedDeps.redactSecrets);
  }

  throw createRpcError(JSONRPC_INVALID_PARAMS, `Unknown tool: ${name}`);
}

function writeMessage(output, msg) {
  if (!output || output.destroyed || !output.writable) return;
  try {
    output.write(JSON.stringify(msg) + "\n");
  } catch {
    return;
  }
}

export function startMcpServer({
  input = process.stdin,
  output = process.stdout,
  env = process.env,
  deps = {},
} = {}) {
  const resolvedDeps = {
    runPrompt,
    resolveRuntimeContext,
    listTraces,
    resolveTraceFile,
    summarizeTraceFromFile,
    redactSecrets,
    ...deps,
  };

  const sendResult = (id, result) => {
    writeMessage(output, { jsonrpc: "2.0", id, result });
  };

  const sendError = (id, code, message) => {
    const safeMessage = resolvedDeps.redactSecrets(String(message || "Unknown error"));
    writeMessage(output, { jsonrpc: "2.0", id, error: { code, message: safeMessage } });
  };

  const handleRequest = async (msg) => {
    const { method, params } = msg;

    if (method === "initialize") {
      return {
        protocolVersion: PROTOCOL_VERSION,
        capabilities: { tools: {} },
        serverInfo: {
          name: APP_NAME,
          version: APP_VERSION,
        },
        instructions: MCP_INSTRUCTIONS,
      };
    }

    if (method === "ping") {
      return {};
    }

    if (method === "tools/list") {
      return { tools: TOOLS };
    }

    if (method === "tools/call") {
      if (!isPlainObject(params) || typeof params.name !== "string" || !params.name.trim()) {
        throw createRpcError(JSONRPC_INVALID_PARAMS, 'Parameter "name" must be a non-empty string.');
      }
      return dispatchToolCall(params.name, params.arguments, env, resolvedDeps);
    }

    throw createRpcError(JSONRPC_METHOD_NOT_FOUND, `Method not found: ${method}`);
  };

  const processLine = async (line) => {
    if (!line.trim()) return;

    let msg;
    try {
      msg = JSON.parse(line);
    } catch {
      sendError(null, JSONRPC_PARSE_ERROR, "Parse error");
      return;
    }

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
      if (msg.method === "tools/call") {
        sendResult(
          msg.id,
          formatToolResult(
            {
              ok: false,
              error: {
                code: err?.code || "TOOL_ERROR",
                message: err?.message || "Tool execution failed",
              },
            },
            false,
            resolvedDeps.redactSecrets
          )
        );
        return;
      }
      sendError(msg.id, JSONRPC_INTERNAL_ERROR, err?.message || "Internal error");
    }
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
      queue = queue.then(() => processLine(line)).catch(() => {});
    });
    rl.once("close", () => {
      input.removeListener("error", onInputError);
      rl.removeListener("error", onInputError);
      finish();
    });
  });
}
