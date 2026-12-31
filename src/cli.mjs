import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { startAcpServer } from "./acp.mjs";
import { APP_NAME, APP_VERSION, VALID_OUTPUTS, VALID_REASONING_LEVELS } from "./constants.mjs";
import { resolveEffectiveConfig, writeDefaultConfig } from "./config.mjs";
import { enrichStatsWithCost, exportTracesToOtel, loadPricingTable } from "./cost.mjs";
import { detectStaleBaseUrl } from "./env.mjs";
import { cancelJob, getJobStatus, listJobs, readJobLogs, startDetachedJob } from "./jobs.mjs";
import { getNativeBackendInfo } from "./native.mjs";
import { startMcpServer } from "./mcp.mjs";
import { formatModelString } from "./paths.mjs";
import { resolveRuntimeContext, runPrompt } from "./runner.mjs";
import { buildRuntimeDiagnostics } from "./runtime.mjs";
import { VALID_GROUP_BY } from "./shared/values.mjs";
import {
  computeTraceStats,
  listTraces,
  redactSecrets,
  resolveTraceFile,
  searchTraces,
  summarizeTraceFromFile,
} from "./trace.mjs";

const MAX_TIMEOUT_SEC = 2147483;
const MAX_STDIN_BYTES = 10 * 1024 * 1024;
const KNOWN_COMMANDS = new Set(["run", "doctor", "models", "config", "trace", "sessions", "inspect", "jobs", "mcp", "acp"]);
const CLI_BIN_PATH = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "bin", "zcode-ligong.mjs");
const DURATION_UNITS_MS = {
  ms: 1,
  s: 1000,
  m: 60 * 1000,
  h: 60 * 60 * 1000,
  d: 24 * 60 * 60 * 1000,
};

export function parseDurationMs(raw) {
  const s = String(raw || "").trim();
  const m = s.match(/^(\d+(?:\.\d+)?)(ms|s|m|h|d)$/i);
  if (!m) {
    throw new Error(`Invalid duration "${raw}". Use e.g. 30m, 24h, 7d, 45s.`);
  }
  const value = Number(m[1]);
  const unit = m[2].toLowerCase();
  const ms = Math.round(value * DURATION_UNITS_MS[unit]);
  if (!Number.isFinite(ms) || ms <= 0) {
    throw new Error(`Invalid positive duration "${raw}".`);
  }
  return ms;
}

const HELP_TEXT = `${APP_NAME} ${APP_VERSION}
Headless agent-oriented CLI for ZCode with isolated sessions and thinking/tool auditing.

Usage:
  ${APP_NAME} [run] -p <text|-> [options]
  ${APP_NAME} trace list [--json]
  ${APP_NAME} trace show <sessionId> [--thinking-only] [--tools-only] [--json]
  ${APP_NAME} trace search [--denied] [--tool <name>] [--model <substr>] [--status <status>] [--query <substr>] [--since <dur>] [--limit <n>] [--json]
  ${APP_NAME} trace stats [--since <dur>] [--group-by <model|profile|mode>] [--pricing <file>] [--json]
  ${APP_NAME} trace export --format otel [--since <dur>] [--limit <n>] [--pricing <file>] [--out <file>]
  ${APP_NAME} jobs <list|status|logs|cancel> [jobId] [--tail <bytes>] [--json]
  ${APP_NAME} inspect <sessionId> [--json]
  ${APP_NAME} sessions list [--json]
  ${APP_NAME} config <init|show|path> [--force]
  ${APP_NAME} models [--json]
  ${APP_NAME} doctor [--json]
  ${APP_NAME} mcp             [Auxiliary / NOT recommended] Stdio MCP server for special clients
  ${APP_NAME} acp             [Auxiliary / NOT recommended] Minimal stdio ACP v1 bridge (e.g. acpx)

Run options:
  -p, --prompt <text|->       Prompt text, or "-" to read from stdin
      --cwd <path>            Working directory for the session (default: cwd)
      --mode <mode>           plan | build | edit | guarded | yolo (default: plan)
      --model <spec>          <providerId>/<modelId>[#<reasoningLevel>]
      --reasoning <level>     disabled | low | medium | high | max
      --profile <name>        Named preset from config.json (reviewer, explorer, worker)
      --output <fmt>          text | json | jsonl (default: text)
      --show-thinking         Stream thinking deltas to stderr in text mode
      --resume <sessionId>    Resume an existing session
      --slot <name>           Isolated parallel slot name (separate lock & session DB)
      --max-tool-calls <n>    Circuit breaker: max tool calls per run (exit code 3)
      --max-tokens <n>        Circuit breaker: max usage tokens per run (exit code 3)
      --expect-json           Validate JSON response with one automatic repair turn
      --allow-tools <list>    Comma-separated tool allowlist
      --deny-tools <list>     Comma-separated tool denylist
      --allow-paths <list>    Comma-separated file path allowlist (globs/prefixes)
      --deny-paths <list>     Comma-separated file path denylist (globs/prefixes)
      --deny-cmd <pattern>    Deny Bash/shell commands matching regex (repeatable)
      --worktree              Run inside an isolated managed git worktree
      --base-ref <ref>        Base git ref for --worktree (default: HEAD)
      --gate <cmd>            Verification command to run after the turn
      --gate-timeout <sec>    Timeout for --gate in seconds (default: 120)
      --keep-worktree         Keep managed git worktree directory after run
      --keep-branch           Keep managed zcl/* git branch after run
      --node <path>           Explicit Node.js binary for ZCode engine (ZCODE_NODE)
      --extra-ca-certs <path> Explicit CA certificate file (NODE_EXTRA_CA_CERTS)
      --attach <file>         Attach image/PDF/text file (repeatable)
      --delivery <mode>       auto | startNow | queue | guide
      --pricing <file>        Offline JSON pricing table for cost estimation
      --max-cost-usd <n>      Circuit breaker: max estimated USD cost (exit code 3)
      --detach                Run in background and print job metadata
      --timeout <seconds>     Turn timeout in seconds (default: 300, max: ${MAX_TIMEOUT_SEC})
      --engine <path>         Custom ZCode CLI bundle path (.cjs)
      --builtin-config <path> Custom zcode-builtin.json path
      --config <path>         Custom zcode-ligong config.json path
      --share-db              Share main ~/.zcode/cli/db/db.sqlite instead of isolating
      --no-lock               Disable process-level concurrency lock
      --trust-project-config  Allow repos containing zcode.json / .zcode/config.json
  -h, --help                  Show help
  -v, --version               Show version

Note on MCP & ACP:
  "${APP_NAME} mcp" and "${APP_NAME} acp" are auxiliary bridges only (NOT recommended).
  Prefer invoking "${APP_NAME}" directly via CLI + JSONL + integrations/zcode-ligong/SKILL.md.
  Use "mcp" or "acp" only for clients that require those protocols directly.
`;

const FLAG_SPECS = {
  "-h": { key: "help", kind: "bool", value: true },
  "--help": { key: "help", kind: "bool", value: true },
  "-v": { key: "version", kind: "bool", value: true },
  "--version": { key: "version", kind: "bool", value: true },
  "--share-db": { key: "shareDb", kind: "bool", value: true },
  "--no-lock": { key: "lock", kind: "bool", value: false },
  "--trust-project-config": { key: "trustProjectConfig", kind: "bool", value: true },
  "--show-thinking": { key: "showThinking", kind: "bool", value: true },
  "--thinking-only": { key: "thinkingOnly", kind: "bool", value: true },
  "--tools-only": { key: "toolsOnly", kind: "bool", value: true },
  "--json": { key: "json", kind: "bool", value: true },
  "--force": { key: "force", kind: "bool", value: true },
  "--expect-json": { key: "expectJson", kind: "bool", value: true },
  "--worktree": { key: "worktree", kind: "bool", value: true },
  "--keep-worktree": { key: "keepWorktree", kind: "bool", value: true },
  "--keep-branch": { key: "keepBranch", kind: "bool", value: true },
  "--detach": { key: "detach", kind: "bool", value: true },
  "--denied": { key: "denied", kind: "bool", value: true },
  "-p": { key: "prompt", kind: "string" },
  "--prompt": { key: "prompt", kind: "string" },
  "--cwd": { key: "cwd", kind: "string" },
  "--mode": { key: "mode", kind: "string" },
  "--model": { key: "model", kind: "string" },
  "--reasoning": { key: "reasoning", kind: "string" },
  "--profile": { key: "profile", kind: "string" },
  "--output": { key: "output", kind: "string" },
  "--resume": { key: "resume", kind: "string" },
  "--slot": { key: "slot", kind: "string" },
  "--max-tool-calls": { key: "maxToolCalls", kind: "number" },
  "--max-tokens": { key: "maxTokens", kind: "number" },
  "--allow-tools": { key: "allowTools", kind: "csv" },
  "--deny-tools": { key: "denyTools", kind: "csv" },
  "--allow-paths": { key: "allowPaths", kind: "csv" },
  "--deny-paths": { key: "denyPaths", kind: "csv" },
  "--deny-cmd": { key: "denyCommandPatterns", kind: "list" },
  "--base-ref": { key: "baseRef", kind: "string" },
  "--gate": { key: "gate", kind: "string" },
  "--gate-timeout": { key: "gateTimeout", kind: "number" },
  "--node": { key: "nodeBin", kind: "string" },
  "--extra-ca-certs": { key: "extraCaCerts", kind: "string" },
  "--attach": { key: "attach", kind: "list" },
  "--delivery": { key: "delivery", kind: "string" },
  "--pricing": { key: "pricing", kind: "string" },
  "--max-cost-usd": { key: "maxCostUsd", kind: "number" },
  "--format": { key: "format", kind: "string" },
  "--out": { key: "out", kind: "string" },
  "--tail": { key: "tail", kind: "number" },
  "--timeout": { key: "timeout", kind: "number" },
  "--engine": { key: "engine", kind: "string" },
  "--builtin-config": { key: "builtinConfig", kind: "string" },
  "--config": { key: "config", kind: "string" },
  "--tool": { key: "tool", kind: "string" },
  "--status": { key: "status", kind: "string" },
  "--query": { key: "query", kind: "string" },
  "--since": { key: "since", kind: "string" },
  "--limit": { key: "limit", kind: "number" },
  "--group-by": { key: "groupBy", kind: "string" },
};

function splitCsv(raw) {
  return String(raw)
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
}

export function parseArgs(argv) {
  const positionals = [];
  const opts = {};
  let afterDoubleDash = false;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--") {
      afterDoubleDash = true;
      positionals.push(...argv.slice(i + 1));
      break;
    }

    let flag = arg;
    let inlineValue;
    const eqIdx = arg.startsWith("--") ? arg.indexOf("=") : -1;
    if (eqIdx !== -1) {
      flag = arg.slice(0, eqIdx);
      inlineValue = arg.slice(eqIdx + 1);
    }

    const spec = FLAG_SPECS[flag];
    if (spec) {
      if (spec.kind === "bool") {
        if (inlineValue !== undefined) throw new Error(`Option ${flag} does not accept a value.`);
        opts[spec.key] = spec.value;
        continue;
      }

      let rawVal = inlineValue;
      if (rawVal === undefined) {
        if (i + 1 >= argv.length) {
          throw new Error(`Option ${flag} requires a value.`);
        }
        const nextArg = argv[i + 1];
        if (flag !== "-p" && flag !== "--prompt" && nextArg !== "-" && nextArg.startsWith("-")) {
          throw new Error(`Option ${flag} requires a value (got flag "${nextArg}").`);
        }
        rawVal = nextArg;
        i++;
      }

      if (spec.kind === "string") {
        opts[spec.key] = rawVal;
      } else if (spec.kind === "number") {
        const n = Number(rawVal);
        if (!Number.isFinite(n)) throw new Error(`Option ${flag} requires a numeric value (got "${rawVal}").`);
        opts[spec.key] = n;
      } else if (spec.kind === "csv") {
        opts[spec.key] = [...(opts[spec.key] || []), ...splitCsv(rawVal)];
      } else if (spec.kind === "list") {
        opts[spec.key] = [...(opts[spec.key] || []), rawVal];
      }
      continue;
    }

    if (arg.startsWith("-") && arg !== "-") {
      throw new Error(`Unknown option: ${arg}`);
    }
    positionals.push(arg);
  }

  return { positionals, opts, afterDoubleDash };
}

async function readStdin() {
  const chunks = [];
  let total = 0;
  for await (const chunk of process.stdin) {
    total += chunk.length;
    if (total > MAX_STDIN_BYTES) {
      throw new Error(`Stdin exceeds maximum allowed size (${MAX_STDIN_BYTES} bytes).`);
    }
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString("utf8");
}

function handleDoctor(opts) {
  const ctx = resolveRuntimeContext({ cli: opts });
  const stale = detectStaleBaseUrl(process.env, ctx.providerSummary);
  const nativeBackend = getNativeBackendInfo(process.env);
  const runtime = buildRuntimeDiagnostics({
    enginePath: ctx.enginePath,
    env: process.env,
    explicitNode: ctx.cfg.nodeBin || undefined,
  });
  const report = {
    name: APP_NAME,
    version: APP_VERSION,
    node: process.version,
    platform: process.platform,
    enginePath: ctx.enginePath,
    engineExists: Boolean(ctx.enginePath && fs.existsSync(ctx.enginePath)),
    builtinConfigPath: ctx.builtinConfigPath,
    builtinConfigExists: Boolean(ctx.builtinConfigPath && fs.existsSync(ctx.builtinConfigPath)),
    personalProviderConfig: ctx.mainFiles.personalProviderConfig,
    personalProviderConfigExists: fs.existsSync(ctx.mainFiles.personalProviderConfig),
    credentialsFile: ctx.mainFiles.credentialsFile,
    credentialsFileExists: fs.existsSync(ctx.mainFiles.credentialsFile),
    defaultModel: formatModelString(ctx.modelSelection),
    defaultMode: ctx.mode,
    isolatedDb: !ctx.cfg.shareDb,
    sessionDbPath: ctx.cfg.shareDb ? ctx.mainFiles.mainSessionDb : ctx.cfg.ligongPaths.dbFile,
    tracesDir: ctx.cfg.ligongPaths.tracesDir,
    configFile: ctx.cfg.configFile,
    configFileExists: fs.existsSync(ctx.cfg.configFile),
    profiles: Object.keys(ctx.cfg.profiles),
    staleBaseUrl: redactSecrets(stale),
    nativeBackend,
    runtime,
  };

  if (opts.json) {
    process.stdout.write(JSON.stringify(report, null, 2) + "\n");
  } else {
    const mark = (ok) => (ok ? "[OK]" : "[MISSING]");
    const lines = [
      `${APP_NAME} ${APP_VERSION} (node ${report.node}, ${report.platform})`,
      `${mark(report.engineExists)} engine: ${report.enginePath || "not found"}`,
      `${mark(report.builtinConfigExists)} builtin-config: ${report.builtinConfigPath || "not found"}`,
      `${mark(report.personalProviderConfigExists)} provider-config: ${report.personalProviderConfig}`,
      `${mark(report.credentialsFileExists)} credentials: ${report.credentialsFile}`,
      `[INFO] default model: ${report.defaultModel || "unset"}`,
      `[INFO] default mode: ${report.defaultMode}`,
      `[INFO] session db (${report.isolatedDb ? "isolated" : "shared"}): ${report.sessionDbPath}`,
      `[INFO] traces dir: ${report.tracesDir}`,
      `[INFO] profiles: ${report.profiles.join(", ")}`,
      `[INFO] rust helper: ${nativeBackend.enabled ? `enabled (${nativeBackend.binary}, features=${nativeBackend.features.join(",")})` : `fallback (${nativeBackend.reason})`}`,
      `${mark(runtime.node.ok)} engine runtime: ${runtime.node.ok ? `${runtime.node.version} (${runtime.node.nodePath}, source=${runtime.node.source})` : runtime.node.reason}`,
      `[INFO] proxy env: ${runtime.proxy.active ? "configured" : "none"}${runtime.proxy.systemProxy ? ` (system: ${runtime.proxy.systemProxy.server})` : ""}`,
    ];
    if (runtime.tls.configuredCaFile) {
      lines.push(
        `${mark(runtime.tls.configuredExists)} extra ca certs: ${runtime.tls.configuredCaFile}`
      );
    }
    if (runtime.node.warning) {
      lines.push(`[WARN] runtime: ${runtime.node.warning}`);
    }
    if (runtime.tls.warning) {
      lines.push(`[WARN] tls: ${runtime.tls.warning}`);
    }
    if (report.staleBaseUrl) {
      lines.push(`[WARN] stale ZCODE_BASE_URL detected: ${report.staleBaseUrl.value} (${report.staleBaseUrl.reason})`);
    }
    process.stdout.write(lines.join("\n") + "\n");
  }
  return report.engineExists && report.builtinConfigExists ? 0 : 1;
}

function handleModels(opts) {
  const ctx = resolveRuntimeContext({ cli: opts });
  const payload = {
    activeModel: formatModelString(ctx.modelSelection),
    providers: redactSecrets(ctx.providerSummary.providers),
  };
  if (opts.json) {
    process.stdout.write(JSON.stringify(payload, null, 2) + "\n");
    return 0;
  }
  process.stdout.write(`Active model: ${payload.activeModel || "unset"}\n`);
  for (const p of payload.providers) {
    process.stdout.write(`- ${p.id} (${p.label}) enabled=${p.enabled} baseUrl=${p.baseUrl || "-"}\n`);
  }
  return 0;
}

function handleConfig(sub, opts) {
  const ctx = resolveRuntimeContext({ cli: opts });
  const action = sub || "show";
  if (action === "path") {
    process.stdout.write(ctx.cfg.configFile + "\n");
    return 0;
  }
  if (action === "init") {
    const res = writeDefaultConfig(ctx.cfg.configFile, { force: Boolean(opts.force) });
    process.stdout.write(
      res.created
        ? `Created config: ${res.path}\n`
        : `Config already exists: ${res.path} (pass --force to overwrite)\n`
    );
    return 0;
  }
  if (action === "show") {
    process.stdout.write(JSON.stringify(redactSecrets(ctx.cfg), null, 2) + "\n");
    return 0;
  }
  throw new Error(`Unknown config subcommand: ${action}. Use init | show | path.`);
}

function printTraceSummary(summary, opts) {
  if (opts.json) {
    if (opts.thinkingOnly) {
      process.stdout.write(JSON.stringify({ sessionId: summary.sessionId, reasoning: summary.reasoning }, null, 2) + "\n");
    } else if (opts.toolsOnly) {
      process.stdout.write(JSON.stringify({ sessionId: summary.sessionId, toolCalls: summary.toolCalls }, null, 2) + "\n");
    } else {
      process.stdout.write(JSON.stringify(summary, null, 2) + "\n");
    }
    return;
  }

  if (opts.thinkingOnly) {
    process.stdout.write((summary.reasoning || "(no thinking captured)") + "\n");
    return;
  }

  if (opts.toolsOnly) {
    if (summary.toolCalls.length === 0) {
      process.stdout.write("(no tool calls)\n");
      return;
    }
    for (const t of summary.toolCalls) {
      process.stdout.write(
        `- [${t.status}] ${t.name} (${t.durationMs ?? "-"}ms)\n` +
          `  input:  ${JSON.stringify(t.input)}\n` +
          `  output: ${JSON.stringify(t.output)}\n`
      );
    }
    return;
  }

  const lines = [
    `Session:  ${summary.sessionId}`,
    `Model:    ${summary.model || "-"}`,
    `Mode:     ${summary.mode || "-"}`,
    `Profile:  ${summary.profile || "-"}`,
    `Status:   ${summary.stopReason}`,
    `Duration: ${summary.durationMs ?? "-"}ms`,
    `Isolated: ${summary.isolatedDb}`,
    `Tools:    ${summary.toolCalls.length}`,
    `Errors:   ${summary.errors.length}`,
  ];
  if (summary.usage) {
    lines.push(`Usage:    ${JSON.stringify(summary.usage)}`);
  }
  lines.push("", "--- Thinking ---", summary.reasoning || "(none)");
  lines.push("", "--- Tool Calls ---");
  if (summary.toolCalls.length === 0) {
    lines.push("(none)");
  } else {
    for (const t of summary.toolCalls) {
      lines.push(`- [${t.status}] ${t.name} (${t.durationMs ?? "-"}ms) input=${JSON.stringify(t.input)}`);
    }
  }
  if (summary.permissionDecisions.length > 0) {
    lines.push("", "--- Permissions ---");
    for (const p of summary.permissionDecisions) {
      lines.push(`- ${p.decision}: ${p.toolName} (${p.reason})`);
    }
  }
  lines.push("", "--- Response ---", summary.response || "(none)");
  process.stdout.write(lines.join("\n") + "\n");
}

function handleTraceList(tracesDir, opts) {
  const items = listTraces(tracesDir);
  if (opts.json) {
    process.stdout.write(JSON.stringify(items, null, 2) + "\n");
    return 0;
  }
  if (items.length === 0) {
    process.stdout.write("No traces recorded yet.\n");
    return 0;
  }
  for (const it of items) {
    process.stdout.write(
      `${it.sessionId}  ${it.status.padEnd(10)}  ${String(it.mode || "-").padEnd(7)}  tools=${it.toolCount}  think=${it.thinkingChars}  ${it.model || "-"}\n`
    );
  }
  return 0;
}

function handleTraceShow(tracesDir, cmd, target, opts) {
  if (!target) throw new Error("Missing <sessionId>.");
  const file = resolveTraceFile(tracesDir, target);
  if (!file) throw new Error(`Trace not found for session: ${target}`);
  const summary = summarizeTraceFromFile(file);
  if (cmd === "inspect" && !opts.json) {
    const thinkingPreview = summary.reasoning ? summary.reasoning.slice(0, 400) : "(none)";
    const lines = [
      `Inspect ${summary.sessionId} [${summary.stopReason}] mode=${summary.mode} model=${summary.model}`,
      `tools=${summary.toolCalls.length} permissions=${summary.permissionDecisions.length} errors=${summary.errors.length} duration=${summary.durationMs ?? "-"}ms`,
      `thinking_preview: ${thinkingPreview.replace(/\s+/g, " ")}`,
      `response_preview: ${(summary.response || "(none)").slice(0, 300).replace(/\s+/g, " ")}`,
    ];
    process.stdout.write(lines.join("\n") + "\n");
    return 0;
  }
  printTraceSummary(summary, opts);
  return 0;
}

function handleTraceSearch(tracesDir, opts) {
  const sinceMs = opts.since ? Date.now() - parseDurationMs(opts.since) : undefined;
  if (opts.limit !== undefined && (!Number.isInteger(opts.limit) || opts.limit <= 0)) {
    throw new Error(`Invalid --limit value: ${opts.limit} (must be a positive integer).`);
  }
  const items = searchTraces(
    tracesDir,
    {
      denied: Boolean(opts.denied),
      tool: opts.tool,
      model: opts.model,
      status: opts.status,
      query: opts.query,
      sinceMs,
      limit: opts.limit,
    },
    process.env
  );
  if (opts.json) {
    process.stdout.write(JSON.stringify(items, null, 2) + "\n");
    return 0;
  }
  if (items.length === 0) {
    process.stdout.write("No matching traces found.\n");
    return 0;
  }
  for (const it of items) {
    process.stdout.write(
      `${it.sessionId}  ${String(it.status || "-").padEnd(10)}  ${String(it.mode || "-").padEnd(7)}  tools=${it.toolCount}  denied=${it.deniedCount}  think=${it.thinkingChars}  ${it.model || "-"}\n`
    );
  }
  return 0;
}

function handleTraceStats(tracesDir, cfg, opts) {
  const sinceMs = opts.since ? Date.now() - parseDurationMs(opts.since) : undefined;
  if (opts.groupBy && !VALID_GROUP_BY.has(opts.groupBy)) {
    throw new Error(`Invalid --group-by value "${opts.groupBy}". Allowed: model, profile, mode.`);
  }
  const rawStats = computeTraceStats(
    tracesDir,
    {
      sinceMs,
      groupBy: opts.groupBy,
    },
    process.env
  );
  const pricingTable = loadPricingTable(opts.pricing || cfg.pricingFile, cfg.pricing);
  const stats = enrichStatsWithCost(rawStats, pricingTable);
  if (opts.json) {
    process.stdout.write(JSON.stringify(stats, null, 2) + "\n");
    return 0;
  }
  const hitPct = `${Math.round((stats.cacheHitRate || 0) * 1000) / 10}%`;
  const costLabel =
    stats.totalCostUsd !== null && stats.totalCostUsd !== undefined
      ? `$${stats.totalCostUsd} (priced=${stats.pricedRuns}, unpriced=${stats.unpricedRuns})`
      : `n/a (unpriced=${stats.unpricedRuns})`;
  const lines = [
    `Runs:       ${stats.totalRuns} (succeeded=${stats.succeeded}, failed=${stats.failed}, incomplete=${stats.incomplete})`,
    `Tokens:     in=${stats.totalInputTokens} out=${stats.totalOutputTokens} cacheRead=${stats.totalCacheReadTokens} (hit=${hitPct})`,
    `Cost:       ${costLabel}`,
    `AvgDur:     ${Math.round(stats.avgDurationMs || 0)}ms`,
    `ToolCalls:  ${stats.totalToolCalls} (denied=${stats.totalDenied})`,
  ];
  if (Array.isArray(stats.groups) && stats.groups.length > 0) {
    lines.push("", `--- By ${opts.groupBy || "model"} ---`);
    for (const g of stats.groups) {
      const gHit = `${Math.round((g.cacheHitRate || 0) * 1000) / 10}%`;
      lines.push(
        `${String(g.key).padEnd(28)}  runs=${g.runs}  ok=${g.succeeded}  fail=${g.failed}  in=${g.inputTokens}  out=${g.outputTokens}  hit=${gHit}  avg=${Math.round(g.avgDurationMs || 0)}ms`
      );
    }
  }
  process.stdout.write(lines.join("\n") + "\n");
  return 0;
}

function handleTraceExport(tracesDir, cfg, opts) {
  const fmt = String(opts.format || "otel").toLowerCase();
  if (fmt !== "otel") {
    throw new Error(`Unsupported trace export format "${fmt}". Allowed: otel.`);
  }
  const sinceMs = opts.since ? Date.now() - parseDurationMs(opts.since) : undefined;
  const items = searchTraces(tracesDir, { sinceMs, limit: opts.limit }, process.env);
  const summaries = items.map((it) => summarizeTraceFromFile(it.file, process.env));
  const pricingTable = loadPricingTable(opts.pricing || cfg.pricingFile, cfg.pricing);
  const payload = exportTracesToOtel(summaries, {
    serviceName: APP_NAME,
    serviceVersion: APP_VERSION,
    pricingTable,
  });
  const text = JSON.stringify(payload, null, 2) + "\n";
  if (opts.out) {
    fs.writeFileSync(path.resolve(opts.out), text, "utf8");
    process.stdout.write(`Exported ${summaries.length} trace(s) to ${path.resolve(opts.out)}\n`);
  } else {
    process.stdout.write(text);
  }
  return 0;
}

function handleTraceOrSessions(cmd, sub, arg, opts) {
  const cfg = resolveEffectiveConfig({ cli: { config: opts.config } });
  const tracesDir = cfg.ligongPaths.tracesDir;
  const action = cmd === "inspect" ? "show" : sub || "list";
  const target = cmd === "inspect" ? sub : arg;

  if (action === "list") return handleTraceList(tracesDir, opts);
  if (action === "show") return handleTraceShow(tracesDir, cmd, target, opts);
  if (action === "search" && cmd === "trace") return handleTraceSearch(tracesDir, opts);
  if (action === "stats" && cmd === "trace") return handleTraceStats(tracesDir, cfg, opts);
  if (action === "export" && cmd === "trace") return handleTraceExport(tracesDir, cfg, opts);

  throw new Error(
    cmd === "trace"
      ? `Unknown trace subcommand: ${action}. Use list | show | search | stats | export.`
      : `Unknown ${cmd} subcommand: ${action}. Use list | show.`
  );
}

export function stripDetachFlag(argv) {
  const out = [];
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--") {
      out.push(...argv.slice(i));
      break;
    }
    if (arg === "--detach") {
      continue;
    }
    out.push(arg);
    const eqIdx = arg.startsWith("--") ? arg.indexOf("=") : -1;
    const flag = eqIdx === -1 ? arg : arg.slice(0, eqIdx);
    const spec = FLAG_SPECS[flag];
    if (spec && spec.kind !== "bool" && eqIdx === -1 && i + 1 < argv.length) {
      i += 1;
      out.push(argv[i]);
    }
  }
  return out;
}

function handleJobs(sub, target, opts) {
  const cfg = resolveEffectiveConfig({ cli: { config: opts.config } });
  const rootDir = cfg.ligongPaths.root;
  const action = sub || "list";

  if (action === "list") {
    const items = listJobs(rootDir);
    if (opts.json) {
      process.stdout.write(JSON.stringify(items, null, 2) + "\n");
      return 0;
    }
    if (items.length === 0) {
      process.stdout.write("No background jobs recorded.\n");
      return 0;
    }
    for (const j of items) {
      process.stdout.write(`${j.jobId}  ${String(j.status).padEnd(10)}  pid=${j.pid}  slot=${j.slot || "-"}  ${j.startedAt}\n`);
    }
    return 0;
  }

  if (!target) throw new Error(`Missing <jobId> for "jobs ${action}".`);
  if (action === "status") {
    const job = getJobStatus(rootDir, target);
    process.stdout.write(
      opts.json
        ? JSON.stringify(job, null, 2) + "\n"
        : `${job.jobId}  status=${job.status}  pid=${job.pid}  log=${job.logFile}\n`
    );
    return 0;
  }
  if (action === "logs") {
    const tailBytes = opts.tail !== undefined ? opts.tail : 16384;
    const text = readJobLogs(rootDir, target, { tailBytes });
    process.stdout.write(text);
    if (text && !text.endsWith("\n")) process.stdout.write("\n");
    return 0;
  }
  if (action === "cancel") {
    const job = cancelJob(rootDir, target);
    process.stdout.write(
      opts.json
        ? JSON.stringify(job, null, 2) + "\n"
        : `Cancelled job ${job.jobId} (status=${job.status})\n`
    );
    return 0;
  }
  throw new Error(`Unknown jobs subcommand: ${action}. Use list | status | logs | cancel.`);
}

export async function main(argv = process.argv.slice(2)) {
  try {
    const { positionals, opts, afterDoubleDash } = parseArgs(argv);

    if (opts.version) {
      process.stdout.write(`${APP_VERSION}\n`);
      return 0;
    }
    if (opts.help || (positionals.length === 0 && opts.prompt === undefined)) {
      process.stdout.write(HELP_TEXT);
      return 0;
    }

    if (opts.output && !VALID_OUTPUTS.includes(opts.output)) {
      throw new Error(`Invalid output format "${opts.output}". Allowed: ${VALID_OUTPUTS.join(", ")}`);
    }
    if (opts.reasoning && !VALID_REASONING_LEVELS.includes(opts.reasoning)) {
      throw new Error(`Invalid reasoning level "${opts.reasoning}". Allowed: ${VALID_REASONING_LEVELS.join(", ")}`);
    }
    if (opts.timeout !== undefined && (!Number.isFinite(opts.timeout) || opts.timeout <= 0 || opts.timeout > MAX_TIMEOUT_SEC)) {
      throw new Error(`Invalid --timeout value: ${opts.timeout} (must be between 1 and ${MAX_TIMEOUT_SEC})`);
    }
    if (opts.maxToolCalls !== undefined && (!Number.isInteger(opts.maxToolCalls) || opts.maxToolCalls <= 0)) {
      throw new Error(`Invalid --max-tool-calls value: ${opts.maxToolCalls} (must be a positive integer)`);
    }
    if (opts.maxTokens !== undefined && (!Number.isInteger(opts.maxTokens) || opts.maxTokens <= 0)) {
      throw new Error(`Invalid --max-tokens value: ${opts.maxTokens} (must be a positive integer)`);
    }

    const first = positionals[0];
    if (first && !KNOWN_COMMANDS.has(first) && !afterDoubleDash && opts.prompt === undefined) {
      throw new Error(`Unknown command "${first}". Use one of: ${[...KNOWN_COMMANDS].join(", ")} (or pass -p <text>).`);
    }

    const cmd = first && KNOWN_COMMANDS.has(first) ? first : "run";
    if (cmd === "doctor") return handleDoctor(opts);
    if (cmd === "models") return handleModels(opts);
    if (cmd === "config") return handleConfig(positionals[1], opts);
    if (cmd === "mcp") {
      await startMcpServer();
      return 0;
    }
    if (cmd === "acp") {
      await startAcpServer();
      return 0;
    }
    if (cmd === "jobs") {
      return handleJobs(positionals[1], positionals[2], opts);
    }
    if (cmd === "trace" || cmd === "sessions" || cmd === "inspect") {
      return handleTraceOrSessions(cmd, positionals[1], positionals[2], opts);
    }

    if (opts.detach) {
      if (opts.prompt === "-") {
        throw new Error("--detach cannot be used with stdin prompt (-p -). Pass the prompt text directly.");
      }
      const cfg = resolveEffectiveConfig({ cli: opts });
      const childArgs = stripDetachFlag(argv);
      const job = startDetachedJob({
        rootDir: cfg.ligongPaths.root,
        binPath: CLI_BIN_PATH,
        args: childArgs,
        cwd: opts.cwd || process.cwd(),
        env: process.env,
        slot: cfg.slot || null,
        meta: { mode: cfg.mode, profile: cfg.profileName || null },
      });
      if (opts.json || opts.output === "json") {
        process.stdout.write(JSON.stringify(job, null, 2) + "\n");
      } else {
        process.stdout.write(`Started job ${job.jobId} (pid=${job.pid}, log=${job.logFile})\n`);
      }
      return 0;
    }

    let prompt = opts.prompt;
    if (cmd === "run" && prompt === undefined && first === "run" && positionals[1]) {
      prompt = positionals.slice(1).join(" ");
    } else if (prompt === undefined && afterDoubleDash && positionals.length > 0) {
      prompt = positionals.join(" ");
    }
    if (prompt === "-") {
      prompt = await readStdin();
    }
    if (!prompt || !prompt.trim()) {
      throw new Error("Missing prompt. Use -p <text> or pipe stdin with -p -.");
    }

    const { exitCode } = await runPrompt({
      prompt: prompt.trim(),
      cwd: opts.cwd || process.cwd(),
      resume: opts.resume || null,
      cli: opts,
    });
    return exitCode;
  } catch (err) {
    process.stderr.write(`[ERROR] ${err.message}\n`);
    return 1;
  }
}
