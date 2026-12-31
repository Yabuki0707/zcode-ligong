import path from "node:path";
import { prepareAttachments } from "./attachments.mjs";
import { resolveEffectiveConfig } from "./config.mjs";
import { estimateRunCost, loadPricingTable } from "./cost.mjs";
import { buildEngineEnv } from "./env.mjs";
import { createOutputWriter, formatErrorHint } from "./format.mjs";
import { acquireLock } from "./lock.mjs";
import {
  formatModelString,
  parseModelString,
  readMainDefaultModelSelection,
  readSanitizedProviderSummary,
  resolveBuiltinConfigPath,
  resolveEnginePath,
  resolveMainZCodeFiles,
} from "./paths.mjs";
import { assertProjectConfigPolicy, normalizeMode } from "./policy.mjs";
import { ZCodeAppServerClient } from "./protocol.mjs";
import { resolveNodeRuntime } from "./runtime.mjs";
import { redactSecrets } from "./shared/redact.mjs";
import { extractUsageTotalTokens, mergeUsage } from "./shared/usage.mjs";
import { isExistingFile } from "./shared/values.mjs";
import { assertSafeSessionId, ToolCallTracker, TraceRecorder } from "./trace.mjs";
import {
  cleanupManagedWorktree,
  collectWorktreeDiffAudit,
  createManagedWorktree,
  resolveRepoInfo,
  runGateCommand,
} from "./worktree.mjs";

const CIRCUIT_BREAKER_CODES = new Set(["MAX_TOOL_CALLS_EXCEEDED", "MAX_TOKENS_EXCEEDED", "MAX_COST_EXCEEDED"]);
const JSON_REPAIR_PROMPT = "Return ONLY valid JSON with no markdown prose or extra text. Fix the previous response.";

export function validateJsonOutput(text) {
  const raw = typeof text === "string" ? text.trim() : "";
  if (!raw) {
    return { valid: false, error: "Empty response (expected JSON)." };
  }
  let candidate = raw;
  const fencedMulti = raw.match(/^```(?:json)?\s*\r?\n([\s\S]*?)\r?\n```$/i);
  if (fencedMulti) {
    candidate = fencedMulti[1].trim();
  } else {
    const fencedSingle = raw.match(/^```(?:json)?\s*([\s\S]*?)\s*```$/i);
    if (fencedSingle) {
      candidate = fencedSingle[1].trim();
    }
  }
  if (!candidate) {
    return { valid: false, error: "Empty JSON code fence." };
  }
  try {
    const value = JSON.parse(candidate);
    return { valid: true, value, raw: candidate };
  } catch (err) {
    return { valid: false, error: err.message };
  }
}

function emitPrecheckFailure(writer, error, startedAt, exitCode) {
  const safeError = redactSecrets(error);
  const result = { ok: false, error: safeError, durationMs: Date.now() - startedAt };
  writer.onEvent({ type: "error", ...safeError });
  writer.writeFinal(result);
  return { exitCode, result };
}

export function resolveRuntimeContext({ cli = {}, env = process.env } = {}) {
  const cfg = resolveEffectiveConfig({ cli, env });
  const mode = normalizeMode(cfg.mode);
  const enginePath = resolveEnginePath({ engine: cfg.engine, env });
  const builtinConfigPath = resolveBuiltinConfigPath({
    builtinConfig: cfg.builtinConfig,
    enginePath,
    env,
  });
  const mainFiles = resolveMainZCodeFiles(env);
  const providerSummary = readSanitizedProviderSummary(mainFiles.personalProviderConfig);

  let modelSelection = null;
  if (cfg.model) {
    modelSelection = parseModelString(cfg.model, cfg.reasoningLevel || undefined);
  } else {
    const mainSel = readMainDefaultModelSelection(mainFiles.settingFile);
    const fallbackSel = mainSel || providerSummary.defaultModelSelection || null;
    if (fallbackSel) {
      modelSelection = {
        providerId: fallbackSel.providerId,
        modelId: fallbackSel.modelId,
        ...(cfg.reasoningLevel || fallbackSel.options?.reasoningLevel
          ? { options: { reasoningLevel: cfg.reasoningLevel || fallbackSel.options.reasoningLevel } }
          : {}),
      };
    }
  }

  return {
    cfg,
    mode,
    enginePath,
    builtinConfigPath,
    mainFiles,
    providerSummary,
    modelSelection,
  };
}

export function buildPromptWithHint(prompt, systemHint) {
  if (!systemHint) return prompt;
  return `${systemHint}\n\n---\n\n${prompt}`;
}

function prepareRunContext({ cli, env, resolvedCwd, resume, stream, startedAt }) {
  const fallbackWriter = createOutputWriter({
    output: cli.output || "text",
    showThinking: Boolean(cli.showThinking),
    stream,
  });

  let ctx;
  let attachments = [];
  let pricingTable = {};
  try {
    ctx = resolveRuntimeContext({ cli, env });
    if (resume) assertSafeSessionId(resume);
    if (Array.isArray(cli.attach) && cli.attach.length > 0) {
      attachments = prepareAttachments(cli.attach, { baseDir: resolvedCwd });
    }
    pricingTable = loadPricingTable(ctx.cfg.pricingFile, ctx.cfg.pricing);
  } catch (err) {
    return {
      failure: emitPrecheckFailure(
        fallbackWriter,
        {
          code: err.code || "CONFIG_ERROR",
          message: err.message,
          hint: formatErrorHint(err),
        },
        startedAt,
        1
      ),
    };
  }

  const writer = createOutputWriter({
    output: ctx.cfg.output,
    showThinking: Boolean(cli.showThinking),
    stream,
  });

  if (!isExistingFile(ctx.enginePath)) {
    return {
      failure: emitPrecheckFailure(
        writer,
        {
          code: "ENGINE_NOT_FOUND",
          message: ctx.enginePath
            ? `ZCode engine file not found at: ${ctx.enginePath}`
            : "Could not locate ZCode engine (zcode.cjs).",
          hint: "Install ZCode or pass --engine <path-to-zcode.cjs> / set ZCODE_LIGONG_ENGINE.",
        },
        startedAt,
        2
      ),
    };
  }

  if (!isExistingFile(ctx.builtinConfigPath)) {
    return {
      failure: emitPrecheckFailure(
        writer,
        {
          code: "BUILTIN_CONFIG_NOT_FOUND",
          message: ctx.builtinConfigPath
            ? `Built-in provider config file not found at: ${ctx.builtinConfigPath}`
            : "Could not locate zcode-builtin.json.",
          hint: "Pass --builtin-config <path-to-zcode-builtin.json> or run `zcode-ligong doctor`.",
        },
        startedAt,
        2
      ),
    };
  }

  try {
    assertProjectConfigPolicy({
      cwd: resolvedCwd,
      trustProjectConfig: ctx.cfg.trustProjectConfig,
    });
  } catch (err) {
    return {
      failure: emitPrecheckFailure(
        writer,
        {
          code: err.code || "PROJECT_CONFIG_REFUSED",
          message: err.message,
          hint: formatErrorHint(err),
          details: err.details || null,
        },
        startedAt,
        2
      ),
    };
  }

  return { ctx, writer, attachments, pricingTable };
}

function resolveBaselineCommit(ctx, resolvedCwd) {
  if (ctx.cfg.worktree) {
    const worktreeInfo = createManagedWorktree({
      cwd: resolvedCwd,
      baseRef: ctx.cfg.baseRef || undefined,
      slot: ctx.cfg.slot || undefined,
      rootDir: ctx.cfg.ligongPaths.root,
    });
    return {
      worktreeInfo,
      effectiveCwd: worktreeInfo.worktreePath,
      baselineCommit: worktreeInfo.baseCommit,
    };
  }

  let baselineCommit = null;
  if ((ctx.cfg.allowPaths.length > 0 || ctx.cfg.denyPaths.length > 0) && ctx.mode !== "plan") {
    try {
      baselineCommit = resolveRepoInfo(resolvedCwd).headCommit;
    } catch {
      baselineCommit = null;
    }
  }
  return { worktreeInfo: null, effectiveCwd: resolvedCwd, baselineCommit };
}

function formatWorktreeMeta(worktreeInfo, includeDirty = false) {
  if (!worktreeInfo) return undefined;
  return {
    path: worktreeInfo.worktreePath,
    branch: worktreeInfo.branchName,
    baseCommit: worktreeInfo.baseCommit,
    ...(includeDirty ? { dirtySource: worktreeInfo.dirtySource } : {}),
  };
}

function createTurnEmitter({ ctx, writer, recorder, toolTracker, permissionDecisions, startedAt, getSessionId }) {
  return {
    emitFailure(failedTurn, extra = {}) {
      const sessionId = getSessionId();
      const durationMs = Date.now() - startedAt;
      const error = redactSecrets({
        code: failedTurn.error?.code || "TURN_FAILED",
        message: failedTurn.error?.message || "Turn failed",
        hint: formatErrorHint(failedTurn.error),
      });
      const exitCode = CIRCUIT_BREAKER_CODES.has(error.code) ? 3 : 1;
      const errorEv = {
        type: "error",
        ...error,
        sessionId,
        slot: ctx.cfg.slot || null,
        durationMs,
        traceFile: recorder.filePath,
      };
      recorder.record(errorEv);
      writer.onEvent(errorEv);
      const result = redactSecrets({
        ok: false,
        sessionId,
        slot: ctx.cfg.slot || null,
        mode: ctx.mode,
        model: formatModelString(failedTurn.modelSelection || ctx.modelSelection),
        isolatedDb: !ctx.cfg.shareDb,
        response: failedTurn.response || "",
        reasoning: failedTurn.reasoning || "",
        toolCalls: toolTracker.list,
        permissionDecisions,
        usage: failedTurn.usage || null,
        durationMs,
        traceFile: recorder.filePath,
        ...extra,
        error,
      });
      writer.writeFinal(result);
      return { exitCode, result };
    },
    emitSuccess({ turn, modelString, cost, worktreeInfo, diffAudit, gate, expectJson, jsonValidated, jsonRepaired }) {
      const sessionId = getSessionId();
      const durationMs = Date.now() - startedAt;
      const endEv = redactSecrets({
        type: "turn_end",
        sessionId,
        slot: ctx.cfg.slot || null,
        mode: ctx.mode,
        model: modelString,
        isolatedDb: !ctx.cfg.shareDb,
        stopReason: turn.stopReason || "success",
        response: turn.response || "",
        reasoning: turn.reasoning || "",
        toolCalls: toolTracker.list,
        permissionDecisions,
        usage: turn.usage || null,
        cost,
        durationMs,
        traceFile: recorder.filePath,
        ...(worktreeInfo ? { worktree: formatWorktreeMeta(worktreeInfo) } : {}),
        ...(diffAudit ? { diffAudit } : {}),
        ...(gate ? { gate } : {}),
        ...(expectJson ? { jsonValidated, jsonRepaired } : {}),
      });
      recorder.record(endEv);
      writer.onEvent(endEv);
      const result = { ok: true, ...endEv };
      writer.writeFinal(result);
      return { exitCode: 0, result };
    },
  };
}

async function executeTurnWithJsonRepair({
  client,
  sessionId,
  prompt,
  ctx,
  attachments,
  deadline,
  recorder,
  toolTracker,
  signal,
}) {
  const expectJson = Boolean(ctx.cfg.expectJson);
  let jsonValidated = false;
  let jsonRepaired = false;

  let turn = await client.sendTurn({
    sessionId,
    content: buildPromptWithHint(prompt, ctx.cfg.systemHint),
    modelSelection: ctx.modelSelection,
    timeoutMs: Math.max(1, deadline - Date.now()),
    maxToolCalls: ctx.cfg.maxToolCalls,
    maxTokens: ctx.cfg.maxTokens,
    attachments,
    delivery: ctx.cfg.delivery || undefined,
    signal,
  });

  if (!turn.ok || !expectJson) {
    return { turn, expectJson, jsonValidated, jsonRepaired };
  }

  jsonValidated = true;
  let check = validateJsonOutput(turn.response);
  if (check.valid) {
    return { turn, expectJson, jsonValidated, jsonRepaired };
  }

  const remainingMs = deadline - Date.now();
  if (remainingMs <= 0) {
    return {
      turn: {
        ...turn,
        ok: false,
        error: {
          code: "TURN_TIMEOUT",
          message: `Turn timed out before JSON repair after ${Math.round(ctx.cfg.timeoutSec)}s`,
        },
      },
      expectJson,
      jsonValidated,
      jsonRepaired: false,
    };
  }

  const usedTools = turn.toolCallCount ?? toolTracker.list.length;
  const usedTokens = extractUsageTotalTokens(turn.usage);
  const remToolCalls = ctx.cfg.maxToolCalls !== null ? Math.max(0, ctx.cfg.maxToolCalls - usedTools) : null;
  const remTokens = ctx.cfg.maxTokens !== null ? Math.max(0, ctx.cfg.maxTokens - usedTokens) : null;

  recorder.record(
    redactSecrets({
      type: "json_repair",
      sessionId,
      reason: check.error,
    })
  );

  const repairTurn = await client.sendTurn({
    sessionId,
    content: JSON_REPAIR_PROMPT,
    modelSelection: turn.modelSelection || ctx.modelSelection,
    timeoutMs: remainingMs,
    maxToolCalls: remToolCalls,
    maxTokens: remTokens,
    signal,
  });

  jsonRepaired = true;
  turn = {
    ...repairTurn,
    usage: mergeUsage(turn.usage, repairTurn.usage),
    reasoning: [turn.reasoning, repairTurn.reasoning].filter(Boolean).join("\n"),
  };

  if (!turn.ok) {
    return { turn, expectJson, jsonValidated, jsonRepaired };
  }

  check = validateJsonOutput(turn.response);
  if (!check.valid) {
    turn = {
      ...turn,
      ok: false,
      error: {
        code: "INVALID_JSON_OUTPUT",
        message: `Invalid JSON output after repair attempt: ${check.error}`,
      },
    };
  }

  return { turn, expectJson, jsonValidated, jsonRepaired };
}

async function runPostTurnChecks({
  turn,
  ctx,
  effectiveCwd,
  baselineCommit,
  worktreeInfo,
  env,
  recorder,
  sessionId,
  pricingTable,
  jsonMeta,
}) {
  const { expectJson, jsonValidated, jsonRepaired } = jsonMeta;
  const baseExtra = {
    ...(worktreeInfo ? { worktree: formatWorktreeMeta(worktreeInfo) } : {}),
    ...(expectJson ? { jsonValidated, jsonRepaired } : {}),
  };

  let diffAudit = null;
  if (baselineCommit && (worktreeInfo || ctx.cfg.allowPaths.length > 0 || ctx.cfg.denyPaths.length > 0)) {
    diffAudit = collectWorktreeDiffAudit({
      worktreePath: effectiveCwd,
      baseCommit: baselineCommit,
      allowPaths: ctx.cfg.allowPaths,
      denyPaths: ctx.cfg.denyPaths,
    });
    recorder.record(redactSecrets({ type: "diff_audit", sessionId, ...diffAudit }));
    if (!diffAudit.ok) {
      const badList = [...diffAudit.deniedFiles, ...diffAudit.outOfScopeFiles];
      return {
        ok: false,
        preserveBranch: true,
        failedTurn: {
          ...turn,
          ok: false,
          error: {
            code: "DIFF_AUDIT_FAILED",
            message: `Out-of-scope or denied file changes detected: ${badList.join(", ")}`,
          },
        },
        extra: { diffAudit, ...baseExtra },
      };
    }
  }

  const modelString = formatModelString(turn.modelSelection || ctx.modelSelection);
  const cost = estimateRunCost(turn.usage, modelString, pricingTable);
  if (ctx.cfg.maxCostUsd !== null && cost.pricingStatus === "priced" && cost.costUsd > ctx.cfg.maxCostUsd) {
    return {
      ok: false,
      preserveBranch: true,
      failedTurn: {
        ...turn,
        ok: false,
        error: {
          code: "MAX_COST_EXCEEDED",
          message: `Estimated cost $${cost.costUsd} exceeded limit $${ctx.cfg.maxCostUsd}.`,
        },
      },
      extra: {
        cost,
        ...(diffAudit ? { diffAudit } : {}),
        ...baseExtra,
      },
    };
  }

  let gate = null;
  if (ctx.cfg.gate) {
    gate = await runGateCommand({
      command: ctx.cfg.gate,
      cwd: effectiveCwd,
      timeoutMs: Math.round(ctx.cfg.gateTimeoutSec * 1000),
      env,
    });
    recorder.record(redactSecrets({ type: "gate", sessionId, ...gate }));
    if (!gate.ok) {
      return {
        ok: false,
        preserveBranch: true,
        failedTurn: {
          ...turn,
          ok: false,
          error: {
            code: "GATE_FAILED",
            message: gate.timedOut
              ? `Gate command timed out after ${ctx.cfg.gateTimeoutSec}s: ${ctx.cfg.gate}`
              : `Gate command exited with code ${gate.exitCode}: ${ctx.cfg.gate}`,
          },
        },
        extra: {
          ...(diffAudit ? { diffAudit } : {}),
          gate,
          cost,
          ...baseExtra,
        },
      };
    }
  }

  return { ok: true, modelString, cost, diffAudit, gate };
}

async function cleanupRunResources({ recorder, client, sessionId, lockHandle, worktreeInfo, preserveWorktree, preserveBranch }) {
  if (recorder) {
    try {
      await recorder.close();
    } catch {
      recorder = null;
    }
  }
  if (client) {
    try {
      await client.closeSession(sessionId);
    } catch {
      recorder = null;
    }
    try {
      await client.stop();
    } catch {
      recorder = null;
    }
  }
  if (lockHandle) {
    try {
      lockHandle.release();
    } catch {
      recorder = null;
    }
  }
  if (worktreeInfo) {
    try {
      cleanupManagedWorktree({
        repoRoot: worktreeInfo.repoRoot,
        worktreePath: worktreeInfo.worktreePath,
        branchName: worktreeInfo.branchName,
        keepWorktree: preserveWorktree,
        keepBranch: preserveBranch,
      });
    } catch {
      recorder = null;
    }
  }
}

export async function runPrompt({
  prompt,
  cwd = process.cwd(),
  resume = null,
  cli = {},
  env = process.env,
  stream = process.stdout,
  signal = undefined,
}) {
  const startedAt = Date.now();
  const resolvedCwd = path.resolve(cwd);
  const prepared = prepareRunContext({ cli, env, resolvedCwd, resume, stream, startedAt });
  if (prepared.failure) {
    return prepared.failure;
  }

  const { ctx, writer, attachments, pricingTable } = prepared;
  let lockHandle = null;
  let client = null;
  let recorder = null;
  let sessionId = resume || null;
  let worktreeInfo = null;
  const preserveWorktree = Boolean(ctx.cfg.keepWorktree);
  let preserveBranch = Boolean(ctx.cfg.keepBranch);
  const toolTracker = new ToolCallTracker();
  const permissionDecisions = [];

  try {
    const runtime = resolveNodeRuntime({
      enginePath: ctx.enginePath,
      env,
      explicitNode: ctx.cfg.nodeBin || undefined,
    });
    if (!runtime.ok) {
      return emitPrecheckFailure(
        writer,
        {
          code: "RUNTIME_INCOMPATIBLE",
          message: runtime.reason || "No compatible Node.js runtime found for ZCode engine.",
          hint: formatErrorHint({ code: "RUNTIME_INCOMPATIBLE" }),
          details: runtime.checked || null,
        },
        startedAt,
        2
      );
    }

    const workspace = resolveBaselineCommit(ctx, resolvedCwd);
    worktreeInfo = workspace.worktreeInfo;
    const { effectiveCwd, baselineCommit } = workspace;

    if (ctx.cfg.lock) {
      lockHandle = await acquireLock(ctx.cfg.ligongPaths.lockFile);
    }

    const { env: childEnv, warnings } = buildEngineEnv({
      baseEnv: env,
      builtinConfigPath: ctx.builtinConfigPath,
      mainFiles: ctx.mainFiles,
      ligongPaths: ctx.cfg.ligongPaths,
      shareDb: ctx.cfg.shareDb,
      providerSummary: ctx.providerSummary,
      extraCaCerts: ctx.cfg.extraCaCerts || undefined,
    });
    if (runtime.warning) warnings.push(runtime.warning);

    const handleEvent = (ev) => {
      const safeEv = redactSecrets(ev);
      toolTracker.handle(safeEv);
      if (safeEv.type === "permission") {
        permissionDecisions.push(safeEv);
      }
      recorder?.record(safeEv);
      writer.onEvent(safeEv);
    };

    client = new ZCodeAppServerClient({
      enginePath: ctx.enginePath,
      nodeExecutable: runtime.nodePath,
      cwd: effectiveCwd,
      env: childEnv,
      nativeEnv: env,
      mode: ctx.mode,
      allowTools: ctx.cfg.allowTools,
      denyTools: ctx.cfg.denyTools,
      allowPaths: ctx.cfg.allowPaths,
      denyPaths: ctx.cfg.denyPaths,
      denyCommandPatterns: ctx.cfg.denyCommandPatterns,
      nativeSearchEnhancementsEnabled: ctx.cfg.nativeSearchEnhancementsEnabled,
      onEvent: handleEvent,
    });

    client.start();
    await client.waitForStorageReady();

    if (resume) {
      const resumed = await client.resumeSession({ sessionId: resume, workspacePath: effectiveCwd });
      sessionId = resumed.sessionId;
    } else {
      const created = await client.createSession({
        workspacePath: effectiveCwd,
        mode: ctx.mode,
        model: ctx.modelSelection,
        persistence: "deferred",
      });
      sessionId = created.sessionId;
    }

    recorder = new TraceRecorder(ctx.cfg.ligongPaths.tracesDir, sessionId);
    const sessionEvent = redactSecrets({
      type: "session",
      sessionId,
      slot: ctx.cfg.slot || null,
      mode: ctx.mode,
      model: formatModelString(ctx.modelSelection),
      profile: ctx.cfg.profileName,
      cwd: effectiveCwd,
      ...(worktreeInfo ? { worktree: formatWorktreeMeta(worktreeInfo, true) } : {}),
      isolatedDb: !ctx.cfg.shareDb,
      enginePath: ctx.enginePath,
      nodePath: runtime.nodePath,
      warnings,
      prompt,
    });
    recorder.record(sessionEvent);
    writer.onEvent(sessionEvent);

    await client.subscribe(sessionId);

    const emitter = createTurnEmitter({
      ctx,
      writer,
      recorder,
      toolTracker,
      permissionDecisions,
      startedAt,
      getSessionId: () => sessionId,
    });

    const deadline = startedAt + ctx.cfg.timeoutSec * 1000;
    const executed = await executeTurnWithJsonRepair({
      client,
      sessionId,
      prompt,
      ctx,
      attachments,
      deadline,
      recorder,
      toolTracker,
      signal,
    });

    if (!executed.turn.ok) {
      return emitter.emitFailure(
        executed.turn,
        executed.expectJson ? { jsonValidated: executed.jsonValidated, jsonRepaired: executed.jsonRepaired } : {}
      );
    }

    const checks = await runPostTurnChecks({
      turn: executed.turn,
      ctx,
      effectiveCwd,
      baselineCommit,
      worktreeInfo,
      env,
      recorder,
      sessionId,
      pricingTable,
      jsonMeta: executed,
    });

    if (!checks.ok) {
      if (checks.preserveBranch) preserveBranch = true;
      return emitter.emitFailure(checks.failedTurn, checks.extra);
    }

    return emitter.emitSuccess({
      turn: executed.turn,
      modelString: checks.modelString,
      cost: checks.cost,
      worktreeInfo,
      diffAudit: checks.diffAudit,
      gate: checks.gate,
      expectJson: executed.expectJson,
      jsonValidated: executed.jsonValidated,
      jsonRepaired: executed.jsonRepaired,
    });
  } catch (err) {
    const durationMs = Date.now() - startedAt;
    const error = redactSecrets({
      code: err.code || "RUNTIME_ERROR",
      message: err.message,
      hint: formatErrorHint(err),
    });
    const errorEv = {
      type: "error",
      ...error,
      sessionId,
      slot: ctx.cfg.slot || null,
      durationMs,
      traceFile: recorder?.filePath || null,
    };
    recorder?.record(errorEv);
    writer.onEvent(errorEv);
    const result = {
      ok: false,
      sessionId,
      slot: ctx.cfg.slot || null,
      isolatedDb: !ctx.cfg.shareDb,
      durationMs,
      traceFile: recorder?.filePath || null,
      error,
    };
    writer.writeFinal(result);
    return { exitCode: 1, result };
  } finally {
    await cleanupRunResources({
      recorder,
      client,
      sessionId,
      lockHandle,
      worktreeInfo,
      preserveWorktree,
      preserveBranch,
    });
  }
}
