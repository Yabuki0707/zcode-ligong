import fs from "node:fs";

export function loadServerConfig(configPath = "config/app.json") {
  const raw = JSON.parse(fs.readFileSync(configPath, "utf8"));
  return {
    host: raw.host,
    port: raw.port,
    tls: Boolean(raw.tls),
    debug: Boolean(raw.debug),
    corsOrigin: raw.corsOrigin,
    requestTimeoutMs: raw.requestTimeoutMs,
  };
}
