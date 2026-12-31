import fs from "node:fs";
import readline from "node:readline";

const modeArg = process.argv.slice(2);
if (modeArg[0] !== "app-server" || !modeArg.includes("--stdio")) {
  process.stderr.write("Usage: mock-app-server.mjs app-server --stdio\n");
  process.exit(2);
}

const eventLogPath = process.env.MOCK_EVENT_LOG || "";
function logEvent(entry) {
  if (!eventLogPath) return;
  fs.appendFileSync(eventLogPath, JSON.stringify({ ts: Date.now(), ...entry }) + "\n", "utf8");
}

function send(msg) {
  process.stdout.write(JSON.stringify(msg) + "\n");
}

let serverReqId = 1;
const pendingServerReqs = new Map();
function requestClient(method, params) {
  const id = `srv-${serverReqId++}`;
  return new Promise((resolve) => {
    pendingServerReqs.set(id, resolve);
    send({ id, method, params });
  });
}

const sessions = new Map();
let sessionCounter = 1;

function detectScenario(content) {
  const envScenario = process.env.MOCK_SCENARIO?.trim();
  if (envScenario) return { name: envScenario };
  const text = String(content || "");
  if (text.includes("[timeout]")) return { name: "timeout" };
  if (text.includes("[fail-reasoning]")) return { name: "fail-reasoning" };
  if (text.includes("[fail-1113]")) return { name: "fail-1113" };
  if (text.includes("[fail-generic]")) return { name: "fail-generic" };
  if (text.includes("[user-input]")) return { name: "user-input" };
  const permMatch = text.match(/\[permission:([^:\]]+)(?::([^\]]*))?\]/);
  if (permMatch) {
    return { name: "permission", toolName: permMatch[1], command: permMatch[2] || "" };
  }
  return { name: "normal" };
}

function getEnvSnapshot() {
  return {
    builtin: process.env.ZCODE_BUILTIN_PROVIDER_CONFIG_FILE || null,
    bundled: process.env.ZCODE_BUILTIN_PROVIDER_BUNDLED_CONFIG_FILE || null,
    personal: process.env.ZCODE_PERSONAL_PROVIDER_CONFIG_FILE || null,
    credentials: process.env.ZCODE_CREDENTIALS_FILE || null,
    dataBaseDir: process.env.ZCODE_DATA_BASE_DIR || null,
    sessionDbPath: process.env.ZCODE_SESSION_DB_PATH || null,
    baseUrl: process.env.ZCODE_BASE_URL || null,
  };
}

async function runTurn(session, params) {
  const replyLang = await requestClient("session/readReplyLanguage", {
    sessionId: session.sessionId,
  });
  logEvent({ type: "reply_language", sessionId: session.sessionId, replyLang });

  const scenario = detectScenario(params.content);
  logEvent({
    type: "turn_start",
    sessionId: session.sessionId,
    scenario: scenario.name,
    modelSelection: params.modelSelection || null,
    toolDenylist: params.toolDenylist || null,
    env: getEnvSnapshot(),
  });

  if (scenario.name === "timeout") {
    send({
      method: "session/event",
      params: {
        sessionId: session.sessionId,
        type: "model.streaming",
        payload: { kind: "reasoning", delta: "Hanging..." },
      },
    });
    return;
  }

  if (scenario.name === "fail-reasoning") {
    send({
      method: "session/event",
      params: {
        sessionId: session.sessionId,
        type: "turn.failed",
        payload: {
          error: {
            code: "INVALID_REQUEST",
            message: "Reasoning level is required for this model",
          },
        },
      },
    });
    return;
  }

  if (scenario.name === "fail-1113") {
    send({
      method: "session/event",
      params: {
        sessionId: session.sessionId,
        type: "turn.failed",
        payload: {
          error: {
            code: "1113",
            message: "1113 余额不足",
          },
        },
      },
    });
    return;
  }

  if (scenario.name === "fail-generic") {
    send({
      method: "session/event",
      params: {
        sessionId: session.sessionId,
        type: "turn.failed",
        payload: {
          error: {
            code: "MOCK_FAIL",
            message: "Simulated failure",
          },
        },
      },
    });
    return;
  }

  if (scenario.name === "permission") {
    const toolName = scenario.toolName || process.env.MOCK_PERMISSION_TOOL || "Bash";
    const command = scenario.command || process.env.MOCK_PERMISSION_CMD || "echo hello";
    const decision = await requestClient("interaction/requestPermission", {
      sessionId: session.sessionId,
      toolName,
      input: command ? { command } : { path: "demo.txt" },
    });
    logEvent({
      type: "permission_result",
      sessionId: session.sessionId,
      toolName,
      decision,
    });

    if (decision?.decision === "allow" && decision?.approved === true) {
      send({
        method: "session/event",
        params: {
          sessionId: session.sessionId,
          type: "tool_start",
          payload: { toolCallId: "perm_1", toolName, input: command ? { command } : { path: "demo.txt" } },
        },
      });
      send({
        method: "session/event",
        params: {
          sessionId: session.sessionId,
          type: "tool_end",
          payload: { toolCallId: "perm_1", toolName, output: { ok: true } },
        },
      });
    }

    const summary = `permission_decision=${decision?.decision} approved=${decision?.approved} tool=${toolName} reason=${decision?.reason || ""}`;
    send({
      method: "session/event",
      params: {
        sessionId: session.sessionId,
        type: "model.streaming",
        payload: { kind: "text", delta: summary },
      },
    });
    send({
      method: "session/event",
      params: {
        sessionId: session.sessionId,
        type: "turn.completed",
        payload: { resultType: "success", usage: { inputTokens: 12, outputTokens: 8 }, duration: 25 },
      },
    });
    return;
  }

  if (scenario.name === "user-input") {
    const result = await requestClient("interaction/requestUserInput", {
      sessionId: session.sessionId,
      question: "Continue?",
    });
    logEvent({ type: "user_input_result", sessionId: session.sessionId, result });
    send({
      method: "session/event",
      params: {
        sessionId: session.sessionId,
        type: "model.streaming",
        payload: {
          kind: "text",
          delta: `user_input_action=${result?.action || ""} has_cancelled=${Object.hasOwn(result || {}, "cancelled")} reason=${result?.reason || ""}`,
        },
      },
    });
    send({
      method: "session/event",
      params: {
        sessionId: session.sessionId,
        type: "turn.completed",
        payload: { resultType: "success", usage: { inputTokens: 5, outputTokens: 5 }, duration: 15 },
      },
    });
    return;
  }

  send({
    method: "session/event",
    params: {
      sessionId: session.sessionId,
      type: "model.streaming",
      payload: { kind: "reasoning", delta: "Thinking step 1. " },
    },
  });
  send({
    method: "session/event",
    params: {
      sessionId: session.sessionId,
      type: "model.streaming",
      payload: { reasoningDelta: "Thinking step 2." },
    },
  });
  send({
    method: "session/event",
    params: {
      sessionId: session.sessionId,
      type: "tool_start",
      payload: { toolCallId: "call_1", toolName: "Read", input: { path: "README.md" } },
    },
  });
  send({
    method: "session/event",
    params: {
      sessionId: session.sessionId,
      type: "tool_end",
      payload: { toolCallId: "call_1", toolName: "Read", output: { lines: 10 } },
    },
  });
  const envSnap = getEnvSnapshot();
  const payloadText = JSON.stringify({
    sessionId: session.sessionId,
    resumed: session.resumed,
    mode: session.mode,
    model: params.modelSelection || session.model || null,
    nativeSearch: session.runtimePreferences?.nativeSearchEnhancementsEnabled ?? null,
    env: envSnap,
  });
  send({
    method: "session/event",
    params: {
      sessionId: session.sessionId,
      type: "model.streaming",
      payload: { kind: "text", delta: "Mock reply: " },
    },
  });
  send({
    method: "session/event",
    params: {
      sessionId: session.sessionId,
      type: "model.streaming",
      payload: { textDelta: payloadText },
    },
  });
  send({
    method: "session/event",
    params: {
      sessionId: session.sessionId,
      type: "session.updated",
      payload: {
        usage: { inputTokens: 20, outputTokens: 15 },
        stopReason: "stop",
      },
    },
  });
  send({
    method: "session/event",
    params: {
      sessionId: session.sessionId,
      type: "turn.completed",
      payload: {
        resultType: "success",
        usage: { inputTokens: 20, outputTokens: 15 },
        duration: 42,
      },
    },
  });
}

const rl = readline.createInterface({ input: process.stdin });

rl.on("line", async (line) => {
  if (!line.trim()) return;
  let msg;
  try {
    msg = JSON.parse(line);
  } catch {
    return;
  }

  if (msg.id !== undefined && msg.method === undefined) {
    const resolver = pendingServerReqs.get(String(msg.id));
    if (resolver) {
      pendingServerReqs.delete(String(msg.id));
      resolver(msg.result);
    }
    return;
  }

  const { id, method, params = {} } = msg;

  if (method === "session/create") {
    const sessionId = process.env.MOCK_SESSION_ID || `mock-session-${process.pid}-${sessionCounter++}`;
    const runtimePreferences = await requestClient("session/requestRuntimePreferences", {
      sessionId,
    });
    const session = {
      sessionId,
      mode: params.mode || "plan",
      model: params.model || null,
      resumed: false,
      runtimePreferences,
      toolAllowlist: params.toolAllowlist || null,
      toolDenylist: params.toolDenylist || null,
    };
    sessions.set(sessionId, session);
    logEvent({ type: "session_create", sessionId, params, runtimePreferences });
    send({
      id,
      result: {
        value: {
          sessionId,
          mode: session.mode,
          model: session.model,
        },
      },
    });
    return;
  }

  if (method === "session/resume") {
    const sessionId = params.sessionId;
    const session = {
      sessionId,
      mode: "plan",
      model: null,
      resumed: true,
      runtimePreferences: null,
    };
    sessions.set(sessionId, session);
    logEvent({ type: "session_resume", sessionId, params });
    send({ id, result: { value: { sessionId, resumed: true } } });
    return;
  }

  if (method === "session/subscribe") {
    logEvent({ type: "session_subscribe", params });
    send({ id, result: { ok: true } });
    return;
  }

  if (method === "session/send") {
    const session = sessions.get(params.sessionId) || {
      sessionId: params.sessionId,
      mode: "plan",
      model: params.modelSelection || null,
      resumed: false,
      runtimePreferences: null,
    };
    send({ id, result: { accepted: true } });
    setTimeout(() => {
      runTurn(session, params).catch((err) => {
        logEvent({ type: "mock_error", message: err.message });
      });
    }, 10);
    return;
  }

  if (method === "session/stop") {
    logEvent({ type: "session_stop", params });
    send({ id, result: { stopped: true } });
    return;
  }

  if (method === "session/close") {
    logEvent({ type: "session_close", params });
    send({ id, result: { closed: true } });
    return;
  }

  if (method === "slow-rpc") {
    return;
  }

  send({ id, result: { ok: true } });
});

if (process.env.MOCK_EXIT_IMMEDIATELY !== undefined) {
  process.stderr.write("Mock forced exit\n");
  process.exit(Number(process.env.MOCK_EXIT_IMMEDIATELY) || 1);
}

if (process.env.MOCK_NO_STORAGE_READY !== "1") {
  send({ method: "startup/storageState", params: { phase: "ready" } });
}
