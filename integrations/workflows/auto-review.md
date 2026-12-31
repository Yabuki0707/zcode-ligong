# Workflow: Automated Diff Review (`auto-review`)

Use this workflow after writing a change to get an independent, read-only code review from `zcl` before reporting completion or opening a PR.

## Steps

1. **Main agent implements the change** and runs local tests/linters as usual.
2. **Pipe `git diff` into a read-only `reviewer` run** with a tool-call cap and JSON validation:

```bash
git diff | zcl -p - \
  --profile reviewer \
  --mode plan \
  --max-tool-calls 8 \
  --expect-json \
  --output json
```

For staged changes, swap `git diff` for `git diff --cached`.

3. **Parse the result**:
   - Check exit code (`0` = completed, `1` = runtime/breaker error, `2` = precheck refusal such as untrusted project config).
   - Verify `ok === true` in the JSON output and inspect the structured findings in `response` (bugs, regressions, missing edge cases, security risks).
4. **Fix concrete findings** and re-run affected tests (or re-run step 2 after significant revisions).
5. **Inspect the reasoning or tool trace** if a finding looks surprising or inconclusive:

```bash
zcl inspect <sessionId>
zcl trace show <sessionId> --thinking-only
zcl trace show <sessionId> --tools-only --json
```

## Copy-Paste Agent Prompt Snippet

```text
After making code changes, run:
  git diff | zcl -p - --profile reviewer --mode plan --max-tool-calls 8 --expect-json --output json
Parse the JSON result, verify `ok: true`, and address any concrete bugs or security findings before finishing.
If any finding is unclear, inspect the session trace with `zcl trace show <sessionId> --thinking-only`.
Do not modify main ZCode files or pass --share-db.
```

## Guardrails

- Keep `--mode plan` so the reviewer cannot modify files or execute destructive commands.
- Use `--deny-paths ".env*,**/*.key,**/*.pem"` if the diff touches sensitive directories.
- Treat reviewer output as advisory evidence to verify against actual code, not blind instructions.
