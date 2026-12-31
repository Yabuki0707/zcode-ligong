import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { getDefaultMainZCodeDataDir, VALID_REASONING_LEVELS } from "./constants.mjs";

function firstExisting(candidates) {
  for (const p of candidates) {
    if (p && fs.existsSync(p)) return p;
  }
  return null;
}

export function getZCodeAppRoots(env = process.env) {
  const platform = process.platform;
  const home = os.homedir();
  const roots = [];

  if (env.ZCODE_APP_DIR?.trim()) {
    roots.push(env.ZCODE_APP_DIR.trim());
  }

  if (platform === "win32") {
    const localAppData = env.LOCALAPPDATA || path.join(home, "AppData", "Local");
    const programFiles = env.ProgramFiles || "C:\\Program Files";
    const programFilesX86 = env["ProgramFiles(x86)"];
    roots.push(
      path.join(localAppData, "Programs", "ZCode"),
      path.join(programFiles, "ZCode")
    );
    if (programFilesX86) roots.push(path.join(programFilesX86, "ZCode"));
  } else if (platform === "darwin") {
    roots.push(
      "/Applications/ZCode.app/Contents",
      path.join(home, "Applications", "ZCode.app", "Contents")
    );
  } else {
    roots.push(
      "/opt/ZCode/app",
      "/opt/ZCode",
      "/usr/lib/zcode",
      "/usr/share/zcode",
      path.join(home, ".local", "share", "ZCode")
    );
  }

  return roots;
}

function getResourcesDirs(env = process.env) {
  const dirs = [];
  for (const root of getZCodeAppRoots(env)) {
    if (process.platform === "darwin") {
      dirs.push(path.join(root, "Resources"), path.join(root, "resources"), root);
    } else {
      dirs.push(path.join(root, "resources"), path.join(root, "Resources"), root);
    }
  }
  return dirs;
}

export function resolveEnginePath({ engine, env = process.env } = {}) {
  const explicit = engine?.trim() || env.ZCODE_LIGONG_ENGINE?.trim() || env.ZCODE_CJS?.trim();
  if (explicit) {
    return path.resolve(explicit);
  }

  const candidates = [];
  for (const resDir of getResourcesDirs(env)) {
    candidates.push(path.join(resDir, "glm", "zcode.cjs"));
  }
  return firstExisting(candidates);
}

export function resolveBuiltinConfigPath({ builtinConfig, enginePath, env = process.env } = {}) {
  const explicit = builtinConfig?.trim() || env.ZCODE_BUILTIN_PROVIDER_CONFIG_FILE?.trim();
  if (explicit) return path.resolve(explicit);

  const candidates = [];
  if (enginePath) {
    const engineDir = path.dirname(enginePath);
    candidates.push(
      path.join(engineDir, "provider", "zcode-builtin.json"),
      path.resolve(engineDir, "..", "config", "provider", "zcode-builtin.json")
    );
  }
  for (const resDir of getResourcesDirs(env)) {
    candidates.push(path.join(resDir, "config", "provider", "zcode-builtin.json"));
  }
  return firstExisting(candidates);
}

export function resolveMainZCodeFiles(env = process.env) {
  const mainDir = getDefaultMainZCodeDataDir(env);
  const v2Dir = path.join(mainDir, "v2");
  return {
    mainDir,
    v2Dir,
    personalProviderConfig:
      env.ZCODE_PERSONAL_PROVIDER_CONFIG_FILE?.trim() ||
      path.join(v2Dir, "provider_config.json"),
    credentialsFile:
      env.ZCODE_CREDENTIALS_FILE?.trim() || path.join(v2Dir, "credentials.json"),
    settingFile: path.join(v2Dir, "setting.json"),
    mainSessionDb: path.join(mainDir, "cli", "db", "db.sqlite"),
  };
}

export function readMainDefaultModelSelection(settingFile) {
  if (!settingFile || !fs.existsSync(settingFile)) return null;
  try {
    const raw = JSON.parse(fs.readFileSync(settingFile, "utf8"));
    const sel = raw?.currentModelSelection;
    if (sel && typeof sel.providerId === "string" && typeof sel.modelId === "string") {
      return {
        providerId: sel.providerId,
        modelId: sel.modelId,
        ...(sel.options?.reasoningLevel
          ? { options: { reasoningLevel: sel.options.reasoningLevel } }
          : {}),
      };
    }
  } catch {
    return null;
  }
  return null;
}

function normalizeProviderRule(entry, fallbackId) {
  const cfg = entry?.config && typeof entry.config === "object" ? entry.config : entry;
  const id = entry?.providerId || entry?.id || fallbackId;
  return {
    id,
    label: cfg?.label || cfg?.displayName || cfg?.name || entry?.label || entry?.name || id,
    kind: cfg?.kind || cfg?.protocol || entry?.kind || entry?.protocol || "unknown",
    baseUrl: cfg?.baseUrl || cfg?.endpoint || cfg?.options?.baseURL || entry?.baseUrl || null,
    enabled: entry?.enabled !== false && cfg?.enabled !== false,
  };
}

export function readSanitizedProviderSummary(personalProviderConfigPath) {
  if (!personalProviderConfigPath || !fs.existsSync(personalProviderConfigPath)) {
    return { exists: false, providers: [] };
  }
  try {
    const raw = JSON.parse(fs.readFileSync(personalProviderConfigPath, "utf8"));
    const rules = raw?.config?.providerConfigRules?.providerRules;
    const providers = [];
    if (Array.isArray(rules)) {
      for (let i = 0; i < rules.length; i++) {
        providers.push(normalizeProviderRule(rules[i], String(i)));
      }
    } else if (rules && typeof rules === "object") {
      for (const [id, rule] of Object.entries(rules)) {
        providers.push(normalizeProviderRule(rule, id));
      }
    }
    return {
      exists: true,
      defaultModelSelection: raw?.config?.defaultModelSelection || null,
      providers,
    };
  } catch (err) {
    return { exists: true, error: err.message, providers: [] };
  }
}

export function formatModelString(sel) {
  if (!sel) return null;
  const base = `${sel.providerId}/${sel.modelId}`;
  return sel.options?.reasoningLevel ? `${base}#${sel.options.reasoningLevel}` : base;
}

export function parseModelString(spec, fallbackReasoning) {
  if (!spec || typeof spec !== "string") return null;
  let body = spec.trim();
  let reasoning = fallbackReasoning;
  const hashIdx = body.lastIndexOf("#");
  if (hashIdx > 0) {
    const parsedReasoning = body.slice(hashIdx + 1).trim();
    if (!parsedReasoning || !VALID_REASONING_LEVELS.includes(parsedReasoning)) {
      throw new Error(
        `Invalid reasoning level "${parsedReasoning}" in model spec "${spec}". Allowed: ${VALID_REASONING_LEVELS.join(", ")}`
      );
    }
    reasoning = parsedReasoning;
    body = body.slice(0, hashIdx).trim();
  }
  const slashIdx = body.indexOf("/");
  if (slashIdx <= 0 || slashIdx === body.length - 1) {
    throw new Error(
      `Invalid model spec "${spec}". Expected "<providerId>/<modelId>" (optional "#<reasoningLevel>").`
    );
  }
  const providerId = body.slice(0, slashIdx).trim();
  const modelId = body.slice(slashIdx + 1).trim();
  const result = { providerId, modelId };
  if (reasoning) result.options = { reasoningLevel: reasoning };
  return result;
}
