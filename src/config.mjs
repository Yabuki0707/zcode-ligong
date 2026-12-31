import fs from "node:fs";
import path from "node:path";
import { getDefaultLigongDir } from "./constants.mjs";
import { validateCommandPatterns } from "./policy.mjs";

export const DEFAULT_CONFIG = {
  engine: null,
  builtinConfig: null,
  model: null,
  reasoningLevel: null,
  mode: "plan",
  output: "text",
  timeoutSec: 300,
  slot: null,
  maxToolCalls: null,
  maxTokens: null,
  expectJson: false,
  jsonSchema: null,
  retries: 0,
  worktree: false,
  baseRef: null,
  gate: null,
  gateTimeoutSec: 120,
  keepWorktree: false,
  keepBranch: false,
  nodeBin: null,
  extraCaCerts: null,
  pricingFile: null,
  pricing: {},
  maxCostUsd: null,
  delivery: null,
  shareDb: false,
  lock: true,
  trustProjectConfig: false,
  allowTools: [],
  denyTools: [],
  allowPaths: [],
  denyPaths: [],
  denyCommandPatterns: [],
  nativeSearchEnhancementsEnabled: false,
  profiles: {
    reviewer: {
      description: "Read-only code reviewer focused on bugs, regressions, and security risks.",
      mode: "plan",
      denyTools: ["Edit", "Write", "Bash"],
      systemHint:
        "You are operating as a read-only code review subagent. Cite exact file paths and line numbers, and prioritize concrete bugs and risks over style nitpicks.",
    },
    explorer: {
      description: "Read-only codebase exploration and architecture summary subagent.",
      mode: "plan",
      denyTools: ["Edit", "Write"],
      systemHint:
        "You are operating as a codebase exploration subagent. Do not modify files. Return concise, structured findings with exact file paths.",
    },
    worker: {
      description: "Implementation subagent permitted to edit workspace files and run checks.",
      mode: "build",
      trustProjectConfig: false,
      systemHint:
        "You are operating as an implementation subagent. Stay strictly inside the requested scope, verify your changes, and summarize what you changed and tested.",
    },
  },
};

const BOOLEAN_FIELDS = [
  "shareDb",
  "lock",
  "trustProjectConfig",
  "nativeSearchEnhancementsEnabled",
  "expectJson",
  "worktree",
  "keepWorktree",
  "keepBranch",
];
const ARRAY_FIELDS = ["allowTools", "denyTools", "allowPaths", "denyPaths", "denyCommandPatterns"];
const POSITIVE_INT_FIELDS = ["maxToolCalls", "maxTokens"];
const SAFE_SLOT_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

export function assertSafeSlotName(slot) {
  const value = typeof slot === "string" ? slot : String(slot ?? "");
  if (!value || value.includes("..") || value.includes("/") || value.includes("\\") || !SAFE_SLOT_RE.test(value)) {
    const err = new Error(
      `Invalid slot name "${value}". Use 1-64 characters matching ^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$ without "..".`
    );
    err.code = "INVALID_SLOT";
    throw err;
  }
  return value;
}

function validateConfigObject(obj, sourceLabel) {
  for (const field of BOOLEAN_FIELDS) {
    if (obj[field] !== undefined && typeof obj[field] !== "boolean") {
      throw new Error(`Invalid boolean field "${field}" in ${sourceLabel}.`);
    }
  }
  for (const field of ARRAY_FIELDS) {
    if (obj[field] !== undefined) {
      if (!Array.isArray(obj[field]) || obj[field].some((item) => typeof item !== "string")) {
        throw new Error(`Invalid string array field "${field}" in ${sourceLabel}.`);
      }
    }
  }
  for (const field of POSITIVE_INT_FIELDS) {
    if (obj[field] !== undefined && obj[field] !== null) {
      if (typeof obj[field] !== "number" || !Number.isInteger(obj[field]) || obj[field] <= 0) {
        throw new Error(`Invalid positive integer field "${field}" in ${sourceLabel}.`);
      }
    }
  }
  if (obj.slot !== undefined && obj.slot !== null) {
    if (typeof obj.slot !== "string") {
      throw new Error(`Invalid string field "slot" in ${sourceLabel}.`);
    }
    assertSafeSlotName(obj.slot);
  }
  if (obj.timeoutSec !== undefined && (typeof obj.timeoutSec !== "number" || !Number.isFinite(obj.timeoutSec) || obj.timeoutSec <= 0)) {
    throw new Error(`Invalid positive number field "timeoutSec" in ${sourceLabel}.`);
  }
  if (obj.gateTimeoutSec !== undefined && (typeof obj.gateTimeoutSec !== "number" || !Number.isFinite(obj.gateTimeoutSec) || obj.gateTimeoutSec <= 0)) {
    throw new Error(`Invalid positive number field "gateTimeoutSec" in ${sourceLabel}.`);
  }
  if (obj.maxCostUsd !== undefined && obj.maxCostUsd !== null) {
    if (typeof obj.maxCostUsd !== "number" || !Number.isFinite(obj.maxCostUsd) || obj.maxCostUsd <= 0) {
      throw new Error(`Invalid positive number field "maxCostUsd" in ${sourceLabel}.`);
    }
  }
  if (obj.retries !== undefined && obj.retries !== null) {
    if (typeof obj.retries !== "number" || !Number.isInteger(obj.retries) || obj.retries < 0 || obj.retries > 10) {
      throw new Error(`Invalid integer field "retries" (0-10) in ${sourceLabel}.`);
    }
  }
  if (obj.jsonSchema !== undefined && obj.jsonSchema !== null && typeof obj.jsonSchema !== "string") {
    throw new Error(`Invalid string field "jsonSchema" in ${sourceLabel}.`);
  }
  if (obj.pricing !== undefined && obj.pricing !== null) {
    if (typeof obj.pricing !== "object" || Array.isArray(obj.pricing)) {
      throw new Error(`Invalid object field "pricing" in ${sourceLabel}.`);
    }
  }
  if (obj.denyCommandPatterns) {
    validateCommandPatterns(obj.denyCommandPatterns);
  }
}

export function getLigongPaths(env = process.env, slot = null) {
  const root = getDefaultLigongDir(env);
  const safeSlot = slot !== null && slot !== undefined ? assertSafeSlotName(slot) : null;
  return {
    root,
    configFile: path.join(root, "config.json"),
    dbFile: safeSlot ? path.join(root, "db", `${safeSlot}.sqlite`) : path.join(root, "db", "db.sqlite"),
    tracesDir: path.join(root, "traces"),
    lockFile: safeSlot ? path.join(root, "locks", `${safeSlot}.lock`) : path.join(root, "run.lock"),
  };
}

export function loadUserConfig(configPath, { required = false } = {}) {
  if (!configPath) return {};
  if (!fs.existsSync(configPath)) {
    if (required) {
      throw new Error(`Config file not found: ${configPath}`);
    }
    return {};
  }
  const raw = fs.readFileSync(configPath, "utf8");
  const parsed = JSON.parse(raw);
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error(`Invalid config file (expected JSON object): ${configPath}`);
  }
  validateConfigObject(parsed, configPath);
  if (parsed.profiles && typeof parsed.profiles === "object") {
    for (const [name, prof] of Object.entries(parsed.profiles)) {
      if (prof && typeof prof === "object") {
        validateConfigObject(prof, `${configPath}#profiles.${name}`);
      }
    }
  }
  return parsed;
}

export function writeDefaultConfig(configPath, { force = false } = {}) {
  fs.mkdirSync(path.dirname(configPath), { recursive: true, mode: 0o700 });
  if (fs.existsSync(configPath) && !force) {
    return { created: false, path: configPath };
  }
  fs.writeFileSync(configPath, JSON.stringify(DEFAULT_CONFIG, null, 2) + "\n", {
    encoding: "utf8",
    mode: 0o600,
  });
  return { created: true, path: configPath };
}

function pickConfigValue(cliVal, envVal, profileVal, userVal, defaultVal) {
  if (cliVal !== undefined) return cliVal;
  if (envVal !== undefined && envVal !== "") return envVal;
  if (profileVal !== undefined) return profileVal;
  if (userVal !== undefined) return userVal;
  return defaultVal;
}

function mergeConfigLists(...lists) {
  const out = [];
  for (const l of lists) {
    if (!Array.isArray(l)) continue;
    for (const item of l) {
      const s = String(item).trim();
      if (s && !out.includes(s)) out.push(s);
    }
  }
  return out;
}

function parseBoolEnv(val) {
  if (val === undefined || val === "") return undefined;
  const lower = String(val).toLowerCase();
  if (["1", "true", "yes", "on"].includes(lower)) return true;
  if (["0", "false", "no", "off", "disabled"].includes(lower)) return false;
  return undefined;
}

function parseNumEnv(name, val) {
  if (val === undefined || val === "") return undefined;
  const n = Number(val);
  if (!Number.isFinite(n) || n <= 0) {
    throw new Error(`Invalid environment variable ${name}="${val}" (expected a positive number).`);
  }
  return n;
}

function parsePosIntEnv(name, val) {
  if (val === undefined || val === "") return undefined;
  const n = Number(val);
  if (!Number.isInteger(n) || n <= 0) {
    throw new Error(`Invalid environment variable ${name}="${val}" (expected a positive integer).`);
  }
  return n;
}

function parseNonNegIntEnv(name, val) {
  if (val === undefined || val === "") return undefined;
  const n = Number(val);
  if (!Number.isInteger(n) || n < 0) {
    throw new Error(`Invalid environment variable ${name}="${val}" (expected a non-negative integer).`);
  }
  return n;
}

export function resolveEffectiveConfig({ cli = {}, env = process.env } = {}) {
  const paths = getLigongPaths(env);
  const configFile = cli.config || paths.configFile;
  const userConfig = loadUserConfig(configFile, { required: Boolean(cli.config) });

  const profileName = cli.profile || env.ZCODE_LIGONG_PROFILE || userConfig.defaultProfile || null;
  const profiles = {
    ...DEFAULT_CONFIG.profiles,
    ...userConfig.profiles,
  };

  let profile = null;
  if (profileName) {
    if (!Object.hasOwn(profiles, profileName)) {
      throw new Error(
        `Unknown profile "${profileName}". Available profiles: ${Object.keys(profiles).join(", ")}`
      );
    }
    profile = profiles[profileName];
  }

  const pick = pickConfigValue;
  const mergeLists = mergeConfigLists;

  const rawSlot = pick(cli.slot, env.ZCODE_LIGONG_SLOT, profile?.slot, userConfig.slot, DEFAULT_CONFIG.slot);
  const slot = rawSlot !== null && rawSlot !== undefined ? assertSafeSlotName(rawSlot) : null;
  const effectivePaths = getLigongPaths(env, slot);

  const maxToolCalls = pick(
    cli.maxToolCalls,
    parsePosIntEnv("ZCODE_LIGONG_MAX_TOOL_CALLS", env.ZCODE_LIGONG_MAX_TOOL_CALLS),
    profile?.maxToolCalls,
    userConfig.maxToolCalls,
    DEFAULT_CONFIG.maxToolCalls
  );
  if (maxToolCalls !== null && maxToolCalls !== undefined && (!Number.isInteger(maxToolCalls) || maxToolCalls <= 0)) {
    throw new Error(`Invalid positive integer field "maxToolCalls": ${String(maxToolCalls)}`);
  }

  const maxTokens = pick(
    cli.maxTokens,
    parsePosIntEnv("ZCODE_LIGONG_MAX_TOKENS", env.ZCODE_LIGONG_MAX_TOKENS),
    profile?.maxTokens,
    userConfig.maxTokens,
    DEFAULT_CONFIG.maxTokens
  );
  if (maxTokens !== null && maxTokens !== undefined && (!Number.isInteger(maxTokens) || maxTokens <= 0)) {
    throw new Error(`Invalid positive integer field "maxTokens": ${String(maxTokens)}`);
  }

  const allowTools =
    cli.allowTools !== undefined
      ? mergeLists(cli.allowTools)
      : Array.isArray(profile?.allowTools)
        ? mergeLists(profile.allowTools)
        : mergeLists(userConfig.allowTools);

  const allowPaths =
    cli.allowPaths !== undefined
      ? mergeLists(cli.allowPaths)
      : Array.isArray(profile?.allowPaths)
        ? mergeLists(profile.allowPaths)
        : mergeLists(userConfig.allowPaths);

  const denyPaths = mergeLists(userConfig.denyPaths, profile?.denyPaths, cli.denyPaths);

  const denyCommandPatterns = mergeLists(
    userConfig.denyCommandPatterns,
    profile?.denyCommandPatterns,
    cli.denyCommandPatterns
  );
  validateCommandPatterns(denyCommandPatterns);

  return {
    ligongPaths: effectivePaths,
    configFile,
    profileName,
    profile,
    profiles,
    slot,
    maxToolCalls: maxToolCalls ?? null,
    maxTokens: maxTokens ?? null,
    expectJson: pick(
      cli.expectJson,
      parseBoolEnv(env.ZCODE_LIGONG_EXPECT_JSON),
      profile?.expectJson,
      userConfig.expectJson,
      DEFAULT_CONFIG.expectJson
    ),
    jsonSchema: pick(
      cli.jsonSchema,
      env.ZCODE_LIGONG_JSON_SCHEMA,
      profile?.jsonSchema,
      userConfig.jsonSchema,
      DEFAULT_CONFIG.jsonSchema
    ),
    retries: (() => {
      const value = pick(
        cli.retries,
        parseNonNegIntEnv("ZCODE_LIGONG_RETRIES", env.ZCODE_LIGONG_RETRIES),
        profile?.retries,
        userConfig.retries,
        DEFAULT_CONFIG.retries
      );
      if (!Number.isInteger(value) || value < 0 || value > 10) {
        throw new Error(`Invalid integer field "retries" (0-10): ${String(value)}`);
      }
      return value;
    })(),
    worktree: pick(
      cli.worktree,
      parseBoolEnv(env.ZCODE_LIGONG_WORKTREE),
      profile?.worktree,
      userConfig.worktree,
      DEFAULT_CONFIG.worktree
    ),
    baseRef: pick(cli.baseRef, env.ZCODE_LIGONG_BASE_REF, profile?.baseRef, userConfig.baseRef, DEFAULT_CONFIG.baseRef),
    gate: pick(cli.gate, env.ZCODE_LIGONG_GATE, profile?.gate, userConfig.gate, DEFAULT_CONFIG.gate),
    gateTimeoutSec: pick(
      cli.gateTimeout,
      parseNumEnv("ZCODE_LIGONG_GATE_TIMEOUT", env.ZCODE_LIGONG_GATE_TIMEOUT),
      profile?.gateTimeoutSec,
      userConfig.gateTimeoutSec,
      DEFAULT_CONFIG.gateTimeoutSec
    ),
    keepWorktree: pick(
      cli.keepWorktree,
      parseBoolEnv(env.ZCODE_LIGONG_KEEP_WORKTREE),
      profile?.keepWorktree,
      userConfig.keepWorktree,
      DEFAULT_CONFIG.keepWorktree
    ),
    keepBranch: pick(
      cli.keepBranch,
      parseBoolEnv(env.ZCODE_LIGONG_KEEP_BRANCH),
      profile?.keepBranch,
      userConfig.keepBranch,
      DEFAULT_CONFIG.keepBranch
    ),
    nodeBin: pick(cli.nodeBin, env.ZCODE_NODE, profile?.nodeBin, userConfig.nodeBin, DEFAULT_CONFIG.nodeBin),
    extraCaCerts: pick(
      cli.extraCaCerts,
      env.NODE_EXTRA_CA_CERTS,
      profile?.extraCaCerts,
      userConfig.extraCaCerts,
      DEFAULT_CONFIG.extraCaCerts
    ),
    pricingFile: pick(
      cli.pricing,
      env.ZCODE_LIGONG_PRICING,
      profile?.pricingFile,
      userConfig.pricingFile,
      DEFAULT_CONFIG.pricingFile
    ),
    pricing: {
      ...userConfig.pricing,
      ...profile?.pricing,
    },
    maxCostUsd: pick(
      cli.maxCostUsd,
      parseNumEnv("ZCODE_LIGONG_MAX_COST_USD", env.ZCODE_LIGONG_MAX_COST_USD),
      profile?.maxCostUsd,
      userConfig.maxCostUsd,
      DEFAULT_CONFIG.maxCostUsd
    ),
    delivery: pick(cli.delivery, env.ZCODE_LIGONG_DELIVERY, profile?.delivery, userConfig.delivery, DEFAULT_CONFIG.delivery),
    engine: pick(cli.engine, env.ZCODE_LIGONG_ENGINE, profile?.engine, userConfig.engine, null),
    builtinConfig: pick(
      cli.builtinConfig,
      env.ZCODE_BUILTIN_PROVIDER_CONFIG_FILE,
      profile?.builtinConfig,
      userConfig.builtinConfig,
      null
    ),
    model: pick(cli.model, env.ZCODE_LIGONG_MODEL, profile?.model, userConfig.model, null),
    reasoningLevel: pick(
      cli.reasoning,
      env.ZCODE_LIGONG_REASONING,
      profile?.reasoningLevel,
      userConfig.reasoningLevel,
      null
    ),
    mode: pick(cli.mode, env.ZCODE_LIGONG_MODE, profile?.mode, userConfig.mode, DEFAULT_CONFIG.mode),
    output: pick(cli.output, env.ZCODE_LIGONG_OUTPUT, profile?.output, userConfig.output, DEFAULT_CONFIG.output),
    timeoutSec: pick(
      cli.timeout,
      parseNumEnv("ZCODE_LIGONG_TIMEOUT", env.ZCODE_LIGONG_TIMEOUT),
      profile?.timeoutSec,
      userConfig.timeoutSec,
      DEFAULT_CONFIG.timeoutSec
    ),
    shareDb: pick(
      cli.shareDb,
      parseBoolEnv(env.ZCODE_LIGONG_SHARE_DB),
      profile?.shareDb,
      userConfig.shareDb,
      DEFAULT_CONFIG.shareDb
    ),
    lock: pick(
      cli.lock,
      parseBoolEnv(env.ZCODE_LIGONG_LOCK),
      profile?.lock,
      userConfig.lock,
      DEFAULT_CONFIG.lock
    ),
    trustProjectConfig: pick(
      cli.trustProjectConfig,
      parseBoolEnv(env.ZCODE_LIGONG_TRUST_PROJECT_CONFIG),
      profile?.trustProjectConfig,
      userConfig.trustProjectConfig,
      DEFAULT_CONFIG.trustProjectConfig
    ),
    allowTools,
    denyTools: mergeLists(userConfig.denyTools, profile?.denyTools, cli.denyTools),
    allowPaths,
    denyPaths,
    denyCommandPatterns,
    nativeSearchEnhancementsEnabled: pick(
      cli.nativeSearch,
      undefined,
      profile?.nativeSearchEnhancementsEnabled,
      userConfig.nativeSearchEnhancementsEnabled,
      false
    ),
    systemHint: pick(cli.systemHint, undefined, profile?.systemHint, userConfig.systemHint, null),
  };
}
