import fs from "node:fs";
import path from "node:path";
import { ENV_KEYS } from "./constants.mjs";

const OFFICIAL_ZCODE_HOSTS = new Set([
  "zcode.z.ai",
  "open.bigmodel.cn",
  "api.z.ai",
]);

export function detectStaleBaseUrl(env = process.env, providerSummary = null) {
  const raw = env[ENV_KEYS.BASE_URL]?.trim();
  if (!raw) return null;
  let host;
  try {
    host = new URL(raw).host.toLowerCase();
  } catch {
    return { value: raw, reason: "invalid_url" };
  }
  const configuredHosts = new Set(
    (providerSummary?.providers || [])
      .filter((p) => p.enabled && p.baseUrl)
      .map((p) => {
        try {
          return new URL(p.baseUrl).host.toLowerCase();
        } catch {
          return null;
        }
      })
      .filter(Boolean)
  );
  if (OFFICIAL_ZCODE_HOSTS.has(host) && !configuredHosts.has(host)) {
    return { value: raw, host, reason: "stale_official_endpoint" };
  }
  return null;
}

export function buildEngineEnv({
  baseEnv = process.env,
  builtinConfigPath,
  mainFiles,
  ligongPaths,
  shareDb = false,
  providerSummary = null,
}) {
  const env = { ...baseEnv };
  const warnings = [];

  for (const key of Object.keys(env)) {
    if (key.startsWith("ZCODE_") && key !== ENV_KEYS.BASE_URL) {
      delete env[key];
    }
  }

  if (builtinConfigPath) {
    env[ENV_KEYS.BUILTIN_CONFIG] = builtinConfigPath;
    env[ENV_KEYS.BUILTIN_BUNDLED_CONFIG] = builtinConfigPath;
  }
  if (mainFiles?.personalProviderConfig) {
    env[ENV_KEYS.PERSONAL_CONFIG] = mainFiles.personalProviderConfig;
  }
  if (mainFiles?.credentialsFile) {
    env[ENV_KEYS.CREDENTIALS_FILE] = mainFiles.credentialsFile;
  }

  if (!shareDb && ligongPaths?.dbFile && ligongPaths?.root) {
    fs.mkdirSync(path.dirname(ligongPaths.dbFile), { recursive: true, mode: 0o700 });
    env[ENV_KEYS.DATA_BASE_DIR] = ligongPaths.root;
    env[ENV_KEYS.SESSION_DB_PATH] = ligongPaths.dbFile;
  }

  const stale = detectStaleBaseUrl(env, providerSummary);
  if (stale) {
    delete env[ENV_KEYS.BASE_URL];
    warnings.push(
      `Removed stale ${ENV_KEYS.BASE_URL}=${stale.value} (${stale.reason}).`
    );
  }

  return { env, warnings };
}
