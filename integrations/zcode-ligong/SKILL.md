---
name: zcode-ligong
description: Delegate bounded, auditable headless coding, review, or exploration tasks to local ZCode via the zcode-ligong (zcl) CLI without modifying or locking the main ZCode desktop app.
---

# zcode-ligong (`zcl`) Skill

Use `zcl` (alias of `zcode-ligong`) to delegate well-scoped subtasks to the user's local ZCode installation with isolated session storage, policy guards, and persisted thinking/tool traces.

Repository: https://github.com/Yabuki0707/zcode-ligong

## When to Delegate

Delegate to `zcl` when a task benefits from an independent second pass or parallel read-only work:

- **Code review**: diff audits for bugs, edge cases, regressions, or security risks (`--profile reviewer`).
- **Repository exploration**: mapping modules, call sites, or architecture across a codebase (`--profile explorer`).
- **Scoped implementation**: targeted edits and checks in a well-bounded directory (`--profile worker`).

Handle trivial single-line edits or direct questions yourself instead of spawning a subprocess.

## Hard Safety Rules

1. **Never modify main ZCode**: never write to `~/.zcode/`, never pass `--share-db` unless the user explicitly asks, and never print or copy credentials/API keys.
2. **Start read-only**: default to `--mode plan`. Only use `--mode edit` or `--mode build` when file edits or commands are explicitly required.
3. **Never disable project-config protection globally**: if a repo contains `zcode.json`, `.zcode/config.json`, `.zcode/mcp.json`, or `.mcp.json`, `zcl` exits with code `2` (fail closed). Only pass `--trust-project-config` after inspecting and trusting the repository.
4. **Never use `--mode yolo`** outside a disposable sandbox or container.

## Core Flags

| Flag | Purpose |
| --- | --- |
| `-p, --prompt <text\|->` | Prompt text, or `-` to read from stdin (great for `git diff \| zcl -p - ...`). |
| `--profile <name>` | Preset role: `reviewer`, `explorer`, or `worker`. |
| `--mode <mode>` | `plan` (default, read-only), `edit`, `build`, `guarded`, or `yolo`. |
| `--cwd <path>` | Workspace directory for the subagent session. |
| `--slot <name>` | Isolated concurrency lock & DB slot (e.g. `s1`, `s2`, `s3`) for safe parallel fan-out. |
| `--max-tool-calls <n>` | Circuit breaker capping total tool calls in a turn. |
| `--max-tokens <n>` | Circuit breaker capping token budget for a turn. |
| `--allow-paths <globs>` | Restrict file tool access to matching path prefixes/globs. |
| `--deny-paths <globs>` | Block file tool access to sensitive paths (e.g. `.env*`, secrets, generated dirs). |
| `--deny-tools <list>` | Comma-separated tool denylist (e.g. `Edit,Write,Bash`). |
| `--deny-cmd <regex>` | Block matching shell commands (repeatable). |
| `--output json\|jsonl` | Structured final JSON object (`json`) or streaming event log (`jsonl`). |
| `--expect-json` | Require/validate a JSON payload in the assistant's response. |
| `--resume <sessionId>` | Continue a previous isolated session. |
| `--timeout <seconds>` | Turn timeout (default `300`). |

## Common Patterns

Read-only diff review:

```bash
git diff | zcl -p - --profile reviewer --mode plan --max-tool-calls 8 --expect-json --output json
```

Bounded exploration with path policy and token cap:

```bash
zcl -p "Map the request lifecycle and cite exact file paths" \
  --cwd . \
  --profile explorer \
  --mode plan \
  --allow-paths "src/**" \
  --deny-paths ".env*,**/*.key" \
  --max-tool-calls 12 \
  --max-tokens 40000 \
  --output json
```

Parallel read-only fan-out using slots:

```bash
zcl -p "Summarize auth flow" --profile explorer --mode plan --slot s1 --output json > /tmp/zcl-s1.json &
zcl -p "Summarize storage layer" --profile explorer --mode plan --slot s2 --output json > /tmp/zcl-s2.json &
zcl -p "Summarize CLI surface" --profile explorer --mode plan --slot s3 --output json > /tmp/zcl-s3.json &
wait
```

Scoped edit worker:

```bash
zcl -p "Fix the failing boundary check in parser.mjs and run tests" \
  --cwd . \
  --profile worker \
  --mode build \
  --allow-paths "src/parser.mjs,test/**" \
  --deny-cmd "git\s+push\s+--force" \
  --max-tool-calls 20 \
  --output json
```

## Auditing & Trace Inspection

Every run persists a redacted JSONL trace under `~/.zcode-ligong/traces/<sessionId>.jsonl`.

```bash
zcl trace list
zcl inspect <sessionId>
zcl trace show <sessionId> --thinking-only
zcl trace show <sessionId> --tools-only --json
zcl trace search "<query>"
zcl trace stats --since 1h
```

## Exit Codes

- `0`: Turn succeeded.
- `1`: Runtime/model error, timeout, circuit-breaker stop, or invalid arguments.
- `2`: Precheck refusal (missing engine/config or untrusted project config).

Always check `ok`, `stopReason`, `error`, and `traceFile` when consuming `--output json`.
