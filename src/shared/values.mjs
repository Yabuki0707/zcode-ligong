import fs from "node:fs";

export const SUCCEEDED_STATUSES = new Set(["success", "completed", "end_turn", "stop", "ok"]);
export const VALID_GROUP_BY = new Set(["model", "profile", "mode"]);

export function isPlainObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

export function isExistingFile(filePath) {
  if (!filePath || typeof filePath !== "string") return false;
  try {
    return fs.statSync(filePath).isFile();
  } catch {
    return false;
  }
}

export function createCodedError(code, message, details) {
  const err = new Error(message);
  err.code = code;
  if (details !== undefined) err.details = details;
  return err;
}

export function classifyExecutionStatus(status) {
  const lower = String(status ?? "").toLowerCase();
  if (SUCCEEDED_STATUSES.has(lower)) return 1;
  if (
    lower === "error" ||
    lower === "denied" ||
    lower.startsWith("max_") ||
    lower.includes("fail") ||
    lower.includes("cancel")
  ) {
    return 2;
  }
  return 0;
}
