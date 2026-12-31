import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export const MIN_ZCODE_NODE_MAJOR = 22;
export const MIN_ZCODE_NODE_MINOR = 16;

const MIN_ZCODE_NODE_VERSION = `${MIN_ZCODE_NODE_MAJOR}.${MIN_ZCODE_NODE_MINOR}.0`;

const PROXY_ENV_KEYS = [
  "HTTP_PROXY",
  "HTTPS_PROXY",
  "ALL_PROXY",
  "NO_PROXY",
  "http_proxy",
  "https_proxy",
  "all_proxy",
  "no_proxy",
];

const TLS_ENV_KEYS = [
  "NODE_EXTRA_CA_CERTS",
  "SSL_CERT_FILE",
  "REQUESTS_CA_BUNDLE",
  "CURL_CA_BUNDLE",
];

const LINUX_SYSTEM_CA_FILES = [
  "/etc/ssl/certs/ca-certificates.crt",
  "/etc/pki/tls/certs/ca-bundle.crt",
];

const MARKER_IS_TRANSACTION = Buffer.from("isTransaction", "utf8");
const MARKER_NODE_SEA = Buffer.from("node:sea", "utf8");
const READ_CHUNK_BYTES = 1024 * 1024;
const READ_OVERLAP_BYTES = 64;

const PROBE_SCRIPT = [
  "const out = { version: process.versions.node || null, hasIsTransaction: false, hasNodeSea: false, execPath: process.execPath || null };",
  "try {",
  "  const sqlite = typeof process.getBuiltinModule === 'function' ? process.getBuiltinModule('node:sqlite') : require('node:sqlite');",
  "  if (sqlite && sqlite.DatabaseSync) {",
  "    const proto = sqlite.DatabaseSync.prototype;",
  "    const desc = proto ? Object.getOwnPropertyDescriptor(proto, 'isTransaction') : null;",
  "    if (desc || (proto && 'isTransaction' in proto)) {",
  "      out.hasIsTransaction = true;",
  "    } else {",
  "      const db = new sqlite.DatabaseSync(':memory:');",
  "      try { out.hasIsTransaction = 'isTransaction' in db || typeof db.isTransaction === 'boolean'; } finally { db.close(); }",
  "    }",
  "  }",
  "} catch {}",
  "try {",
  "  const sea = typeof process.getBuiltinModule === 'function' ? process.getBuiltinModule('node:sea') : require('node:sea');",
  "  out.hasNodeSea = Boolean(sea);",
  "} catch {}",
  "if (!out.hasNodeSea) {",
  "  try { out.hasNodeSea = Boolean(require('node:sea')); } catch {}",
  "}",
  "process.stdout.write(JSON.stringify(out));",
].join(" ");

const engineRequirementsCache = new Map();

function isExistingFile(filePath) {
  if (!filePath || typeof filePath !== "string") return false;
  try {
    return fs.statSync(filePath).isFile();
  } catch {
    return false;
  }
}

function canonicalizePath(filePath, platform = process.platform) {
  let resolved;
  try {
    resolved = fs.realpathSync(filePath);
  } catch {
    resolved = path.resolve(filePath);
  }
  return platform === "win32" ? resolved.toLowerCase() : resolved;
}

function parseSemver(input) {
  if (typeof input !== "string") return null;
  const trimmed = input.trim().replace(/^[vV]/, "");
  if (!trimmed) return null;
  const withoutBuild = trimmed.split("+")[0];
  const dashIndex = withoutBuild.indexOf("-");
  const corePart = dashIndex === -1 ? withoutBuild : withoutBuild.slice(0, dashIndex);
  const prereleasePart = dashIndex === -1 ? "" : withoutBuild.slice(dashIndex + 1);
  const segments = corePart.split(".");
  if (segments.length < 1 || segments.length > 3) return null;
  const numbers = [];
  for (let i = 0; i < 3; i++) {
    const raw = segments[i];
    if (raw === undefined) {
      numbers.push(0);
      continue;
    }
    if (!/^\d+$/.test(raw)) return null;
    numbers.push(Number(raw));
  }
  const prerelease = prereleasePart ? prereleasePart.split(".") : [];
  if (prerelease.some((id) => !/^[0-9A-Za-z-]+$/.test(id))) return null;
  return { major: numbers[0], minor: numbers[1], patch: numbers[2], prerelease };
}

export function compareSemver(a, b) {
  const pa = parseSemver(a);
  const pb = parseSemver(b);
  if (!pa || !pb) return Number.NaN;

  if (pa.major !== pb.major) return pa.major < pb.major ? -1 : 1;
  if (pa.minor !== pb.minor) return pa.minor < pb.minor ? -1 : 1;
  if (pa.patch !== pb.patch) return pa.patch < pb.patch ? -1 : 1;

  const aPre = pa.prerelease;
  const bPre = pb.prerelease;
  if (aPre.length === 0 && bPre.length === 0) return 0;
  if (aPre.length === 0) return 1;
  if (bPre.length === 0) return -1;

  const maxLen = Math.max(aPre.length, bPre.length);
  for (let i = 0; i < maxLen; i++) {
    if (i >= aPre.length) return -1;
    if (i >= bPre.length) return 1;
    const ai = aPre[i];
    const bi = bPre[i];
    if (ai === bi) continue;
    const aNum = /^\d+$/.test(ai);
    const bNum = /^\d+$/.test(bi);
    if (aNum && bNum) {
      return Number(ai) < Number(bi) ? -1 : 1;
    }
    if (aNum !== bNum) return aNum ? -1 : 1;
    return ai < bi ? -1 : 1;
  }
  return 0;
}

function scanFileForMarkers(filePath) {
  let requiresIsTransaction = false;
  let requiresNodeSea = false;
  const fd = fs.openSync(filePath, "r");
  try {
    const chunk = Buffer.allocUnsafe(READ_CHUNK_BYTES);
    let tail = Buffer.alloc(0);
    let position = 0;
    while (!requiresIsTransaction || !requiresNodeSea) {
      const bytesRead = fs.readSync(fd, chunk, 0, READ_CHUNK_BYTES, position);
      if (bytesRead <= 0) break;
      position += bytesRead;
      const slice = chunk.subarray(0, bytesRead);
      const haystack = tail.length > 0 ? Buffer.concat([tail, slice]) : slice;
      if (!requiresIsTransaction && haystack.includes(MARKER_IS_TRANSACTION)) {
        requiresIsTransaction = true;
      }
      if (!requiresNodeSea && haystack.includes(MARKER_NODE_SEA)) {
        requiresNodeSea = true;
      }
      if (haystack.length >= READ_OVERLAP_BYTES) {
        tail = Buffer.from(haystack.subarray(haystack.length - READ_OVERLAP_BYTES));
      } else {
        tail = Buffer.from(haystack);
      }
    }
  } finally {
    fs.closeSync(fd);
  }
  return { requiresIsTransaction, requiresNodeSea };
}

export function detectEngineRequirements(enginePath) {
  if (!enginePath || typeof enginePath !== "string") {
    return {
      exists: false,
      requiresIsTransaction: false,
      requiresNodeSea: false,
      minNodeVersion: null,
    };
  }
  const resolved = path.resolve(enginePath);
  let stat;
  try {
    stat = fs.statSync(resolved);
    if (!stat.isFile()) {
      return {
        exists: false,
        requiresIsTransaction: false,
        requiresNodeSea: false,
        minNodeVersion: null,
      };
    }
  } catch {
    return {
      exists: false,
      requiresIsTransaction: false,
      requiresNodeSea: false,
      minNodeVersion: null,
    };
  }

  const cacheKey = `${resolved}\0${stat.mtimeMs}\0${stat.size}`;
  const cached = engineRequirementsCache.get(cacheKey);
  if (cached) return { ...cached };

  let result;
  try {
    const { requiresIsTransaction, requiresNodeSea } = scanFileForMarkers(resolved);
    result = {
      exists: true,
      requiresIsTransaction,
      requiresNodeSea,
      minNodeVersion:
        requiresIsTransaction || requiresNodeSea ? MIN_ZCODE_NODE_VERSION : null,
    };
  } catch {
    result = {
      exists: false,
      requiresIsTransaction: false,
      requiresNodeSea: false,
      minNodeVersion: null,
    };
  }

  if (result.exists) {
    engineRequirementsCache.set(cacheKey, result);
  }
  return { ...result };
}

export function probeNodeBinary(nodePath, { timeoutMs = 4000, env = process.env } = {}) {
  if (!nodePath || typeof nodePath !== "string" || !nodePath.trim()) {
    return {
      ok: false,
      path: nodePath || null,
      version: null,
      meetsMinVersion: false,
      hasIsTransaction: false,
      hasNodeSea: false,
      reason: "missing_path",
    };
  }
  const target = nodePath.trim();
  const res = spawnSync(target, ["-e", PROBE_SCRIPT], {
    encoding: "utf8",
    timeout: timeoutMs,
    env,
    windowsHide: true,
  });

  if (res.error) {
    return {
      ok: false,
      path: target,
      version: null,
      meetsMinVersion: false,
      hasIsTransaction: false,
      hasNodeSea: false,
      reason: res.error.code || res.error.message || "spawn_error",
    };
  }
  if (res.status !== 0) {
    return {
      ok: false,
      path: target,
      version: null,
      meetsMinVersion: false,
      hasIsTransaction: false,
      hasNodeSea: false,
      reason: res.signal ? `signal_${res.signal}` : `exit_${res.status}`,
    };
  }

  let parsed;
  try {
    parsed = JSON.parse((res.stdout || "").trim());
  } catch {
    return {
      ok: false,
      path: target,
      version: null,
      meetsMinVersion: false,
      hasIsTransaction: false,
      hasNodeSea: false,
      reason: "invalid_probe_output",
    };
  }

  const version = typeof parsed?.version === "string" ? parsed.version : null;
  const cmp = version ? compareSemver(version, MIN_ZCODE_NODE_VERSION) : Number.NaN;
  const meetsMinVersion = Number.isFinite(cmp) && cmp >= 0;

  return {
    ok: true,
    path: parsed?.execPath || target,
    version,
    meetsMinVersion,
    hasIsTransaction: Boolean(parsed?.hasIsTransaction),
    hasNodeSea: Boolean(parsed?.hasNodeSea),
    reason: null,
  };
}

function listSubdirsSortedDesc(dir) {
  let entries;
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return [];
  }
  return entries
    .filter((entry) => entry.isDirectory() || entry.isSymbolicLink())
    .map((entry) => entry.name)
    .sort((a, b) => {
      const cmp = compareSemver(b, a);
      if (Number.isFinite(cmp) && cmp !== 0) return cmp;
      return b.localeCompare(a);
    });
}

function collectVersionedBinaries(baseDir, relativeBinarySegments) {
  const results = [];
  for (const name of listSubdirsSortedDesc(baseDir)) {
    results.push(path.join(baseDir, name, ...relativeBinarySegments));
  }
  return results;
}

function collectCandidateNodePaths(env, platform = process.platform) {
  const isWin = platform === "win32";
  const binName = isWin ? "node.exe" : "node";
  const binSegments = isWin ? ["node.exe"] : ["bin", "node"];
  const home = env.HOME || env.USERPROFILE || os.homedir();
  const localAppData = env.LOCALAPPDATA || (isWin ? path.join(home, "AppData", "Local") : "");
  const appData = env.APPDATA || (isWin ? path.join(home, "AppData", "Roaming") : "");
  const programFiles = env.ProgramFiles || "";
  const candidates = [];

  candidates.push({ path: process.execPath, source: "current" });

  const pathEnv = env.PATH || (isWin ? env.Path : "") || "";
  for (const rawDir of pathEnv.split(path.delimiter)) {
    const dir = rawDir.trim();
    if (!dir) continue;
    candidates.push({ path: path.join(dir, binName), source: "PATH" });
  }

  const localEntries = [];
  const nvmDir = env.NVM_DIR?.trim() || path.join(home, ".nvm");
  localEntries.push(...collectVersionedBinaries(path.join(nvmDir, "versions", "node"), binSegments));

  if (isWin) {
    const nvmHome = env.NVM_HOME?.trim() || (localAppData ? path.join(localAppData, "nvm") : "");
    if (nvmHome) localEntries.push(...collectVersionedBinaries(nvmHome, [binName]));
    if (env.NVM_SYMLINK?.trim()) localEntries.push(path.join(env.NVM_SYMLINK.trim(), binName));
  }

  const fnmDirs = [
    env.FNM_DIR?.trim(),
    path.join(home, ".fnm"),
    path.join(home, ".local", "share", "fnm"),
    appData ? path.join(appData, "fnm") : "",
  ].filter(Boolean);
  for (const fnmDir of fnmDirs) {
    localEntries.push(
      ...collectVersionedBinaries(
        path.join(fnmDir, "node-versions"),
        isWin ? ["installation", "node.exe"] : ["installation", "bin", "node"]
      )
    );
  }

  const voltaHome = env.VOLTA_HOME?.trim() || path.join(home, ".volta");
  localEntries.push(path.join(voltaHome, "bin", binName));
  localEntries.push(...collectVersionedBinaries(path.join(voltaHome, "tools", "image", "node"), binSegments));

  const miseDirs = [
    env.MISE_DATA_DIR?.trim(),
    path.join(home, ".local", "share", "mise"),
    localAppData ? path.join(localAppData, "mise") : "",
  ].filter(Boolean);
  for (const miseDir of miseDirs) {
    localEntries.push(...collectVersionedBinaries(path.join(miseDir, "installs", "node"), binSegments));
  }

  if (isWin) {
    const scoopRoot = env.SCOOP?.trim() || path.join(home, "scoop");
    localEntries.push(
      path.join(scoopRoot, "apps", "nodejs", "current", binName),
      path.join(scoopRoot, "apps", "nodejs-lts", "current", binName),
      path.join(scoopRoot, "shims", binName)
    );
    if (programFiles) {
      localEntries.push(path.join(programFiles, "nodejs", binName));
    }
  } else {
    localEntries.push(
      "/opt/homebrew/bin/node",
      "/usr/local/bin/node",
      "/opt/homebrew/opt/node/bin/node",
      "/opt/homebrew/opt/node@22/bin/node",
      "/usr/local/opt/node@22/bin/node"
    );
  }

  for (const entry of localEntries) {
    candidates.push({ path: entry, source: "local" });
  }

  const seen = new Set();
  const deduped = [];
  for (const candidate of candidates) {
    if (!candidate.path || !isExistingFile(candidate.path)) continue;
    const key = canonicalizePath(candidate.path, platform);
    if (seen.has(key)) continue;
    seen.add(key);
    deduped.push(candidate);
  }
  return deduped;
}

function checkCompatibility(probe, requirements) {
  if (!probe.ok) return { compatible: false, reason: probe.reason || "probe_failed" };
  if (requirements.requiresIsTransaction && !probe.hasIsTransaction) {
    return { compatible: false, reason: "missing_is_transaction" };
  }
  if (requirements.requiresNodeSea && !probe.hasNodeSea) {
    return { compatible: false, reason: "missing_node_sea" };
  }
  if (requirements.minNodeVersion) {
    const cmp = probe.version ? compareSemver(probe.version, requirements.minNodeVersion) : Number.NaN;
    if (!Number.isFinite(cmp) || cmp < 0) {
      return { compatible: false, reason: "node_version_too_old" };
    }
  }
  return { compatible: true, reason: null };
}

export function resolveNodeRuntime({ enginePath, env = process.env, explicitNode } = {}) {
  const requirements = detectEngineRequirements(enginePath);
  const checked = [];

  const trimmedExplicit =
    typeof explicitNode === "string" && explicitNode.trim() ? explicitNode.trim() : null;
  const trimmedEnvNode =
    typeof env.ZCODE_NODE === "string" && env.ZCODE_NODE.trim() ? env.ZCODE_NODE.trim() : null;

  if (trimmedExplicit || trimmedEnvNode) {
    const nodePath = trimmedExplicit || trimmedEnvNode;
    const source = trimmedExplicit ? "explicit" : "env:ZCODE_NODE";
    const probe = probeNodeBinary(nodePath, { env });
    const compat = checkCompatibility(probe, requirements);
    checked.push({
      path: nodePath,
      source,
      ok: probe.ok,
      version: probe.version,
      meetsMinVersion: probe.meetsMinVersion,
      hasIsTransaction: probe.hasIsTransaction,
      hasNodeSea: probe.hasNodeSea,
      compatible: compat.compatible,
      reason: compat.reason,
    });
    if (!compat.compatible) {
      return {
        ok: false,
        nodePath,
        source,
        version: probe.version,
        meetsMinVersion: probe.meetsMinVersion,
        requirements,
        checked,
        reason: compat.reason,
        warning: null,
      };
    }
    const warning =
      requirements.exists && !probe.meetsMinVersion
        ? `Selected Node ${probe.version} is older than recommended ${MIN_ZCODE_NODE_VERSION}.`
        : null;
    return {
      ok: true,
      nodePath: probe.path || nodePath,
      source,
      version: probe.version,
      meetsMinVersion: probe.meetsMinVersion,
      requirements,
      checked,
      reason: null,
      warning,
    };
  }

  const candidates = collectCandidateNodePaths(env);
  let fallback = null;
  const requiresStrict = Boolean(requirements.requiresIsTransaction || requirements.requiresNodeSea);

  for (const candidate of candidates) {
    const probe = probeNodeBinary(candidate.path, { env });
    const compat = checkCompatibility(probe, requirements);
    checked.push({
      path: candidate.path,
      source: candidate.source,
      ok: probe.ok,
      version: probe.version,
      meetsMinVersion: probe.meetsMinVersion,
      hasIsTransaction: probe.hasIsTransaction,
      hasNodeSea: probe.hasNodeSea,
      compatible: compat.compatible,
      reason: compat.reason,
    });

    if (compat.compatible) {
      const warning =
        requirements.exists && !probe.meetsMinVersion
          ? `Selected Node ${probe.version} is older than recommended ${MIN_ZCODE_NODE_VERSION}.`
          : null;
      return {
        ok: true,
        nodePath: probe.path || candidate.path,
        source: candidate.source,
        version: probe.version,
        meetsMinVersion: probe.meetsMinVersion,
        requirements,
        checked,
        reason: null,
        warning,
      };
    }

    if (!fallback && probe.ok && !requiresStrict) {
      fallback = { candidate, probe };
    }
  }

  if (fallback) {
    return {
      ok: true,
      nodePath: fallback.probe.path || fallback.candidate.path,
      source: fallback.candidate.source,
      version: fallback.probe.version,
      meetsMinVersion: fallback.probe.meetsMinVersion,
      requirements,
      checked,
      reason: null,
      warning: `Selected Node ${fallback.probe.version} is older than recommended ${MIN_ZCODE_NODE_VERSION}.`,
    };
  }

  return {
    ok: false,
    nodePath: null,
    source: null,
    version: null,
    meetsMinVersion: false,
    requirements,
    checked,
    reason: "no_compatible_node",
    warning: requirements.minNodeVersion
      ? `No Node runtime compatible with engine requirement >=${requirements.minNodeVersion} was found.`
      : "No usable Node runtime was found.",
  };
}

export function maskProxyUrl(rawUrl) {
  if (!rawUrl || typeof rawUrl !== "string") return null;
  const trimmed = rawUrl.trim();
  if (!trimmed) return null;
  const schemeMatch = trimmed.match(/^([a-zA-Z][a-zA-Z0-9+.-]*:\/\/)(.*)$/);
  if (schemeMatch) {
    const scheme = schemeMatch[1];
    const rest = schemeMatch[2];
    const slashIdx = rest.search(/[/?#]/);
    const authority = slashIdx === -1 ? rest : rest.slice(0, slashIdx);
    const suffix = slashIdx === -1 ? "" : rest.slice(slashIdx);
    const atIdx = authority.lastIndexOf("@");
    if (atIdx !== -1) {
      const userInfo = authority.slice(0, atIdx);
      const host = authority.slice(atIdx + 1);
      const maskedAuth = userInfo.includes(":") ? "***:***" : "***";
      return `${scheme}${maskedAuth}@${host}${suffix}`;
    }
    return trimmed;
  }
  return trimmed.replace(/(\/\/)([^/@\s]+)@/, "$1***@");
}

export function extractProxyEnv(env = process.env) {
  const proxyEnv = {};
  for (const key of PROXY_ENV_KEYS) {
    const val = env[key];
    if (typeof val === "string" && val.trim()) {
      proxyEnv[key] = val;
    }
  }
  return proxyEnv;
}

function maskWindowsProxyServer(rawServer) {
  if (!rawServer || typeof rawServer !== "string") return null;
  const trimmed = rawServer.trim();
  if (!trimmed) return null;
  if (!trimmed.includes("=")) {
    return maskProxyUrl(trimmed);
  }
  return trimmed
    .split(";")
    .map((part) => part.trim())
    .filter(Boolean)
    .map((part) => {
      const eqIdx = part.indexOf("=");
      if (eqIdx === -1) return maskProxyUrl(part);
      const scheme = part.slice(0, eqIdx).trim();
      const target = part.slice(eqIdx + 1).trim();
      return `${scheme}=${maskProxyUrl(target) || target}`;
    })
    .join(";");
}

export function detectSystemProxy(platform = process.platform, { timeoutMs = 2000 } = {}) {
  if (platform !== "win32") return null;
  try {
    const res = spawnSync(
      "reg",
      ["query", "HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings"],
      {
        encoding: "utf8",
        timeout: timeoutMs,
        windowsHide: true,
      }
    );
    if (res.error || res.status !== 0 || !res.stdout) return null;
    const enableMatch = res.stdout.match(/^\s*ProxyEnable\s+REG_DWORD\s+(0x[0-9a-fA-F]+|\d+)\s*$/m);
    const enabledValue = enableMatch ? Number.parseInt(enableMatch[1], enableMatch[1].startsWith("0x") ? 16 : 10) : 0;
    if (enabledValue !== 1) return null;
    const serverMatch = res.stdout.match(/^\s*ProxyServer\s+REG_(?:EXPAND_)?SZ\s+(.+?)\s*$/m);
    const server = serverMatch ? maskWindowsProxyServer(serverMatch[1]) : null;
    if (!server) return null;
    const overrideMatch = res.stdout.match(/^\s*ProxyOverride\s+REG_(?:EXPAND_)?SZ\s+(.+?)\s*$/m);
    const bypass = overrideMatch ? overrideMatch[1].trim() || null : null;
    return {
      source: "windows_registry",
      server,
      bypass,
    };
  } catch {
    return null;
  }
}

export function detectProxySettings(
  env = process.env,
  { includeSystem = true, platform = process.platform } = {}
) {
  const httpRaw = env.HTTP_PROXY?.trim() || env.http_proxy?.trim() || null;
  const httpsRaw = env.HTTPS_PROXY?.trim() || env.https_proxy?.trim() || null;
  const allRaw = env.ALL_PROXY?.trim() || env.all_proxy?.trim() || null;
  const noProxy = env.NO_PROXY?.trim() || env.no_proxy?.trim() || null;

  const httpProxy = maskProxyUrl(httpRaw);
  const httpsProxy = maskProxyUrl(httpsRaw);
  const allProxy = maskProxyUrl(allRaw);
  const systemProxy = includeSystem ? detectSystemProxy(platform) : null;

  return {
    httpProxy,
    httpsProxy,
    allProxy,
    noProxy,
    active: Boolean(httpProxy || httpsProxy || allProxy),
    systemProxy,
  };
}

export function detectTlsCaConfig(env = process.env, platform = process.platform) {
  const candidates = [];
  let configuredCaFile = null;
  let configuredSource = null;

  for (const key of TLS_ENV_KEYS) {
    const raw = typeof env[key] === "string" ? env[key].trim() : "";
    if (!raw) continue;
    const exists = isExistingFile(raw);
    candidates.push({ source: key, path: raw, exists });
    if (!configuredCaFile) {
      configuredCaFile = raw;
      configuredSource = key;
    }
  }

  if (platform === "linux") {
    for (const filePath of LINUX_SYSTEM_CA_FILES) {
      candidates.push({ source: "system", path: filePath, exists: isExistingFile(filePath) });
    }
  }

  const configuredExists = configuredCaFile ? isExistingFile(configuredCaFile) : false;
  let warning = null;
  if (configuredCaFile && !configuredExists) {
    warning = `Configured CA certificate file (${configuredSource}) does not exist: ${configuredCaFile}`;
  } else if (
    configuredCaFile &&
    configuredSource !== "NODE_EXTRA_CA_CERTS" &&
    !env.NODE_EXTRA_CA_CERTS?.trim()
  ) {
    warning = `${configuredSource} is set, but NODE_EXTRA_CA_CERTS is unset; Node.js only loads extra CAs from NODE_EXTRA_CA_CERTS.`;
  }

  return {
    configuredCaFile,
    configuredExists,
    candidates,
    warning,
  };
}

export function buildRuntimeDiagnostics({ enginePath, env = process.env, explicitNode } = {}) {
  return {
    platform: process.platform,
    arch: process.arch,
    hostNodeVersion: process.versions.node,
    node: resolveNodeRuntime({ enginePath, env, explicitNode }),
    proxy: detectProxySettings(env),
    tls: detectTlsCaConfig(env),
  };
}
