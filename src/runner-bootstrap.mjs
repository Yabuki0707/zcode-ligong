import { resolveEffectiveConfig } from "./config.mjs";
import { buildEngineEnv } from "./env.mjs";
import { acquireLock } from "./lock.mjs";
import {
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
import { createCodedError, isExistingFile } from "./shared/values.mjs";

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

export function validateEngineFiles(ctx) {
  if (!isExistingFile(ctx.enginePath)) {
    return {
      code: "ENGINE_NOT_FOUND",
      message: ctx.enginePath
        ? `ZCode engine file not found at: ${ctx.enginePath}`
        : "Could not locate ZCode engine (zcode.cjs).",
      hint: "Install ZCode or pass --engine <path-to-zcode.cjs> / set ZCODE_LIGONG_ENGINE.",
    };
  }
  if (!isExistingFile(ctx.builtinConfigPath)) {
    return {
      code: "BUILTIN_CONFIG_NOT_FOUND",
      message: ctx.builtinConfigPath
        ? `Built-in provider config file not found at: ${ctx.builtinConfigPath}`
        : "Could not locate zcode-builtin.json.",
      hint: "Pass --builtin-config <path-to-zcode-builtin.json> or run `zcode-ligong doctor`.",
    };
  }
  return null;
}

export function assertEnginePrerequisites({ ctx, resolvedCwd, env }) {
  const fileErr = validateEngineFiles(ctx);
  if (fileErr) {
    throw createCodedError(fileErr.code, fileErr.message);
  }
  assertProjectConfigPolicy({
    cwd: resolvedCwd,
    trustProjectConfig: ctx.cfg.trustProjectConfig,
  });
  const runtime = resolveNodeRuntime({
    enginePath: ctx.enginePath,
    env,
    explicitNode: ctx.cfg.nodeBin || undefined,
  });
  if (!runtime.ok) {
    const err = createCodedError(
      "RUNTIME_INCOMPATIBLE",
      runtime.reason || "No compatible Node.js runtime found for ZCode engine."
    );
    err.details = runtime.checked || null;
    throw err;
  }
  return runtime;
}

export async function openManagedEngineClient({
  ctx,
  runtime,
  cwd,
  env,
  withPolicy = false,
  onEvent = undefined,
}) {
  let lockHandle = null;
  let client = null;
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
      extraCaCerts: ctx.cfg.extraCaCerts || undefined,
    });
    if (runtime.warning) warnings.push(runtime.warning);

    client = new ZCodeAppServerClient({
      enginePath: ctx.enginePath,
      nodeExecutable: runtime.nodePath,
      cwd,
      env: childEnv,
      nativeEnv: env,
      mode: ctx.mode,
      ...(withPolicy
        ? {
            allowTools: ctx.cfg.allowTools,
            denyTools: ctx.cfg.denyTools,
            allowPaths: ctx.cfg.allowPaths,
            denyPaths: ctx.cfg.denyPaths,
            denyCommandPatterns: ctx.cfg.denyCommandPatterns,
          }
        : {}),
      nativeSearchEnhancementsEnabled: ctx.cfg.nativeSearchEnhancementsEnabled,
      ...(onEvent ? { onEvent } : {}),
    });
    client.start();
    await client.waitForStorageReady();
    return { client, lockHandle, warnings };
  } catch (err) {
    if (client) {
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
    throw err;
  }
}
