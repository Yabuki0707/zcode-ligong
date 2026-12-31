import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, describe, test } from "node:test";
import {
  DEFAULT_PRICING_TABLE,
  enrichStatsWithCost,
  estimateRunCost,
  exportTracesToOtel,
  loadPricingTable,
  matchModelPricing,
} from "../src/cost.mjs";

function getAttr(span, key) {
  const hit = span.attributes.find((a) => a.key === key);
  return hit ? hit.value : undefined;
}

describe("cost accounting and OTLP JSON trace export", () => {
  let tmpDir;

  before(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "zcl-cost-test-"));
  });

  after(() => {
    if (tmpDir) fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  test("DEFAULT_PRICING_TABLE is empty and unpriced models honestly report null cost", () => {
    assert.deepEqual(DEFAULT_PRICING_TABLE, {});
    const res = estimateRunCost(
      { inputTokens: 1000, outputTokens: 500, cacheReadTokens: 200 },
      "acme/alpha-1"
    );
    assert.deepEqual(res, {
      costUsd: null,
      inputCostUsd: null,
      outputCostUsd: null,
      cacheReadCostUsd: null,
      cacheWriteCostUsd: null,
      pricingStatus: "unpriced",
      matchedKey: null,
    });
  });

  test("matchModelPricing supports exact, case-insensitive, substring, and glob precedence", () => {
    const table = {
      "Acme/Alpha-1": { inputPerM: 2, outputPerM: 4 },
      "acme/*": { inputPerM: 1, outputPerM: 2 },
      "acme/beta*": { inputPerM: 3, outputPerM: 6 },
      "alpha": { inputPerM: 5, outputPerM: 10 },
      "beta-2-pro": { inputPerM: 7, outputPerM: 14 },
      "*": { inputPerM: 0.5, outputPerM: 1 },
    };

    assert.equal(matchModelPricing("acme/alpha-1", table)?.key, "Acme/Alpha-1");
    assert.equal(matchModelPricing("ACME/ALPHA-1", table)?.key, "Acme/Alpha-1");
    assert.equal(matchModelPricing("acme/beta-2-pro", table)?.key, "beta-2-pro");
    assert.equal(matchModelPricing("acme/beta-1", table)?.key, "acme/beta*");
    assert.equal(matchModelPricing("acme/gamma", table)?.key, "acme/*");
    assert.equal(matchModelPricing("other/unknown", table)?.key, "*");
    assert.equal(matchModelPricing("other/alpha-9", table)?.key, "alpha");
    assert.equal(matchModelPricing("", table), null);
    assert.equal(matchModelPricing(null, table), null);
    assert.equal(matchModelPricing("acme/alpha-1", {}), null);
  });

  test("loadPricingTable reads JSON, merges userPricing, and validates strictly", () => {
    const filePath = path.join(tmpDir, "pricing.json");
    fs.writeFileSync(
      filePath,
      JSON.stringify({
        "acme/model-a": { inputPerM: 1.5, outputPerM: 3.0 },
        "acme/model-b": { inputPerM: 2.0, outputPerM: 4.0, cacheReadPerM: 0.25 },
      }),
      "utf8"
    );

    const merged = loadPricingTable(filePath, {
      "acme/model-a": { inputPerM: 1.0, outputPerM: 2.0, cacheWritePerM: 1.25 },
      "acme/model-c": { inputPerM: 0, outputPerM: 0 },
    });

    assert.deepEqual(merged["acme/model-a"], { inputPerM: 1.0, outputPerM: 2.0, cacheWritePerM: 1.25 });
    assert.deepEqual(merged["acme/model-b"], { inputPerM: 2.0, outputPerM: 4.0, cacheReadPerM: 0.25 });
    assert.deepEqual(merged["acme/model-c"], { inputPerM: 0, outputPerM: 0 });
    assert.deepEqual(loadPricingTable(undefined, { "m/1": { inputPerM: 1, outputPerM: 2 } }), {
      "m/1": { inputPerM: 1, outputPerM: 2 },
    });

    const badJsonPath = path.join(tmpDir, "bad.json");
    fs.writeFileSync(badJsonPath, "{not-json", "utf8");
    assert.throws(() => loadPricingTable(badJsonPath));

    const badCases = [
      { "m/1": { inputPerM: -1, outputPerM: 2 } },
      { "m/1": { inputPerM: 1, outputPerM: Number.POSITIVE_INFINITY } },
      { "m/1": { inputPerM: 1, outputPerM: Number.NaN } },
      { "m/1": { inputPerM: 1 } },
      { "m/1": { inputPerM: 1, outputPerM: 2, cacheReadPerM: "0.1" } },
      { "m/1": { inputPerM: 1, outputPerM: 2, extraField: 3 } },
      { "m/1": "invalid" },
      { "": { inputPerM: 1, outputPerM: 2 } },
      [],
      null,
    ];
    for (const bad of badCases) {
      assert.throws(() => loadPricingTable(undefined, bad));
    }
  });

  test("estimateRunCost calculates camelCase, snake_case, cacheRead/cacheWrite, inputIncludesCache, and no_usage", () => {
    const pricing = {
      "acme/alpha": {
        inputPerM: 3,
        outputPerM: 15,
        cacheReadPerM: 0.3,
        cacheWritePerM: 3.75,
      },
    };

    const camel = estimateRunCost(
      {
        inputTokens: 1000,
        outputTokens: 200,
        cacheReadTokens: 500,
        cacheWriteTokens: 100,
      },
      "acme/alpha",
      pricing
    );
    assert.deepEqual(camel, {
      costUsd: 0.006525,
      inputCostUsd: 0.003,
      outputCostUsd: 0.003,
      cacheReadCostUsd: 0.00015,
      cacheWriteCostUsd: 0.000375,
      pricingStatus: "priced",
      matchedKey: "acme/alpha",
    });

    const snake = estimateRunCost(
      {
        input_tokens: 1500,
        output_tokens: 200,
        cache_read_tokens: 500,
        cache_write_tokens: 100,
        inputIncludesCache: true,
      },
      "acme/alpha",
      pricing
    );
    assert.deepEqual(snake, camel);

    const noUsage = estimateRunCost(null, "acme/alpha", pricing);
    assert.equal(noUsage.pricingStatus, "no_usage");
    assert.equal(noUsage.costUsd, null);
    assert.equal(noUsage.matchedKey, null);

    const emptyUsage = estimateRunCost({}, "acme/alpha", pricing);
    assert.equal(emptyUsage.pricingStatus, "no_usage");
    assert.equal(emptyUsage.costUsd, null);

    const zeroUsage = estimateRunCost({ inputTokens: 0, outputTokens: 0 }, "acme/alpha", pricing);
    assert.equal(zeroUsage.pricingStatus, "priced");
    assert.equal(zeroUsage.costUsd, 0);
  });

  test("enrichStatsWithCost preserves null when unpriced and separates pricedRuns vs unpricedRuns", () => {
    const baseStats = {
      totalRuns: 5,
      succeeded: 4,
      failed: 1,
      incomplete: 0,
      totalInputTokens: 3000,
      totalOutputTokens: 1000,
      totalCacheReadTokens: 500,
      cacheHitRate: 0.1667,
      avgDurationMs: 250,
      totalToolCalls: 4,
      totalDenied: 0,
      groups: [
        {
          key: "acme/alpha",
          runs: 2,
          succeeded: 2,
          failed: 0,
          inputTokens: 2000,
          outputTokens: 500,
          cacheReadTokens: 500,
          cacheHitRate: 0.25,
          avgDurationMs: 200,
        },
        {
          key: "other/unpriced",
          runs: 3,
          succeeded: 2,
          failed: 1,
          inputTokens: 1000,
          outputTokens: 500,
          cacheReadTokens: 0,
          cacheHitRate: 0,
          avgDurationMs: 300,
        },
      ],
    };

    const unpricedAll = enrichStatsWithCost(baseStats, DEFAULT_PRICING_TABLE);
    assert.equal(unpricedAll.totalCostUsd, null);
    assert.equal(unpricedAll.pricedRuns, 0);
    assert.equal(unpricedAll.unpricedRuns, 5);
    assert.equal(unpricedAll.groups[0].totalCostUsd, null);
    assert.equal(unpricedAll.groups[1].totalCostUsd, null);

    const partial = enrichStatsWithCost(baseStats, {
      "acme/alpha": { inputPerM: 2, outputPerM: 4, cacheReadPerM: 0.2 },
    });
    assert.equal(partial.pricedRuns, 2);
    assert.equal(partial.unpricedRuns, 3);
    assert.equal(partial.totalCostUsd, 0.0061);
    assert.equal(partial.groups[0].totalCostUsd, 0.0061);
    assert.equal(partial.groups[0].pricedRuns, 2);
    assert.equal(partial.groups[0].unpricedRuns, 0);
    assert.equal(partial.groups[1].totalCostUsd, null);
    assert.equal(partial.groups[1].pricedRuns, 0);
    assert.equal(partial.groups[1].unpricedRuns, 3);

    const empty = enrichStatsWithCost({ totalRuns: 0, groups: [] }, { "*": { inputPerM: 1, outputPerM: 2 } });
    assert.equal(empty.totalCostUsd, null);
    assert.equal(empty.pricedRuns, 0);
    assert.equal(empty.unpricedRuns, 0);

    const byMode = enrichStatsWithCost(
      { ...baseStats, groupBy: "mode" },
      { "acme/alpha": { inputPerM: 2, outputPerM: 4 } }
    );
    assert.equal(byMode.totalCostUsd, null);
    assert.equal(byMode.pricedRuns, 0);
    assert.equal(byMode.unpricedRuns, 5);
    assert.equal("totalCostUsd" in byMode.groups[0], false);
  });

  test("exportTracesToOtel emits valid deterministic OTLP JSON with parent-child links and redaction", () => {
    const fakeApiKey = "sk-" + "a".repeat(24);
    const fakeGhToken = "ghp_" + "b".repeat(24);
    const summaries = [
      {
        sessionId: "sess-1",
        mode: "plan",
        model: "acme/alpha",
        profile: "work",
        prompt: `use key ${fakeApiKey}`,
        toolCalls: [
          {
            callId: "call-1",
            name: "Bash",
            input: { cmd: `curl -H "Authorization: Bearer ${fakeGhToken}" https://example.com`, api_key: fakeApiKey },
            output: { stdout: `token=${fakeGhToken}` },
            status: "completed",
            startedAt: "2026-01-10T12:00:00.000Z",
            endedAt: "2026-01-10T12:00:00.250Z",
            durationMs: 250,
          },
          {
            callId: "call-2",
            name: "Write",
            input: { path: "notes.txt" },
            output: "permission denied",
            status: "denied",
            startedAt: "2026-01-10T12:00:00.300Z",
            endedAt: "2026-01-10T12:00:00.310Z",
            durationMs: 10,
          },
        ],
        errors: [],
        usage: { inputTokens: 1000, outputTokens: 200, cacheReadTokens: 100 },
        durationMs: 500,
        stopReason: "success",
      },
      {
        sessionId: "sess-2",
        mode: "build",
        model: "other/unknown",
        toolCalls: [],
        errors: [{ message: `failed with ${fakeApiKey}` }],
        usage: { input_tokens: 500, output_tokens: 100 },
        durationMs: 120,
        stopReason: "error",
      },
    ];

    const pricing = { "acme/alpha": { inputPerM: 2, outputPerM: 4, cacheReadPerM: 0.5 } };
    const payload = exportTracesToOtel(summaries, {
      serviceName: "zcl-test",
      serviceVersion: "1.0.0",
      pricingTable: pricing,
    });
    const payloadAgain = exportTracesToOtel(summaries, {
      serviceName: "zcl-test",
      serviceVersion: "1.0.0",
      pricingTable: pricing,
    });
    assert.deepEqual(payload, payloadAgain);

    assert.equal(payload.resourceSpans.length, 1);
    const rs = payload.resourceSpans[0];
    assert.equal(rs.resource.attributes[0].key, "service.name");
    assert.equal(rs.resource.attributes[0].value.stringValue, "zcl-test");
    assert.equal(rs.scopeSpans[0].scope.name, "zcl-test");
    assert.equal(rs.scopeSpans[0].scope.version, "1.0.0");

    const spans = rs.scopeSpans[0].spans;
    assert.equal(spans.length, 4);

    const [root1, tool1, tool2, root2] = spans;
    assert.match(root1.traceId, /^[0-9a-f]{32}$/);
    assert.match(root1.spanId, /^[0-9a-f]{16}$/);
    assert.equal(root1.parentSpanId, undefined);
    assert.equal(root1.name, "invoke_agent");
    assert.equal(root1.status.code, 1);
    assert.equal(getAttr(root1, "gen_ai.operation.name")?.stringValue, "invoke_agent");
    assert.equal(getAttr(root1, "gen_ai.request.model")?.stringValue, "acme/alpha");
    assert.equal(getAttr(root1, "gen_ai.usage.input_tokens")?.intValue, "1000");
    assert.equal(getAttr(root1, "gen_ai.usage.output_tokens")?.intValue, "200");
    assert.equal(getAttr(root1, "gen_ai.usage.cache_read_input_tokens")?.intValue, "100");
    assert.equal(getAttr(root1, "zcl.cost.usd")?.doubleValue, 0.00285);
    assert.equal(getAttr(root1, "zcl.session.id")?.stringValue, "sess-1");
    assert.equal(getAttr(root1, "zcl.mode")?.stringValue, "plan");
    assert.equal(getAttr(root1, "zcl.stop_reason")?.stringValue, "success");

    assert.equal(tool1.traceId, root1.traceId);
    assert.equal(tool1.parentSpanId, root1.spanId);
    assert.match(tool1.spanId, /^[0-9a-f]{16}$/);
    assert.notEqual(tool1.spanId, tool2.spanId);
    assert.equal(tool1.status.code, 1);
    assert.equal(tool2.status.code, 2);
    assert.equal(getAttr(tool1, "gen_ai.operation.name")?.stringValue, "execute_tool");

    assert.equal(root2.status.code, 2);
    assert.equal(getAttr(root2, "zcl.cost.usd"), undefined);
    assert.equal(getAttr(root2, "gen_ai.usage.input_tokens")?.intValue, "500");

    const serialized = JSON.stringify(payload);
    assert.equal(serialized.includes(fakeApiKey), false);
    assert.equal(serialized.includes(fakeGhToken), false);
    assert.equal(serialized.includes("[REDACTED"), true);
  });
});
