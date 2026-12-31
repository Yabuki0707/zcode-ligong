import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const BINARY_NAME = process.platform === "win32" ? "zcl-core.exe" : "zcl-core";
const DEFAULT_MAX_BUFFER = 64 * 1024 * 1024;
const TRUTHY_RE = /^(1|true|yes|on)$/i;
const ALLOWED_ENV_KEYS = ["PATH", "PATHEXT", "SystemRoot", "WINDIR", "HOME", "USERPROFILE", "TMP", "TEMP", "LANG"];

function sanitizeNativeError(text) {
  return String(text || "")
    .replace(/\b(?:sk-|sk_live_|ghp_|gho_|ghu_|ghs_|ghr_|github_pat_|hf_|glpat-|npm_)[a-zA-Z0-9_-]{12,}/g, "[REDACTED]")
    .replace(/([a-z][a-z0-9+.-]*:\/\/[^/\s:@]+:)([^/\s@]+)(@)/gi, "$1[REDACTED]$3")
    .slice(0, 400);
}

function buildMinimalEnv(env = process.env) {
  const out = {};
  for (const key of ALLOWED_ENV_KEYS) {
    if (env[key] !== undefined) out[key] = env[key];
  }
  return out;
}

export function isNativeDisabled(env = process.env) {
  return TRUTHY_RE.test(String(env.ZCODE_LIGONG_NO_RUST ?? "").trim());
}

export function resolveNativeBinary(env = process.env) {
  if (isNativeDisabled(env)) return null;
  const override = env.ZCODE_LIGONG_NATIVE_BIN?.trim();
  const candidates = override
    ? path.isAbsolute(override)
      ? [override]
      : []
    : [
        path.join(REPO_ROOT, "crates", "zcl-core", "target", "release", BINARY_NAME),
        path.join(REPO_ROOT, "crates", "zcl-core", "target", "debug", BINARY_NAME),
      ];
  for (const candidate of candidates) {
    try {
      if (fs.statSync(candidate).isFile()) {
        if (process.platform !== "win32") {
          fs.accessSync(candidate, fs.constants.X_OK);
        }
        return candidate;
      }
    } catch {
      continue;
    }
  }
  return null;
}

export function runNativeJson(args, { input = null, env = process.env, timeoutMs = 30000 } = {}) {
  const bin = resolveNativeBinary(env);
  if (!bin) return { ok: false, reason: "missing" };
  const res = spawnSync(bin, args, {
    input: input === null ? undefined : input,
    encoding: "utf8",
    timeout: timeoutMs,
    maxBuffer: DEFAULT_MAX_BUFFER,
    windowsHide: true,
    env: buildMinimalEnv(env),
  });
  if (res.error || res.status !== 0) {
    const raw = res.error?.message || (res.stderr || "").trim() || `exit ${res.status}`;
    return { ok: false, reason: sanitizeNativeError(raw) };
  }
  try {
    return { ok: true, data: JSON.parse(res.stdout), bin };
  } catch (err) {
    return { ok: false, reason: `invalid JSON from zcl-core: ${err.message}` };
  }
}

export function getNativeBackendInfo(env = process.env) {
  if (isNativeDisabled(env)) {
    return { enabled: false, binary: null, reason: "disabled_by_env" };
  }
  const override = env.ZCODE_LIGONG_NATIVE_BIN?.trim();
  if (override && !path.isAbsolute(override)) {
    return { enabled: false, binary: null, reason: "relative_override_rejected" };
  }
  const bin = resolveNativeBinary(env);
  if (!bin) {
    return { enabled: false, binary: null, reason: "not_built" };
  }
  const probe = runNativeJson(["version"], { env, timeoutMs: 3000 });
  if (!probe.ok) {
    return { enabled: false, binary: bin, reason: probe.reason };
  }
  return {
    enabled: true,
    binary: bin,
    overridden: Boolean(override),
    version: probe.data?.version || null,
    platform: probe.data?.platform || null,
    features: Array.isArray(probe.data?.features) ? probe.data.features : [],
  };
}
