<div align="center">

```text
  ______              __        __    _                              
 /_  __/ _______ ____/ /__     / /   (_)____ ____  ____  ____ _      
  / /   / ___/ / __ / / _ \   / /   / / __ `/ __ \/ __ \/ __ `/      
 / /___/ /__/ / /_/ / /  __/ / /___/ / /_/ / /_/ / / / / /_/ /       
/_____/\___/_/\__,_/_/\___/ /_____/_/\__, /\____/_/ /_/\__, /        
                                    /____/            /____/         
```

# Zcode-Ligong (`zcode-ligong`)

**A headless CLI wrapper for your local ZCode installation with isolated sessions, permission controls, and auditable traces.**

[![License: MITNC-1.1](https://img.shields.io/badge/License-MITNC--1.1-f97316?style=for-the-badge)](LICENSE)
[![Node.js](https://img.shields.io/badge/Node.js-%E2%89%A518-339933?style=for-the-badge&logo=node.js&logoColor=white)](package.json)
[![Zero Runtime Deps](https://img.shields.io/badge/deps-0_runtime-0ea5e9?style=for-the-badge)](package.json)
[![Platform](https://img.shields.io/badge/Platform-Windows%20%7C%20macOS%20%7C%20Linux-6366f1?style=for-the-badge)](#quick-start)
[![Audit](https://img.shields.io/badge/Audit-Thinking%20%2B%20Tools-a855f7?style=for-the-badge)](#inspect-every-thought--tool-call)

[**简体中文**](README.md) · [**English**](README.en.md) · [**日本語**](README.ja.md) · [**Español**](README.es.md)

</div>

---

## What Problem It Solves

If ZCode is already installed and signed in on your machine, delegating tasks to it from another agent, script, or CI job runs into a few practical obstacles:

1. **Desktop UI automation is brittle.** Automation works much better with a single command that returns JSON or streaming JSONL (similar to `pi -p`, `claude -p`, or `codex exec`).
2. **Invoking the bundled `zcode.cjs -p` directly often fails.** Missing environment variables prevent it from finding provider configuration, it may pick the wrong default provider, and there is no flag to override the model.
3. **Unattended runs need clear boundaries.** Repositories containing `zcode.json` or `.zcode/config.json` can configure unexpected MCP servers, and concurrent runs can contend on the session database or hit rate limits.
4. **Runs are hard to inspect afterward.** You need to check reasoning output, tool calls, and arguments without locking the main ZCode desktop database.

`zcode-ligong` keeps things simple: it does not modify ZCode files, does not run a proxy, and has no runtime npm dependencies. It reuses your local login and model configuration, isolates session storage under `~/.zcode-ligong/db/` by default, enforces permission rules and circuit breakers, and saves redacted traces locally.

---

## At a Glance

| Feature | GUI Automation | Raw `zcode.cjs -p` | **`zcode-ligong`** |
| --- | :---: | :---: | :---: |
| Headless (no focus stealing) | ❌ | ✅ | **✅** |
| Zero edits to ZCode install | ✅ | ✅ | **✅** |
| Never clutters desktop task list | ❌ | ✅ | **✅** |
| Isolated session DB by default | ❌ | ❌ | **✅** |
| Explicit model & reasoning (`#max`) | ❌ | ❌ | **✅** |
| Streaming JSONL (`pi`-style) | ❌ | ❌ | **✅** |
| Thinking & tool-call audit traces | ❌ | ❌ | **✅** |
| Fail-closed project config guard | ❌ | ❌ | **✅** |
| Process-level concurrency lock | ❌ | ❌ | **✅** |
| Runtime npm dependencies | — | — | **0** |

### Measured Overhead & Speed

**Zero runtime dependencies, fastest CLI cold start in class**: **1.3×** faster CLI cold start than `william0wang/zcode-acp`, **5.5×** faster than `openclaw/acpx`, and **14.9×** faster than raw `zcode.cjs`; ACP handshake is **5.2×** faster with **74% less memory** than `zcode-acp`.

| Project | Prod Runtime Deps | CLI Cold Start (`--help`) | ACP Handshake / Memory |
| --- | :---: | :---: | :---: |
| **`zcode-ligong`** | **0** | **151 ms** | **201 ms / 49.9 MB** |
| `william0wang/zcode-acp` (128★) | 16 pkgs / 10.9 MB | 197 ms (1.3× slower)\* | 1,043 ms (5.2× slower) / 190.8 MB (3.8×) |
| `openclaw/acpx` (3,596★) | 76 pkgs / 36.7 MB | 830 ms (5.5× slower) | — (client only) |
| `zcode.cjs` (engine `0.18.4`) | 0 | 2,252 ms (14.9× slower) | — |

<sub>\* `zcode-acp --help` exits early; starting the ACP server loads its full dependency graph. Common local `zcode-ligong` commands (`trace list` 167 ms / `jobs list` 170 ms / `config path` 179 ms) are also faster than 197 ms.</sub>

Full results (including Python peers, Windows compatibility, and the Rust trace threshold) are in **[docs/benchmarks.md](docs/benchmarks.md)**.

---

## How It Works

```mermaid
flowchart LR
  Agent["Main Agent / Shell / CI"] -->|"zcode-ligong -p ..."| CLI["zcode-ligong CLI"]
  CLI --> Guard["Safety Gate\n(fail-closed + lock + policy)"]
  Guard --> Engine["Local ZCode app-server\n(read-only, swappable engine)"]
  Engine -->|"Events"| Audit["Redacted Traces\n~/.zcode-ligong/traces/*.jsonl"]
  Engine -->|"Isolated DB"| IsoDB["~/.zcode-ligong/db/db.sqlite"]
  Main["Main ZCode Desktop\n(~/.zcode/v2 & cli/db)"] -.->|"Read-only auth/registry refs"| Engine
  Audit --> Agent
```

> **Your main ZCode stays untouched:** no writes to `~/.zcode/cli/db/db.sqlite`, no entries pushed into `tasks-index.sqlite`, no copied API keys.

---

## Quick Start

```bash
git clone https://github.com/Yabuki0707/zcode-ligong.git zcode-ligong
cd zcode-ligong
npm link

zcode-ligong doctor
zcode-ligong models
```

```bash
# Read-only by default (mode=plan)
zcode-ligong -p "Summarize every module inside src/ in 5 bullets"

# Streaming JSONL for orchestrators and parent agents
zcode-ligong -p "Hunt for edge-case bugs in src/policy.mjs" --output jsonl

# Pipe a diff straight into the built-in reviewer profile
git diff | zcode-ligong -p - --profile reviewer --output json

# Scoped implementation worker with dangerous-command guards
zcode-ligong -p "Fix the null check in parser.ts and run tests" \
  --cwd ./my-repo \
  --profile worker \
  --deny-cmd "git\s+push\s+--force"

# Point at any custom .cjs bundle without replacing ZCode's main file
zcode-ligong -p "Hello" --engine "/path/to/custom-zcode.cjs"

# Parallel slot + isolated git worktree + post-run diff audit + gate + circuit breakers
zcode-ligong -p "Fix the null check in parser.ts" \
  --slot worker-1 \
  --worktree \
  --gate "npm test" \
  --max-tool-calls 20 \
  --max-tokens 60000 \
  --allow-paths "src/**" \
  --deny-paths ".env,**/*.key" \
  --expect-json
```

### Runtime Diagnostics & Local Benchmark Suite

- `zcode-ligong doctor` checks whether the ZCode bundle requires Node.js ≥ 22.16 (`DatabaseSync#isTransaction` / `node:sea`), detects proxy environment variables (plus Windows system proxy), and inspects `NODE_EXTRA_CA_CERTS`. Override the engine runtime with `--node` or `ZCODE_NODE`.
- [bench/](bench/README.md) includes 12 reproducible micro-tasks with deterministic verifiers. Run `node ./bench/run.mjs --dry-run` to preview; no live model scores are stored in this repository yet.

---

## Inspect Every Thought & Tool Call

Every run writes a secret-redacted JSONL trace to `~/.zcode-ligong/traces/<sessionId>.jsonl`:

```bash
zcode-ligong trace list
zcode-ligong trace search --denied --tool Bash --since 24h --limit 20
zcode-ligong trace stats --since 7d --group-by model --pricing ./pricing.json
zcode-ligong trace export --format otel --since 24h --out traces-otel.json
zcode-ligong inspect <sessionId>
zcode-ligong trace show <sessionId> --thinking-only
zcode-ligong trace show <sessionId> --tools-only --json
```

```jsonc
{"type":"session","sessionId":"sess_xxx","mode":"plan","model":"provider/model#max","isolatedDb":true}
{"type":"thinking","delta":"Checking boundary conditions in policy.mjs..."}
{"type":"tool_start","callId":"call_1","name":"Read","input":{"file_path":"src/policy.mjs"}}
{"type":"permission","toolName":"Read","decision":"allow","reason":"Read-only tool allowed in plan mode."}
{"type":"tool_end","callId":"call_1","name":"Read","status":"completed","durationMs":18}
{"type":"text_delta","delta":"Found one edge case: ..."}
{"type":"turn_end","stopReason":"success","durationMs":2384,"usage":{"inputTokens":23375,"outputTokens":186}}
```

---

## Built-in Profiles

Run `zcode-ligong config init` to generate `~/.zcode-ligong/config.json`:

| Profile | Default Mode | Role | Guardrail |
| --- | :---: | --- | --- |
| `reviewer` | `plan` | Code reviewer | Denies `Edit`, `Write`, `Bash` |
| `explorer` | `plan` | Repo explorer | Denies `Edit`, `Write` |
| `worker` | `build` | Scoped builder | Keeps `trustProjectConfig: false` |

See more presets in [profiles/examples.json](profiles/examples.json).

---

## Background Jobs, Cost Export, Attachments & Protocol Bridges

- **New in v1.1.0**: `--resume-last` (scoped by `--slot` and `cwd`), `--json-schema` zero-dep validation + repair turn, `--retries` exponential backoff with write-side-effect guard, `sessions list --source engine` / `usage` / `fork` / `compact` / `cancel-task`, `jobs wait` / `clean`, `worktree diff` / `apply`, fast-exit/lazy-loaded CLI cold start (`151 ms`), and a ZCode `0.18.4` `.strict()` interaction schema fix verified by a live 5-task `bench/` `bugfix-*` run (**5/5 verified pass, 0 out-of-scope, avg 25.5 s**, 3 exited `0` / 2 hit the `200k` token breaker after writing the fix; see [docs/benchmarks.md](docs/benchmarks.md)).
- **Background jobs & delivery**: Run detached with `--detach` and manage via `zcode-ligong jobs list / status / logs / wait / cancel / clean`. Pass `--delivery auto|startNow|queue|guide` when supported by ZCode.
- **Attachments & session methods**: Validate and attach image/PDF/text metadata via `--attach <file>` (rejecting symlinks and workspace escapes by default).
- **Offline cost & OTLP export**: No fabricated model prices are bundled; unpriced models report `unpriced` (`null`). Supply `--pricing <file>` for USD estimates and optional `--max-cost-usd` circuit breaking, or run `trace export --format otel` to emit OTLP JSON.
- **Agent Integration Pack (Recommended)**: See [integrations/README.md](integrations/README.md) for the ready-to-use [SKILL.md](integrations/zcode-ligong/SKILL.md) and workflow templates (`auto-review.md`, `parallel-explore.md`).
- **Prebuilt `zcl-core` (Optional — not required to get started)**: Install the CLI via `git clone` + `npm link`. Tagged GitHub Releases only contain the optional Rust helper binaries (Windows / Linux / macOS with `SHA256SUMS.txt`) for users who want native process-tree cleanup on Windows or parallel trace search without installing Rust locally. Set an absolute `ZCODE_LIGONG_NATIVE_BIN` path to enable it.
- **Note on `zcode-ligong mcp` and `zcode-ligong acp` (auxiliary only, NOT recommended)**: Both stdio bridges exist strictly for clients that require MCP or ACP v1 (such as `acpx`). For standard agent integrations, invoke `zcode-ligong` directly via CLI + JSONL + `SKILL.md`.

## Documentation & Quality Checks

- [Architecture & Quality Engineering](docs/architecture.md)
- [Protocol & Event Contract](docs/protocol.md)
- [Subagent Integration Guide](docs/subagent-guide.md)

```bash
npm run lint     # Zero-dep static analysis
npm test         # node:test unit + mock app-server integration tests
npm run mutate   # Zero-dep mutation testing
npm run check    # Run all three
```

## License

Licensed under [**MIT + No Capture License (MITNC-1.1)**](LICENSE) (`LicenseRef-MITNC-1.1`).  
It preserves MIT-style permissions for everyone except Controlled Groups meeting Section 2(a) (asymmetric AI research restrictions or VIP gating). MITNC-1.1 is a **source-available** license, not an OSI-approved open-source license (GitHub displays it as `Other`).
