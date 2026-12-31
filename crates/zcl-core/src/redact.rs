use std::sync::OnceLock;

use regex::Regex;
use serde_json::{Map, Value};

struct RedactRule {
    regex: Regex,
    replacement: &'static str,
}

fn value_rules() -> &'static [RedactRule] {
    static RULES: OnceLock<Vec<RedactRule>> = OnceLock::new();
    RULES.get_or_init(|| {
        let specs: [(&str, &str); 14] = [
            (r"sk-[a-zA-Z0-9_-]{16,}", "[REDACTED_KEY]"),
            (r"\bsk_live_[a-zA-Z0-9]{16,}", "[REDACTED_KEY]"),
            (r"\b(?:ghp|gho|ghu|ghs|ghr)_[a-zA-Z0-9]{20,}", "[REDACTED_TOKEN]"),
            (r"\bgithub_pat_[a-zA-Z0-9_]{20,}", "[REDACTED_TOKEN]"),
            (r"\b(?:hf_|glpat-|npm_)[a-zA-Z0-9_-]{16,}", "[REDACTED_TOKEN]"),
            (r"\b(?:AKIA|ASIA)[0-9A-Z]{16}\b", "[REDACTED_KEY]"),
            (r"\bAIza[0-9A-Za-z_-]{30,}\b", "[REDACTED_KEY]"),
            (r"\bxox[baprs]-[0-9A-Za-z-]{10,}\b", "[REDACTED_TOKEN]"),
            (
                r"\beyJ[a-zA-Z0-9_-]{10,}\.[a-zA-Z0-9_-]{10,}\.[a-zA-Z0-9_-]{10,}\b",
                "[REDACTED_JWT]",
            ),
            (
                r"(?s)-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----.*?-----END [A-Z0-9 ]*PRIVATE KEY-----",
                "[REDACTED_PRIVATE_KEY]",
            ),
            (r"(?i)\bBearer\s+[a-zA-Z0-9._+/=-]{8,}", "Bearer [REDACTED_TOKEN]"),
            (r"(?i)\bBasic\s+[a-zA-Z0-9+/=]{8,}", "Basic [REDACTED_TOKEN]"),
            (
                r"(?i)((?:https?|ftp|ssh|smtp|ldaps?|wss?|postgres(?:ql)?|mysql|redis|mongodb(?:\+srv)?|amqps?)://[^/\s:@]+:)([^/\s@]+)(@)",
                "${1}[REDACTED]${3}",
            ),
            (
                r#"(?i)((?:api[_-]?key|x-api-key|api[_-]?secret|access[_-]?key(?:[_-]?id)?|secret[_-]?key|signing[_-]?secret|webhook[_-]?secret|auth[_-]?key|access[_-]?token|refresh[_-]?token|auth[_-]?token|session[_-]?token|id[_-]?token|client[_-]?secret|secret[_-]?access[_-]?key|private[_-]?key|token|secret|password|passwd|passphrase)(?:\\?["'])?\s*[:=]\s*(?:\\?["'])?)([^"'\s,\\}]{6,})"#,
                "${1}[REDACTED]",
            ),
        ];
        specs
            .into_iter()
            .map(|(pattern, replacement)| RedactRule {
                regex: Regex::new(pattern).expect("redact regex must compile"),
                replacement,
            })
            .collect()
    })
}

fn sensitive_key_regex() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| {
        Regex::new(
            r"(?i)^(?:authorization|proxy-authorization|credentials|cookie|set-cookie|dsn)$|(?:^|[_-])(?:api[_-]?key|api[_-]?secret|secret[_-]?key|access[_-]?key(?:[_-]?id)?|signing[_-]?secret|webhook[_-]?secret|auth[_-]?key|access[_-]?token|refresh[_-]?token|auth[_-]?token|session[_-]?token|id[_-]?token|client[_-]?secret|private[_-]?key|token|secret|password|passwd|passphrase)$",
        )
        .expect("sensitive key regex must compile")
    })
}

pub fn redact_str(input: &str) -> String {
    let mut out = input.to_string();
    for rule in value_rules() {
        out = rule.regex.replace_all(&out, rule.replacement).into_owned();
    }
    out
}

pub fn redact_value(value: Value) -> Value {
    match value {
        Value::String(s) => Value::String(redact_str(&s)),
        Value::Array(items) => Value::Array(items.into_iter().map(redact_value).collect()),
        Value::Object(map) => {
            let key_re = sensitive_key_regex();
            let mut out = Map::with_capacity(map.len());
            for (k, v) in map {
                let next = if key_re.is_match(&k) {
                    Value::String("[REDACTED]".to_string())
                } else {
                    redact_value(v)
                };
                out.insert(k, next);
            }
            Value::Object(out)
        }
        other => other,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn redacts_tokens_urls_escaped_json_and_sensitive_keys() {
        let fake_sk = format!("{}{}", "sk-", "abcdefghijklmnopqrstuvwxyz012345");
        let fake_gh = format!("{}{}", "ghp_", "0123456789abcdefghijklmno");
        let fake_url = format!("postgres://user:{}@db.example.com/app", "s3cr3tPass");
        let escaped = format!(r#"{{\"apiKey\":\"{}\"}}"#, "verysecret123");
        let input = json!({
            "msg": format!("k={fake_sk} g={fake_gh} u={fake_url} e={escaped}"),
            "apiKey": "must-hide",
            "Authorization": "Bearer abcdefgh123456",
            "proxy-authorization": "Basic abcdefgh123456",
            "nested": [{ "password": "pw", "safe": "ok" }]
        });
        let out = redact_value(input);
        let msg = out["msg"].as_str().unwrap();
        assert!(msg.contains("[REDACTED_KEY]"));
        assert!(msg.contains("[REDACTED_TOKEN]"));
        assert!(msg.contains("postgres://user:[REDACTED]@db.example.com/app"));
        assert!(!msg.contains("verysecret123"));
        assert_eq!(out["apiKey"], "[REDACTED]");
        assert_eq!(out["Authorization"], "[REDACTED]");
        assert_eq!(out["proxy-authorization"], "[REDACTED]");
        assert_eq!(out["nested"][0]["password"], "[REDACTED]");
        assert_eq!(out["nested"][0]["safe"], "ok");
    }

    #[test]
    fn redacts_private_key_block_multiline() {
        let header = format!("-----BEGIN {}-----", "PRIVATE KEY");
        let footer = format!("-----END {}-----", "PRIVATE KEY");
        let input = format!("before\n{header}\nabc\ndef\n{footer}\nafter");
        assert_eq!(redact_str(&input), "before\n[REDACTED_PRIVATE_KEY]\nafter");
    }
}
