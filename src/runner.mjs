import fs from "node:fs";
import path from "node:path";
import { resolveEffectiveConfig } from "./config.mjs";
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
import { assertSafeSessionId, redactSecrets, ToolCallTracker, TraceRecorder } from "./trace.mjs";

function isExistingFile(filePath) {
  if (!filePath) return false;
  try {
    return fs.statSync(filePath).isFile();
  } catch {
    return false;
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

export async function runPrompt({
  prompt,
  cwd = process.cwd(),
  resume = null,
  cli = {},
  env = process.env,
  stream = process.stdout,
}) {
  const startedAt = Date.now();
  const resolvedCwd = path.resolve(cwd);
  const fallbackWriter = createOutputWriter({
    output: cli.output || "text",
    showThinking: Boolean(cli.showThinking),
    stream,
  });

  let ctx;
  try {
    ctx = resolveRuntimeContext({ cli, env });
    if (resume) assertSafeSessionId(resume);
  } catch (err) {
    return emitPrecheckFailure(
      fallbackWriter,
      {
        code: err.code || "CONFIG_ERROR",
        message: err.message,
        hint: formatErrorHint(err),
      },
      startedAt,
      1
    );
  }

  const writer = createOutputWriter({
    output: ctx.cfg.output,
    showThinking: Boolean(cli.showThinking),
    stream,
  });

  if (!isExistingFile(ctx.enginePath)) {
    return emitPrecheckFailure(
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
    );
  }

  if (!isExistingFile(ctx.builtinConfigPath)) {
    return emitPrecheckFailure(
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
    );
  }

  try {
    assertProjectConfigPolicy({
      cwd: resolvedCwd,
      trustProjectConfig: ctx.cfg.trustProjectConfig,
    });
  } catch (err) {
    return emitPrecheckFailure(
      writer,
      {
        code: err.code || "PROJECT_CONFIG_REFUSED",
        message: err.message,
        hint: formatErrorHint(err),
        details: err.details || null,
      },
      startedAt,
      2
    );
  }

  let lockHandle = null;
  let client = null;
  let recorder = null;
  let sessionId = resume || null;
  const toolTracker = new ToolCallTracker();
  const permissionDecisions = [];

  try {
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
    });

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
      cwd: resolvedCwd,
      env: childEnv,
      nativeEnv: env,
      mode: ctx.mode,
      allowTools: ctx.cfg.allowTools,
      denyTools: ctx.cfg.denyTools,
      denyCommandPatterns: ctx.cfg.denyCommandPatterns,
      nativeSearchEnhancementsEnabled: ctx.cfg.nativeSearchEnhancementsEnabled,
      onEvent: handleEvent,
    });

    client.start();
    await client.waitForStorageReady();

    if (resume) {
      const resumed = await client.resumeSession({
        sessionId: resume,
        workspacePath: resolvedCwd,
      });
      sessionId = resumed.sessionId;
    } else {
      const created = await client.createSession({
        workspacePath: resolvedCwd,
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
      mode: ctx.mode,
      model: formatModelString(ctx.modelSelection),
      profile: ctx.cfg.profileName,
      cwd: resolvedCwd,
      isolatedDb: !ctx.cfg.shareDb,
      enginePath: ctx.enginePath,
      warnings,
      prompt,
    });
    recorder.record(sessionEvent);
    writer.onEvent(sessionEvent);

    await client.subscribe(sessionId);

    const turn = await client.sendTurn({
      sessionId,
      content: buildPromptWithHint(prompt, ctx.cfg.systemHint),
      modelSelection: ctx.modelSelection,
      timeoutMs: ctx.cfg.timeoutSec * 1000,
    });

    const durationMs = Date.now() - startedAt;

    if (!turn.ok) {
      const error = redactSecrets({
        code: turn.error?.code || "TURN_FAILED",
        message: turn.error?.message || "Turn failed",
        hint: formatErrorHint(turn.error),
      });
      const errorEv = {
        type: "error",
        ...error,
        sessionId,
        durationMs,
        traceFile: recorder.filePath,
      };
      recorder.record(errorEv);
      writer.onEvent(errorEv);
      const result = redactSecrets({
        ok: false,
        sessionId,
        mode: ctx.mode,
        model: formatModelString(turn.modelSelection || ctx.modelSelection),
        isolatedDb: !ctx.cfg.shareDb,
        response: turn.response || "",
        reasoning: turn.reasoning || "",
        toolCalls: toolTracker.list,
        permissionDecisions,
        usage: turn.usage || null,
        durationMs,
        traceFile: recorder.filePath,
        error,
      });
      writer.writeFinal(result);
      return { exitCode: 1, result };
    }

    const endEv = redactSecrets({
      type: "turn_end",
      sessionId,
      mode: ctx.mode,
      model: formatModelString(turn.modelSelection || ctx.modelSelection),
      isolatedDb: !ctx.cfg.shareDb,
      stopReason: turn.stopReason || "success",
      response: turn.response || "",
      reasoning: turn.reasoning || "",
      toolCalls: toolTracker.list,
      permissionDecisions,
      usage: turn.usage || null,
      durationMs,
      traceFile: recorder.filePath,
    });
    recorder.record(endEv);
    writer.onEvent(endEv);

    const result = { ok: true, ...endEv };
    writer.writeFinal(result);
    return { exitCode: 0, result };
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
      durationMs,
      traceFile: recorder?.filePath || null,
    };
    recorder?.record(errorEv);
    writer.onEvent(errorEv);
    const result = {
      ok: false,
      sessionId,
      isolatedDb: !ctx.cfg.shareDb,
      durationMs,
      traceFile: recorder?.filePath || null,
      error,
    };
    writer.writeFinal(result);
    return { exitCode: 1, result };
  } finally {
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
        client = client || null;
      }
      try {
        await client.stop();
      } catch {
        client = null;
      }
    }
    if (lockHandle) {
      try {
        lockHandle.release();
      } catch {
        lockHandle = null;
      }
    }
  }
}
