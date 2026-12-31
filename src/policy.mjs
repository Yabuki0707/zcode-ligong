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
const FILE_TOOL_RE = /^(?:Read|Edit|Write|Glob|Grep|MultiEdit|NotebookEdit)$/i;
const READ_ONLY_TOOL_RE = /^(?:Read|Glob|Grep|TodoRead|WebSearch|WebFetch|Skill|ToolSearch)$/i;
const EDIT_TOOL_RE = /^(?:Read|Edit|Write|Glob|Grep|TodoRead|TodoWrite|Skill|ToolSearch)$/i;

function normalizePathText(p) {
  let s = String(p || "").replace(/\\/g, "/");
  s = s.replace(/\/{2,}/g, "/");
  if (s.length > 1 && !/^[A-Za-z]:\/$/.test(s)) {
    s = s.replace(/\/+$/, "");
  }
  return process.platform === "win32" ? s.toLowerCase() : s;
}

function isAbsolutePathLike(p) {
  return path.isAbsolute(p) || /^[A-Za-z]:[\\/]/.test(p) || p.startsWith("/");
}

function hasParentEscape(rawPath, resolvedPath, baseCwd) {
  const parts = String(rawPath || "").replace(/\\/g, "/").split("/");
  if (!parts.includes("..")) return false;
  const rel = path.relative(baseCwd, resolvedPath);
  return rel === ".." || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel);
}

function extractPatternDir(pattern) {
  if (typeof pattern !== "string") return "";
  const trimmed = pattern.trim();
  if (!trimmed) return "";
  const normalized = trimmed.replace(/\\/g, "/");
  const globIdx = normalized.search(/[*?[{]/);
  if (globIdx === -1) return "";
  const prefix = normalized.slice(0, globIdx);
  const lastSlash = prefix.lastIndexOf("/");
  if (lastSlash === -1) return "";
  return lastSlash === 0 ? "/" : prefix.slice(0, lastSlash);
}

function extractRequestPaths(toolName, input) {
  if (!FILE_TOOL_RE.test(toolName)) return [];
  if (!input || typeof input !== "object") return [];
  const out = [];
  const pushStr = (val) => {
    if (typeof val === "string" && val.trim()) out.push(val.trim());
  };
  pushStr(input.file_path);
  pushStr(input.filePath);
  pushStr(input.path);
  pushStr(input.target);
  pushStr(input.notebook_path);
  if (Array.isArray(input.files)) {
    for (const f of input.files) {
      if (typeof f === "string") pushStr(f);
      else if (f && typeof f === "object") {
        pushStr(f.file_path ?? f.filePath ?? f.path ?? f.target);
      }
    }
  }
  if (typeof input.pattern === "string" && /^(?:Glob|Grep)$/i.test(toolName)) {
    const dir = extractPatternDir(input.pattern);
    if (dir) pushStr(dir);
  }
  return [...new Set(out)];
}

function compileGlob(normPat) {
  let re = "^";
  let i = 0;
  while (i < normPat.length) {
    const c = normPat[i];
    if (c === "*") {
      if (normPat[i + 1] === "*") {
        if (normPat[i + 2] === "/") {
          re += "(?:.*/)?";
          i += 3;
          continue;
        }
        re += ".*";
        i += 2;
        continue;
      }
      re += "[^/]*";
      i += 1;
      continue;
    }
    if (c === "?") {
      re += "[^/]";
      i += 1;
      continue;
    }
    re += c.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    i += 1;
  }
  re += "$";
  return new RegExp(re, process.platform === "win32" ? "i" : "");
}

function matchSinglePattern(normTarget, normPat) {
  if (!normPat) return false;
  if (!/[*?]/.test(normPat)) {
    return normTarget === normPat || normTarget.startsWith(normPat + "/");
  }
  if (normPat.endsWith("/**")) {
    const prefix = normPat.slice(0, -3);
    if (prefix && normTarget === prefix) return true;
  }
  const re = compileGlob(normPat);
  if (re.test(normTarget)) return true;
  if (normPat.endsWith("/**")) {
    const prefix = normPat.slice(0, -3);
    if (prefix && compileGlob(prefix).test(normTarget)) return true;
  }
  return false;
}

function matchesPathPattern(rawTarget, resolvedTarget, pattern, baseCwd) {
  const trimmed = String(pattern || "").trim();
  if (!trimmed) return false;
  const normAbsTarget = normalizePathText(resolvedTarget);
  const relTarget = path.relative(baseCwd, resolvedTarget);
  const insideCwd = relTarget !== ".." && !relTarget.startsWith(`..${path.sep}`) && !path.isAbsolute(relTarget);
  const normRelTarget = insideCwd ? normalizePathText(relTarget || ".") : null;
  const rawPatSlash = trimmed.replace(/\\/g, "/");

  if (isAbsolutePathLike(trimmed)) {
    const normAbsPat = normalizePathText(path.resolve(trimmed));
    return matchSinglePattern(normAbsTarget, normAbsPat);
  }

  let cleanPat = rawPatSlash.replace(/^\.\//, "");
  cleanPat = normalizePathText(cleanPat);

  if (normRelTarget !== null && matchSinglePattern(normRelTarget, cleanPat)) {
    return true;
  }

  if (cleanPat.startsWith("**/")) {
    const absTailMatch = compileGlob(cleanPat).test(normAbsTarget);
    if (absTailMatch) return true;
  }

  if (!/[*?]/.test(cleanPat)) {
    const resolvedPat = normalizePathText(path.resolve(baseCwd, trimmed));
    if (matchSinglePattern(normAbsTarget, resolvedPat)) return true;
  } else if (cleanPat.includes("..")) {
    const globIdx = cleanPat.search(/[*?]/);
    const prefix = globIdx === -1 ? cleanPat : cleanPat.slice(0, cleanPat.lastIndexOf("/", globIdx) + 1);
    const rest = globIdx === -1 ? "" : cleanPat.slice(prefix.length);
    const absPrefix = normalizePathText(path.resolve(baseCwd, prefix || "."));
    const absPat = rest ? `${absPrefix}/${rest}` : absPrefix;
    if (matchSinglePattern(normAbsTarget, absPat)) return true;
  }

  if (rawTarget && !isAbsolutePathLike(rawTarget) && normRelTarget === null) {
    const normRaw = normalizePathText(rawTarget.replace(/^\.\//, ""));
    if (matchSinglePattern(normRaw, cleanPat)) return true;
  }

  return false;
}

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
  allowPaths = [],
  denyPaths = [],
  denyCommandPatterns = [],
  cwd = process.cwd(),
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

  if ((denyPaths.length > 0 || allowPaths.length > 0) && FILE_TOOL_RE.test(toolName)) {
    const baseCwd = path.resolve(cwd || process.cwd());
    const extracted = extractRequestPaths(toolName, request.input || {});
    const targets = extracted.length > 0 ? extracted : /^(?:Glob|Grep)$/i.test(toolName) ? [baseCwd] : [];

    for (const rawPath of targets) {
      const resolved = isAbsolutePathLike(rawPath) ? path.resolve(rawPath) : path.resolve(baseCwd, rawPath);
      for (const pat of denyPaths) {
        if (matchesPathPattern(rawPath, resolved, pat, baseCwd)) {
          return { allow: false, reason: `Path "${rawPath}" is blocked by denyPaths policy (${pat}).` };
        }
      }
    }

    if (allowPaths.length > 0) {
      if (targets.length === 0) {
        return { allow: false, reason: `Missing file path in "${toolName}" request with allowPaths policy (fail closed).` };
      }
      for (const rawPath of targets) {
        const resolved = isAbsolutePathLike(rawPath) ? path.resolve(rawPath) : path.resolve(baseCwd, rawPath);
        if (hasParentEscape(rawPath, resolved, baseCwd)) {
          return { allow: false, reason: `Path "${rawPath}" escapes workspace cwd "${baseCwd}" (fail closed).` };
        }
        const allowed = allowPaths.some((pat) => matchesPathPattern(rawPath, resolved, pat, baseCwd));
        if (!allowed) {
          return { allow: false, reason: `Path "${rawPath}" is not in allowPaths policy.` };
        }
      }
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
