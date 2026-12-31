import fs from "node:fs";
import path from "node:path";
import { VALID_MODES } from "./constants.mjs";

const PROJECT_CONFIG_CANDIDATES = [
  ["zcode.json"],
  [".zcode", "config.json"],
  [".zcode", "mcp.json"],
  [".mcp.json"],
];

const SHELL_TOOL_RE = /^(?:bash|shell|exec|terminal|powershell|pwsh|cmd|run_command|command|subprocess)$/i;
const READ_ONLY_TOOL_RE = /^(?:Read|Glob|Grep|TodoRead|WebSearch|WebFetch|Skill|ToolSearch)$/i;
const EDIT_TOOL_RE = /^(?:Read|Edit|Write|Glob|Grep|TodoRead|TodoWrite|Skill|ToolSearch)$/i;

function findCaseInsensitiveEntry(dir, targetName) {
  let entries;
  try {
    entries = fs.readdirSync(dir);
  } catch (err) {
    if (err?.code === "ENOENT" || err?.code === "ENOTDIR") return null;
    const wrapped = new Error(`Cannot inspect directory "${dir}" for project ZCode config: ${err.message}`);
    wrapped.code = "PROJECT_CONFIG_UNREADABLE";
    throw wrapped;
  }
  const lower = targetName.toLowerCase();
  return entries.find((name) => name.toLowerCase() === lower) || null;
}

function scanUpwardForConfigs(startDir, hits) {
  let dir = startDir;
  while (true) {
    for (const segments of PROJECT_CONFIG_CANDIDATES) {
      let current = dir;
      let matched = true;
      for (const seg of segments) {
        const entry = findCaseInsensitiveEntry(current, seg);
        if (!entry) {
          matched = false;
          break;
        }
        current = path.join(current, entry);
      }
      if (matched) {
        const key = process.platform === "win32" ? current.toLowerCase() : current;
        if (!hits.some((h) => (process.platform === "win32" ? h.toLowerCase() === key : h === key))) {
          hits.push(current);
        }
      }
    }
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
}

export function findProjectZCodeConfigs(startDir) {
  const hits = [];
  const logical = path.resolve(startDir);
  scanUpwardForConfigs(logical, hits);
  try {
    const real = fs.realpathSync(logical);
    const samePath = process.platform === "win32" ? real.toLowerCase() === logical.toLowerCase() : real === logical;
    if (!samePath) scanUpwardForConfigs(real, hits);
  } catch (err) {
    if (err?.code !== "ENOENT") {
      const wrapped = new Error(`Cannot resolve realpath for "${logical}": ${err.message}`);
      wrapped.code = "PROJECT_CONFIG_UNREADABLE";
      throw wrapped;
    }
  }
  return hits;
}

export function assertProjectConfigPolicy({ cwd, trustProjectConfig = false }) {
  if (trustProjectConfig === true) return { checked: false, found: [] };
  const found = findProjectZCodeConfigs(cwd);
  if (found.length > 0) {
    const err = new Error(
      `Refusing to run: detected project-level ZCode config (${found.join(", ")}). ` +
        `Project configs can spawn MCP servers automatically. Re-run with --trust-project-config if you trust this repository.`
    );
    err.code = "PROJECT_CONFIG_REFUSED";
    err.details = { files: found };
    throw err;
  }
  return { checked: true, found: [] };
}

export function normalizeMode(mode) {
  const value = String(mode || "plan").trim().toLowerCase();
  if (!VALID_MODES.includes(value)) {
    throw new Error(
      `Invalid mode "${mode}". Allowed modes: ${VALID_MODES.join(", ")}`
    );
  }
  return value;
}

export function validateCommandPatterns(patterns = []) {
  for (const pat of patterns) {
    if (pat instanceof RegExp) continue;
    if (typeof pat !== "string" || !pat.trim()) {
      throw new Error(`Invalid denyCommandPatterns entry: ${String(pat)}`);
    }
    new RegExp(pat, "i");
  }
}

function extractCommandText(input) {
  if (typeof input === "string") return input;
  if (!input || typeof input !== "object") return "";
  const raw = input.command ?? input.cmd ?? "";
  const joined = Array.isArray(raw) ? raw.map(String).join(" ") : String(raw);
  const full = JSON.stringify(input);
  return joined.trim() ? `${joined}\n${full}` : full;
}

function extractToolName(request) {
  if (!request || typeof request !== "object") return "";
  const candidate =
    request.toolName ??
    request.tool_name ??
    request.tool ??
    request.name ??
    request.action ??
    request.metadata?.toolName ??
    "";
  return typeof candidate === "string" ? candidate.trim() : "";
}

export function evaluatePermissionRequest({
  mode,
  allowTools = [],
  denyTools = [],
  denyCommandPatterns = [],
  request = {},
}) {
  const toolName = extractToolName(request);
  if (!toolName) {
    return { allow: false, reason: "Missing tool name in permission request (fail closed)." };
  }

  const lowerName = toolName.toLowerCase();
  if (denyTools.some((t) => String(t).toLowerCase() === lowerName)) {
    return { allow: false, reason: `Tool "${toolName}" is blocked by denyTools policy.` };
  }

  if (denyCommandPatterns.length > 0 && SHELL_TOOL_RE.test(toolName)) {
    const cmdText = extractCommandText(request.input || {});
    for (const pat of denyCommandPatterns) {
      let re;
      try {
        re = pat instanceof RegExp ? pat : new RegExp(pat, "i");
      } catch {
        return { allow: false, reason: `Invalid denyCommandPatterns entry "${pat}" (fail closed).` };
      }
      if (re.test(cmdText)) {
        return { allow: false, reason: `Command matched denyCommandPatterns: ${pat}` };
      }
    }
  }

  if (allowTools.length > 0) {
    const ok = allowTools.some((t) => String(t).toLowerCase() === lowerName);
    if (!ok) {
      return { allow: false, reason: `Tool "${toolName}" is not in allowTools policy.` };
    }
  }

  if (mode === "plan") {
    if (READ_ONLY_TOOL_RE.test(toolName)) {
      return { allow: true, reason: "Read-only tool allowed in plan mode." };
    }
    return { allow: false, reason: `Tool "${toolName}" denied in plan (read-only) mode.` };
  }
  if (mode === "edit") {
    if (EDIT_TOOL_RE.test(toolName)) {
      return { allow: true, reason: "File/read tool allowed in edit mode." };
    }
    return { allow: false, reason: `Tool "${toolName}" denied in edit mode.` };
  }
  if (mode === "guarded") {
    return { allow: false, reason: `Interactive approval required for "${toolName}" in guarded mode (fail closed).` };
  }
  return { allow: true, reason: `Allowed in ${mode} mode.` };
}
