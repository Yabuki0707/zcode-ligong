import crypto from "node:crypto";
import fs from "node:fs";
import { APP_VERSION } from "./constants.mjs";
import { redactSecrets } from "./trace.mjs";

export const DEFAULT_PRICING_TABLE = Object.freeze({});

const FORBIDDEN_KEYS = new Set(["__proto__", "constructor", "prototype"]);
const ALLOWED_PRICING_KEYS = new Set(["inputPerM", "outputPerM", "cacheReadPerM", "cacheWritePerM"]);
const SUCCEEDED_STATUSES = new Set(["success", "completed", "end_turn", "stop", "ok"]);

const INPUT_TOKEN_KEYS = ["inputTokens", "input_tokens"];
const OUTPUT_TOKEN_KEYS = ["outputTokens", "output_tokens"];
const CACHE_READ_TOKEN_KEYS = [
  "cacheReadTokens",
  "cache_read_tokens",
  "cachedInputTokens",
  "cached_input_tokens",
  "cache_read_input_tokens",
];
const CACHE_WRITE_TOKEN_KEYS = [
  "cacheWriteTokens",
  "cache_write_tokens",
  "cacheCreationInputTokens",
  "cache_creation_input_tokens",
];

function isPlainObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function assertNonNegativeRate(value, field, pattern) {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
    throw new TypeError(`Invalid pricing rate "${field}" for "${pattern}": expected non-negative finite number.`);
  }
  return value;
}

function validatePricingEntry(pattern, entry) {
  if (typeof pattern !== "string" || pattern.trim().length === 0) {
    throw new TypeError("Pricing pattern key must be a non-empty string.");
  }
  if (FORBIDDEN_KEYS.has(pattern)) {
    throw new TypeError(`Forbidden pricing pattern key "${pattern}".`);
  }
  if (!isPlainObject(entry)) {
    throw new TypeError(`Pricing entry for "${pattern}" must be a plain object.`);
  }
  for (const key of Object.keys(entry)) {
    if (!ALLOWED_PRICING_KEYS.has(key)) {
      throw new TypeError(`Unknown pricing field "${key}" for "${pattern}".`);
    }
  }
  if (!Object.prototype.hasOwnProperty.call(entry, "inputPerM")) {
    throw new TypeError(`Missing required pricing field "inputPerM" for "${pattern}".`);
  }
  if (!Object.prototype.hasOwnProperty.call(entry, "outputPerM")) {
    throw new TypeError(`Missing required pricing field "outputPerM" for "${pattern}".`);
  }
  const normalized = {
    inputPerM: assertNonNegativeRate(entry.inputPerM, "inputPerM", pattern),
    outputPerM: assertNonNegativeRate(entry.outputPerM, "outputPerM", pattern),
  };
  if (entry.cacheReadPerM !== undefined) {
    normalized.cacheReadPerM = assertNonNegativeRate(entry.cacheReadPerM, "cacheReadPerM", pattern);
  }
  if (entry.cacheWritePerM !== undefined) {
    normalized.cacheWritePerM = assertNonNegativeRate(entry.cacheWritePerM, "cacheWritePerM", pattern);
  }
  return normalized;
}

function validatePricingTable(table, label) {
  if (!isPlainObject(table)) {
    throw new TypeError(`${label} must be a plain object mapping model patterns to pricing entries.`);
  }
  const out = {};
  for (const [pattern, entry] of Object.entries(table)) {
    out[pattern] = validatePricingEntry(pattern, entry);
  }
  return out;
}

export function loadPricingTable(filePath, userPricing = {}) {
  let fileTable = {};
  if (filePath !== undefined && filePath !== null && String(filePath).trim() !== "") {
    const raw = fs.readFileSync(String(filePath), "utf8");
    let parsed;
    try {
      parsed = JSON.parse(raw);
    } catch (err) {
      throw new Error(`Invalid JSON in pricing file "${filePath}": ${err.message}`);
    }
    fileTable = validatePricingTable(parsed, `Pricing file "${filePath}"`);
  }
  const validatedUser = validatePricingTable(userPricing, "userPricing");
  return { ...fileTable, ...validatedUser };
}

function matchGlob(pattern, text) {
  let pi = 0;
  let ti = 0;
  let starIdx = -1;
  let matchIdx = 0;
  while (ti < text.length) {
    if (pi < pattern.length && pattern[pi] === text[ti]) {
      pi += 1;
      ti += 1;
    } else if (pi < pattern.length && pattern[pi] === "*") {
      starIdx = pi;
      matchIdx = ti;
      pi += 1;
    } else if (starIdx !== -1) {
      pi = starIdx + 1;
      matchIdx += 1;
      ti = matchIdx;
    } else {
      return false;
    }
  }
  while (pi < pattern.length && pattern[pi] === "*") pi += 1;
  return pi === pattern.length;
}

export function matchModelPricing(model, pricingTable) {
  if (typeof model !== "string") return null;
  const trimmed = model.trim();
  if (!trimmed) return null;
  if (!isPlainObject(pricingTable)) return null;

  const modelLower = trimmed.toLowerCase();
  if (Object.prototype.hasOwnProperty.call(pricingTable, trimmed)) {
    return { key: trimmed, pricing: pricingTable[trimmed] };
  }

  let bestCandidate = null;
  for (const key of Object.keys(pricingTable)) {
    if (FORBIDDEN_KEYS.has(key)) continue;
    const keyLower = key.toLowerCase();
    if (keyLower === modelLower) {
      return { key, pricing: pricingTable[key] };
    }
    const isGlob = keyLower.includes("*");
    const matched = isGlob ? matchGlob(keyLower, modelLower) : modelLower.includes(keyLower);
    if (!matched) continue;
    const literalLength = isGlob ? keyLower.replaceAll("*", "").length : keyLower.length;
    const candidate = {
      key,
      pricing: pricingTable[key],
      literalLength,
      isGlob,
      rawLength: keyLower.length,
    };
    if (!bestCandidate) {
      bestCandidate = candidate;
      continue;
    }
    const better =
      candidate.literalLength !== bestCandidate.literalLength
        ? candidate.literalLength > bestCandidate.literalLength
        : candidate.isGlob !== bestCandidate.isGlob
          ? !candidate.isGlob
          : candidate.rawLength !== bestCandidate.rawLength
            ? candidate.rawLength > bestCandidate.rawLength
            : candidate.key < bestCandidate.key;
    if (better) {
      bestCandidate = candidate;
    }
  }

  return bestCandidate ? { key: bestCandidate.key, pricing: bestCandidate.pricing } : null;
}

function readTokenField(usage, keys) {
  for (const key of keys) {
    if (!Object.prototype.hasOwnProperty.call(usage, key)) continue;
    const val = usage[key];
    if (typeof val === "number" && Number.isFinite(val) && val >= 0) {
      return { found: true, value: Math.trunc(val) };
    }
  }
  return { found: false, value: 0 };
}

function extractUsageTokens(usage, options) {
  if (!isPlainObject(usage)) return null;
  const input = readTokenField(usage, INPUT_TOKEN_KEYS);
  const output = readTokenField(usage, OUTPUT_TOKEN_KEYS);
  const cacheRead = readTokenField(usage, CACHE_READ_TOKEN_KEYS);
  const cacheWrite = readTokenField(usage, CACHE_WRITE_TOKEN_KEYS);
  if (!input.found && !output.found && !cacheRead.found && !cacheWrite.found) {
    return null;
  }
  const inputIncludesCache = Boolean(usage.inputIncludesCache || options?.inputIncludesCache);
  const billableInput = inputIncludesCache ? Math.max(0, input.value - cacheRead.value) : input.value;
  return {
    inputTokens: billableInput,
    outputTokens: output.value,
    cacheReadTokens: cacheRead.value,
    cacheWriteTokens: cacheWrite.value,
  };
}

function roundUsd(value) {
  const rounded = Math.round(value * 1e8) / 1e8;
  return rounded === 0 ? 0 : rounded;
}

function nullCostResult(pricingStatus) {
  return {
    costUsd: null,
    inputCostUsd: null,
    outputCostUsd: null,
    cacheReadCostUsd: null,
    cacheWriteCostUsd: null,
    pricingStatus,
    matchedKey: null,
  };
}

export function estimateRunCost(usage, model, pricingTable = DEFAULT_PRICING_TABLE, options = {}) {
  const tokens = extractUsageTokens(usage, options);
  if (!tokens) return nullCostResult("no_usage");
  const matched = matchModelPricing(model, pricingTable);
  if (!matched) return nullCostResult("unpriced");
  const { pricing } = matched;
  if (
    !isPlainObject(pricing) ||
    typeof pricing.inputPerM !== "number" ||
    !Number.isFinite(pricing.inputPerM) ||
    pricing.inputPerM < 0 ||
    typeof pricing.outputPerM !== "number" ||
    !Number.isFinite(pricing.outputPerM) ||
    pricing.outputPerM < 0
  ) {
    return nullCostResult("unpriced");
  }
  const cacheReadPerM =
    typeof pricing.cacheReadPerM === "number" && Number.isFinite(pricing.cacheReadPerM) && pricing.cacheReadPerM >= 0
      ? pricing.cacheReadPerM
      : 0;
  const cacheWritePerM =
    typeof pricing.cacheWritePerM === "number" && Number.isFinite(pricing.cacheWritePerM) && pricing.cacheWritePerM >= 0
      ? pricing.cacheWritePerM
      : 0;

  const inputCostUsd = roundUsd((tokens.inputTokens / 1_000_000) * pricing.inputPerM);
  const outputCostUsd = roundUsd((tokens.outputTokens / 1_000_000) * pricing.outputPerM);
  const cacheReadCostUsd = roundUsd((tokens.cacheReadTokens / 1_000_000) * cacheReadPerM);
  const cacheWriteCostUsd = roundUsd((tokens.cacheWriteTokens / 1_000_000) * cacheWritePerM);
  const costUsd = roundUsd(inputCostUsd + outputCostUsd + cacheReadCostUsd + cacheWriteCostUsd);

  return {
    costUsd,
    inputCostUsd,
    outputCostUsd,
    cacheReadCostUsd,
    cacheWriteCostUsd,
    pricingStatus: "priced",
    matchedKey: matched.key,
  };
}

export function enrichStatsWithCost(stats, pricingTable = DEFAULT_PRICING_TABLE) {
  if (!isPlainObject(stats)) {
    throw new TypeError("stats must be a plain object.");
  }
  const groupBy = stats.groupBy;
  const canPriceGroups = groupBy === undefined || groupBy === null || groupBy === "model";
  const rawGroups = Array.isArray(stats.groups) ? stats.groups : [];

  if (!canPriceGroups) {
    return {
      ...stats,
      totalCostUsd: null,
      pricedRuns: 0,
      unpricedRuns: typeof stats.totalRuns === "number" && Number.isFinite(stats.totalRuns) ? stats.totalRuns : 0,
      groups: rawGroups.map((g) => ({ ...g })),
    };
  }

  let pricedRuns = 0;
  let unpricedRuns = 0;
  let costSum = 0;
  const groups = rawGroups.map((group) => {
    const runs = typeof group.runs === "number" && Number.isFinite(group.runs) ? group.runs : 0;
    const model = group.key === "unset" ? null : group.key;
    const usage = {
      inputTokens: group.inputTokens,
      outputTokens: group.outputTokens,
      cacheReadTokens: group.cacheReadTokens,
      cacheWriteTokens: group.cacheWriteTokens,
    };
    const est = estimateRunCost(usage, model, pricingTable);
    if (est.pricingStatus === "priced") {
      pricedRuns += runs;
      costSum += est.costUsd;
      return {
        ...group,
        totalCostUsd: est.costUsd,
        pricedRuns: runs,
        unpricedRuns: 0,
      };
    }
    unpricedRuns += runs;
    return {
      ...group,
      totalCostUsd: null,
      pricedRuns: 0,
      unpricedRuns: runs,
    };
  });

  return {
    ...stats,
    totalCostUsd: pricedRuns > 0 ? roundUsd(costSum) : null,
    pricedRuns,
    unpricedRuns,
    groups,
  };
}

function deterministicHexId(seed, length) {
  return crypto.createHash("sha256").update(String(seed)).digest("hex").slice(0, length);
}

function msToUnixNanoString(ms) {
  const safeMs = typeof ms === "number" && Number.isFinite(ms) && ms >= 0 ? Math.trunc(ms) : 0;
  return (BigInt(safeMs) * 1_000_000n).toString();
}

function parseTimestampMs(value) {
  if (typeof value === "number" && Number.isFinite(value) && value >= 0) return value;
  if (typeof value === "string" && value.trim()) {
    const parsed = Date.parse(value);
    if (Number.isFinite(parsed) && parsed >= 0) return parsed;
  }
  return null;
}

function serializeRedactedValue(value) {
  const redacted = redactSecrets(value);
  if (typeof redacted === "string") return redacted;
  try {
    return JSON.stringify(redacted);
  } catch {
    return String(redacted);
  }
}

function toOtelAttribute(key, value) {
  if (value === undefined || value === null) return null;
  if (typeof value === "boolean") {
    return { key, value: { boolValue: value } };
  }
  if (typeof value === "number" && Number.isFinite(value)) {
    if (Number.isInteger(value)) {
      return { key, value: { intValue: String(value) } };
    }
    return { key, value: { doubleValue: value } };
  }
  return { key, value: { stringValue: serializeRedactedValue(value) } };
}

function toOtelDoubleAttribute(key, value) {
  if (typeof value !== "number" || !Number.isFinite(value)) return null;
  return { key, value: { doubleValue: value } };
}

function compactAttributes(list) {
  return list.filter((item) => item !== null);
}

function resolveSpanStatus(statusText, hasErrors = false) {
  const lower = String(statusText ?? "").toLowerCase();
  if (hasErrors || lower === "error" || lower === "denied" || lower.startsWith("max_") || lower.includes("fail") || lower.includes("cancel")) {
    return 2;
  }
  if (SUCCEEDED_STATUSES.has(lower)) return 1;
  return 0;
}

export function exportTracesToOtel(
  summaries,
  { serviceName = "zcode-ligong", serviceVersion = APP_VERSION, pricingTable = DEFAULT_PRICING_TABLE } = {}
) {
  if (!Array.isArray(summaries)) {
    throw new TypeError("summaries must be an array.");
  }

  const spans = [];

  for (let i = 0; i < summaries.length; i++) {
    const summary = summaries[i];
    if (!isPlainObject(summary)) continue;

    const toolCalls = Array.isArray(summary.toolCalls) ? summary.toolCalls : [];
    const errors = Array.isArray(summary.errors) ? summary.errors : [];
    const sessionSeed =
      typeof summary.sessionId === "string" && summary.sessionId.trim()
        ? summary.sessionId.trim()
        : `session:${i}:${summary.model ?? ""}:${summary.mode ?? ""}`;
    const traceId = deterministicHexId(`zcl:trace:${sessionSeed}`, 32);
    const rootSpanId = deterministicHexId(`zcl:span:${sessionSeed}:root`, 16);

    let earliestToolStart = null;
    let latestToolEnd = null;
    for (const tc of toolCalls) {
      if (!isPlainObject(tc)) continue;
      const s = parseTimestampMs(tc.startedAt);
      const e = parseTimestampMs(tc.endedAt);
      if (s !== null && (earliestToolStart === null || s < earliestToolStart)) earliestToolStart = s;
      if (e !== null && (latestToolEnd === null || e > latestToolEnd)) latestToolEnd = e;
    }

    const rootStartMs = earliestToolStart ?? 0;
    const explicitDuration =
      typeof summary.durationMs === "number" && Number.isFinite(summary.durationMs) && summary.durationMs >= 0
        ? summary.durationMs
        : null;
    const rootEndMs =
      explicitDuration !== null
        ? rootStartMs + explicitDuration
        : latestToolEnd !== null && latestToolEnd >= rootStartMs
          ? latestToolEnd
          : rootStartMs;

    const tokens = extractUsageTokens(summary.usage, {});
    const cost = estimateRunCost(summary.usage, summary.model, pricingTable);
    const rootStatusCode = resolveSpanStatus(summary.stopReason, errors.length > 0);
    const firstErrorMsg =
      errors.length > 0 && isPlainObject(errors[0]) && typeof errors[0].message === "string"
        ? serializeRedactedValue(errors[0].message)
        : errors.length > 0
          ? serializeRedactedValue(errors[0])
          : null;

    const rootAttributes = compactAttributes([
      toOtelAttribute("gen_ai.operation.name", "invoke_agent"),
      toOtelAttribute("gen_ai.request.model", summary.model),
      tokens ? toOtelAttribute("gen_ai.usage.input_tokens", tokens.inputTokens) : null,
      tokens ? toOtelAttribute("gen_ai.usage.output_tokens", tokens.outputTokens) : null,
      tokens ? toOtelAttribute("gen_ai.usage.cache_read_input_tokens", tokens.cacheReadTokens) : null,
      cost.pricingStatus === "priced" ? toOtelDoubleAttribute("zcl.cost.usd", cost.costUsd) : null,
      toOtelAttribute("zcl.session.id", summary.sessionId),
      toOtelAttribute("zcl.mode", summary.mode),
      toOtelAttribute("zcl.profile", summary.profile),
      toOtelAttribute("zcl.stop_reason", summary.stopReason),
      toOtelAttribute("zcl.prompt", summary.prompt),
    ]);

    spans.push({
      traceId,
      spanId: rootSpanId,
      name: "invoke_agent",
      kind: 3,
      startTimeUnixNano: msToUnixNanoString(rootStartMs),
      endTimeUnixNano: msToUnixNanoString(rootEndMs),
      attributes: rootAttributes,
      status:
        rootStatusCode === 2 && firstErrorMsg
          ? { code: rootStatusCode, message: firstErrorMsg }
          : { code: rootStatusCode },
    });

    for (let j = 0; j < toolCalls.length; j++) {
      const tc = toolCalls[j];
      if (!isPlainObject(tc)) continue;
      const callKey = typeof tc.callId === "string" && tc.callId.trim() ? tc.callId.trim() : `tool_${j + 1}`;
      const childSpanId = deterministicHexId(`zcl:span:${sessionSeed}:tool:${callKey}:${j}`, 16);
      const toolStartMs = parseTimestampMs(tc.startedAt) ?? rootStartMs;
      const toolExplicitDuration =
        typeof tc.durationMs === "number" && Number.isFinite(tc.durationMs) && tc.durationMs >= 0
          ? tc.durationMs
          : null;
      const parsedToolEnd = parseTimestampMs(tc.endedAt);
      const toolEndMs =
        parsedToolEnd !== null && parsedToolEnd >= toolStartMs
          ? parsedToolEnd
          : toolExplicitDuration !== null
            ? toolStartMs + toolExplicitDuration
            : toolStartMs;
      const toolStatusCode = resolveSpanStatus(tc.status, false);

      const childAttributes = compactAttributes([
        toOtelAttribute("gen_ai.operation.name", "execute_tool"),
        toOtelAttribute("gen_ai.tool.name", tc.name || "unknown"),
        toOtelAttribute("gen_ai.tool.call.id", callKey),
        toOtelAttribute("zcl.tool.status", tc.status),
        tc.input !== null && tc.input !== undefined ? toOtelAttribute("zcl.tool.input", tc.input) : null,
        tc.output !== null && tc.output !== undefined ? toOtelAttribute("zcl.tool.output", tc.output) : null,
      ]);

      spans.push({
        traceId,
        spanId: childSpanId,
        parentSpanId: rootSpanId,
        name: tc.name ? `execute_tool ${tc.name}` : "execute_tool",
        kind: 1,
        startTimeUnixNano: msToUnixNanoString(toolStartMs),
        endTimeUnixNano: msToUnixNanoString(toolEndMs),
        attributes: childAttributes,
        status: { code: toolStatusCode },
      });
    }
  }

  return {
    resourceSpans: [
      {
        resource: {
          attributes: compactAttributes([
            toOtelAttribute("service.name", serviceName),
            toOtelAttribute("service.version", serviceVersion),
          ]),
        },
        scopeSpans: [
          {
            scope: {
              name: serviceName,
              version: serviceVersion,
            },
            spans,
          },
        ],
      },
    ],
  };
}
