import os from "node:os";
import path from "node:path";
import { APP_NAME, APP_VERSION } from "./cli-help.mjs";

export { APP_NAME, APP_VERSION };

export const VALID_MODES = ["plan", "build", "edit", "guarded", "yolo"];
export const VALID_OUTPUTS = ["text", "json", "jsonl"];
export const VALID_REASONING_LEVELS = ["disabled", "low", "medium", "high", "max"];

export function getHomeDir() {
  return os.homedir();
}

export function getDefaultLigongDir(env = process.env) {
  return env.ZCODE_LIGONG_HOME?.trim() || path.join(getHomeDir(), ".zcode-ligong");
}

export function getDefaultMainZCodeDataDir(env = process.env) {
  return env.ZCODE_MAIN_HOME?.trim() || path.join(getHomeDir(), ".zcode");
}

export const ENV_KEYS = {
  BUILTIN_CONFIG: "ZCODE_BUILTIN_PROVIDER_CONFIG_FILE",
  BUILTIN_BUNDLED_CONFIG: "ZCODE_BUILTIN_PROVIDER_BUNDLED_CONFIG_FILE",
  PERSONAL_CONFIG: "ZCODE_PERSONAL_PROVIDER_CONFIG_FILE",
  CREDENTIALS_FILE: "ZCODE_CREDENTIALS_FILE",
  DATA_BASE_DIR: "ZCODE_DATA_BASE_DIR",
  SESSION_DB_PATH: "ZCODE_SESSION_DB_PATH",
  BASE_URL: "ZCODE_BASE_URL",
};
