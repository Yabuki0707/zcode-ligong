import fs from "node:fs";
import path from "node:path";
import { APP_NAME, APP_VERSION } from "./cli-help.mjs";
import { VALID_GROUP_BY } from "./shared/values.mjs";

const DURATION_UNITS_MS = {
  ms: 1,
  s: 1000,
  m: 60 * 1000,
  h: 60 * 60 * 1000,
  d: 24 * 60 * 60 * 1000,
};

export function parseDurationMs(raw) {
  const s = String(raw || "").trim();
  const m = s.match(/^(\d+(?:\.\d+)?)(ms|s|m|h|d)$/i);
  if (!m) {
    throw new Error(`Invalid duration "${raw}". Use e.g. 30m, 24h, 7d, 45s.`);
  }
  const value = Number(m[1]);
  const unit = m[2].toLowerCase();
  const ms = Math.round(value * DURATION_UNITS_MS[unit]);
  if (!Number.isFinite(ms) || ms <= 0) {
    throw new Error(`Invalid positive duration "${raw}".`);
  }
  return ms;
}

export async function handleDoctor(opts) {
  const [
    { resolveRuntimeContext },
    { detectStaleBaseUrl },
    { getNativeBackendInfo },
    { buildRuntimeDiagnostics },
    { formatModelString },
    { redactSecrets },
  ] = await Promise.all([
    import("./runner-bootstrap.mjs"),
    import("./env.mjs"),
    import("./native.mjs"),
    import("./runtime.mjs"),
    import("./paths.mjs"),
    import("./shared/redact.mjs"),
  ]);
  const ctx = resolveRuntimeContext({ cli: opts });
  const stale = detectStaleBaseUrl(process.env, ctx.providerSummary);
  const nativeBackend = getNativeBackendInfo(process.env);
  const runtime = buildRuntimeDiagnostics({
    enginePath: ctx.enginePath,
    env: process.env,
    explicitNode: ctx.cfg.nodeBin || undefined,
  });
  const report = {
    name: APP_NAME,
    version: APP_VERSION,
    node: process.version,
    platform: process.platform,
    enginePath: ctx.enginePath,
    engineExists: Boolean(ctx.enginePath && fs.existsSync(ctx.enginePath)),
    builtinConfigPath: ctx.builtinConfigPath,
    builtinConfigExists: Boolean(ctx.builtinConfigPath && fs.existsSync(ctx.builtinConfigPath)),
    personalProviderConfig: ctx.mainFiles.personalProviderConfig,
    personalProviderConfigExists: fs.existsSync(ctx.mainFiles.personalProviderConfig),
    credentialsFile: ctx.mainFiles.credentialsFile,
    credentialsFileExists: fs.existsSync(ctx.mainFiles.credentialsFile),
    defaultModel: formatModelString(ctx.modelSelection),
    defaultMode: ctx.mode,
    isolatedDb: !ctx.cfg.shareDb,
    sessionDbPath: ctx.cfg.shareDb ? ctx.mainFiles.mainSessionDb : ctx.cfg.ligongPaths.dbFile,
    tracesDir: ctx.cfg.ligongPaths.tracesDir,
    configFile: ctx.cfg.configFile,
    configFileExists: fs.existsSync(ctx.cfg.configFile),
    profiles: Object.keys(ctx.cfg.profiles),
    staleBaseUrl: redactSecrets(stale),
    nativeBackend,
    runtime,
  };

  if (opts.json) {
    process.stdout.write(JSON.stringify(report, null, 2) + "\n");
  } else {
    const mark = (ok) => (ok ? "[OK]" : "[MISSING]");
    const lines = [
      `${APP_NAME} ${APP_VERSION} (node ${report.node}, ${report.platform})`,
      `${mark(report.engineExists)} engine: ${report.enginePath || "not found"}`,
      `${mark(report.builtinConfigExists)} builtin-config: ${report.builtinConfigPath || "not found"}`,
      `${mark(report.personalProviderConfigExists)} provider-config: ${report.personalProviderConfig}`,
      `${mark(report.credentialsFileExists)} credentials: ${report.credentialsFile}`,
      `[INFO] default model: ${report.defaultModel || "unset"}`,
      `[INFO] default mode: ${report.defaultMode}`,
      `[INFO] session db (${report.isolatedDb ? "isolated" : "shared"}): ${report.sessionDbPath}`,
      `[INFO] traces dir: ${report.tracesDir}`,
      `[INFO] profiles: ${report.profiles.join(", ")}`,
      `[INFO] rust helper: ${nativeBackend.enabled ? `enabled (${nativeBackend.binary}, features=${nativeBackend.features.join(",")})` : `fallback (${nativeBackend.reason})`}`,
      `${mark(runtime.node.ok)} engine runtime: ${runtime.node.ok ? `${runtime.node.version} (${runtime.node.nodePath}, source=${runtime.node.source})` : runtime.node.reason}`,
      `[INFO] proxy env: ${runtime.proxy.active ? "configured" : "none"}${runtime.proxy.systemProxy ? ` (system: ${runtime.proxy.systemProxy.server})` : ""}`,
    ];
    if (runtime.tls.configuredCaFile) {
      lines.push(
        `${mark(runtime.tls.configuredExists)} extra ca certs: ${runtime.tls.configuredCaFile}`
      );
    }
    if (runtime.node.warning) {
      lines.push(`[WARN] runtime: ${runtime.node.warning}`);
    }
    if (runtime.tls.warning) {
      lines.push(`[WARN] tls: ${runtime.tls.warning}`);
    }
    if (report.staleBaseUrl) {
      lines.push(`[WARN] stale ZCODE_BASE_URL detected: ${report.staleBaseUrl.value} (${report.staleBaseUrl.reason})`);
    }
    process.stdout.write(lines.join("\n") + "\n");
  }
  return report.engineExists && report.builtinConfigExists ? 0 : 1;
}

export async function handleModels(opts) {
  const [{ resolveRuntimeContext }, { formatModelString }, { redactSecrets }] = await Promise.all([
    import("./runner-bootstrap.mjs"),
    import("./paths.mjs"),
    import("./shared/redact.mjs"),
  ]);
  const ctx = resolveRuntimeContext({ cli: opts });
  const payload = {
    activeModel: formatModelString(ctx.modelSelection),
    providers: redactSecrets(ctx.providerSummary.providers),
  };
  if (opts.json) {
    process.stdout.write(JSON.stringify(payload, null, 2) + "\n");
    return 0;
  }
  process.stdout.write(`Active model: ${payload.activeModel || "unset"}\n`);
  for (const p of payload.providers) {
    process.stdout.write(`- ${p.id} (${p.label}) enabled=${p.enabled} baseUrl=${p.baseUrl || "-"}\n`);
  }
  return 0;
}

export async function handleConfig(sub, opts) {
  const action = sub || "show";
  if (action === "path") {
    const { resolveEffectiveConfig } = await import("./config.mjs");
    const cfg = resolveEffectiveConfig({ cli: { config: opts.config, slot: opts.slot } });
    process.stdout.write(cfg.configFile + "\n");
    return 0;
  }
  const [{ resolveRuntimeContext }, { writeDefaultConfig }, { redactSecrets }] = await Promise.all([
    import("./runner-bootstrap.mjs"),
    import("./config.mjs"),
    import("./shared/redact.mjs"),
  ]);
  const ctx = resolveRuntimeContext({ cli: opts });
  if (action === "init") {
    const res = writeDefaultConfig(ctx.cfg.configFile, { force: Boolean(opts.force) });
    process.stdout.write(
      res.created
        ? `Created config: ${res.path}\n`
        : `Config already exists: ${res.path} (pass --force to overwrite)\n`
    );
    return 0;
  }
  if (action === "show") {
    process.stdout.write(JSON.stringify(redactSecrets(ctx.cfg), null, 2) + "\n");
    return 0;
  }
  throw new Error(`Unknown config subcommand: ${action}. Use init | show | path.`);
}

function printTraceSummary(summary, opts) {
  if (opts.json) {
    if (opts.thinkingOnly) {
      process.stdout.write(JSON.stringify({ sessionId: summary.sessionId, reasoning: summary.reasoning }, null, 2) + "\n");
    } else if (opts.toolsOnly) {
      process.stdout.write(JSON.stringify({ sessionId: summary.sessionId, toolCalls: summary.toolCalls }, null, 2) + "\n");
    } else {
      process.stdout.write(JSON.stringify(summary, null, 2) + "\n");
    }
    return;
  }

  if (opts.thinkingOnly) {
    process.stdout.write((summary.reasoning || "(no thinking captured)") + "\n");
    return;
  }

  if (opts.toolsOnly) {
    if (summary.toolCalls.length === 0) {
      process.stdout.write("(no tool calls)\n");
      return;
    }
    for (const t of summary.toolCalls) {
      process.stdout.write(
        `- [${t.status}] ${t.name} (${t.durationMs ?? "-"}ms)\n` +
          `  input:  ${JSON.stringify(t.input)}\n` +
          `  output: ${JSON.stringify(t.output)}\n`
      );
    }
    return;
  }

  const lines = [
    `Session:  ${summary.sessionId}`,
    `Model:    ${summary.model || "-"}`,
    `Mode:     ${summary.mode || "-"}`,
    `Profile:  ${summary.profile || "-"}`,
    `Status:   ${summary.stopReason}`,
    `Duration: ${summary.durationMs ?? "-"}ms`,
    `Isolated: ${summary.isolatedDb}`,
    `Tools:    ${summary.toolCalls.length}`,
    `Errors:   ${summary.errors.length}`,
  ];
  if (summary.usage) {
    lines.push(`Usage:    ${JSON.stringify(summary.usage)}`);
  }
  lines.push("", "--- Thinking ---", summary.reasoning || "(none)");
  lines.push("", "--- Tool Calls ---");
  if (summary.toolCalls.length === 0) {
    lines.push("(none)");
  } else {
    for (const t of summary.toolCalls) {
      lines.push(`- [${t.status}] ${t.name} (${t.durationMs ?? "-"}ms) input=${JSON.stringify(t.input)}`);
    }
  }
  if (summary.permissionDecisions.length > 0) {
    lines.push("", "--- Permissions ---");
    for (const p of summary.permissionDecisions) {
      lines.push(`- ${p.decision}: ${p.toolName} (${p.reason})`);
    }
  }
  lines.push("", "--- Response ---", summary.response || "(none)");
  process.stdout.write(lines.join("\n") + "\n");
}

async function handleTraceList(tracesDir, opts) {
  const { listTraces } = await import("./trace.mjs");
  const items = listTraces(tracesDir);
  if (opts.json) {
    process.stdout.write(JSON.stringify(items, null, 2) + "\n");
    return 0;
  }
  if (items.length === 0) {
    process.stdout.write("No traces recorded yet.\n");
    return 0;
  }
  for (const it of items) {
    process.stdout.write(
      `${it.sessionId}  ${it.status.padEnd(10)}  ${String(it.mode || "-").padEnd(7)}  tools=${it.toolCount}  think=${it.thinkingChars}  ${it.model || "-"}\n`
    );
  }
  return 0;
}

async function handleTraceShow(tracesDir, cmd, target, opts) {
  if (!target) throw new Error("Missing <sessionId>.");
  const { resolveTraceFile, summarizeTraceFromFile } = await import("./trace.mjs");
  const file = resolveTraceFile(tracesDir, target);
  if (!file) throw new Error(`Trace not found for session: ${target}`);
  const summary = summarizeTraceFromFile(file);
  if (cmd === "inspect" && !opts.json) {
    const thinkingPreview = summary.reasoning ? summary.reasoning.slice(0, 400) : "(none)";
    const lines = [
      `Inspect ${summary.sessionId} [${summary.stopReason}] mode=${summary.mode} model=${summary.model}`,
      `tools=${summary.toolCalls.length} permissions=${summary.permissionDecisions.length} errors=${summary.errors.length} duration=${summary.durationMs ?? "-"}ms`,
      `thinking_preview: ${thinkingPreview.replace(/\s+/g, " ")}`,
      `response_preview: ${(summary.response || "(none)").slice(0, 300).replace(/\s+/g, " ")}`,
    ];
    process.stdout.write(lines.join("\n") + "\n");
    return 0;
  }
  printTraceSummary(summary, opts);
  return 0;
}

async function handleTraceSearch(tracesDir, opts) {
  const { searchTraces } = await import("./trace.mjs");
  const sinceMs = opts.since ? Date.now() - parseDurationMs(opts.since) : undefined;
  if (opts.limit !== undefined && (!Number.isInteger(opts.limit) || opts.limit <= 0)) {
    throw new Error(`Invalid --limit value: ${opts.limit} (must be a positive integer).`);
  }
  const items = searchTraces(
    tracesDir,
    {
      denied: Boolean(opts.denied),
      tool: opts.tool,
      model: opts.model,
      status: opts.status,
      query: opts.query,
      sinceMs,
      limit: opts.limit,
    },
    process.env
  );
  if (opts.json) {
    process.stdout.write(JSON.stringify(items, null, 2) + "\n");
    return 0;
  }
  if (items.length === 0) {
    process.stdout.write("No matching traces found.\n");
    return 0;
  }
  for (const it of items) {
    process.stdout.write(
      `${it.sessionId}  ${String(it.status || "-").padEnd(10)}  ${String(it.mode || "-").padEnd(7)}  tools=${it.toolCount}  denied=${it.deniedCount}  think=${it.thinkingChars}  ${it.model || "-"}\n`
    );
  }
  return 0;
}

async function handleTraceStats(tracesDir, cfg, opts) {
  const [{ computeTraceStats }, { enrichStatsWithCost, loadPricingTable }] = await Promise.all([
    import("./trace.mjs"),
    import("./cost.mjs"),
  ]);
  const sinceMs = opts.since ? Date.now() - parseDurationMs(opts.since) : undefined;
  if (opts.groupBy && !VALID_GROUP_BY.has(opts.groupBy)) {
    throw new Error(`Invalid --group-by value "${opts.groupBy}". Allowed: model, profile, mode.`);
  }
  const rawStats = computeTraceStats(
    tracesDir,
    {
      sinceMs,
      groupBy: opts.groupBy,
    },
    process.env
  );
  const pricingTable = loadPricingTable(opts.pricing || cfg.pricingFile, cfg.pricing);
  const stats = enrichStatsWithCost(rawStats, pricingTable);
  if (opts.json) {
    process.stdout.write(JSON.stringify(stats, null, 2) + "\n");
    return 0;
  }
  const hitPct = `${Math.round((stats.cacheHitRate || 0) * 1000) / 10}%`;
  const costLabel =
    stats.totalCostUsd !== null && stats.totalCostUsd !== undefined
      ? `$${stats.totalCostUsd} (priced=${stats.pricedRuns}, unpriced=${stats.unpricedRuns})`
      : `n/a (unpriced=${stats.unpricedRuns})`;
  const lines = [
    `Runs:       ${stats.totalRuns} (succeeded=${stats.succeeded}, failed=${stats.failed}, incomplete=${stats.incomplete})`,
    `Tokens:     in=${stats.totalInputTokens} out=${stats.totalOutputTokens} cacheRead=${stats.totalCacheReadTokens} (hit=${hitPct})`,
    `Cost:       ${costLabel}`,
    `AvgDur:     ${Math.round(stats.avgDurationMs || 0)}ms`,
    `ToolCalls:  ${stats.totalToolCalls} (denied=${stats.totalDenied})`,
  ];
  if (Array.isArray(stats.groups) && stats.groups.length > 0) {
    lines.push("", `--- By ${opts.groupBy || "model"} ---`);
    for (const g of stats.groups) {
      const gHit = `${Math.round((g.cacheHitRate || 0) * 1000) / 10}%`;
      lines.push(
        `${String(g.key).padEnd(28)}  runs=${g.runs}  ok=${g.succeeded}  fail=${g.failed}  in=${g.inputTokens}  out=${g.outputTokens}  hit=${gHit}  avg=${Math.round(g.avgDurationMs || 0)}ms`
      );
    }
  }
  process.stdout.write(lines.join("\n") + "\n");
  return 0;
}

async function handleTraceExport(tracesDir, cfg, opts) {
  const [{ searchTraces, summarizeTraceFromFile }, { exportTracesToOtel, loadPricingTable }] = await Promise.all([
    import("./trace.mjs"),
    import("./cost.mjs"),
  ]);
  if (opts.limit !== undefined && (!Number.isInteger(opts.limit) || opts.limit <= 0)) {
    throw new Error(`Invalid --limit value: ${opts.limit} (must be a positive integer).`);
  }
  const fmt = String(opts.format || "otel").toLowerCase();
  if (fmt !== "otel") {
    throw new Error(`Unsupported trace export format "${fmt}". Allowed: otel.`);
  }
  const sinceMs = opts.since ? Date.now() - parseDurationMs(opts.since) : undefined;
  const items = searchTraces(tracesDir, { sinceMs, limit: opts.limit }, process.env);
  const summaries = items.map((it) => summarizeTraceFromFile(it.file, process.env));
  const pricingTable = loadPricingTable(opts.pricing || cfg.pricingFile, cfg.pricing);
  const payload = exportTracesToOtel(summaries, {
    serviceName: APP_NAME,
    serviceVersion: APP_VERSION,
    pricingTable,
  });
  const text = JSON.stringify(payload, null, 2) + "\n";
  if (opts.out) {
    const outPath = path.resolve(opts.out);
    if (fs.existsSync(outPath)) {
      const stat = fs.lstatSync(outPath);
      if (stat.isSymbolicLink() || !stat.isFile()) {
        throw new Error(`Refusing to write trace export to non-regular file: ${outPath}`);
      }
      if (!opts.force) {
        throw new Error(`Output file already exists: ${outPath} (pass --force to overwrite).`);
      }
    }
    fs.writeFileSync(outPath, text, { encoding: "utf8", mode: 0o600 });
    process.stdout.write(`Exported ${summaries.length} trace(s) to ${outPath}\n`);
  } else {
    process.stdout.write(text);
  }
  return 0;
}

async function handleSessionsEngineAction(action, target, extraArg, opts) {
  const sessions = await import("./runner-sessions.mjs");
  const cwd = opts.cwd || process.cwd();
  if (action === "list") {
    if (opts.limit !== undefined && (!Number.isInteger(opts.limit) || opts.limit <= 0)) {
      throw new Error(`Invalid --limit value: ${opts.limit} (must be a positive integer).`);
    }
    const res = await sessions.listEngineSessionsCommand({
      cwd,
      limit: opts.limit ?? 50,
      cli: opts,
    });
    if (opts.json) {
      process.stdout.write(JSON.stringify(res.sessions, null, 2) + "\n");
      return 0;
    }
    if (res.sessions.length === 0) {
      process.stdout.write("No sessions found in engine store.\n");
      return 0;
    }
    for (const s of res.sessions) {
      const id = s.sessionId || s.id || "-";
      const title = s.title ? `  ${String(s.title).slice(0, 60)}` : "";
      process.stdout.write(`${id}  ${String(s.mode || "-").padEnd(7)}${title}\n`);
    }
    return 0;
  }
  if (!target) {
    throw new Error(`Missing <sessionId> for "sessions ${action}".`);
  }
  if (action === "fork") {
    if (opts.revision !== undefined && (!Number.isInteger(opts.revision) || opts.revision < 0)) {
      throw new Error(`Invalid --revision value: ${opts.revision} (must be a non-negative integer).`);
    }
    const res = await sessions.forkSessionCommand({
      sessionId: target,
      expectedRevision: opts.revision,
      cwd,
      cli: opts,
    });
    process.stdout.write(
      opts.json
        ? JSON.stringify(res, null, 2) + "\n"
        : `Forked ${target} -> ${res.newSessionId || "(unknown)"}\n`
    );
    return 0;
  }
  if (action === "compact") {
    if (opts.revision !== undefined && (!Number.isInteger(opts.revision) || opts.revision < 0)) {
      throw new Error(`Invalid --revision value: ${opts.revision} (must be a non-negative integer).`);
    }
    const res = await sessions.compactSessionCommand({
      sessionId: target,
      instructions: opts.instructions,
      inputId: opts.inputId,
      expectedRevision: opts.revision,
      cwd,
      cli: opts,
    });
    process.stdout.write(
      opts.json
        ? JSON.stringify(res, null, 2) + "\n"
        : `Compacted session ${target}\n`
    );
    return 0;
  }
  if (action === "usage") {
    const res = await sessions.getEngineSessionUsageCommand({
      sessionId: target,
      cwd,
      cli: opts,
    });
    if (opts.json) {
      process.stdout.write(JSON.stringify(res, null, 2) + "\n");
    } else {
      const u = res.usage || {};
      process.stdout.write(
        `Session: ${target}\nTokens:  total=${u.totalTokens ?? 0} in=${u.inputTokens ?? 0} out=${u.outputTokens ?? 0} reasoning=${u.reasoningTokens ?? 0} cacheRead=${u.cacheReadTokens ?? 0}\nRequests: ${u.modelRequestCount ?? 0} (errors=${u.modelErrorCount ?? 0})\n`
      );
    }
    return 0;
  }
  if (action === "cancel-task") {
    if (!extraArg) {
      throw new Error('Missing <taskId> for "sessions cancel-task <sessionId> <taskId>".');
    }
    const res = await sessions.cancelBackgroundTaskCommand({
      sessionId: target,
      taskId: extraArg,
      cwd,
      cli: opts,
    });
    process.stdout.write(
      opts.json
        ? JSON.stringify(res, null, 2) + "\n"
        : `Cancelled background task ${extraArg} in session ${target}\n`
    );
    return 0;
  }
  throw new Error(`Unknown sessions subcommand: ${action}.`);
}

export async function handleTraceOrSessions(cmd, sub, arg, extraArg, opts) {
  const action = cmd === "inspect" ? "show" : sub || "list";
  const target = cmd === "inspect" ? sub : arg;

  if (cmd === "sessions") {
    if (action === "list" && opts.source) {
      const src = String(opts.source).toLowerCase();
      if (src !== "traces" && src !== "engine") {
        throw new Error(`Invalid --source value "${opts.source}". Allowed: traces, engine.`);
      }
      if (src === "engine") {
        return handleSessionsEngineAction("list", target, extraArg, opts);
      }
    }
    if (["fork", "compact", "usage", "cancel-task"].includes(action)) {
      return handleSessionsEngineAction(action, target, extraArg, opts);
    }
  }

  const { resolveEffectiveConfig } = await import("./config.mjs");
  const cfg = resolveEffectiveConfig({ cli: { config: opts.config } });
  const tracesDir = cfg.ligongPaths.tracesDir;

  if (action === "list") return handleTraceList(tracesDir, opts);
  if (action === "show") return handleTraceShow(tracesDir, cmd, target, opts);
  if (action === "search" && cmd === "trace") return handleTraceSearch(tracesDir, opts);
  if (action === "stats" && cmd === "trace") return handleTraceStats(tracesDir, cfg, opts);
  if (action === "export" && cmd === "trace") return handleTraceExport(tracesDir, cfg, opts);

  throw new Error(
    cmd === "trace"
      ? `Unknown trace subcommand: ${action}. Use list | show | search | stats | export.`
      : `Unknown ${cmd} subcommand: ${action}. Use list | show | fork | compact | usage | cancel-task.`
  );
}

export async function handleJobs(sub, target, opts) {
  const [{ resolveEffectiveConfig }, jobsMod] = await Promise.all([
    import("./config.mjs"),
    import("./jobs.mjs"),
  ]);
  const { cancelJob, cleanJobs, getJobStatus, listJobs, readJobLogs, waitForJob } = jobsMod;
  const cfg = resolveEffectiveConfig({ cli: { config: opts.config } });
  const rootDir = cfg.ligongPaths.root;
  const action = sub || "list";

  if (action === "list") {
    const items = listJobs(rootDir);
    if (opts.json) {
      process.stdout.write(JSON.stringify(items, null, 2) + "\n");
      return 0;
    }
    if (items.length === 0) {
      process.stdout.write("No background jobs recorded.\n");
      return 0;
    }
    for (const j of items) {
      process.stdout.write(`${j.jobId}  ${String(j.status).padEnd(10)}  pid=${j.pid}  slot=${j.slot || "-"}  ${j.startedAt}\n`);
    }
    return 0;
  }

  if (action === "clean") {
    const olderThanMs = opts.olderThan ? parseDurationMs(opts.olderThan) : 0;
    const res = cleanJobs(rootDir, { olderThanMs, dryRun: Boolean(opts.dryRun) });
    if (opts.json) {
      process.stdout.write(JSON.stringify(res, null, 2) + "\n");
    } else {
      const verb = res.dryRun ? "Would remove" : "Removed";
      process.stdout.write(
        `${verb} ${res.removed.length} job(s) (skippedRunning=${res.skippedRunning.length}, keptRecent=${res.keptRecent.length})\n`
      );
    }
    return 0;
  }

  if (!target) throw new Error(`Missing <jobId> for "jobs ${action}".`);
  if (action === "status") {
    const job = getJobStatus(rootDir, target);
    process.stdout.write(
      opts.json
        ? JSON.stringify(job, null, 2) + "\n"
        : `${job.jobId}  status=${job.status}  pid=${job.pid}  log=${job.logFile}\n`
    );
    return 0;
  }
  if (action === "wait") {
    if (opts.pollMs !== undefined && (!Number.isInteger(opts.pollMs) || opts.pollMs < 10)) {
      throw new Error(`Invalid --poll-ms value: ${opts.pollMs} (must be an integer >= 10).`);
    }
    const timeoutMs = (opts.timeout !== undefined ? opts.timeout : 300) * 1000;
    const pollMs = opts.pollMs !== undefined ? opts.pollMs : 250;
    const job = await waitForJob(rootDir, target, { timeoutMs, pollMs });
    process.stdout.write(
      opts.json
        ? JSON.stringify(job, null, 2) + "\n"
        : job.timedOut
          ? `Timed out waiting for job ${job.jobId} (status=${job.status})\n`
          : `Job ${job.jobId} finished with status=${job.status}\n`
    );
    return job.timedOut ? 124 : 0;
  }
  if (action === "logs") {
    if (opts.tail !== undefined && (!Number.isInteger(opts.tail) || opts.tail < 0)) {
      throw new Error(`Invalid --tail value: ${opts.tail} (must be a non-negative integer).`);
    }
    const tailBytes = opts.tail !== undefined ? opts.tail : 16384;
    const text = readJobLogs(rootDir, target, { tailBytes });
    process.stdout.write(text);
    if (text && !text.endsWith("\n")) process.stdout.write("\n");
    return 0;
  }
  if (action === "cancel") {
    const job = cancelJob(rootDir, target);
    process.stdout.write(
      opts.json
        ? JSON.stringify(job, null, 2) + "\n"
        : `Cancelled job ${job.jobId} (status=${job.status})\n`
    );
    return 0;
  }
  throw new Error(`Unknown jobs subcommand: ${action}. Use list | status | logs | wait | cancel | clean.`);
}

export async function handleWorktree(sub, branch, opts) {
  const { applyManagedWorktreeBranch, getManagedWorktreeDiff } = await import("./worktree.mjs");
  const action = sub || "";
  if (!branch) {
    throw new Error(`Missing <branch> for "worktree ${action || "<diff|apply>"}".`);
  }
  const cwd = opts.cwd || process.cwd();
  if (action === "diff") {
    const res = getManagedWorktreeDiff({
      cwd,
      branchName: branch,
      baseRef: opts.baseRef || "HEAD",
      statOnly: Boolean(opts.stat),
    });
    if (opts.json) {
      process.stdout.write(JSON.stringify(res, null, 2) + "\n");
    } else if (opts.stat) {
      process.stdout.write((res.diffStat || "(no changes)") + "\n");
    } else {
      process.stdout.write(res.patch || (res.diffStat ? res.diffStat + "\n" : "(no changes)\n"));
    }
    return 0;
  }
  if (action === "apply") {
    const res = applyManagedWorktreeBranch({
      cwd,
      branchName: branch,
      deleteBranch: Boolean(opts.deleteBranch),
    });
    process.stdout.write(
      opts.json
        ? JSON.stringify(res, null, 2) + "\n"
        : `Applied ${res.branchName} (head=${res.mergedCommit || "-"}${res.deletedBranch ? ", branch deleted" : ""})\n`
    );
    return 0;
  }
  throw new Error(`Unknown worktree subcommand: ${action}. Use diff | apply.`);
}
