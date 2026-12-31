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

**Turn your local ZCode desktop app into a headless, auditable, `pi`-style coding worker that other agents can actually trust.**

[![License: MITNC-1.1](https://img.shields.io/badge/License-MITNC--1.1-f97316?style=for-the-badge)](LICENSE)
[![Node.js](https://img.shields.io/badge/Node.js-%E2%89%A518-339933?style=for-the-badge&logo=node.js&logoColor=white)](package.json)
[![Zero Runtime Deps](https://img.shields.io/badge/deps-0_runtime-0ea5e9?style=for-the-badge)](package.json)
[![Platform](https://img.shields.io/badge/Platform-Windows%20%7C%20macOS%20%7C%20Linux-6366f1?style=for-the-badge)](#quick-start)
[![Audit](https://img.shields.io/badge/Audit-Thinking%20%2B%20Tools-a855f7?style=for-the-badge)](#inspect-every-thought--tool-call)

[**简体中文**](README.md) · [**English**](README.en.md) · [**日本語**](README.ja.md) · [**Español**](README.es.md)

</div>

---

## Why does this exist?

You already have ZCode installed, signed in, and configured on your machine.  
The moment you ask **another agent, script, or CI job** to delegate work to it, you hit four walls:

1. **You don't want fragile GUI clicking.** You want `pi -p` / `claude -p` / `codex exec` ergonomics: one command, structured JSON or streaming JSONL.
2. **Raw `zcode.cjs -p` breaks out of the box.** Missing provider config env vars crash startup, it defaults to the wrong provider, and there's no `--model` switch.
3. **Unattended runs need guardrails.** You don't want an untrusted repo's `zcode.json` spawning random MCP servers, or five subagents hammering your quota at once.
4. **Black-box subagents are terrifying.** You want to inspect **what it thought**, **which tools it called**, and **never lock up your main 2 GB ZCode database**.

**`zcode-ligong` ("ZCode Worker") solves all four.**  
Zero patches, zero API proxying, zero runtime dependencies. It drives your installed ZCode engine via `app-server --stdio`, isolates session storage by default, enforces fail-closed permissions, and records redacted traces of every turn.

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
```

---

## Inspect Every Thought & Tool Call

Every run writes a secret-redacted JSONL trace to `~/.zcode-ligong/traces/<sessionId>.jsonl`:

```bash
zcode-ligong trace list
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
