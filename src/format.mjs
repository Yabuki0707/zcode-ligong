export function createOutputWriter({ output = "text", showThinking = false, stream = process.stdout }) {
  return {
    onEvent(ev) {
      if (output === "jsonl") {
        stream.write(JSON.stringify(ev) + "\n");
      } else if (output === "text" && showThinking && ev.type === "thinking") {
        process.stderr.write(ev.delta ?? "");
      }
    },
    writeFinal(result) {
      if (output === "jsonl") {

        return;
      }
      if (output === "json") {
        stream.write(JSON.stringify(result, null, 2) + "\n");
        return;
      }

      if (result.ok) {
        const text = result.response ?? "";
        stream.write(text + (text.endsWith("\n") ? "" : "\n"));
      } else {
        process.stderr.write(`[${result.error?.code || "ERROR"}] ${result.error?.message || "Unknown error"}\n`);
        if (result.error?.hint) {
          process.stderr.write(`Hint: ${result.error.hint}\n`);
        }
      }
    },
  };
}

export function formatErrorHint(error) {
  const msg = String(error?.message || "");
  if (/Reasoning level is required/i.test(msg)) {
    return "Pass --reasoning <disabled|low|medium|high|max> or append #<level> to --model.";
  }
  if (/Built-in Provider Config/i.test(msg)) {
    return "Pass --builtin-config <path-to-zcode-builtin.json> or run `zcode-ligong doctor`.";
  }
  if (/1113|余额不足|quota/i.test(msg)) {
    return "Selected provider reported insufficient quota. Check your model selection with --model <provider>/<model>#<reasoning>.";
  }
  if (/PROJECT_CONFIG_REFUSED/i.test(String(error?.code || ""))) {
    return "Target repo contains zcode.json or .zcode/config.json. Pass --trust-project-config only for trusted repos.";
  }
  if (error?.code === "MAX_TOOL_CALLS_EXCEEDED") {
    return "Raise --max-tool-calls or narrow the prompt scope.";
  }
  if (error?.code === "MAX_TOKENS_EXCEEDED") {
    return "Raise --max-tokens or reduce prompt/context size.";
  }
  if (error?.code === "INVALID_JSON_OUTPUT") {
    return "Model did not return valid JSON after automatic repair turn.";
  }
  if (error?.code === "RUNTIME_INCOMPATIBLE") {
    return "Install Node.js >= 22.16 (or Node 24) and set ZCODE_NODE or --node <path>.";
  }
  if (error?.code === "DIFF_AUDIT_FAILED") {
    return "Changes touched denied or out-of-scope files. Review git status/diff in the reported worktree.";
  }
  if (error?.code === "GATE_FAILED") {
    return "The post-run --gate command failed. Inspect gate.stdoutTail / gate.stderrTail.";
  }
  if (error?.code === "MAX_COST_EXCEEDED") {
    return "Raise --max-cost-usd or switch to a lower-cost model.";
  }
  if (error?.code === "UNSUPPORTED_ATTACHMENT_TYPE") {
    return "Supported attachment types: .png, .jpg, .jpeg, .webp, .gif, .pdf, .txt, .md, .json, .csv, .log.";
  }
  if (error?.code === "NO_SESSION_TO_RESUME") {
    return "Run a normal prompt first or pass an explicit --resume <sessionId>.";
  }
  if (error?.code === "SCHEMA_NOT_FOUND" || error?.code === "INVALID_JSON_SCHEMA") {
    return "Verify the --json-schema file path and ensure it contains a valid JSON Schema object or boolean.";
  }
  if (error?.code === "DIRTY_WORKING_TREE") {
    return "Commit or stash local changes before running `worktree apply`.";
  }
  if (error?.code === "INVALID_MANAGED_BRANCH") {
    return "Managed worktree commands only operate on branches prefixed with `zcl/`.";
  }
  if (error?.code === "BRANCH_NOT_FOUND") {
    return "Check available managed branches with `git branch --list 'zcl/*'`.";
  }
  if (error?.code === "MERGE_FAILED") {
    return "Resolve the merge conflict manually with `git merge <branch>` or inspect `worktree diff <branch>`.";
  }
  return null;
}
