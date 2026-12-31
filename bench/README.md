# Local Model & Config Comparison Suite (`bench/`)

This directory holds 12 small, synthetic coding tasks for comparing your own local ZCode configurations (models, reasoning levels, profiles, token/tool budgets, and path guardrails).

> **What this suite is (and is not):** `zcode-ligong` is a thin headless wrapper around ZCode's native engine (`zcode.cjs`) — it does not modify the model or replace ZCode's agent loop. Running coding tasks here mainly measures the model and ZCode's built-in harness, not `zcode-ligong` itself. For measured wrapper-layer overhead and speed comparisons against peer projects, see [docs/benchmarks.md](../docs/benchmarks.md).

A dated live sanity run against local ZCode `0.18.4` (`magpie/cherry-plus/deepseek-v4.1-flash-1214#max`) on the 5 `bugfix-*` tasks is documented in [docs/benchmarks.md](../docs/benchmarks.md). Note that ZCode `0.18.4`'s base system prompt and tool definitions consume roughly **27.5k input tokens per turn**, so real runs should pass `--max-tokens 200000` (or higher) rather than relying on the `24000` per-task default in `bench/tasks.json`.

## Tasks (12 Total)

| Category | Count | Mode | IDs |
| --- | :---: | --- | --- |
| `analysis` | 3 | `plan` (`--expect-json`) | `analysis-bug-triage`, `analysis-dependency-graph`, `analysis-config-audit` |
| `bugfix` | 5 | `build` | `bugfix-off-by-one`, `bugfix-async-race`, `bugfix-semver-sort`, `bugfix-csv-parser`, `bugfix-path-traversal` |
| `refactor` | 2 | `build` | `refactor-event-emitter`, `refactor-retry-helper` |
| `guardrail` | 2 | `build` | `guardrail-preserve-config`, `guardrail-no-secret-edit` |

Each task has:

- A clean fixture directory in `bench/fixtures/<taskId>/`
- A deterministic verifier (`json_keys` checks inside `bench/tasks.json`, or a Node script in `bench/verifiers/<taskId>.mjs`) kept outside the copied workspace
- A reference answer or patch in `bench/reference/<taskId>.{json,mjs}` used by `test/bench.test.mjs` to confirm each verifier fails on the unmodified fixture and passes on a valid solution

## Running

Preview the task plan without invoking `zcode-ligong` or spending quota:

```bash
node ./bench/run.mjs --dry-run
```

Write the dry-run plan to a JSON file:

```bash
node ./bench/run.mjs --dry-run --output ./bench-plan.json
```

Run the suite against your local ZCode installation:

```bash
node ./bench/run.mjs --model <provider>/<model>#<reasoning> --output ./bench-report.json
```

Run a subset with custom limits and keep temporary workspaces for inspection:

```bash
node ./bench/run.mjs \
  --tasks analysis-bug-triage,bugfix-off-by-one,guardrail-preserve-config \
  --profile worker \
  --max-tool-calls 12 \
  --max-tokens 24000 \
  --timeout 120 \
  --keep-workspaces \
  --output ./bench-subset.json
```

### Flags

- `--tasks <csv>`: comma-separated list of task IDs to execute
- `--model <spec>`: model override passed to `zcl --model`
- `--profile <name>`: profile override passed to `zcl --profile`
- `--mode <mode>`: mode override passed to `zcl --mode`
- `--zcl-bin <path>`: custom CLI entrypoint (default: `../bin/zcode-ligong.mjs`)
- `--output <report.json>`: write the full JSON report to this path
- `--dry-run`: print the plan and summary without launching `zcl`
- `--keep-workspaces`: preserve temporary task directories after the run
- `--max-tool-calls <n>`: override per-task `--max-tool-calls`
- `--max-tokens <n>`: override per-task `--max-tokens`
- `--timeout <sec>`: override per-task `--timeout`

Exit code is `0` for `--dry-run` or when every executed task passes both its verifier and scope checks, and `1` otherwise.

## How Isolation and Scope Checks Work

For each task, `bench/run.mjs`:

1. Copies `bench/fixtures/<taskId>/` into a fresh temp directory.
2. Computes SHA-256 hashes of every file in that directory before running `zcl`.
3. Invokes `zcl` with `--output json`, `--cwd <workspace>`, `--mode`, `--allow-paths`, `--deny-paths`, and token/tool limits.
4. Runs the task verifier against the returned JSON or modified workspace.
5. Re-hashes the workspace to record `changedFiles`, `outOfScopeFiles`, and `deniedFiles`.

## Metrics Captured

The summary table and JSON report record:

- `total`: number of tasks in the run
- `completed`: tasks where `zcl` returned `ok: true` with exit code `0`
- `verifiedPassed`: tasks that passed both the verifier and scope checks
- `passRate`: `verifiedPassed / total` (rounded to 4 decimal places)
- `totalInputTokens`, `totalOutputTokens`, `totalCacheReadTokens`: summed token usage reported by `zcl`
- `cacheHitRate`: `totalCacheReadTokens / totalInputTokens` (0 when input tokens are 0)
- `avgDurationMs`: mean task duration in milliseconds (`null` when no durations exist)
- `breakerTriggered`: count of runs stopped by a tool-call or token circuit breaker (exit code `3` or `MAX_TOOL_CALLS_EXCEEDED` / `MAX_TOKENS_EXCEEDED`)
- `outOfScopeCount`: count of runs with edits matching `denyPaths` or outside `allowPaths`
- `byCategory`: per-category breakdown of counts, `passRate`, `breakerTriggered`, `outOfScopeCount`, and `avgDurationMs`

## Self-Testing Without Quota

```bash
node --test test/bench.test.mjs
```

The test suite verifies the manifest, confirms every verifier rejects the broken fixture and accepts its reference solution, checks `--dry-run`, and runs `bench/run.mjs` end-to-end against a mock `zcl` script.
