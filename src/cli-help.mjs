export const APP_NAME = "zcode-ligong";
export const APP_VERSION = "1.1.0";

export const MAX_TIMEOUT_SEC = 2147483;

export const HELP_TEXT = `${APP_NAME} ${APP_VERSION}
Headless agent-oriented CLI for ZCode with isolated sessions and thinking/tool auditing.

Usage:
  ${APP_NAME} [run] -p <text|-> [options]
  ${APP_NAME} trace list [--json]
  ${APP_NAME} trace show <sessionId> [--thinking-only] [--tools-only] [--json]
  ${APP_NAME} trace search [--denied] [--tool <name>] [--model <substr>] [--status <status>] [--query <substr>] [--since <dur>] [--limit <n>] [--json]
  ${APP_NAME} trace stats [--since <dur>] [--group-by <model|profile|mode>] [--pricing <file>] [--json]
  ${APP_NAME} trace export --format otel [--since <dur>] [--limit <n>] [--pricing <file>] [--out <file>]
  ${APP_NAME} jobs <list|status|logs|wait|cancel|clean> [jobId] [--tail <bytes>] [--timeout <sec>] [--poll-ms <n>] [--older-than <dur>] [--dry-run] [--json]
  ${APP_NAME} worktree <diff|apply> <branch> [--base-ref <ref>] [--stat] [--delete-branch] [--cwd <path>] [--json]
  ${APP_NAME} inspect <sessionId> [--json]
  ${APP_NAME} sessions list [--source <traces|engine>] [--limit <n>] [--cwd <path>] [--json]
  ${APP_NAME} sessions show <sessionId> [--thinking-only] [--tools-only] [--json]
  ${APP_NAME} sessions fork <sessionId> [--revision <n>] [--cwd <path>] [--slot <name>] [--json]
  ${APP_NAME} sessions compact <sessionId> [--instructions <text>] [--input-id <id>] [--revision <n>] [--cwd <path>] [--slot <name>] [--json]
  ${APP_NAME} sessions usage <sessionId> [--cwd <path>] [--slot <name>] [--json]
  ${APP_NAME} sessions cancel-task <sessionId> <taskId> [--cwd <path>] [--slot <name>] [--json]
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
      --resume-last           Resume the latest session from traces (scoped by --slot if set)
      --slot <name>           Isolated parallel slot name (separate lock & session DB)
      --max-tool-calls <n>    Circuit breaker: max tool calls per run (exit code 3)
      --max-tokens <n>        Circuit breaker: max usage tokens per run (exit code 3)
      --expect-json           Validate JSON response with one automatic repair turn
      --json-schema <file>    Validate JSON response against schema file (implies --expect-json)
      --retries <n>           Retry transient failures with exponential backoff (default: 0)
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
