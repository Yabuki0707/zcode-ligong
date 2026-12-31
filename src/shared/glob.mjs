export function normalizeSlashPath(value) {
  let s = String(value || "").replace(/\\/g, "/");
  s = s.replace(/\/{2,}/g, "/");
  s = s.replace(/^(?:\.\/)+/, "");
  if (s.length > 1 && !/^[A-Za-z]:\/$/.test(s)) {
    s = s.replace(/\/+$/, "");
  }
  return s;
}

export function normalizeMatchPath(value) {
  let s = String(value || "").replace(/\\/g, "/");
  s = s.replace(/\/{2,}/g, "/");
  if (s.length > 1 && !/^[A-Za-z]:\/$/.test(s)) {
    s = s.replace(/\/+$/, "");
  }
  return process.platform === "win32" ? s.toLowerCase() : s;
}

export function normalizeRelativeMatchPath(value) {
  const s = normalizeSlashPath(value);
  return process.platform === "win32" ? s.toLowerCase() : s;
}

export function compileGlob(normPat) {
  let re = "^";
  let i = 0;
  while (i < normPat.length) {
    const c = normPat[i];
    if (c === "*") {
      if (normPat[i + 1] === "*") {
        if (normPat[i + 2] === "/") {
          re += "(?:.*/)?";
          i += 3;
          continue;
        }
        re += ".*";
        i += 2;
        continue;
      }
      re += "[^/]*";
      i += 1;
      continue;
    }
    if (c === "?") {
      re += "[^/]";
      i += 1;
      continue;
    }
    re += c.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    i += 1;
  }
  re += "$";
  return new RegExp(re, process.platform === "win32" ? "i" : "");
}

export function matchSinglePattern(normTarget, normPat) {
  if (!normPat) return false;
  if (!/[*?]/.test(normPat)) {
    return normTarget === normPat || normTarget.startsWith(normPat + "/");
  }
  if (normPat.endsWith("/**")) {
    const prefix = normPat.slice(0, -3);
    if (prefix && normTarget === prefix) return true;
  }
  const re = compileGlob(normPat);
  if (re.test(normTarget)) return true;
  if (normPat.endsWith("/**")) {
    const prefix = normPat.slice(0, -3);
    if (prefix && compileGlob(prefix).test(normTarget)) return true;
  }
  return false;
}

export function matchesPathPatterns(relPath, patterns = []) {
  if (!relPath || !Array.isArray(patterns) || patterns.length === 0) {
    return false;
  }
  const normTarget = normalizeRelativeMatchPath(relPath);
  if (!normTarget) return false;
  for (const pat of patterns) {
    if (typeof pat !== "string") continue;
    const trimmed = pat.trim();
    if (!trimmed) continue;
    const normPat = normalizeRelativeMatchPath(trimmed);
    if (matchSinglePattern(normTarget, normPat)) return true;
  }
  return false;
}
