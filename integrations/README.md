# Agent Integrations for `zcode-ligong`

Ready-to-use Agent Skill and multi-agent workflow templates for delegating bounded, auditable tasks to local ZCode via `zcode-ligong` (`zcl`).

Repository: https://github.com/Yabuki0707/zcode-ligong

## Contents

| Path | Purpose |
| --- | --- |
| `zcode-ligong/SKILL.md` | Standard Agent Skill (`SKILL.md`) for Claude Code, Codex, and Antigravity. |
| `workflows/auto-review.md` | Diff review workflow (`git diff \| zcl -p - --profile reviewer ...`). |
| `workflows/parallel-explore.md` | 3-way parallel read-only exploration using `--slot s1/s2/s3` and `trace stats`. |

## Prerequisites

1. Install and link `zcode-ligong` (Node.js >= 18):

```bash
git clone https://github.com/Yabuki0707/zcode-ligong.git
cd zcode-ligong
npm link
zcl doctor
```

2. Optionally initialize user config and default profiles (`reviewer`, `explorer`, `worker`):

```bash
zcl config init
```

## Install the Skill

Copy `integrations/zcode-ligong/` into your agent's skill directory:

- **Claude Code**: copy to `~/.claude/skills/zcode-ligong/` (user-wide) or `<repo>/.claude/skills/zcode-ligong/` (project-scoped).
- **Codex**: copy to `~/.codex/skills/zcode-ligong/` (or your configured Codex skills directory).
- **Antigravity**: copy to `~/.gemini/antigravity/skills/zcode-ligong/` or `<repo>/.agents/skills/zcode-ligong/`.

Reference workflow templates from `integrations/workflows/` directly in your agent instructions or prompts:

- [workflows/auto-review.md](workflows/auto-review.md)
- [workflows/parallel-explore.md](workflows/parallel-explore.md)

## Using Prebuilt `zcl-core` (Optional)

`zcode-ligong` runs in pure Node.js with zero runtime dependencies. For native process supervision (Job Objects on Windows / process groups on Unix) and streaming trace analytics, download the matching binary from [GitHub Releases](https://github.com/Yabuki0707/zcode-ligong/releases):

| Platform | Asset |
| --- | --- |
| Windows x64 | `zcl-core-v<tag>-windows-x64.exe` |
| Linux x64 | `zcl-core-v<tag>-linux-x64` |
| macOS x64 | `zcl-core-v<tag>-macos-x64` |
| macOS arm64 | `zcl-core-v<tag>-macos-arm64` |

Verify the checksum against `SHA256SUMS.txt` from the same release:

```bash
# Linux / macOS
sha256sum -c SHA256SUMS.txt --ignore-missing
chmod +x /absolute/path/to/zcl-core
```

```powershell
# Windows (PowerShell)
Get-FileHash .\zcl-core-v<tag>-windows-x64.exe -Algorithm SHA256
```

Point `zcode-ligong` to the binary using an **absolute path** via `ZCODE_LIGONG_NATIVE_BIN` (relative paths are rejected for safety):

```bash
# Linux / macOS
export ZCODE_LIGONG_NATIVE_BIN="/absolute/path/to/zcl-core"
```

```powershell
# Windows (PowerShell)
$env:ZCODE_LIGONG_NATIVE_BIN = "C:\tools\zcl-core\zcl-core-v<tag>-windows-x64.exe"
```

Confirm detection with `zcl doctor`:

```text
[INFO] rust helper: enabled (.../zcl-core, features=supervise,trace)
```

To force the pure JS fallback even when a binary is installed, set `ZCODE_LIGONG_NO_RUST=1`.

## Optional Stdio MCP Adapter (Not Recommended)

`zcl mcp` provides a minimal stdio JSON-RPC 2.0 MCP server (`zcode_run`, `zcode_resume`, `zcode_inspect`, `zcode_trace_list`).

> **Note:** This is **not the recommended approach** — it is auxiliary support only for special clients that cannot invoke CLI commands directly. For normal agent integrations, use `zcl` directly with `--output jsonl` and `SKILL.md`.
