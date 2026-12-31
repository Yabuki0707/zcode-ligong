import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const SCAN_DIRS = ["bin", "src", "scripts", "test"];
const FORBIDDEN_PATTERNS = [
  { name: "no-eval", regex: /\beval\s*\(/ },
  { name: "no-new-function", regex: /\bnew\s+Function\s*\(/ },
  { name: "no-var", regex: /^\s*var\s+[a-zA-Z_$]/m },
  { name: "no-child-process-exec", regex: /\bexecSync\s*\(|\bchild_process\b[\s\S]{0,120}\bexec\s*\(/ },
  { name: "no-hardcoded-user-path", regex: /[A-Za-z]:[/\\]{1,2}Users[/\\]{1,2}(?!<)/i },
  { name: "no-secret-literal", regex: /\bsk-[a-zA-Z0-9_-]{20,}/ },
];

function collectFiles(dir) {
  const full = path.join(ROOT, dir);
  if (!fs.existsSync(full)) return [];
  const out = [];
  for (const entry of fs.readdirSync(full, { withFileTypes: true })) {
    const p = path.join(full, entry.name);
    if (entry.isDirectory()) {
      out.push(...collectFiles(path.relative(ROOT, p)));
    } else if (entry.name.endsWith(".mjs")) {
      out.push(p);
    }
  }
  return out;
}

function canStartRegex(prevToken) {
  if (!prevToken) return true;
  if (/^(return|throw|case|in|of|typeof|void|delete|new|else|do|yield|await)$/.test(prevToken)) {
    return true;
  }
  return /^([=(,:;[!&|?{}~+\-*%^<>])$/.test(prevToken);
}

function findCommentsInCode(source) {
  const hits = [];
  let i = 0;
  let line = 1;
  let state = "code";
  let prevToken = "";
  let regexInClass = false;
  if (source.startsWith("#!")) {
    const nl = source.indexOf("\n");
    if (nl !== -1) {
      i = nl + 1;
      line = 2;
    }
  }
  while (i < source.length) {
    const c = source[i];
    const n = source[i + 1];
    if (c === "\n") line++;
    if (state === "code") {
      if (c === "/" && n === "/") {
        hits.push({ line, kind: "line-comment" });
        state = "line";
        i += 2;
        continue;
      }
      if (c === "/" && n === "*") {
        hits.push({ line, kind: "block-comment" });
        state = "block";
        i += 2;
        continue;
      }
      if (c === "/" && canStartRegex(prevToken)) {
        state = "regex";
        regexInClass = false;
        i++;
        continue;
      }
      if (c === "'") {
        state = "single";
        i++;
        continue;
      }
      if (c === '"') {
        state = "double";
        i++;
        continue;
      }
      if (c === "`") {
        state = "template";
        i++;
        continue;
      }
      if (/[A-Za-z0-9_$]/.test(c)) {
        let j = i;
        while (j < source.length && /[A-Za-z0-9_$]/.test(source[j])) j++;
        prevToken = source.slice(i, j);
        i = j;
        continue;
      }
      if (!/\s/.test(c)) {
        prevToken = c;
      }
      i++;
    } else if (state === "line") {
      if (c === "\n") state = "code";
      i++;
    } else if (state === "block") {
      if (c === "*" && n === "/") {
        state = "code";
        i += 2;
      } else {
        i++;
      }
    } else if (state === "regex") {
      if (c === "\\" && i + 1 < source.length) {
        if (n === "\n") line++;
        i += 2;
        continue;
      }
      if (c === "[") {
        regexInClass = true;
      } else if (c === "]") {
        regexInClass = false;
      } else if (c === "/" && !regexInClass) {
        state = "code";
        prevToken = "regex";
      }
      i++;
    } else if (state === "single") {
      if (c === "\\" && i + 1 < source.length) {
        if (n === "\n") line++;
        i += 2;
        continue;
      }
      if (c === "'") {
        state = "code";
        prevToken = "str";
      }
      i++;
    } else if (state === "double") {
      if (c === "\\" && i + 1 < source.length) {
        if (n === "\n") line++;
        i += 2;
        continue;
      }
      if (c === '"') {
        state = "code";
        prevToken = "str";
      }
      i++;
    } else if (state === "template") {
      if (c === "\\" && i + 1 < source.length) {
        if (n === "\n") line++;
        i += 2;
        continue;
      }
      if (c === "`") {
        state = "code";
        prevToken = "str";
      }
      i++;
    }
  }
  return hits;
}

const files = SCAN_DIRS.flatMap(collectFiles);
const errors = [];

for (const file of files) {
  const rel = path.relative(ROOT, file);
  const check = spawnSync(process.execPath, ["--check", file], { encoding: "utf8" });
  if (check.status !== 0) {
    errors.push(`${rel}: syntax error\n${(check.stderr || "").trim()}`);
    continue;
  }

  const content = fs.readFileSync(file, "utf8");
  for (const rule of FORBIDDEN_PATTERNS) {
    if (rule.regex.test(content)) {
      errors.push(`${rel}: violated ${rule.name}`);
    }
  }

  if (rel.startsWith("src" + path.sep) || rel.startsWith("bin" + path.sep)) {
    for (const hit of findCommentsInCode(content)) {
      errors.push(`${rel}:${hit.line}: forbidden ${hit.kind} (repo policy: self-documenting code without comments)`);
    }
  }

  if (content.includes("\r\n")) {
    errors.push(`${rel}: CRLF line endings detected (expected LF)`);
  }
}

if (errors.length > 0) {
  process.stderr.write(`Static analysis failed (${errors.length} issue(s)):\n`);
  for (const err of errors) process.stderr.write(`  - ${err}\n`);
  process.exit(1);
}

process.stdout.write(`Static analysis passed (${files.length} files checked).\n`);
