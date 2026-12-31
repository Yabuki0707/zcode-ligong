import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const JS_SCAN_DIRS = ["bin", "src", "scripts", "test"];
const JS_EXTRA_FILES = ["eslint.config.mjs"];
const RS_SCAN_DIRS = [path.join("crates", "zcl-core", "src")];
const DATA_SCAN_FILES = [
  "AGENTS.md",
  "package.json",
  ".oxlintrc.json",
  "README.md",
  "README.en.md",
  "README.ja.md",
  "README.es.md",
  path.join("crates", "zcl-core", "Cargo.toml"),
  path.join("profiles", "examples.json"),
  path.join(".github", "workflows", "ci.yml"),
  path.join(".github", "workflows", "release.yml"),
  path.join("docs", "architecture.md"),
  path.join("docs", "benchmarks.md"),
  path.join("docs", "protocol.md"),
  path.join("docs", "subagent-guide.md"),
  path.join("bench", "tasks.json"),
  path.join("integrations", "README.md"),
  path.join("integrations", "zcode-ligong", "SKILL.md"),
  path.join("integrations", "workflows", "auto-review.md"),
  path.join("integrations", "workflows", "parallel-explore.md"),
  path.join("bench", "README.md"),
];

const SECRET_PATTERNS = [
  { name: "no-openai-secret-literal", regex: /\bsk-[a-zA-Z0-9_-]{16,}/ },
  { name: "no-stripe-secret-literal", regex: /\bsk_live_[a-zA-Z0-9]{16,}/ },
  { name: "no-github-token-literal", regex: /\b(?:ghp|gho|ghu|ghs|ghr)_[a-zA-Z0-9]{20,}/ },
  { name: "no-github-pat-literal", regex: /\bgithub_pat_[a-zA-Z0-9_]{20,}/ },
  { name: "no-registry-token-literal", regex: /\b(?:hf_|glpat-|npm_)[a-zA-Z0-9_-]{16,}/ },
  { name: "no-aws-key-literal", regex: /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/ },
  { name: "no-google-key-literal", regex: /\bAIza[0-9A-Za-z_-]{30,}\b/ },
  { name: "no-slack-token-literal", regex: /\bxox[baprs]-[0-9A-Za-z-]{10,}\b/ },
  { name: "no-jwt-literal", regex: /\beyJ[a-zA-Z0-9_-]{10,}\.[a-zA-Z0-9_-]{10,}\.[a-zA-Z0-9_-]{10,}\b/ },
  {
    name: "no-private-key-literal",
    regex: /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]{20,}-----END [A-Z0-9 ]*PRIVATE KEY-----/,
  },
];

const HARDCODED_PATH_PATTERNS = [
  { name: "no-hardcoded-user-path", regex: /[A-Za-z]:[/\\]{1,2}Users[/\\]{1,2}(?!<)/i },
  { name: "no-hardcoded-user-path", regex: /(?<![A-Za-z0-9_])\/Users\/(?!<)[A-Za-z0-9._-]+/ },
  { name: "no-hardcoded-user-path", regex: /(?<![A-Za-z0-9_])\/home\/(?!<)[A-Za-z0-9._-]+/ },
];

const CODE_RULES = [
  { name: "no-eval", regex: /(?:(?<![.\w$])|\bglobalThis\.)eval\s*\(/ },
  { name: "no-new-function", regex: /\bnew\s+Function\s*\(/ },
  { name: "no-var", regex: /\bvar\s+[A-Za-z_$]/ },
];

const CONTROL_PAREN_KEYWORDS = new Set(["if", "for", "while", "with"]);
const REGEX_PREFIX_KEYWORDS = new Set([
  "return",
  "throw",
  "case",
  "in",
  "of",
  "typeof",
  "void",
  "delete",
  "new",
  "else",
  "do",
  "yield",
  "await",
  "export",
  "default",
]);
const VALUE_END_KEYWORDS = new Set(["this", "true", "false", "null", "super"]);
const EXPRESSION_BRACE_PREV = new Set([
  "=",
  "(",
  ",",
  ":",
  "[",
  "!",
  "&",
  "|",
  "?",
  "return",
  "throw",
  "case",
  "in",
  "of",
  "typeof",
  "void",
  "delete",
  "yield",
  "await",
  "export",
  "default",
  "+",
  "-",
  "*",
  "%",
  "^",
  "<",
  ">",
  "&&",
  "||",
  "??",
  "=>",
]);

function collectByExt(dir, ext) {
  const full = path.join(ROOT, dir);
  if (!fs.existsSync(full)) return [];
  const out = [];
  for (const entry of fs.readdirSync(full, { withFileTypes: true })) {
    const p = path.join(full, entry.name);
    if (entry.isDirectory()) {
      out.push(...collectByExt(path.relative(ROOT, p), ext));
    } else if (entry.name.endsWith(ext)) {
      out.push(p);
    }
  }
  return out;
}

function canStartRegex(prevToken, prevKind) {
  if (!prevToken) return true;
  if (prevKind === "keyword") return REGEX_PREFIX_KEYWORDS.has(prevToken);
  if (prevKind === "value" || prevKind === "ident") return false;
  if (prevKind === "close-paren-control" || prevKind === "close-brace-block") return true;
  if (prevKind === "close-paren-expr" || prevKind === "close-brace-object" || prevKind === "close-bracket") {
    return false;
  }
  if (prevToken === "++" || prevToken === "--") return false;
  return /^([=(,:;[!&|?{}~+\-*%^<>=]+|=>|\?\?|\.\.\.)$/.test(prevToken);
}

function readMultiCharOp(source, i) {
  const three = source.slice(i, i + 3);
  if (three === "===" || three === "!==" || three === "..." || three === ">>>" || three === "**=") {
    return three;
  }
  const two = source.slice(i, i + 2);
  if (
    two === "=>" ||
    two === "++" ||
    two === "--" ||
    two === "&&" ||
    two === "||" ||
    two === "??" ||
    two === "?." ||
    two === "==" ||
    two === "!=" ||
    two === "<=" ||
    two === ">=" ||
    two === "<<" ||
    two === ">>" ||
    two === "**" ||
    two === "+=" ||
    two === "-=" ||
    two === "*=" ||
    two === "/=" ||
    two === "%="
  ) {
    return two;
  }
  return source[i];
}

export function scanJavaScript(source) {
  const comments = [];
  const codeChars = [];
  let i = 0;
  let line = 1;
  let state = "code";
  let prevToken = "";
  let prevKind = "start";
  let regexInClass = false;
  const braceStack = [];
  const parenStack = [];

  if (source.startsWith("#!")) {
    const nl = source.indexOf("\n");
    if (nl !== -1) {
      for (let k = 0; k < nl; k++) codeChars.push(" ");
      codeChars.push("\n");
      i = nl + 1;
      line = 2;
    }
  }

  while (i < source.length) {
    const c = source[i];
    const n = source[i + 1];

    if (state === "code") {
      if (c === "\n") {
        line++;
        codeChars.push("\n");
        i++;
        continue;
      }
      if (c === "/" && n === "/") {
        comments.push({ line, kind: "line-comment" });
        codeChars.push(" ", " ");
        state = "line";
        i += 2;
        continue;
      }
      if (c === "/" && n === "*") {
        comments.push({ line, kind: "block-comment" });
        codeChars.push(" ", " ");
        state = "block";
        i += 2;
        continue;
      }
      if (c === "/" && canStartRegex(prevToken, prevKind)) {
        state = "regex";
        regexInClass = false;
        codeChars.push(" ");
        i++;
        continue;
      }
      if (c === "'") {
        state = "single";
        codeChars.push(" ");
        i++;
        continue;
      }
      if (c === '"') {
        state = "double";
        codeChars.push(" ");
        i++;
        continue;
      }
      if (c === "`") {
        state = "template";
        codeChars.push(" ");
        i++;
        continue;
      }
      if (c === "(") {
        const kind = prevKind === "keyword" && CONTROL_PAREN_KEYWORDS.has(prevToken) ? "control" : "expr";
        parenStack.push(kind);
        prevToken = "(";
        prevKind = "punct";
        codeChars.push(c);
        i++;
        continue;
      }
      if (c === ")") {
        const kind = parenStack.pop() || "expr";
        prevToken = ")";
        prevKind = kind === "control" ? "close-paren-control" : "close-paren-expr";
        codeChars.push(c);
        i++;
        continue;
      }
      if (c === "{") {
        const isObj =
          prevKind === "start"
            ? false
            : EXPRESSION_BRACE_PREV.has(prevToken) &&
              prevKind !== "close-paren-control" &&
              prevKind !== "close-brace-block";
        braceStack.push(isObj ? "object" : "block");
        prevToken = "{";
        prevKind = "punct";
        codeChars.push(c);
        i++;
        continue;
      }
      if (c === "}") {
        const top = braceStack.pop() || "block";
        if (top === "template-expr") {
          state = "template";
          codeChars.push(" ");
          i++;
          continue;
        }
        prevToken = "}";
        prevKind = top === "object" ? "close-brace-object" : "close-brace-block";
        codeChars.push(c);
        i++;
        continue;
      }
      if (c === "]") {
        prevToken = "]";
        prevKind = "close-bracket";
        codeChars.push(c);
        i++;
        continue;
      }
      if (/[A-Za-z_$]/.test(c)) {
        let j = i;
        while (j < source.length && /[A-Za-z0-9_$]/.test(source[j])) j++;
        const word = source.slice(i, j);
        codeChars.push(word);
        prevToken = word;
        if (VALUE_END_KEYWORDS.has(word)) {
          prevKind = "value";
        } else if (REGEX_PREFIX_KEYWORDS.has(word) || CONTROL_PAREN_KEYWORDS.has(word)) {
          prevKind = "keyword";
        } else {
          prevKind = "ident";
        }
        i = j;
        continue;
      }
      if (/[0-9]/.test(c)) {
        let j = i;
        while (j < source.length && /[0-9A-Za-z._]/.test(source[j])) j++;
        const num = source.slice(i, j);
        codeChars.push(num);
        prevToken = num;
        prevKind = "value";
        i = j;
        continue;
      }
      if (/\s/.test(c)) {
        codeChars.push(c);
        i++;
        continue;
      }
      const op = readMultiCharOp(source, i);
      codeChars.push(op);
      prevToken = op;
      prevKind = "punct";
      i += op.length;
    } else if (state === "line") {
      if (c === "\n") {
        line++;
        codeChars.push("\n");
        state = "code";
      } else {
        codeChars.push(" ");
      }
      i++;
    } else if (state === "block") {
      if (c === "*" && n === "/") {
        codeChars.push(" ", " ");
        state = "code";
        i += 2;
      } else {
        if (c === "\n") {
          line++;
          codeChars.push("\n");
        } else {
          codeChars.push(" ");
        }
        i++;
      }
    } else if (state === "regex") {
      if (c === "\\" && i + 1 < source.length) {
        if (n === "\n") {
          line++;
          codeChars.push(" ", "\n");
        } else {
          codeChars.push(" ", " ");
        }
        i += 2;
        continue;
      }
      if (c === "[") {
        regexInClass = true;
      } else if (c === "]") {
        regexInClass = false;
      } else if (c === "/" && !regexInClass) {
        codeChars.push(" ");
        i++;
        while (i < source.length && /[a-z]/i.test(source[i])) {
          codeChars.push(" ");
          i++;
        }
        state = "code";
        prevToken = "regex";
        prevKind = "value";
        continue;
      }
      if (c === "\n") {
        line++;
        codeChars.push("\n");
      } else {
        codeChars.push(" ");
      }
      i++;
    } else if (state === "single" || state === "double") {
      const quote = state === "single" ? "'" : '"';
      if (c === "\\" && i + 1 < source.length) {
        if (n === "\n") {
          line++;
          codeChars.push(" ", "\n");
        } else {
          codeChars.push(" ", " ");
        }
        i += 2;
        continue;
      }
      if (c === quote) {
        state = "code";
        prevToken = "str";
        prevKind = "value";
      }
      if (c === "\n") {
        line++;
        codeChars.push("\n");
      } else {
        codeChars.push(" ");
      }
      i++;
    } else if (state === "template") {
      if (c === "\\" && i + 1 < source.length) {
        if (n === "\n") {
          line++;
          codeChars.push(" ", "\n");
        } else {
          codeChars.push(" ", " ");
        }
        i += 2;
        continue;
      }
      if (c === "$" && n === "{") {
        braceStack.push("template-expr");
        prevToken = "{";
        prevKind = "punct";
        codeChars.push(" ", " ");
        state = "code";
        i += 2;
        continue;
      }
      if (c === "`") {
        state = "code";
        prevToken = "str";
        prevKind = "value";
      }
      if (c === "\n") {
        line++;
        codeChars.push("\n");
      } else {
        codeChars.push(" ");
      }
      i++;
    }
  }

  return { comments, strippedCode: codeChars.join("") };
}

export function findCommentsInCode(source) {
  return scanJavaScript(source).comments;
}

export function findCommentsInRust(source) {
  const hits = [];
  let i = 0;
  let line = 1;
  let state = "code";
  let blockDepth = 0;
  let rawHashes = 0;

  while (i < source.length) {
    const c = source[i];
    const n = source[i + 1];

    if (state === "code") {
      if (c === "\n") {
        line++;
        i++;
        continue;
      }
      if (c === "/" && n === "/") {
        hits.push({ line, kind: "line-comment" });
        state = "line";
        i += 2;
        continue;
      }
      if (c === "/" && n === "*") {
        hits.push({ line, kind: "block-comment" });
        state = "block";
        blockDepth = 1;
        i += 2;
        continue;
      }
      if (c === "r" || (c === "b" && n === "r")) {
        let j = c === "b" ? i + 2 : i + 1;
        while (j < source.length && source[j] === "#") j++;
        if (source[j] === '"') {
          rawHashes = j - (c === "b" ? i + 2 : i + 1);
          state = "raw";
          i = j + 1;
          continue;
        }
      }
      if (c === '"' || (c === "b" && n === '"')) {
        state = "string";
        i += c === "b" ? 2 : 1;
        continue;
      }
      if (c === "'" || (c === "b" && n === "'")) {
        const start = c === "b" ? i + 2 : i + 1;
        if (source[start] === "\\" && source[start + 1]) {
          let end = start + 2;
          if (source[start + 1] === "x" && end + 2 < source.length) end += 2;
          if (source[start + 1] === "u" && source[start + 2] === "{") {
            const close = source.indexOf("}", start + 3);
            if (close !== -1) end = close + 1;
          }
          if (source[end] === "'") {
            i = end + 1;
            continue;
          }
        } else if (source[start] && source[start] !== "'" && source[start + 1] === "'") {
          i = start + 2;
          continue;
        }
      }
      i++;
    } else if (state === "line") {
      if (c === "\n") {
        line++;
        state = "code";
      }
      i++;
    } else if (state === "block") {
      if (c === "/" && n === "*") {
        blockDepth++;
        i += 2;
      } else if (c === "*" && n === "/") {
        blockDepth--;
        if (blockDepth === 0) state = "code";
        i += 2;
      } else {
        if (c === "\n") line++;
        i++;
      }
    } else if (state === "string") {
      if (c === "\\" && i + 1 < source.length) {
        if (n === "\n") line++;
        i += 2;
        continue;
      }
      if (c === '"') state = "code";
      if (c === "\n") line++;
      i++;
    } else if (state === "raw") {
      if (c === '"') {
        let hashes = 0;
        while (hashes < rawHashes && source[i + 1 + hashes] === "#") hashes++;
        if (hashes === rawHashes) {
          state = "code";
          i += 1 + rawHashes;
          continue;
        }
      }
      if (c === "\n") line++;
      i++;
    }
  }

  return hits;
}

function hasForbiddenChildProcessExec(rawSource, strippedCode) {
  if (!/child_process/.test(rawSource)) return false;
  if (/\bimport\s*\{[^}]*\bexec(?:Sync|File|FileSync)?\b(?:\s+as\s+[A-Za-z_$][\w$]*)?[^}]*\}\s*from/.test(rawSource)) {
    return true;
  }
  if (/\.\s*(?:exec|execSync|execFile|execFileSync)\s*\(/.test(strippedCode)) {
    return true;
  }
  if (/\[\s*["'`](?:exec|execSync|execFile|execFileSync)["'`]\s*\]/.test(rawSource)) {
    return true;
  }
  if (/\b(?:execSync|execFileSync|execFile)\s*\(/.test(strippedCode)) {
    return true;
  }
  return false;
}

function checkCommonTextRules(rel, content, errors) {
  for (const rule of SECRET_PATTERNS) {
    if (rule.regex.test(content)) {
      errors.push(`${rel}: violated ${rule.name}`);
    }
  }
  const seen = new Set();
  for (const rule of HARDCODED_PATH_PATTERNS) {
    if (!seen.has(rule.name) && rule.regex.test(content)) {
      seen.add(rule.name);
      errors.push(`${rel}: violated ${rule.name}`);
    }
  }
  if (content.includes("\r\n")) {
    errors.push(`${rel}: CRLF line endings detected (expected LF)`);
  }
}

export function lintFiles() {
  const jsFiles = [
    ...JS_SCAN_DIRS.flatMap((d) => collectByExt(d, ".mjs")),
    ...JS_EXTRA_FILES.map((f) => path.join(ROOT, f)).filter((p) => fs.existsSync(p)),
  ];
  const rsFiles = RS_SCAN_DIRS.flatMap((d) => collectByExt(d, ".rs"));
  const dataFiles = DATA_SCAN_FILES.map((f) => path.join(ROOT, f)).filter((p) => fs.existsSync(p));
  const errors = [];

  for (const file of jsFiles) {
    const rel = path.relative(ROOT, file);
    const check = spawnSync(process.execPath, ["--check", file], { encoding: "utf8" });
    if (check.status !== 0) {
      errors.push(`${rel}: syntax error\n${(check.stderr || "").trim()}`);
      continue;
    }
    const content = fs.readFileSync(file, "utf8");
    const { comments, strippedCode } = scanJavaScript(content);

    checkCommonTextRules(rel, content, errors);
    for (const rule of CODE_RULES) {
      if (rule.regex.test(strippedCode)) {
        errors.push(`${rel}: violated ${rule.name}`);
      }
    }
    if (hasForbiddenChildProcessExec(content, strippedCode)) {
      errors.push(`${rel}: violated no-child-process-exec`);
    }
    if (rel.startsWith("src" + path.sep) || rel.startsWith("bin" + path.sep)) {
      for (const hit of comments) {
        errors.push(
          `${rel}:${hit.line}: forbidden ${hit.kind} (repo policy: self-documenting code without comments)`
        );
      }
    }
  }

  for (const file of rsFiles) {
    const rel = path.relative(ROOT, file);
    const content = fs.readFileSync(file, "utf8");
    checkCommonTextRules(rel, content, errors);
    for (const hit of findCommentsInRust(content)) {
      errors.push(
        `${rel}:${hit.line}: forbidden ${hit.kind} (repo policy: self-documenting code without comments)`
      );
    }
  }

  for (const file of dataFiles) {
    const rel = path.relative(ROOT, file);
    const content = fs.readFileSync(file, "utf8");
    checkCommonTextRules(rel, content, errors);
  }

  checkRepoInvariants(errors);

  return {
    errors,
    totalFiles: jsFiles.length + rsFiles.length + dataFiles.length,
    jsCount: jsFiles.length,
    rsCount: rsFiles.length,
    dataCount: dataFiles.length,
  };
}

function checkRepoInvariants(errors) {
  const pkgPath = path.join(ROOT, "package.json");
  const pkg = JSON.parse(fs.readFileSync(pkgPath, "utf8"));
  const pkgVersion = pkg.version;

  const cliHelpPath = path.join(ROOT, "src", "cli-help.mjs");
  const cliHelp = fs.readFileSync(cliHelpPath, "utf8");
  const cliVerMatch = cliHelp.match(/export const APP_VERSION = "([^"]+)";/);
  if (!cliVerMatch || cliVerMatch[1] !== pkgVersion) {
    errors.push(
      `src/cli-help.mjs: APP_VERSION (${cliVerMatch?.[1] || "missing"}) does not match package.json version (${pkgVersion})`
    );
  }
  if (/^\s*import\b/m.test(cliHelp)) {
    errors.push("src/cli-help.mjs: must not contain import statements (cold-start fast-exit invariant)");
  }

  const binPath = path.join(ROOT, "bin", "zcode-ligong.mjs");
  const binContent = fs.readFileSync(binPath, "utf8");
  if (/^\s*import\s+/m.test(binContent)) {
    errors.push("bin/zcode-ligong.mjs: must not contain static import statements (use dynamic import())");
  }

  const cargoPath = path.join(ROOT, "crates", "zcl-core", "Cargo.toml");
  if (fs.existsSync(cargoPath)) {
    const cargo = fs.readFileSync(cargoPath, "utf8");
    const cargoVerMatch = cargo.match(/^version\s*=\s*"([^"]+)"/m);
    if (!cargoVerMatch || cargoVerMatch[1] !== pkgVersion) {
      errors.push(
        `crates/zcl-core/Cargo.toml: version (${cargoVerMatch?.[1] || "missing"}) does not match package.json version (${pkgVersion})`
      );
    }
  }

  const timeoutSecMatch = cliHelp.match(/export const MAX_TIMEOUT_SEC = (\d+);/);
  const protocolPath = path.join(ROOT, "src", "protocol.mjs");
  const protocolContent = fs.readFileSync(protocolPath, "utf8");
  const timeoutMsMatch = protocolContent.match(/const MAX_TIMEOUT_MS = (\d+);/);
  if (timeoutSecMatch && timeoutMsMatch) {
    const expectedSec = Math.floor(Number(timeoutMsMatch[1]) / 1000);
    if (Number(timeoutSecMatch[1]) !== expectedSec) {
      errors.push(
        `src/cli-help.mjs: MAX_TIMEOUT_SEC (${timeoutSecMatch[1]}) must equal floor(MAX_TIMEOUT_MS / 1000) (${expectedSec})`
      );
    }
  }

  const testScript = String(pkg.scripts?.test || "");
  for (const file of collectByExt("test", ".test.mjs")) {
    const rel = path.relative(ROOT, file).replace(/\\/g, "/");
    if (!testScript.includes(rel)) {
      errors.push(`package.json: scripts.test omits ${rel}`);
    }
  }

  const usageContent = fs.readFileSync(path.join(ROOT, "src", "shared", "usage.mjs"), "utf8");
  const traceRsContent = fs.readFileSync(path.join(ROOT, "crates", "zcl-core", "src", "trace.rs"), "utf8");
  const jsCacheMatch = usageContent.match(/export const CACHE_READ_TOKEN_KEYS = \[([\s\S]*?)\];/);
  if (jsCacheMatch) {
    const jsKeys = [...jsCacheMatch[1].matchAll(/"([^"]+)"/g)].map((m) => m[1]);
    for (const key of jsKeys) {
      if (!traceRsContent.includes(`"${key}"`)) {
        errors.push(`crates/zcl-core/src/trace.rs: missing cache-read token key "${key}" present in src/shared/usage.mjs`);
      }
    }
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const result = lintFiles();
  if (result.errors.length > 0) {
    process.stderr.write(`Static analysis failed (${result.errors.length} issue(s)):\n`);
    for (const err of result.errors) process.stderr.write(`  - ${err}\n`);
    process.exit(1);
  }
  process.stdout.write(
    `Static analysis passed (${result.totalFiles} files checked: ${result.jsCount} JS, ${result.rsCount} Rust, ${result.dataCount} config).\n`
  );
}
