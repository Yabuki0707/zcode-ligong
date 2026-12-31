import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { loadJsonSchemaFile, validateJsonSchema } from "../src/shared/json-schema.mjs";

function makeTempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), "zcl-json-schema-"));
}

test("boolean schemas accept or reject all values", () => {
  assert.deepEqual(validateJsonSchema("anything", true), { valid: true, errors: [] });
  assert.deepEqual(validateJsonSchema(null, true), { valid: true, errors: [] });
  const rejected = validateJsonSchema({ ok: true }, false);
  assert.equal(rejected.valid, false);
  assert.equal(rejected.errors.length, 1);
  assert.match(rejected.errors[0], /^\$: /);
});

test("invalid schema definitions fail cleanly", () => {
  for (const bad of [null, 42, "object", []]) {
    const result = validateJsonSchema("x", bad);
    assert.equal(result.valid, false);
    assert.match(result.errors[0], /invalid schema definition/i);
  }
});

test("type validation handles null vs object, arrays, NaN, Infinity, integer vs float", () => {
  assert.equal(validateJsonSchema({}, { type: "object" }).valid, true);
  assert.equal(validateJsonSchema(null, { type: "object" }).valid, false);
  assert.equal(validateJsonSchema([], { type: "object" }).valid, false);
  assert.equal(validateJsonSchema(null, { type: "null" }).valid, true);
  assert.equal(validateJsonSchema([], { type: "array" }).valid, true);
  assert.equal(validateJsonSchema({}, { type: "array" }).valid, false);
  assert.equal(validateJsonSchema("abc", { type: "string" }).valid, true);
  assert.equal(validateJsonSchema(true, { type: "boolean" }).valid, true);
  assert.equal(validateJsonSchema(1, { type: "boolean" }).valid, false);

  assert.equal(validateJsonSchema(3, { type: "integer" }).valid, true);
  assert.equal(validateJsonSchema(3.0, { type: "integer" }).valid, true);
  assert.equal(validateJsonSchema(3.5, { type: "integer" }).valid, false);
  assert.equal(validateJsonSchema(3.5, { type: "number" }).valid, true);

  assert.equal(validateJsonSchema(Number.NaN, { type: "number" }).valid, false);
  assert.equal(validateJsonSchema(Number.POSITIVE_INFINITY, { type: "number" }).valid, false);
  assert.equal(validateJsonSchema(Number.NEGATIVE_INFINITY, { type: "number" }).valid, false);
  assert.equal(validateJsonSchema(Number.NaN, { type: "integer" }).valid, false);

  assert.equal(validateJsonSchema("x", { type: ["string", "null"] }).valid, true);
  assert.equal(validateJsonSchema(null, { type: ["string", "null"] }).valid, true);
  assert.equal(validateJsonSchema(12, { type: ["string", "null"] }).valid, false);
});

test("const and enum use deep structural equality", () => {
  assert.equal(validateJsonSchema({ a: [1, { b: 2 }] }, { const: { a: [1, { b: 2 }] } }).valid, true);
  assert.equal(validateJsonSchema({ a: [1, { b: 3 }] }, { const: { a: [1, { b: 2 }] } }).valid, false);
  assert.equal(validateJsonSchema({ b: 2, a: 1 }, { const: { a: 1, b: 2 } }).valid, true);
  assert.equal(validateJsonSchema(0, { const: -0 }).valid, true);

  const enumSchema = { enum: ["ok", { nested: [1, 2] }, null] };
  assert.equal(validateJsonSchema("ok", enumSchema).valid, true);
  assert.equal(validateJsonSchema({ nested: [1, 2] }, enumSchema).valid, true);
  assert.equal(validateJsonSchema(null, enumSchema).valid, true);
  assert.equal(validateJsonSchema({ nested: [2, 1] }, enumSchema).valid, false);
});

test("object keywords: properties, required, additionalProperties boolean and subschema", () => {
  const schema = {
    type: "object",
    required: ["id", "meta"],
    properties: {
      id: { type: "string" },
      meta: {
        type: "object",
        properties: {
          retries: { type: "integer", minimum: 0 },
        },
        additionalProperties: false,
      },
      "weird-key": { type: "boolean" },
    },
    additionalProperties: { type: "string" },
  };

  assert.equal(
    validateJsonSchema({ id: "abc", meta: { retries: 1 }, extra: "ok", "weird-key": true }, schema).valid,
    true
  );

  const bad = validateJsonSchema(
    { meta: { retries: -1, rogue: true }, extra: 99, "weird-key": "nope" },
    schema
  );
  assert.equal(bad.valid, false);
  assert.ok(bad.errors.some((e) => e.startsWith("$.id:") && e.includes("required")));
  assert.ok(bad.errors.some((e) => e.startsWith("$.meta.retries:")));
  assert.ok(bad.errors.some((e) => e.startsWith("$.meta.rogue:") && e.includes("additional property")));
  assert.ok(bad.errors.some((e) => e.startsWith("$.extra:") && e.includes("expected type string")));
  assert.ok(bad.errors.some((e) => e.startsWith('$["weird-key"]:')));
});

test("array keywords: items, minItems, maxItems, uniqueItems", () => {
  const schema = {
    type: "array",
    minItems: 1,
    maxItems: 3,
    uniqueItems: true,
    items: {
      type: "object",
      required: ["k"],
      properties: { k: { type: "integer" } },
    },
  };

  assert.equal(validateJsonSchema([{ k: 1 }, { k: 2 }], schema).valid, true);
  assert.equal(validateJsonSchema([], schema).valid, false);
  assert.equal(validateJsonSchema([{ k: 1 }, { k: 2 }, { k: 3 }, { k: 4 }], schema).valid, false);

  const dup = validateJsonSchema([{ k: 1 }, { k: 1 }], schema);
  assert.equal(dup.valid, false);
  assert.ok(dup.errors.some((e) => e.includes("unique")));

  const badItem = validateJsonSchema([{ k: "bad" }], schema);
  assert.equal(badItem.valid, false);
  assert.ok(badItem.errors.some((e) => e.startsWith("$[0].k:")));
});

test("string keywords: minLength, maxLength, pattern, unicode length, regex guards", () => {
  assert.equal(validateJsonSchema("😀", { type: "string", minLength: 1, maxLength: 1 }).valid, true);
  assert.equal(validateJsonSchema("ab", { type: "string", maxLength: 1 }).valid, false);
  assert.equal(validateJsonSchema("a", { type: "string", minLength: 2 }).valid, false);

  assert.equal(validateJsonSchema("my-slug-1", { pattern: "^[a-z0-9]+(?:-[a-z0-9]+)*$" }).valid, true);
  assert.equal(validateJsonSchema("Bad Slug", { pattern: "^[a-z0-9]+(?:-[a-z0-9]+)*$" }).valid, false);

  const invalidRegex = validateJsonSchema("abc", { pattern: "[unclosed" });
  assert.equal(invalidRegex.valid, false);
  assert.match(invalidRegex.errors[0], /invalid regex pattern/i);

  const tooLong = validateJsonSchema("abc", { pattern: "a".repeat(600) });
  assert.equal(tooLong.valid, false);
  assert.match(tooLong.errors[0], /maximum length/i);

  for (const evil of ["(a+)+$", "([a-z]+)*", "(a|aa)+", "((a)+)+", "(a+)\\1"]) {
    const res = validateJsonSchema("aaaaaaaaaaaaaaaaaaaa!", { pattern: evil });
    assert.equal(res.valid, false, `Expected pattern ${evil} to be rejected`);
  }
});

test("number keywords: minimum, maximum, exclusiveMinimum, exclusiveMaximum, multipleOf", () => {
  const schema = {
    type: "number",
    minimum: 0,
    maximum: 10,
    exclusiveMinimum: 0,
    exclusiveMaximum: 10,
    multipleOf: 0.1,
  };

  assert.equal(validateJsonSchema(0.3, schema).valid, true);
  assert.equal(validateJsonSchema(9.9, schema).valid, true);
  assert.equal(validateJsonSchema(0, schema).valid, false);
  assert.equal(validateJsonSchema(10, schema).valid, false);
  assert.equal(validateJsonSchema(-1, schema).valid, false);
  assert.equal(validateJsonSchema(11, schema).valid, false);
  assert.equal(validateJsonSchema(0.35, schema).valid, false);

  assert.equal(validateJsonSchema(4, { multipleOf: 0 }).valid, false);
  assert.equal(validateJsonSchema(4, { multipleOf: -2 }).valid, false);
  assert.equal(validateJsonSchema(4, { multipleOf: 2 }).valid, true);
});

test("combinators: anyOf, oneOf, allOf, not", () => {
  const anyOfSchema = { anyOf: [{ type: "string" }, { type: "integer" }] };
  assert.equal(validateJsonSchema("hi", anyOfSchema).valid, true);
  assert.equal(validateJsonSchema(5, anyOfSchema).valid, true);
  assert.equal(validateJsonSchema(true, anyOfSchema).valid, false);

  const oneOfSchema = {
    oneOf: [
      { type: "integer", minimum: 0 },
      { type: "integer", multipleOf: 2 },
    ],
  };
  assert.equal(validateJsonSchema(3, oneOfSchema).valid, true);
  assert.equal(validateJsonSchema(-2, oneOfSchema).valid, true);
  assert.equal(validateJsonSchema(4, oneOfSchema).valid, false);
  assert.equal(validateJsonSchema(-3, oneOfSchema).valid, false);

  const allOfSchema = {
    allOf: [
      { type: "object", required: ["a"] },
      { type: "object", required: ["b"] },
    ],
  };
  assert.equal(validateJsonSchema({ a: 1, b: 2 }, allOfSchema).valid, true);
  assert.equal(validateJsonSchema({ a: 1 }, allOfSchema).valid, false);

  const notSchema = { not: { type: "null" } };
  assert.equal(validateJsonSchema("ok", notSchema).valid, true);
  assert.equal(validateJsonSchema(null, notSchema).valid, false);
});

test("recursion depth guard and error cap prevent runaway output", () => {
  let deepSchema = { type: "string" };
  let deepValue = "leaf";
  for (let i = 0; i < 70; i += 1) {
    deepSchema = { type: "object", properties: { child: deepSchema } };
    deepValue = { child: deepValue };
  }
  const deepResult = validateJsonSchema(deepValue, deepSchema);
  assert.equal(deepResult.valid, false);
  assert.match(deepResult.errors[0], /maximum schema validation depth/i);

  const manySchema = {
    type: "array",
    items: { type: "integer" },
  };
  const manyResult = validateJsonSchema(Array.from({ length: 40 }, () => "x"), manySchema);
  assert.equal(manyResult.valid, false);
  assert.equal(manyResult.errors.length, 20);
});

test("loadJsonSchemaFile resolves relative paths and throws coded errors", () => {
  const dir = makeTempDir();
  try {
    const schemaPath = path.join(dir, "valid.schema.json");
    fs.writeFileSync(schemaPath, JSON.stringify({ type: "object", required: ["name"] }), "utf8");
    const loaded = loadJsonSchemaFile("valid.schema.json", { baseDir: dir });
    assert.deepEqual(loaded, { type: "object", required: ["name"] });

    const boolPath = path.join(dir, "bool.schema.json");
    fs.writeFileSync(boolPath, "true", "utf8");
    assert.equal(loadJsonSchemaFile(boolPath), true);

    assert.throws(
      () => loadJsonSchemaFile("missing.schema.json", { baseDir: dir }),
      (err) => err.code === "SCHEMA_NOT_FOUND"
    );

    assert.throws(
      () => loadJsonSchemaFile(dir),
      (err) => err.code === "INVALID_JSON_SCHEMA"
    );

    assert.throws(
      () => loadJsonSchemaFile("   "),
      (err) => err.code === "INVALID_JSON_SCHEMA"
    );

    const brokenPath = path.join(dir, "broken.json");
    fs.writeFileSync(brokenPath, "{bad json", "utf8");
    assert.throws(
      () => loadJsonSchemaFile(brokenPath),
      (err) => err.code === "INVALID_JSON_SCHEMA"
    );

    const nonObjPath = path.join(dir, "array.json");
    fs.writeFileSync(nonObjPath, "[1, 2, 3]", "utf8");
    assert.throws(
      () => loadJsonSchemaFile(nonObjPath),
      (err) => err.code === "INVALID_JSON_SCHEMA"
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
