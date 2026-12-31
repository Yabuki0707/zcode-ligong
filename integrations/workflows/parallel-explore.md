# Workflow: Parallel Codebase Exploration (`parallel-explore`)

Use this workflow when entering an unfamiliar codebase or investigating multiple independent subsystems at once. Each worker runs in read-only `plan` mode with its own concurrency slot (`--slot`).

## Steps

1. **Split the question into 3 disjoint read-only scopes** (for example: architecture/entrypoints, security/policy logic, tests/CI).
2. **Fan out 3 concurrent `explorer` workers** across `--slot s1`, `--slot s2`, and `--slot s3`:

### Bash / zsh

```bash
mkdir -p .tmp-explore

zcl -p "Map the entrypoints, CLI surface, and module boundaries. Cite exact file paths." \
  --cwd . --profile explorer --mode plan --slot s1 --max-tool-calls 12 --output json \
  > .tmp-explore/s1.json &

zcl -p "Audit permission guards, path policies, and subprocess handling. Cite exact file paths." \
  --cwd . --profile explorer --mode plan --slot s2 --max-tool-calls 12 --output json \
  > .tmp-explore/s2.json &

zcl -p "Summarize test coverage, CI checks, and build scripts. Cite exact file paths." \
  --cwd . --profile explorer --mode plan --slot s3 --max-tool-calls 12 --output json \
  > .tmp-explore/s3.json &

wait
```

### PowerShell

```powershell
New-Item -ItemType Directory -Force .tmp-explore | Out-Null
$jobs = @(
  Start-Job { param($d) zcl -p "Map entrypoints, CLI surface, and module boundaries. Cite exact file paths." --cwd $d --profile explorer --mode plan --slot s1 --max-tool-calls 12 --output json | Set-Content "$d/.tmp-explore/s1.json" } -ArgumentList (Get-Location).Path
  Start-Job { param($d) zcl -p "Audit permission guards, path policies, and subprocess handling. Cite exact file paths." --cwd $d --profile explorer --mode plan --slot s2 --max-tool-calls 12 --output json | Set-Content "$d/.tmp-explore/s2.json" } -ArgumentList (Get-Location).Path
  Start-Job { param($d) zcl -p "Summarize test coverage, CI checks, and build scripts. Cite exact file paths." --cwd $d --profile explorer --mode plan --slot s3 --max-tool-calls 12 --output json | Set-Content "$d/.tmp-explore/s3.json" } -ArgumentList (Get-Location).Path
)
$jobs | Wait-Job | Receive-Job
$jobs | Remove-Job
```

3. **Synthesize the results** from `s1.json`, `s2.json`, and `s3.json`, verifying any `ok: false` errors and deduplicating overlapping file references. Clean up `.tmp-explore/` when done.
4. **Check token and cache efficiency** over the last hour:

```bash
zcl trace stats --since 1h
```

5. **Drill into any specific session** if a worker missed a key area or hit a circuit breaker:

```bash
zcl trace list
zcl inspect <sessionId>
zcl trace show <sessionId> --tools-only --json
```

## Copy-Paste Agent Prompt Snippet

```text
Explore this repository using 3 parallel read-only `zcl` explorer workers:
- `--slot s1`: entrypoints, CLI, and module layout
- `--slot s2`: security guards, policies, and error handling
- `--slot s3`: tests, linters, and build/release setup
Use `--profile explorer --mode plan --max-tool-calls 12 --output json` for each worker.
Wait for all three to finish, synthesize findings with exact file paths, then run `zcl trace stats --since 1h` to report token and cache efficiency.
```

## Guardrails

- Always assign distinct `--slot` values so parallel workers do not block on the same lock or contend on the same isolated DB.
- Keep all workers in `--mode plan` (read-only) during exploration.
- Add `--max-tokens <n>` and `--deny-paths ".env*,**/*.key"` when exploring large or sensitive repositories.
