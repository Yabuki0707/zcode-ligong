import path from "node:path";
import { fileURLToPath } from "node:url";
import { APP_VERSION, HELP_TEXT, MAX_TIMEOUT_SEC } from "./cli-help.mjs";
import { parseDurationMs } from "./cli-commands.mjs";

export { parseDurationMs };

const MAX_STDIN_BYTES = 10 * 1024 * 1024;
const KNOWN_COMMANDS = new Set([
  "run",
  "doctor",
  "models",
  "config",
  "trace",
  "sessions",
  "inspect",
  "jobs",
  "worktree",
  "mcp",
  "acp",
]);
const CLI_BIN_PATH = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "bin", "zcode-ligong.mjs");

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
  "--resume-last": { key: "resumeLast", kind: "bool", value: true },
  "--dry-run": { key: "dryRun", kind: "bool", value: true },
  "--stat": { key: "stat", kind: "bool", value: true },
  "--delete-branch": { key: "deleteBranch", kind: "bool", value: true },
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
  "--json-schema": { key: "jsonSchema", kind: "string" },
  "--retries": { key: "retries", kind: "number" },
  "--source": { key: "source", kind: "string" },
  "--instructions": { key: "instructions", kind: "string" },
  "--input-id": { key: "inputId", kind: "string" },
  "--revision": { key: "revision", kind: "number" },
  "--poll-ms": { key: "pollMs", kind: "number" },
  "--older-than": { key: "olderThan", kind: "string" },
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

function validateNumericOptions(opts) {
  if (opts.timeout !== undefined && (!Number.isFinite(opts.timeout) || opts.timeout <= 0 || opts.timeout > MAX_TIMEOUT_SEC)) {
    throw new Error(`Invalid --timeout value: ${opts.timeout} (must be between 1 and ${MAX_TIMEOUT_SEC})`);
  }
  if (opts.maxToolCalls !== undefined && (!Number.isInteger(opts.maxToolCalls) || opts.maxToolCalls <= 0)) {
    throw new Error(`Invalid --max-tool-calls value: ${opts.maxToolCalls} (must be a positive integer)`);
  }
  if (opts.maxTokens !== undefined && (!Number.isInteger(opts.maxTokens) || opts.maxTokens <= 0)) {
    throw new Error(`Invalid --max-tokens value: ${opts.maxTokens} (must be a positive integer)`);
  }
  if (opts.retries !== undefined && (!Number.isInteger(opts.retries) || opts.retries < 0 || opts.retries > 10)) {
    throw new Error(`Invalid --retries value: ${opts.retries} (must be an integer between 0 and 10)`);
  }
  if (opts.gateTimeout !== undefined && (!Number.isFinite(opts.gateTimeout) || opts.gateTimeout <= 0 || opts.gateTimeout > MAX_TIMEOUT_SEC)) {
    throw new Error(`Invalid --gate-timeout value: ${opts.gateTimeout} (must be between 1 and ${MAX_TIMEOUT_SEC})`);
  }
  if (opts.maxCostUsd !== undefined && (!Number.isFinite(opts.maxCostUsd) || opts.maxCostUsd <= 0)) {
    throw new Error(`Invalid --max-cost-usd value: ${opts.maxCostUsd} (must be a positive number)`);
  }
}

export async function main(argv = process.argv.slice(2)) {
  try {
    const { positionals, opts, afterDoubleDash } = parseArgs(argv);

    if (opts.version) {
      process.stdout.write(`${APP_VERSION}\n`);
      return 0;
    }
    if (opts.help || (positionals.length === 0 && opts.prompt === undefined && !opts.detach)) {
      process.stdout.write(HELP_TEXT);
      return 0;
    }

    if (opts.output || opts.reasoning) {
      const { VALID_OUTPUTS, VALID_REASONING_LEVELS } = await import("./constants.mjs");
      if (opts.output && !VALID_OUTPUTS.includes(opts.output)) {
        throw new Error(`Invalid output format "${opts.output}". Allowed: ${VALID_OUTPUTS.join(", ")}`);
      }
      if (opts.reasoning && !VALID_REASONING_LEVELS.includes(opts.reasoning)) {
        throw new Error(`Invalid reasoning level "${opts.reasoning}". Allowed: ${VALID_REASONING_LEVELS.join(", ")}`);
      }
    }
    validateNumericOptions(opts);
    if (opts.resume && opts.resumeLast) {
      throw new Error("Cannot use --resume and --resume-last together.");
    }

    const first = positionals[0];
    if (first && !KNOWN_COMMANDS.has(first) && !afterDoubleDash && opts.prompt === undefined) {
      throw new Error(`Unknown command "${first}". Use one of: ${[...KNOWN_COMMANDS].join(", ")} (or pass -p <text>).`);
    }

    const cmd = first && KNOWN_COMMANDS.has(first) ? first : "run";
    if (cmd === "mcp") {
      const { startMcpServer } = await import("./mcp.mjs");
      await startMcpServer();
      return 0;
    }
    if (cmd === "acp") {
      const { startAcpServer } = await import("./acp.mjs");
      await startAcpServer();
      return 0;
    }
    if (cmd !== "run") {
      const commands = await import("./cli-commands.mjs");
      if (cmd === "doctor") return await commands.handleDoctor(opts);
      if (cmd === "models") return await commands.handleModels(opts);
      if (cmd === "config") return await commands.handleConfig(positionals[1], opts);
      if (cmd === "jobs") return await commands.handleJobs(positionals[1], positionals[2], opts);
      if (cmd === "worktree") return await commands.handleWorktree(positionals[1], positionals[2], opts);
      return await commands.handleTraceOrSessions(cmd, positionals[1], positionals[2], positionals[3], opts);
    }

    let prompt = opts.prompt;
    if (prompt === undefined && first === "run" && positionals[1]) {
      prompt = positionals.slice(1).join(" ");
    } else if (prompt === undefined && afterDoubleDash && positionals.length > 0) {
      prompt = positionals.join(" ");
    }
    if (opts.detach) {
      if (opts.prompt === "-") {
        throw new Error("--detach cannot be used with stdin prompt (-p -). Pass the prompt text directly.");
      }
      if (!prompt || !prompt.trim()) {
        throw new Error("Missing prompt for --detach. Use -p <text>.");
      }
      const [{ resolveEffectiveConfig }, { startDetachedJob }] = await Promise.all([
        import("./config.mjs"),
        import("./jobs.mjs"),
      ]);
      const cfg = resolveEffectiveConfig({ cli: opts });
      const job = startDetachedJob({
        rootDir: cfg.ligongPaths.root,
        binPath: CLI_BIN_PATH,
        args: stripDetachFlag(argv),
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

    if (prompt === "-") {
      prompt = await readStdin();
    }
    if (!prompt || !prompt.trim()) {
      throw new Error("Missing prompt. Use -p <text> or pipe stdin with -p -.");
    }

    const { runPrompt } = await import("./runner.mjs");
    const { exitCode } = await runPrompt({
      prompt: prompt.trim(),
      cwd: opts.cwd || process.cwd(),
      resume: opts.resume || null,
      cli: opts,
    });
    return exitCode;
  } catch (err) {
    const { redactSecrets } = await import("./shared/redact.mjs");
    process.stderr.write(`[ERROR] ${redactSecrets(err.message)}\n`);
    return 1;
  }
}
