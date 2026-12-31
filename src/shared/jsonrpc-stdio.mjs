import readline from "node:readline";
import { isPlainObject } from "./values.mjs";

export const JSONRPC_PARSE_ERROR = -32700;
export const JSONRPC_INVALID_REQUEST = -32600;
export const JSONRPC_METHOD_NOT_FOUND = -32601;
export const JSONRPC_INVALID_PARAMS = -32602;
export const JSONRPC_INTERNAL_ERROR = -32603;

export function createRpcError(code, message) {
  const err = new Error(message);
  err.rpcCode = code;
  return err;
}

export function writeJsonRpcMessage(output, msg) {
  if (!output || output.destroyed || !output.writable) return;
  try {
    output.write(JSON.stringify(msg) + "\n");
  } catch {
    return;
  }
}

export function requireNonEmptyString(obj, key, label = "Parameter") {
  const value = obj[key];
  if (typeof value !== "string" || !value.trim()) {
    throw createRpcError(JSONRPC_INVALID_PARAMS, `${label} "${key}" must be a non-empty string.`);
  }
  return value;
}

export function createStdioJsonRpcServer({
  input = process.stdin,
  output = process.stdout,
  redact = (value) => value,
  onRequest,
  onPreparse = null,
  onError = null,
} = {}) {
  const sendResult = (id, result) => {
    writeJsonRpcMessage(output, { jsonrpc: "2.0", id, result });
  };

  const sendNotification = (method, params) => {
    writeJsonRpcMessage(output, { jsonrpc: "2.0", method, params });
  };

  const sendError = (id, code, message) => {
    const safeMessage = redact(String(message || "Unknown error"));
    writeJsonRpcMessage(output, { jsonrpc: "2.0", id, error: { code, message: safeMessage } });
  };

  const helpers = { sendResult, sendNotification, sendError };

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
      const result = await onRequest(msg, helpers);
      sendResult(msg.id, result);
    } catch (err) {
      if (err && typeof err.rpcCode === "number") {
        sendError(msg.id, err.rpcCode, err.message);
        return;
      }
      if (typeof onError === "function") {
        const handled = onError(err, msg, helpers);
        if (handled) return;
      }
      sendError(msg.id, JSONRPC_INTERNAL_ERROR, err?.message || "Internal error");
    }
  };

  const rl = readline.createInterface({ input, crlfDelay: Infinity });
  let queue = Promise.resolve();
  let settled = false;

  const enqueueLine = (line) => {
    if (!line.trim()) return;
    let parsed;
    try {
      parsed = JSON.parse(line);
    } catch {
      queue = queue.then(() => sendError(null, JSONRPC_PARSE_ERROR, "Parse error")).catch(() => {});
      return;
    }
    if (typeof onPreparse === "function" && onPreparse(parsed, helpers)) {
      return;
    }
    queue = queue.then(() => processParsed(parsed)).catch(() => {});
  };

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
    rl.on("line", enqueueLine);
    rl.once("close", () => {
      input.removeListener("error", onInputError);
      rl.removeListener("error", onInputError);
      finish();
    });
  });
}
