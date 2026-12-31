import fs from "node:fs";
import path from "node:path";

import { redactSecrets } from "./redact.mjs";
import { createCodedError, isPlainObject } from "./values.mjs";

const MAX_ERRORS = 20;
const MAX_DEPTH = 64;
const MAX_STEPS = 100000;
const MAX_PATTERN_LENGTH = 512;
const MAX_SCHEMA_BYTES = 1024 * 1024;
const MAX_EQUALITY_DEPTH = 64;
const MAX_EMBEDDED_JSON_CHARS = 128;
const IDENT_KEY_REGEX = /^[A-Za-z_$][A-Za-z0-9_$]*$/;
const BACKREF_REGEX = /(?:\\[1-9]|\\k<)/;
const NAMED_GROUP_REGEX = /\(\?<(?![=!])/;

function truncateJson(value) {
  let raw;
  try {
    raw = JSON.stringify(value);
  } catch {
    return "[unserializable]";
  }
  const safe = redactSecrets(String(raw ?? ""));
  return safe.length > MAX_EMBEDDED_JSON_CHARS
    ? `${safe.slice(0, MAX_EMBEDDED_JSON_CHARS)}...`
    : safe;
}

function addError(errors, message) {
  if (errors.length < MAX_ERRORS) {
    errors.push(message);
  }
}

function formatPropertyPath(basePath, key) {
  if (IDENT_KEY_REGEX.test(key)) {
    return `${basePath}.${key}`;
  }
  return `${basePath}[${JSON.stringify(key)}]`;
}

function describeValueType(value) {
  if (value === null) return "null";
  if (Array.isArray(value)) return "array";
  const t = typeof value;
  if (t === "number") {
    return Number.isFinite(value) ? "number" : String(value);
  }
  return t;
}

function matchesSingleType(value, expectedType) {
  switch (expectedType) {
    case "null":
      return value === null;
    case "boolean":
      return typeof value === "boolean";
    case "string":
      return typeof value === "string";
    case "number":
      return typeof value === "number" && Number.isFinite(value);
    case "integer":
      return typeof value === "number" && Number.isFinite(value) && Number.isInteger(value);
    case "array":
      return Array.isArray(value);
    case "object":
      return isPlainObject(value);
    default:
      return false;
  }
}

function deepEqual(a, b, depth = 0) {
  if (a === b) return true;
  if (depth > MAX_EQUALITY_DEPTH) return false;
  if (a === null || b === null || typeof a !== "object" || typeof b !== "object") {
    return false;
  }
  const aIsArray = Array.isArray(a);
  const bIsArray = Array.isArray(b);
  if (aIsArray !== bIsArray) return false;

  if (aIsArray) {
    if (a.length !== b.length) return false;
    for (let i = 0; i < a.length; i += 1) {
      if (!deepEqual(a[i], b[i], depth + 1)) return false;
    }
    return true;
  }

  const aKeys = Object.keys(a);
  const bKeys = Object.keys(b);
  if (aKeys.length !== bKeys.length) return false;
  for (const key of aKeys) {
    if (!Object.prototype.hasOwnProperty.call(b, key)) return false;
    if (!deepEqual(a[key], b[key], depth + 1)) return false;
  }
  return true;
}

function codePointLength(str) {
  let count = 0;
  for (let i = 0; i < str.length; i += 1) {
    const code = str.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff && i + 1 < str.length) {
      const next = str.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        i += 1;
      }
    }
    count += 1;
  }
  return count;
}

function parseQuantifierAt(pattern, index) {
  const ch = pattern[index];
  if (ch === "+" || ch === "*") {
    return { repeating: true, end: index + 1 };
  }
  if (ch === "?") {
    return { repeating: false, end: index + 1 };
  }
  if (ch === "{") {
    const rest = pattern.slice(index);
    const match = /^\{(\d+)(?:,(\d*))?\}/.exec(rest);
    if (match) {
      const min = Number(match[1]);
      const maxStr = match[2];
      const repeating = maxStr === undefined ? min > 1 : maxStr === "" || Number(maxStr) > 1;
      return { repeating, end: index + match[0].length };
    }
  }
  return null;
}

function hasOverlappingAlternatives(groupBody) {
  const parts = [];
  let depth = 0;
  let inClass = false;
  let start = 0;
  for (let i = 0; i < groupBody.length; i += 1) {
    const ch = groupBody[i];
    if (ch === "\\") {
      i += 1;
      continue;
    }
    if (ch === "[" && !inClass) {
      inClass = true;
      continue;
    }
    if (ch === "]" && inClass) {
      inClass = false;
      continue;
    }
    if (inClass) continue;
    if (ch === "(") {
      depth += 1;
    } else if (ch === ")" && depth > 0) {
      depth -= 1;
    } else if (ch === "|" && depth === 0) {
      parts.push(groupBody.slice(start, i));
      start = i + 1;
    }
  }
  parts.push(groupBody.slice(start));
  if (parts.length < 2) return false;
  for (let i = 0; i < parts.length; i += 1) {
    for (let j = i + 1; j < parts.length; j += 1) {
      const left = parts[i];
      const right = parts[j];
      if (!left || !right) return true;
      if (left.startsWith(right) || right.startsWith(left)) return true;
    }
  }
  return false;
}

function classMatchesLiteralChar(cls, ch) {
  const inner = cls.slice(1, -1);
  if (ch !== "-") return inner.includes(ch);
  for (let i = 0; i < inner.length; i += 1) {
    if (inner[i] === "\\" && inner[i + 1] === "-") return true;
    if (inner[i] === "-" && (i === 0 || i === inner.length - 1)) return true;
  }
  return false;
}

function isSafeDelimiterPrefixedGroup(body) {
  if (!body || body.length < 2) return false;
  const first = body[0];
  if (!/^[-_.:/ ]$/.test(first)) return false;
  const classMatches = body.match(/\[[^\]]*\]/g) || [];
  for (const cls of classMatches) {
    if (classMatchesLiteralChar(cls, first)) return false;
  }
  const rest = body.slice(1);
  if (/[|()\\]/.test(rest)) return false;
  return true;
}

function isPathologicalPattern(pattern) {
  if (pattern.length > MAX_PATTERN_LENGTH) {
    return `pattern exceeds maximum length (${MAX_PATTERN_LENGTH})`;
  }
  if (BACKREF_REGEX.test(pattern)) {
    return "pattern backreferences are not permitted";
  }
  if (NAMED_GROUP_REGEX.test(pattern)) {
    return "pattern named capture groups are not permitted";
  }

  const stack = [];
  let inClass = false;
  let topLevelRepeating = 0;

  for (let i = 0; i < pattern.length; i += 1) {
    const ch = pattern[i];
    if (ch === "\\") {
      if (!inClass) {
        const nextQuant = parseQuantifierAt(pattern, i + 2);
        if (nextQuant && nextQuant.repeating) {
          if (stack.length > 0) {
            const top = stack[stack.length - 1];
            top.quantifiedAtoms += 1;
            if (pattern[nextQuant.end] === "?") top.hasLazy = true;
          } else {
            topLevelRepeating += 1;
          }
          i = nextQuant.end - 1;
        } else {
          if (stack.length > 0) {
            stack[stack.length - 1].literalAtoms += 1;
          }
          i += 1;
        }
        continue;
      }
      i += 1;
      continue;
    }
    if (ch === "[" && !inClass) {
      inClass = true;
      continue;
    }
    if (ch === "]" && inClass) {
      inClass = false;
      const nextQuant = parseQuantifierAt(pattern, i + 1);
      if (nextQuant && nextQuant.repeating) {
        if (stack.length > 0) {
          const top = stack[stack.length - 1];
          top.quantifiedAtoms += 1;
          if (pattern[nextQuant.end] === "?") top.hasLazy = true;
        } else {
          topLevelRepeating += 1;
        }
        i = nextQuant.end - 1;
      } else if (stack.length > 0) {
        stack[stack.length - 1].literalAtoms += 1;
      }
      continue;
    }
    if (inClass) continue;

    if (ch === "(") {
      let bodyStart = i + 1;
      if (pattern[bodyStart] === "?") {
        if (pattern[bodyStart + 1] === ":") {
          bodyStart += 2;
        } else if (pattern[bodyStart + 1] === "=" || pattern[bodyStart + 1] === "!") {
          bodyStart += 2;
        } else if (
          pattern[bodyStart + 1] === "<" &&
          (pattern[bodyStart + 2] === "=" || pattern[bodyStart + 2] === "!")
        ) {
          bodyStart += 3;
        }
      }
      stack.push({
        start: bodyStart,
        quantifiedAtoms: 0,
        literalAtoms: 0,
        hasAlternation: false,
        hasQuantifiedGroup: false,
        hasLazy: false,
      });
      i = bodyStart - 1;
      continue;
    }

    if (ch === ")" && stack.length > 0) {
      const frame = stack.pop();
      const body = pattern.slice(frame.start, i);
      const quant = parseQuantifierAt(pattern, i + 1);
      const isRepeated = Boolean(quant && quant.repeating);
      if (isRepeated) {
        if (frame.hasQuantifiedGroup || frame.hasLazy) {
          return "pattern contains nested repeating quantifiers";
        }
        if (frame.quantifiedAtoms > 0 && !isSafeDelimiterPrefixedGroup(body)) {
          return "pattern contains nested repeating quantifiers";
        }
        if (frame.hasAlternation && hasOverlappingAlternatives(body)) {
          return "pattern contains overlapping alternation under repetition";
        }
        if (frame.hasAlternation && /[[\].\\]/.test(body)) {
          return "pattern contains ambiguous alternation under repetition";
        }
      }
      if (stack.length > 0) {
        const parent = stack[stack.length - 1];
        if (isRepeated) {
          parent.hasQuantifiedGroup = true;
          parent.quantifiedAtoms += 1;
        } else if (frame.quantifiedAtoms > 0 || frame.hasQuantifiedGroup) {
          parent.quantifiedAtoms += 1;
        } else {
          parent.literalAtoms += 1;
        }
        if (frame.hasAlternation) {
          parent.hasAlternation = true;
        }
        if (frame.hasLazy) {
          parent.hasLazy = true;
        }
      } else if (isRepeated) {
        topLevelRepeating += 1;
      }
      if (quant) {
        i = quant.end - 1;
      }
      continue;
    }

    if (stack.length > 0) {
      const top = stack[stack.length - 1];
      if (ch === "|") {
        top.hasAlternation = true;
      } else {
        const quant = parseQuantifierAt(pattern, i + 1);
        if (quant && quant.repeating) {
          top.quantifiedAtoms += 1;
          if (pattern[quant.end] === "?") top.hasLazy = true;
          i = quant.end - 1;
        } else {
          top.literalAtoms += 1;
          if (quant) {
            i = quant.end - 1;
          }
        }
      }
    } else {
      const quant = parseQuantifierAt(pattern, i + 1);
      if (quant && quant.repeating) {
        topLevelRepeating += 1;
        i = quant.end - 1;
      }
    }
  }

  if (topLevelRepeating >= 3) {
    return "pattern contains too many repeating quantifiers";
  }

  return null;
}

function compileSafePattern(pattern) {
  const unsafeReason = isPathologicalPattern(pattern);
  if (unsafeReason) {
    return { regex: null, error: unsafeReason };
  }
  try {
    return { regex: new RegExp(pattern), error: null };
  } catch (err) {
    return { regex: null, error: `invalid regex pattern (${err.message})` };
  }
}

function countDecimalPlaces(num) {
  const text = String(num);
  if (text.includes("e") || text.includes("E")) return -1;
  const dot = text.indexOf(".");
  return dot === -1 ? 0 : text.length - dot - 1;
}

function isMultipleOf(value, factor) {
  const quotient = value / factor;
  if (Number.isInteger(quotient)) return true;
  const valueDecimals = countDecimalPlaces(value);
  const factorDecimals = countDecimalPlaces(factor);
  if (valueDecimals >= 0 && factorDecimals >= 0) {
    const scale = 10 ** Math.max(valueDecimals, factorDecimals);
    const scaledValue = value * scale;
    const scaledFactor = factor * scale;
    if (
      Number.isFinite(scaledValue) &&
      Number.isFinite(scaledFactor) &&
      Math.abs(scaledValue) <= Number.MAX_SAFE_INTEGER &&
      Math.abs(scaledFactor) <= Number.MAX_SAFE_INTEGER &&
      scaledFactor !== 0
    ) {
      return Math.round(scaledValue) % Math.round(scaledFactor) === 0;
    }
  }
  return false;
}

function validateType(value, schema, currentPath, errors) {
  if (schema.type === undefined) return;
  if (typeof schema.type === "string") {
    if (!matchesSingleType(value, schema.type)) {
      addError(
        errors,
        `${currentPath}: expected type ${schema.type}, received ${describeValueType(value)}`
      );
    }
    return;
  }
  if (Array.isArray(schema.type)) {
    const matched = schema.type.some(
      (entry) => typeof entry === "string" && matchesSingleType(value, entry)
    );
    if (!matched) {
      addError(
        errors,
        `${currentPath}: expected type ${schema.type.join(" | ")}, received ${describeValueType(value)}`
      );
    }
    return;
  }
  addError(errors, `${currentPath}: invalid type keyword (expected string or array of strings)`);
}

function validateEnumAndConst(value, schema, currentPath, errors) {
  if (Object.prototype.hasOwnProperty.call(schema, "const")) {
    if (!deepEqual(value, schema.const)) {
      addError(errors, `${currentPath}: value does not equal const ${truncateJson(schema.const)}`);
    }
  }
  if (Array.isArray(schema.enum)) {
    const found = schema.enum.some((entry) => deepEqual(value, entry));
    if (!found) {
      addError(
        errors,
        `${currentPath}: value must be one of enum ${truncateJson(schema.enum)}`
      );
    }
  }
}

function validateObjectKeywords(value, schema, currentPath, depth, errors, ctx) {
  if (!isPlainObject(value)) return;
  if (Array.isArray(schema.required)) {
    for (const key of schema.required) {
      if (errors.length >= MAX_ERRORS) return;
      if (typeof key === "string" && !Object.prototype.hasOwnProperty.call(value, key)) {
        addError(errors, `${formatPropertyPath(currentPath, key)}: required property is missing`);
      }
    }
  }

  const properties = isPlainObject(schema.properties) ? schema.properties : null;
  if (properties) {
    for (const [key, propSchema] of Object.entries(properties)) {
      if (errors.length >= MAX_ERRORS) return;
      if (Object.prototype.hasOwnProperty.call(value, key)) {
        validateAt(value[key], propSchema, formatPropertyPath(currentPath, key), depth + 1, errors, ctx);
      }
    }
  }

  if (schema.additionalProperties !== undefined && schema.additionalProperties !== true) {
    for (const key of Object.keys(value)) {
      if (errors.length >= MAX_ERRORS) return;
      if (properties && Object.prototype.hasOwnProperty.call(properties, key)) continue;
      const propPath = formatPropertyPath(currentPath, key);
      if (schema.additionalProperties === false) {
        addError(errors, `${propPath}: additional property is not allowed`);
      } else {
        validateAt(value[key], schema.additionalProperties, propPath, depth + 1, errors, ctx);
      }
    }
  }
}

function validateArrayKeywords(value, schema, currentPath, depth, errors, ctx) {
  if (!Array.isArray(value)) return;
  if (typeof schema.minItems === "number" && value.length < schema.minItems) {
    addError(errors, `${currentPath}: expected at least ${schema.minItems} item(s), got ${value.length}`);
  }
  if (typeof schema.maxItems === "number" && value.length > schema.maxItems) {
    addError(errors, `${currentPath}: expected at most ${schema.maxItems} item(s), got ${value.length}`);
  }
  if (schema.uniqueItems === true) {
    let duplicateFound = false;
    for (let i = 0; i < value.length && !duplicateFound; i += 1) {
      for (let j = i + 1; j < value.length; j += 1) {
        if (deepEqual(value[i], value[j])) {
          addError(errors, `${currentPath}[${j}]: array items must be unique (duplicate of index ${i})`);
          duplicateFound = true;
          break;
        }
      }
    }
  }
  if (schema.items !== undefined) {
    for (let i = 0; i < value.length; i += 1) {
      if (errors.length >= MAX_ERRORS) return;
      validateAt(value[i], schema.items, `${currentPath}[${i}]`, depth + 1, errors, ctx);
    }
  }
}

function validateStringKeywords(value, schema, currentPath, errors, ctx) {
  if (typeof value !== "string") return;
  const needsLength = typeof schema.minLength === "number" || typeof schema.maxLength === "number";
  if (needsLength) {
    const len = codePointLength(value);
    if (typeof schema.minLength === "number" && len < schema.minLength) {
      addError(
        errors,
        `${currentPath}: expected string length >= ${schema.minLength}, got ${len}`
      );
    }
    if (typeof schema.maxLength === "number" && len > schema.maxLength) {
      addError(
        errors,
        `${currentPath}: expected string length <= ${schema.maxLength}, got ${len}`
      );
    }
  }
  if (typeof schema.pattern === "string") {
    let compiled = ctx.regexCache.get(schema.pattern);
    if (!compiled) {
      compiled = compileSafePattern(schema.pattern);
      ctx.regexCache.set(schema.pattern, compiled);
    }
    if (compiled.error) {
      addError(errors, `${currentPath}: ${compiled.error}`);
    } else if (!compiled.regex.test(value)) {
      addError(errors, `${currentPath}: string does not match pattern ${truncateJson(schema.pattern)}`);
    }
  }
}

function validateNumberKeywords(value, schema, currentPath, errors) {
  if (typeof value !== "number" || !Number.isFinite(value)) return;
  if (typeof schema.minimum === "number" && value < schema.minimum) {
    addError(errors, `${currentPath}: expected number >= ${schema.minimum}, got ${value}`);
  }
  if (typeof schema.maximum === "number" && value > schema.maximum) {
    addError(errors, `${currentPath}: expected number <= ${schema.maximum}, got ${value}`);
  }
  if (typeof schema.exclusiveMinimum === "number" && value <= schema.exclusiveMinimum) {
    addError(errors, `${currentPath}: expected number > ${schema.exclusiveMinimum}, got ${value}`);
  }
  if (typeof schema.exclusiveMaximum === "number" && value >= schema.exclusiveMaximum) {
    addError(errors, `${currentPath}: expected number < ${schema.exclusiveMaximum}, got ${value}`);
  }
  if (schema.multipleOf !== undefined) {
    if (
      typeof schema.multipleOf !== "number" ||
      !Number.isFinite(schema.multipleOf) ||
      schema.multipleOf <= 0
    ) {
      addError(errors, `${currentPath}: invalid multipleOf keyword (expected positive finite number)`);
    } else if (!isMultipleOf(value, schema.multipleOf)) {
      addError(errors, `${currentPath}: expected multiple of ${schema.multipleOf}, got ${value}`);
    }
  }
}

function validateCombinators(value, schema, currentPath, depth, errors, ctx) {
  if (Array.isArray(schema.allOf)) {
    for (const subSchema of schema.allOf) {
      if (errors.length >= MAX_ERRORS || ctx.aborted) return;
      validateAt(value, subSchema, currentPath, depth + 1, errors, ctx);
    }
  }
  if (Array.isArray(schema.anyOf)) {
    const matched = schema.anyOf.some((subSchema) => {
      if (ctx.aborted) return false;
      const probe = [];
      validateAt(value, subSchema, currentPath, depth + 1, probe, ctx);
      return probe.length === 0 && !ctx.aborted;
    });
    if (!matched && !ctx.aborted) {
      addError(errors, `${currentPath}: value does not match any schema in anyOf`);
    }
  }
  if (Array.isArray(schema.oneOf)) {
    let matches = 0;
    for (const subSchema of schema.oneOf) {
      if (ctx.aborted) return;
      const probe = [];
      validateAt(value, subSchema, currentPath, depth + 1, probe, ctx);
      if (probe.length === 0 && !ctx.aborted) matches += 1;
    }
    if (!ctx.aborted && matches !== 1) {
      addError(errors, `${currentPath}: value must match exactly one schema in oneOf (matched ${matches})`);
    }
  }
  if (schema.not !== undefined && !ctx.aborted) {
    const probe = [];
    validateAt(value, schema.not, currentPath, depth + 1, probe, ctx);
    if (!ctx.aborted && probe.length === 0) {
      addError(errors, `${currentPath}: value must not match schema in not`);
    }
  }
}

function validateAt(value, schema, currentPath, depth, errors, ctx) {
  if (errors.length >= MAX_ERRORS || ctx.aborted) return;
  ctx.steps += 1;
  if (ctx.steps > ctx.maxSteps) {
    ctx.aborted = true;
    addError(errors, `${currentPath}: maximum schema validation steps (${ctx.maxSteps}) exceeded`);
    return;
  }
  if (depth > MAX_DEPTH) {
    addError(errors, `${currentPath}: maximum schema validation depth (${MAX_DEPTH}) exceeded`);
    return;
  }
  if (typeof schema === "boolean") {
    if (!schema) {
      addError(errors, `${currentPath}: schema is false and rejects all values`);
    }
    return;
  }
  if (!isPlainObject(schema)) {
    addError(errors, `${currentPath}: invalid schema definition (expected object or boolean)`);
    return;
  }

  validateType(value, schema, currentPath, errors);
  validateEnumAndConst(value, schema, currentPath, errors);
  validateObjectKeywords(value, schema, currentPath, depth, errors, ctx);
  validateArrayKeywords(value, schema, currentPath, depth, errors, ctx);
  validateStringKeywords(value, schema, currentPath, errors, ctx);
  validateNumberKeywords(value, schema, currentPath, errors);
  validateCombinators(value, schema, currentPath, depth, errors, ctx);
}

export function validateJsonSchema(value, schema, currentPath = "$") {
  const errors = [];
  const ctx = { steps: 0, maxSteps: MAX_STEPS, aborted: false, regexCache: new Map() };
  validateAt(value, schema, currentPath, 0, errors, ctx);
  return { valid: errors.length === 0 && !ctx.aborted, errors };
}

export function loadJsonSchemaFile(filePath, { baseDir = process.cwd() } = {}) {
  if (typeof filePath !== "string" || !filePath.trim()) {
    throw createCodedError("INVALID_JSON_SCHEMA", "Schema file path must be a non-empty string.");
  }
  const resolvedPath = path.resolve(baseDir, filePath.trim());
  let stat;
  try {
    stat = fs.lstatSync(resolvedPath);
  } catch (err) {
    throw createCodedError("SCHEMA_NOT_FOUND", `Schema file not found: ${resolvedPath}`, {
      filePath: resolvedPath,
      cause: err.code || err.message,
    });
  }
  if (stat.isSymbolicLink() || !stat.isFile()) {
    throw createCodedError(
      "INVALID_JSON_SCHEMA",
      `Schema path must be a regular non-symlink file: ${resolvedPath}`,
      { filePath: resolvedPath }
    );
  }
  if (stat.size > MAX_SCHEMA_BYTES) {
    throw createCodedError(
      "INVALID_JSON_SCHEMA",
      `Schema file exceeds maximum allowed size (${MAX_SCHEMA_BYTES} bytes): ${resolvedPath}`,
      { filePath: resolvedPath }
    );
  }
  const openFlags = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0);
  let fd;
  let raw;
  try {
    fd = fs.openSync(resolvedPath, openFlags);
    const fstat = fs.fstatSync(fd);
    if (!fstat.isFile() || fstat.size > MAX_SCHEMA_BYTES) {
      throw createCodedError(
        "INVALID_JSON_SCHEMA",
        `Schema file is invalid or exceeds size limit (${MAX_SCHEMA_BYTES} bytes): ${resolvedPath}`,
        { filePath: resolvedPath }
      );
    }
    raw = fs.readFileSync(fd, "utf8");
  } catch (err) {
    if (err?.code === "INVALID_JSON_SCHEMA") throw err;
    throw createCodedError("SCHEMA_NOT_FOUND", `Unable to read schema file: ${resolvedPath}`, {
      filePath: resolvedPath,
      cause: err.message,
    });
  } finally {
    if (fd !== undefined) {
      try {
        fs.closeSync(fd);
      } catch {
        fd = undefined;
      }
    }
  }
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    throw createCodedError(
      "INVALID_JSON_SCHEMA",
      `Invalid JSON in schema file ${resolvedPath}: ${err.message}`,
      { filePath: resolvedPath }
    );
  }
  if (typeof parsed !== "boolean" && !isPlainObject(parsed)) {
    throw createCodedError(
      "INVALID_JSON_SCHEMA",
      `Schema in ${resolvedPath} must be a JSON object or boolean.`,
      { filePath: resolvedPath }
    );
  }
  return parsed;
}
