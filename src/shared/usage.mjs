import { isPlainObject } from "./values.mjs";

export const INPUT_TOKEN_KEYS = ["inputTokens", "input_tokens", "promptTokens", "prompt_tokens"];
export const OUTPUT_TOKEN_KEYS = ["outputTokens", "output_tokens", "completionTokens", "completion_tokens"];
export const BILLABLE_INPUT_TOKEN_KEYS = ["inputTokens", "input_tokens"];
export const BILLABLE_OUTPUT_TOKEN_KEYS = ["outputTokens", "output_tokens"];
export const CACHE_READ_TOKEN_KEYS = [
  "cacheReadTokens",
  "cache_read_tokens",
  "cachedInputTokens",
  "cached_input_tokens",
  "cache_read_input_tokens",
];
export const CACHE_WRITE_TOKEN_KEYS = [
  "cacheWriteTokens",
  "cache_write_tokens",
  "cacheCreationInputTokens",
  "cache_creation_input_tokens",
];
export const TOTAL_TOKEN_KEYS = ["totalTokens", "total_tokens"];

const MERGEABLE_USAGE_KEYS = [
  "inputTokens",
  "outputTokens",
  "totalTokens",
  "cacheReadTokens",
  "cacheWriteTokens",
  "input_tokens",
  "output_tokens",
  "total_tokens",
  "promptTokens",
  "completionTokens",
  "prompt_tokens",
  "completion_tokens",
];

export function readUsageTokenField(usage, keys) {
  if (!isPlainObject(usage)) return { found: false, value: 0 };
  for (const key of keys) {
    if (!Object.prototype.hasOwnProperty.call(usage, key)) continue;
    const val = usage[key];
    if (typeof val === "number" && Number.isFinite(val) && val >= 0) {
      return { found: true, value: Math.trunc(val) };
    }
  }
  return { found: false, value: 0 };
}

export function extractTokenCount(usage, keys) {
  return readUsageTokenField(usage, keys).value;
}

export function extractUsageBreakdown(usage, options = {}) {
  if (!isPlainObject(usage)) return null;
  const input = readUsageTokenField(usage, BILLABLE_INPUT_TOKEN_KEYS);
  const output = readUsageTokenField(usage, BILLABLE_OUTPUT_TOKEN_KEYS);
  const cacheRead = readUsageTokenField(usage, CACHE_READ_TOKEN_KEYS);
  const cacheWrite = readUsageTokenField(usage, CACHE_WRITE_TOKEN_KEYS);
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

export function extractUsageTotalTokens(usage) {
  if (!usage || typeof usage !== "object") return 0;
  const input = Number(usage.inputTokens ?? usage.input_tokens ?? usage.promptTokens ?? usage.prompt_tokens ?? 0);
  const output = Number(usage.outputTokens ?? usage.output_tokens ?? usage.completionTokens ?? usage.completion_tokens ?? 0);
  const safeIn = Number.isFinite(input) && input > 0 ? input : 0;
  const safeOut = Number.isFinite(output) && output > 0 ? output : 0;
  if (safeIn + safeOut > 0) return safeIn + safeOut;
  const total = Number(usage.totalTokens ?? usage.total_tokens ?? 0);
  return Number.isFinite(total) && total > 0 ? total : 0;
}

export function mergeUsage(first, second) {
  if (!first) return second || null;
  if (!second) return first || null;
  const addNum = (a, b) => {
    const na = Number(a);
    const nb = Number(b);
    const hasA = Number.isFinite(na);
    const hasB = Number.isFinite(nb);
    if (!hasA && !hasB) return undefined;
    return (hasA ? na : 0) + (hasB ? nb : 0);
  };
  const out = { ...first, ...second };
  for (const key of MERGEABLE_USAGE_KEYS) {
    if (first[key] !== undefined || second[key] !== undefined) {
      const summed = addNum(first[key], second[key]);
      if (summed !== undefined) out[key] = summed;
    }
  }
  return out;
}
