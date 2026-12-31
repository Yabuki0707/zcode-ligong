const SECRET_VALUE_PATTERNS = [
  [/sk-[a-zA-Z0-9_-]{16,}/g, "[REDACTED_KEY]"],
  [/\bsk_live_[a-zA-Z0-9]{16,}/g, "[REDACTED_KEY]"],
  [/\b(?:ghp|gho|ghu|ghs|ghr)_[a-zA-Z0-9]{20,}/g, "[REDACTED_TOKEN]"],
  [/\bgithub_pat_[a-zA-Z0-9_]{20,}/g, "[REDACTED_TOKEN]"],
  [/\b(?:hf_|glpat-|npm_)[a-zA-Z0-9_-]{16,}/g, "[REDACTED_TOKEN]"],
  [/\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g, "[REDACTED_KEY]"],
  [/\bAIza[0-9A-Za-z_-]{30,}\b/g, "[REDACTED_KEY]"],
  [/\bxox[baprs]-[0-9A-Za-z-]{10,}\b/g, "[REDACTED_TOKEN]"],
  [/\beyJ[a-zA-Z0-9_-]{10,}\.[a-zA-Z0-9_-]{10,}\.[a-zA-Z0-9_-]{10,}\b/g, "[REDACTED_JWT]"],
  [/-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g, "[REDACTED_PRIVATE_KEY]"],
  [/\bBearer\s+[a-zA-Z0-9._+/=-]{8,}/gi, "Bearer [REDACTED_TOKEN]"],
  [/\bBasic\s+[a-zA-Z0-9+/=]{8,}/gi, "Basic [REDACTED_TOKEN]"],
  [/((?:https?|ftp|ssh|smtp|ldaps?|wss?|postgres(?:ql)?|mysql|redis|mongodb(?:\+srv)?|amqps?):\/\/[^/\s:@]+:)([^/\s@]+)(@)/gi, "$1[REDACTED]$3"],
  [/((?:api[_-]?key|x-api-key|api[_-]?secret|access[_-]?key(?:[_-]?id)?|secret[_-]?key|signing[_-]?secret|webhook[_-]?secret|auth[_-]?key|access[_-]?token|refresh[_-]?token|auth[_-]?token|session[_-]?token|id[_-]?token|client[_-]?secret|secret[_-]?access[_-]?key|private[_-]?key|token|secret|password|passwd|passphrase)(?:\\?["'])?[ \t]*[:=][ \t]*(?:\\?["'])?)([^"'\s,\\}]{6,})/gi, "$1[REDACTED]"],
];

export const SENSITIVE_KEY_RE = /^(?:authorization|proxy-authorization|credentials|cookie|set-cookie|dsn)$|(?:^|[_-])(?:api[_-]?key|api[_-]?secret|secret[_-]?key|access[_-]?key(?:[_-]?id)?|signing[_-]?secret|webhook[_-]?secret|auth[_-]?key|access[_-]?token|refresh[_-]?token|auth[_-]?token|session[_-]?token|id[_-]?token|client[_-]?secret|private[_-]?key|token|secret|password|passwd|passphrase)$/i;

export function redactSecrets(value, seen = new WeakSet()) {
  if (typeof value === "string") {
    let out = value;
    for (const [pattern, replacement] of SECRET_VALUE_PATTERNS) {
      out = out.replace(pattern, replacement);
    }
    return out;
  }
  if (value === null || typeof value !== "object") return value;
  if (seen.has(value)) return "[CIRCULAR]";
  seen.add(value);
  if (Array.isArray(value)) return value.map((item) => redactSecrets(item, seen));
  const out = {};
  for (const [k, v] of Object.entries(value)) {
    out[k] = SENSITIVE_KEY_RE.test(k) ? "[REDACTED]" : redactSecrets(v, seen);
  }
  return out;
}
