import fs from "node:fs";
import { APP_NAME, APP_VERSION, VALID_OUTPUTS, VALID_REASONING_LEVELS } from "./constants.mjs";
import { writeDefaultConfig } from "./config.mjs";
import { detectStaleBaseUrl } from "./env.mjs";
import { getNativeBackendInfo } from "./native.mjs";
import { formatModelString } from "./paths.mjs";
import { resolveRuntimeContext, runPrompt } from "./runner.mjs";
import { listTraces, redactSecrets, resolveTraceFile, summarizeTraceFromFile } from "./trace.mjs";

const MAX_TIMEOUT_SEC = 2147483;
const MAX_STDIN_BYTES = 10 * 1024 * 1024;
const KNOWN_COMMANDS = new Set(["run", "doctor", "models", "config", "trace", "sessions", "inspect"]);

const HELP_TEXT = `${APP_NAME} ${APP_VERSION}
Headless agent-oriented CLI for ZCode with isolated sessions and thinking/tool auditing.

Usage:
  ${APP_NAME} [run] -p <text|-> [options]
  ${APP_NAME} trace list [--json]
  ${APP_NAME} trace show <sessionId> [--thinking-only] [--tools-only] [--json]
  ${APP_NAME} inspect <sessionId> [--json]
  ${APP_NAME} sessions list [--json]
  ${APP_NAME} config <init|show|path> [--force]
  ${APP_NAME} models [--json]
  ${APP_NAME} doctor [--json]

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
      --allow-tools <list>    Comma-separated tool allowlist
      --deny-tools <list>     Comma-separated tool denylist
      --deny-cmd <pattern>    Deny Bash/shell commands matching regex (repeatable)
      --timeout <seconds>     Turn timeout in seconds (default: 300, max: ${MAX_TIMEOUT_SEC})
      --engine <path>         Custom ZCode CLI bundle path (.cjs)
      --builtin-config <path> Custom zcode-builtin.json path
      --config <path>         Custom zcode-ligong config.json path
      --share-db              Share main ~/.zcode/cli/db/db.sqlite instead of isolating
      --no-lock               Disable process-level concurrency lock
      --trust-project-config  Allow repos containing zcode.json / .zcode/config.json
  -h, --help                  Show help
  -v, --version               Show version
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
  "-p": { key: "prompt", kind: "string" },
  "--prompt": { key: "prompt", kind: "string" },
  "--cwd": { key: "cwd", kind: "string" },
  "--mode": { key: "mode", kind: "string" },
  "--model": { key: "model", kind: "string" },
  "--reasoning": { key: "reasoning", kind: "string" },
  "--profile": { key: "profile", kind: "string" },
  "--output": { key: "output", kind: "string" },
  "--resume": { key: "resume", kind: "string" },
  "--allow-tools": { key: "allowTools", kind: "csv" },
  "--deny-tools": { key: "denyTools", kind: "csv" },
  "--deny-cmd": { key: "denyCommandPatterns", kind: "list" },
  "--timeout": { key: "timeout", kind: "number" },
  "--engine": { key: "engine", kind: "string" },
  "--builtin-config": { key: "builtinConfig", kind: "string" },
  "--config": { key: "config", kind: "string" },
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
    ];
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

function handleTraceOrSessions(cmd, sub, arg, opts) {
  const ctx = resolveRuntimeContext({ cli: opts });
  const tracesDir = ctx.cfg.ligongPaths.tracesDir;
  const action = cmd === "inspect" ? "show" : sub || "list";
  const target = cmd === "inspect" ? sub : arg;

  if (action === "list") {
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

  if (action === "show") {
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

  throw new Error(`Unknown ${cmd} subcommand: ${action}. Use list | show.`);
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

    const first = positionals[0];
    if (first && !KNOWN_COMMANDS.has(first) && !afterDoubleDash && opts.prompt === undefined) {
      throw new Error(`Unknown command "${first}". Use one of: ${[...KNOWN_COMMANDS].join(", ")} (or pass -p <text>).`);
    }

    const cmd = first && KNOWN_COMMANDS.has(first) ? first : "run";
    if (cmd === "doctor") return handleDoctor(opts);
    if (cmd === "models") return handleModels(opts);
    if (cmd === "config") return handleConfig(positionals[1], opts);
    if (cmd === "trace" || cmd === "sessions" || cmd === "inspect") {
      return handleTraceOrSessions(cmd, positionals[1], positionals[2], opts);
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
