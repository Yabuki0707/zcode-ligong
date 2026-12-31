use std::collections::{HashMap, HashSet};
use std::fs::{self, File};
use std::io::{BufRead, BufReader};
use std::path::{Path, PathBuf};
use std::thread;
use std::time::{SystemTime, UNIX_EPOCH};

use serde::Serialize;
use serde_json::Value;

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TraceListItem {
    pub session_id: String,
    pub file: String,
    pub mtime: String,
    pub size_bytes: u64,
    pub mode: Option<String>,
    pub model: Option<String>,
    pub profile: Option<String>,
    pub status: String,
    pub duration_ms: Option<Value>,
    pub usage: Option<Value>,
    pub tool_count: usize,
    pub thinking_chars: usize,
    pub prompt_preview: Option<String>,
}

#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct ToolCallRecord {
    pub call_id: String,
    pub name: String,
    pub input: Value,
    pub output: Value,
    pub status: String,
    pub started_at: Option<Value>,
    pub ended_at: Option<Value>,
    pub duration_ms: Option<Value>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TraceSummary {
    pub session_id: Option<String>,
    pub mode: Option<String>,
    pub model: Option<String>,
    pub profile: Option<String>,
    pub cwd: Option<String>,
    pub isolated_db: Option<Value>,
    pub prompt: Option<String>,
    pub reasoning: String,
    pub response: String,
    pub tool_calls: Vec<ToolCallRecord>,
    pub permission_decisions: Vec<Value>,
    pub errors: Vec<Value>,
    pub usage: Option<Value>,
    pub duration_ms: Option<Value>,
    pub stop_reason: String,
}

fn format_iso8601_millis(time: SystemTime) -> String {
    let dur = time.duration_since(UNIX_EPOCH).unwrap_or_default();
    let mut total_secs = i64::try_from(dur.as_secs()).unwrap_or(0);
    let mut millis = (dur.subsec_nanos() + 500_000) / 1_000_000;
    if millis >= 1_000 {
        total_secs += 1;
        millis = 0;
    }
    let days = total_secs.div_euclid(86_400);
    let secs_of_day = total_secs.rem_euclid(86_400);
    let hour = secs_of_day / 3_600;
    let minute = (secs_of_day % 3_600) / 60;
    let second = secs_of_day % 60;

    let z = days + 719_468;
    let era = if z >= 0 { z } else { z - 146_096 } / 146_097;
    let doe = z - era * 146_097;
    let yoe = (doe - doe / 1_460 + doe / 36_524 - doe / 146_096) / 365;
    let y = yoe + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    let year = if m <= 2 { y + 1 } else { y };

    format!("{year:04}-{m:02}-{d:02}T{hour:02}:{minute:02}:{second:02}.{millis:03}Z")
}

fn non_empty_str(value: Option<&Value>) -> Option<String> {
    match value {
        Some(Value::String(s)) if !s.is_empty() => Some(s.clone()),
        _ => None,
    }
}

fn value_to_js_string(value: Option<&Value>) -> String {
    match value {
        None | Some(Value::Null) => String::new(),
        Some(Value::String(s)) => s.clone(),
        Some(Value::Bool(b)) => b.to_string(),
        Some(Value::Number(n)) => n.to_string(),
        Some(other) => other.to_string(),
    }
}

fn utf16_prefix(s: &str, max_units: usize) -> String {
    let mut units = 0usize;
    let mut end = 0usize;
    for (idx, ch) in s.char_indices() {
        let len = ch.len_utf16();
        if units + len > max_units {
            break;
        }
        units += len;
        end = idx + ch.len_utf8();
    }
    s[..end].to_string()
}

const MAX_LINE_BYTES: usize = 16 * 1024 * 1024;

fn for_each_event(file_path: &Path, mut on_event: impl FnMut(Value)) -> Result<(), String> {
    let file = File::open(file_path)
        .map_err(|e| format!("Failed to open trace {}: {e}", file_path.display()))?;
    let mut reader = BufReader::with_capacity(64 * 1024, file);
    let mut buf: Vec<u8> = Vec::new();
    loop {
        buf.clear();
        let mut oversized = false;
        let mut total = 0usize;
        loop {
            let chunk = reader
                .fill_buf()
                .map_err(|e| format!("Failed reading trace {}: {e}", file_path.display()))?;
            if chunk.is_empty() {
                break;
            }
            if let Some(pos) = chunk.iter().position(|&b| b == b'\n') {
                let take = pos + 1;
                if !oversized && total + take <= MAX_LINE_BYTES {
                    buf.extend_from_slice(&chunk[..take]);
                } else {
                    oversized = true;
                }
                total += take;
                reader.consume(take);
                break;
            }
            let len = chunk.len();
            if !oversized && total + len <= MAX_LINE_BYTES {
                buf.extend_from_slice(chunk);
            } else {
                oversized = true;
            }
            total += len;
            reader.consume(len);
        }
        if total == 0 {
            break;
        }
        if oversized {
            continue;
        }
        let decoded = String::from_utf8_lossy(&buf);
        let trimmed = decoded.trim();
        if trimmed.is_empty() {
            continue;
        }
        if let Ok(ev) = serde_json::from_str::<Value>(trimmed) {
            on_event(ev);
        }
    }
    Ok(())
}

fn scan_trace_item(file_path: &Path) -> Option<TraceListItem> {
    let meta = fs::metadata(file_path).ok()?;
    let mtime = format_iso8601_millis(meta.modified().unwrap_or(UNIX_EPOCH));
    let size_bytes = meta.len();

    let mut session_id: Option<String> = None;
    let mut mode: Option<String> = None;
    let mut model: Option<String> = None;
    let mut profile: Option<String> = None;
    let mut prompt_preview: Option<String> = None;
    let mut seen_session = false;

    let mut last_end_stop: Option<String> = None;
    let mut last_end_duration: Option<Value> = None;
    let mut last_end_usage: Option<Value> = None;
    let mut seen_end = false;
    let mut seen_error = false;
    let mut tool_count = 0usize;
    let mut thinking_chars = 0usize;

    for_each_event(file_path, |ev| {
        let ev_type = ev.get("type").and_then(Value::as_str).unwrap_or("");
        match ev_type {
            "session" if !seen_session => {
                seen_session = true;
                session_id = non_empty_str(ev.get("sessionId"));
                mode = non_empty_str(ev.get("mode"));
                model = non_empty_str(ev.get("model"));
                profile = non_empty_str(ev.get("profile"));
                if let Some(prompt) = non_empty_str(ev.get("prompt")) {
                    prompt_preview = Some(utf16_prefix(&prompt, 80));
                }
            }
            "turn_end" => {
                seen_end = true;
                last_end_stop = non_empty_str(ev.get("stopReason"));
                last_end_duration = ev.get("durationMs").filter(|v| !v.is_null()).cloned();
                last_end_usage = ev.get("usage").filter(|v| !v.is_null()).cloned();
            }
            "error" => {
                seen_error = true;
            }
            "tool_start" => {
                tool_count += 1;
            }
            "thinking" => {
                let chunk = ev
                    .get("delta")
                    .filter(|v| !v.is_null() && v.as_str() != Some(""))
                    .or_else(|| ev.get("text"))
                    .map(|v| value_to_js_string(Some(v)))
                    .unwrap_or_default();
                thinking_chars += chunk.encode_utf16().count();
            }
            _ => {}
        }
    })
    .ok()?;

    let fallback_id = file_path
        .file_stem()
        .map(|s| s.to_string_lossy().into_owned())
        .unwrap_or_default();
    let status = if seen_end {
        last_end_stop.unwrap_or_else(|| "completed".to_string())
    } else if seen_error {
        "error".to_string()
    } else {
        "incomplete".to_string()
    };

    Some(TraceListItem {
        session_id: session_id.unwrap_or(fallback_id),
        file: file_path.to_string_lossy().into_owned(),
        mtime,
        size_bytes,
        mode,
        model,
        profile,
        status,
        duration_ms: last_end_duration,
        usage: last_end_usage,
        tool_count,
        thinking_chars,
        prompt_preview,
    })
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TraceSearchItem {
    pub session_id: String,
    pub file: String,
    pub mtime: String,
    pub size_bytes: u64,
    pub mode: Option<String>,
    pub model: Option<String>,
    pub profile: Option<String>,
    pub status: String,
    pub duration_ms: Option<Value>,
    pub usage: Option<Value>,
    pub tool_count: usize,
    pub denied_count: usize,
    pub thinking_chars: usize,
    pub prompt_preview: Option<String>,
    pub tools: Vec<String>,
}

#[derive(Default)]
pub struct TraceSearchFilters {
    pub denied: bool,
    pub tool: Option<String>,
    pub model: Option<String>,
    pub status: Option<String>,
    pub query: Option<String>,
    pub since_ms: Option<f64>,
    pub limit: Option<usize>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TraceStatsGroup {
    pub key: String,
    pub runs: usize,
    pub succeeded: usize,
    pub failed: usize,
    pub input_tokens: u64,
    pub output_tokens: u64,
    pub cache_read_tokens: u64,
    pub cache_hit_rate: f64,
    pub avg_duration_ms: Option<i64>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TraceStats {
    pub total_runs: usize,
    pub succeeded: usize,
    pub failed: usize,
    pub incomplete: usize,
    pub total_input_tokens: u64,
    pub total_output_tokens: u64,
    pub total_cache_read_tokens: u64,
    pub cache_hit_rate: f64,
    pub avg_duration_ms: Option<i64>,
    pub total_tool_calls: usize,
    pub total_denied: usize,
    pub groups: Vec<TraceStatsGroup>,
}

struct ScannedTrace {
    item: TraceSearchItem,
    prompt: String,
    reasoning: String,
    response: String,
}

fn collect_trace_files(traces_dir: &Path) -> Vec<PathBuf> {
    if !traces_dir.exists() {
        return Vec::new();
    }
    let Ok(entries) = fs::read_dir(traces_dir) else {
        return Vec::new();
    };
    entries
        .filter_map(Result::ok)
        .filter(|e| e.file_type().map(|t| t.is_file()).unwrap_or(false))
        .map(|e| e.path())
        .filter(|p| p.extension().and_then(|s| s.to_str()) == Some("jsonl"))
        .collect()
}

fn scan_files_parallel<T: Send>(
    files: &[PathBuf],
    worker: &(impl Fn(&Path) -> Option<T> + Sync),
) -> Vec<T> {
    if files.is_empty() {
        return Vec::new();
    }
    let worker_count = thread::available_parallelism()
        .map(|n| n.get())
        .unwrap_or(1)
        .min(files.len())
        .min(8);
    if worker_count <= 1 || files.len() < 4 {
        return files.iter().filter_map(|p| worker(p)).collect();
    }
    let chunk_size = files.len().div_ceil(worker_count);
    thread::scope(|scope| {
        let handles: Vec<_> = files
            .chunks(chunk_size)
            .map(|chunk| {
                scope.spawn(move || chunk.iter().filter_map(|p| worker(p)).collect::<Vec<_>>())
            })
            .collect();
        let mut merged = Vec::with_capacity(files.len());
        for handle in handles {
            if let Ok(part) = handle.join() {
                merged.extend(part);
            }
        }
        merged
    })
}

fn scan_trace_record(
    file_path: &Path,
    since_ms: Option<f64>,
    capture_text: bool,
) -> Option<ScannedTrace> {
    let meta = fs::metadata(file_path).ok()?;
    let modified = meta.modified().unwrap_or(UNIX_EPOCH);
    let dur = modified.duration_since(UNIX_EPOCH).unwrap_or_default();
    let mtime_ms = dur
        .as_secs()
        .saturating_mul(1000)
        .saturating_add(u64::from(dur.subsec_millis()));
    if let Some(since) = since_ms {
        if (mtime_ms as f64) < since {
            return None;
        }
    }
    let mtime = format_iso8601_millis(modified);
    let size_bytes = meta.len();

    let mut session_id: Option<String> = None;
    let mut mode: Option<String> = None;
    let mut model: Option<String> = None;
    let mut profile: Option<String> = None;
    let mut prompt: Option<String> = None;
    let mut prompt_preview: Option<String> = None;
    let mut seen_session = false;

    let mut last_end_stop: Option<String> = None;
    let mut last_end_duration: Option<Value> = None;
    let mut last_end_usage: Option<Value> = None;
    let mut last_end_reasoning: Option<String> = None;
    let mut last_end_response: Option<String> = None;
    let mut seen_end = false;
    let mut seen_error = false;
    let mut tool_count = 0usize;
    let mut denied_count = 0usize;
    let mut thinking_chars = 0usize;
    let mut tools: Vec<String> = Vec::new();
    let mut seen_tools: HashSet<String> = HashSet::new();
    let mut reasoning = String::new();
    let mut response = String::new();

    for_each_event(file_path, |ev| {
        let ev_type = ev.get("type").and_then(Value::as_str).unwrap_or("");
        match ev_type {
            "session" if !seen_session => {
                seen_session = true;
                session_id = non_empty_str(ev.get("sessionId"));
                mode = non_empty_str(ev.get("mode"));
                model = non_empty_str(ev.get("model"));
                profile = non_empty_str(ev.get("profile"));
                if let Some(p) = non_empty_str(ev.get("prompt")) {
                    prompt_preview = Some(utf16_prefix(&p, 80));
                    prompt = Some(p);
                }
            }
            "turn_end" => {
                seen_end = true;
                last_end_stop = non_empty_str(ev.get("stopReason"));
                last_end_duration = ev.get("durationMs").filter(|v| !v.is_null()).cloned();
                last_end_usage = ev.get("usage").filter(|v| !v.is_null()).cloned();
                if capture_text {
                    last_end_reasoning = non_empty_str(ev.get("reasoning"));
                    last_end_response = non_empty_str(ev.get("response"));
                }
            }
            "error" => {
                seen_error = true;
            }
            "permission" => {
                if ev.get("decision").and_then(Value::as_str) == Some("deny") {
                    denied_count += 1;
                }
            }
            "tool_start" => {
                tool_count += 1;
                let name = non_empty_str(ev.get("name")).unwrap_or_else(|| "unknown".to_string());
                if seen_tools.insert(name.clone()) {
                    tools.push(name);
                }
            }
            "thinking" => {
                let chunk = ev
                    .get("delta")
                    .filter(|v| !v.is_null() && v.as_str() != Some(""))
                    .or_else(|| ev.get("text"))
                    .map(|v| value_to_js_string(Some(v)))
                    .unwrap_or_default();
                thinking_chars += chunk.encode_utf16().count();
                if capture_text {
                    if let Some(d) = ev.get("delta").filter(|v| !v.is_null()) {
                        reasoning.push_str(&value_to_js_string(Some(d)));
                    } else if let Some(t) = ev.get("text").filter(|v| !v.is_null()) {
                        reasoning.push_str(&value_to_js_string(Some(t)));
                    }
                }
            }
            "text_delta" if capture_text => {
                if let Some(d) = ev.get("delta").filter(|v| !v.is_null()) {
                    response.push_str(&value_to_js_string(Some(d)));
                }
            }
            _ => {}
        }
    })
    .ok()?;

    if capture_text {
        if reasoning.is_empty() {
            if let Some(r) = last_end_reasoning {
                reasoning = r;
            }
        }
        if response.is_empty() {
            if let Some(r) = last_end_response {
                response = r;
            }
        }
    }

    let fallback_id = file_path
        .file_stem()
        .map(|s| s.to_string_lossy().into_owned())
        .unwrap_or_default();
    let status = if seen_end {
        last_end_stop.unwrap_or_else(|| "completed".to_string())
    } else if seen_error {
        "error".to_string()
    } else {
        "incomplete".to_string()
    };

    Some(ScannedTrace {
        item: TraceSearchItem {
            session_id: session_id.unwrap_or(fallback_id),
            file: file_path.to_string_lossy().into_owned(),
            mtime,
            size_bytes,
            mode,
            model,
            profile,
            status,
            duration_ms: last_end_duration,
            usage: last_end_usage,
            tool_count,
            denied_count,
            thinking_chars,
            prompt_preview,
            tools,
        },
        prompt: prompt.unwrap_or_default(),
        reasoning,
        response,
    })
}

pub fn search_traces(traces_dir: &Path, filters: &TraceSearchFilters) -> Vec<TraceSearchItem> {
    let files = collect_trace_files(traces_dir);
    if files.is_empty() {
        return Vec::new();
    }
    let tool_lower = filters
        .tool
        .as_deref()
        .filter(|s| !s.is_empty())
        .map(str::to_lowercase);
    let model_lower = filters
        .model
        .as_deref()
        .filter(|s| !s.is_empty())
        .map(str::to_lowercase);
    let status_lower = filters
        .status
        .as_deref()
        .filter(|s| !s.is_empty())
        .map(str::to_lowercase);
    let query_lower = filters
        .query
        .as_deref()
        .filter(|s| !s.is_empty())
        .map(str::to_lowercase);
    let capture_text = query_lower.is_some();

    let mut items = scan_files_parallel(&files, &|file_path| {
        let scanned = scan_trace_record(file_path, filters.since_ms, capture_text)?;
        let item = scanned.item;
        if filters.denied && item.denied_count == 0 {
            return None;
        }
        if let Some(ref tool) = tool_lower {
            if !item.tools.iter().any(|t| t.to_lowercase() == *tool) {
                return None;
            }
        }
        if let Some(ref model_substr) = model_lower {
            let matches_model = item
                .model
                .as_deref()
                .map(|m| m.to_lowercase().contains(model_substr))
                .unwrap_or(false);
            if !matches_model {
                return None;
            }
        }
        if let Some(ref status_exact) = status_lower {
            if item.status.to_lowercase() != *status_exact {
                return None;
            }
        }
        if let Some(ref q) = query_lower {
            let matched = scanned.prompt.to_lowercase().contains(q)
                || scanned.response.to_lowercase().contains(q)
                || scanned.reasoning.to_lowercase().contains(q)
                || item.session_id.to_lowercase().contains(q);
            if !matched {
                return None;
            }
        }
        Some(item)
    });

    items.sort_by(|a, b| {
        b.mtime
            .cmp(&a.mtime)
            .then_with(|| a.session_id.cmp(&b.session_id))
    });
    if let Some(limit) = filters.limit {
        if limit > 0 {
            items.truncate(limit);
        }
    }
    items
}

fn classify_status(status: &str) -> u8 {
    let lower = status.to_lowercase();
    if matches!(
        lower.as_str(),
        "success" | "completed" | "end_turn" | "stop" | "ok"
    ) {
        1
    } else if lower == "error"
        || lower == "denied"
        || lower.starts_with("max_")
        || lower.contains("fail")
        || lower.contains("cancel")
    {
        2
    } else {
        0
    }
}

fn extract_token_count(usage: Option<&Value>, keys: &[&str]) -> u64 {
    let Some(obj) = usage.and_then(Value::as_object) else {
        return 0;
    };
    for key in keys {
        if let Some(val) = obj.get(*key) {
            if let Some(n) = val.as_u64() {
                return n;
            }
            if let Some(f) = val.as_f64() {
                if f.is_finite() && f >= 0.0 {
                    return f as u64;
                }
            }
        }
    }
    0
}

fn calc_cache_hit_rate(cache_read: u64, input: u64) -> f64 {
    if input == 0 {
        return 0.0;
    }
    (((cache_read as f64 / input as f64) * 10000.0) + 0.5).floor() / 10000.0
}

fn calc_avg_duration(sum: f64, count: usize) -> Option<i64> {
    if count == 0 {
        return None;
    }
    Some((sum / count as f64 + 0.5).floor() as i64)
}

#[derive(Default)]
struct GroupAccumulator {
    runs: usize,
    succeeded: usize,
    failed: usize,
    input_tokens: u64,
    output_tokens: u64,
    cache_read_tokens: u64,
    duration_sum: f64,
    duration_count: usize,
}

pub fn compute_trace_stats(
    traces_dir: &Path,
    since_ms: Option<f64>,
    group_by: &str,
) -> Result<TraceStats, String> {
    if !matches!(group_by, "model" | "profile" | "mode") {
        return Err(format!(
            "Invalid --group-by value \"{group_by}\". Use: model | profile | mode"
        ));
    }
    let files = collect_trace_files(traces_dir);
    let scanned = scan_files_parallel(&files, &|file_path| {
        scan_trace_record(file_path, since_ms, false).map(|s| s.item)
    });

    let mut total_runs = 0usize;
    let mut succeeded = 0usize;
    let mut failed = 0usize;
    let mut incomplete = 0usize;
    let mut total_input_tokens = 0u64;
    let mut total_output_tokens = 0u64;
    let mut total_cache_read_tokens = 0u64;
    let mut total_duration_sum = 0.0f64;
    let mut total_duration_count = 0usize;
    let mut total_tool_calls = 0usize;
    let mut total_denied = 0usize;
    let mut group_map: HashMap<String, GroupAccumulator> = HashMap::new();

    for item in scanned {
        total_runs += 1;
        let bucket = classify_status(&item.status);
        match bucket {
            1 => succeeded += 1,
            2 => failed += 1,
            _ => incomplete += 1,
        }
        let input = extract_token_count(item.usage.as_ref(), &["inputTokens", "input_tokens"]);
        let output = extract_token_count(item.usage.as_ref(), &["outputTokens", "output_tokens"]);
        let cache_read = extract_token_count(
            item.usage.as_ref(),
            &[
                "cacheReadTokens",
                "cache_read_tokens",
                "cachedInputTokens",
                "cached_input_tokens",
                "cache_read_input_tokens",
            ],
        );
        total_input_tokens += input;
        total_output_tokens += output;
        total_cache_read_tokens += cache_read;
        total_tool_calls += item.tool_count;
        total_denied += item.denied_count;

        let dur = item
            .duration_ms
            .as_ref()
            .and_then(Value::as_f64)
            .filter(|n| n.is_finite());
        if let Some(d) = dur {
            total_duration_sum += d;
            total_duration_count += 1;
        }

        let key = match group_by {
            "model" => item.model.as_deref(),
            "profile" => item.profile.as_deref(),
            "mode" => item.mode.as_deref(),
            _ => None,
        }
        .filter(|s| !s.is_empty())
        .unwrap_or("unset")
        .to_string();

        let entry = group_map.entry(key).or_default();
        entry.runs += 1;
        if bucket == 1 {
            entry.succeeded += 1;
        } else if bucket == 2 {
            entry.failed += 1;
        }
        entry.input_tokens += input;
        entry.output_tokens += output;
        entry.cache_read_tokens += cache_read;
        if let Some(d) = dur {
            entry.duration_sum += d;
            entry.duration_count += 1;
        }
    }

    let mut groups: Vec<TraceStatsGroup> = group_map
        .into_iter()
        .map(|(key, g)| TraceStatsGroup {
            key,
            runs: g.runs,
            succeeded: g.succeeded,
            failed: g.failed,
            input_tokens: g.input_tokens,
            output_tokens: g.output_tokens,
            cache_read_tokens: g.cache_read_tokens,
            cache_hit_rate: calc_cache_hit_rate(g.cache_read_tokens, g.input_tokens),
            avg_duration_ms: calc_avg_duration(g.duration_sum, g.duration_count),
        })
        .collect();
    groups.sort_by(|a, b| b.runs.cmp(&a.runs).then_with(|| a.key.cmp(&b.key)));

    Ok(TraceStats {
        total_runs,
        succeeded,
        failed,
        incomplete,
        total_input_tokens,
        total_output_tokens,
        total_cache_read_tokens,
        cache_hit_rate: calc_cache_hit_rate(total_cache_read_tokens, total_input_tokens),
        avg_duration_ms: calc_avg_duration(total_duration_sum, total_duration_count),
        total_tool_calls,
        total_denied,
        groups,
    })
}

pub fn list_traces(traces_dir: &Path) -> Vec<TraceListItem> {
    let files = collect_trace_files(traces_dir);
    let mut items = scan_files_parallel(&files, &scan_trace_item);
    items.sort_by(|a, b| b.mtime.cmp(&a.mtime));
    items
}

struct ToolTracker {
    list: Vec<ToolCallRecord>,
    by_id: HashMap<String, usize>,
}

impl ToolTracker {
    fn new() -> Self {
        Self {
            list: Vec::new(),
            by_id: HashMap::new(),
        }
    }

    fn handle(&mut self, ev: &Value) {
        let ev_type = ev.get("type").and_then(Value::as_str).unwrap_or("");
        if ev_type == "tool_start" {
            let call_id = non_empty_str(ev.get("callId"))
                .unwrap_or_else(|| format!("tool_{}", self.list.len() + 1));
            let name = non_empty_str(ev.get("name")).unwrap_or_else(|| "unknown".to_string());
            let input = ev.get("input").cloned().unwrap_or(Value::Null);
            let started_at = ev.get("ts").filter(|v| !v.is_null()).cloned();
            let idx = self.list.len();
            self.list.push(ToolCallRecord {
                call_id: call_id.clone(),
                name,
                input,
                output: Value::Null,
                status: "running".to_string(),
                started_at,
                ended_at: None,
                duration_ms: None,
            });
            self.by_id.insert(call_id, idx);
            return;
        }
        if ev_type == "tool_end" {
            let raw_id = non_empty_str(ev.get("callId"));
            let name = non_empty_str(ev.get("name")).unwrap_or_else(|| "unknown".to_string());
            let target_idx = raw_id
                .as_deref()
                .and_then(|id| self.by_id.get(id).copied())
                .or_else(|| {
                    self.list
                        .iter()
                        .position(|t| t.name == name && t.status == "running")
                });
            let output = ev.get("output").cloned().unwrap_or(Value::Null);
            let status = non_empty_str(ev.get("status")).unwrap_or_else(|| "completed".to_string());
            let ended_at = ev.get("ts").filter(|v| !v.is_null()).cloned();
            let duration_ms = ev.get("durationMs").filter(|v| !v.is_null()).cloned();
            if let Some(idx) = target_idx {
                let rec = &mut self.list[idx];
                rec.output = output;
                rec.status = status;
                rec.ended_at = ended_at;
                rec.duration_ms = duration_ms;
            } else {
                let call_id = raw_id.unwrap_or_else(|| format!("tool_{}", self.list.len() + 1));
                self.list.push(ToolCallRecord {
                    call_id,
                    name,
                    input: Value::Null,
                    output,
                    status,
                    started_at: None,
                    ended_at,
                    duration_ms,
                });
            }
        }
    }
}

pub fn summarize_trace_file(file_path: &Path) -> Result<TraceSummary, String> {
    let mut session_ev: Option<Value> = None;
    let mut end_ev: Option<Value> = None;
    let mut errors: Vec<Value> = Vec::new();
    let mut permission_decisions: Vec<Value> = Vec::new();
    let mut reasoning = String::new();
    let mut response = String::new();
    let mut tracker = ToolTracker::new();

    for_each_event(file_path, |ev| {
        let ev_type = ev.get("type").and_then(Value::as_str).unwrap_or("");
        match ev_type {
            "session" if session_ev.is_none() => session_ev = Some(ev.clone()),
            "turn_end" => end_ev = Some(ev.clone()),
            "error" => errors.push(ev.clone()),
            "permission" => permission_decisions.push(ev.clone()),
            "thinking" => {
                if let Some(d) = ev.get("delta").filter(|v| !v.is_null()) {
                    reasoning.push_str(&value_to_js_string(Some(d)));
                } else if let Some(t) = ev.get("text").filter(|v| !v.is_null()) {
                    reasoning.push_str(&value_to_js_string(Some(t)));
                }
            }
            "text_delta" => {
                if let Some(d) = ev.get("delta").filter(|v| !v.is_null()) {
                    response.push_str(&value_to_js_string(Some(d)));
                }
            }
            _ => {}
        }
        tracker.handle(&ev);
    })?;

    if reasoning.is_empty() {
        if let Some(ref end) = end_ev {
            if let Some(r) = non_empty_str(end.get("reasoning")) {
                reasoning = r;
            }
        }
    }
    if response.is_empty() {
        if let Some(ref end) = end_ev {
            if let Some(r) = non_empty_str(end.get("response")) {
                response = r;
            }
        }
    }

    let session = session_ev.as_ref();
    let end = end_ev.as_ref();
    let stop_reason = end
        .and_then(|e| e.get("stopReason"))
        .filter(|v| !v.is_null())
        .map(|v| value_to_js_string(Some(v)))
        .unwrap_or_else(|| {
            if errors.is_empty() {
                "incomplete".to_string()
            } else {
                "error".to_string()
            }
        });

    Ok(TraceSummary {
        session_id: session.and_then(|s| non_empty_str(s.get("sessionId"))),
        mode: session.and_then(|s| non_empty_str(s.get("mode"))),
        model: session.and_then(|s| non_empty_str(s.get("model"))),
        profile: session.and_then(|s| non_empty_str(s.get("profile"))),
        cwd: session.and_then(|s| non_empty_str(s.get("cwd"))),
        isolated_db: session
            .and_then(|s| s.get("isolatedDb"))
            .filter(|v| !v.is_null())
            .cloned(),
        prompt: session.and_then(|s| non_empty_str(s.get("prompt"))),
        reasoning,
        response,
        tool_calls: tracker.list,
        permission_decisions,
        errors,
        usage: end
            .and_then(|e| e.get("usage"))
            .filter(|v| !v.is_null())
            .cloned(),
        duration_ms: end
            .and_then(|e| e.get("durationMs"))
            .filter(|v| !v.is_null())
            .cloned(),
        stop_reason,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Write;
    use std::time::{Duration, UNIX_EPOCH};

    #[test]
    fn formats_iso_timestamps_accurately() {
        assert_eq!(
            format_iso8601_millis(UNIX_EPOCH),
            "1970-01-01T00:00:00.000Z"
        );
        let ts = UNIX_EPOCH + Duration::from_millis(1_735_689_600_123);
        assert_eq!(format_iso8601_millis(ts), "2025-01-01T00:00:00.123Z");
    }

    #[test]
    fn lists_and_summarizes_streaming_jsonl() {
        let nonce = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap_or_default()
            .as_nanos();
        let dir =
            std::env::temp_dir().join(format!("zcl-core-trace-{}-{}", std::process::id(), nonce));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        let file = dir.join("sess_1.jsonl");
        let mut f = File::create(&file).unwrap();
        writeln!(
            f,
            r#"{{"type":"session","sessionId":"sess_1","mode":"plan","model":"demo/m1","prompt":"hello world","isolatedDb":true}}"#
        )
        .unwrap();
        writeln!(f, r#"{{"type":"thinking","delta":"plan "}}"#).unwrap();
        writeln!(f, r#"{{"type":"thinking","delta":"done"}}"#).unwrap();
        writeln!(
            f,
            r#"{{"type":"tool_start","callId":"c1","name":"Read","input":{{"path":"a"}}}}"#
        )
        .unwrap();
        writeln!(f, r#"{{"type":"tool_end","callId":"c1","name":"Read","output":"ok","status":"completed","durationMs":12}}"#).unwrap();
        writeln!(f, r#"{{"type":"text_delta","delta":"answer"}}"#).unwrap();
        writeln!(f, r#"{{"type":"turn_end","stopReason":"success","durationMs":55,"usage":{{"inputTokens":10}}}}"#).unwrap();
        writeln!(f, "{{corrupt").unwrap();
        drop(f);

        let items = list_traces(&dir);
        assert_eq!(items.len(), 1);
        assert_eq!(items[0].session_id, "sess_1");
        assert_eq!(items[0].tool_count, 1);
        assert_eq!(items[0].thinking_chars, 9);
        assert_eq!(items[0].status, "success");

        let summary = summarize_trace_file(&file).unwrap();
        assert_eq!(summary.reasoning, "plan done");
        assert_eq!(summary.response, "answer");
        assert_eq!(summary.tool_calls.len(), 1);
        assert_eq!(summary.tool_calls[0].status, "completed");
        assert_eq!(summary.stop_reason, "success");

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn searches_and_computes_stats_accurately() {
        let nonce = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap_or_default()
            .as_nanos();
        let dir = std::env::temp_dir().join(format!(
            "zcl-core-analytics-{}-{}",
            std::process::id(),
            nonce
        ));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();

        let write_trace = |name: &str, lines: &[&str]| {
            let mut f = File::create(dir.join(name)).unwrap();
            for line in lines {
                writeln!(f, "{line}").unwrap();
            }
        };

        write_trace(
            "a.jsonl",
            &[
                r#"{"type":"session","sessionId":"a","mode":"plan","model":"m-alpha","profile":"p1","prompt":"find needle here"}"#,
                r#"{"type":"permission","decision":"deny","tool":"Bash"}"#,
                r#"{"type":"permission","decision":"allow","tool":"Read"}"#,
                r#"{"type":"tool_start","callId":"1","name":"Read"}"#,
                r#"{"type":"tool_start","callId":"2","name":"Bash"}"#,
                r#"{"type":"tool_start","callId":"3","name":"Read"}"#,
                r#"{"type":"turn_end","stopReason":"success","durationMs":100,"usage":{"inputTokens":200,"outputTokens":50,"cacheReadTokens":50}}"#,
            ],
        );
        write_trace(
            "b.jsonl",
            &[
                r#"{"type":"session","sessionId":"b","mode":"build","model":"m-beta","prompt":"second"}"#,
                r#"{"type":"thinking","delta":"hidden thought"}"#,
                r#"{"type":"text_delta","delta":"final --opt reply"}"#,
                r#"{"type":"turn_end","stopReason":"max_tokens","durationMs":201,"usage":{"input_tokens":100,"output_tokens":20,"cachedInputTokens":33}}"#,
            ],
        );

        let filters = TraceSearchFilters {
            denied: true,
            tool: Some("read".to_string()),
            model: Some("ALPHA".to_string()),
            status: Some("SUCCESS".to_string()),
            query: Some("NEEDLE".to_string()),
            since_ms: None,
            limit: Some(5),
        };
        let found = search_traces(&dir, &filters);
        assert_eq!(found.len(), 1);
        assert_eq!(found[0].session_id, "a");
        assert_eq!(found[0].denied_count, 1);
        assert_eq!(found[0].tools, vec!["Read", "Bash"]);

        let stats = compute_trace_stats(&dir, None, "profile").unwrap();
        assert_eq!(stats.total_runs, 2);
        assert_eq!(stats.succeeded, 1);
        assert_eq!(stats.failed, 1);
        assert_eq!(stats.incomplete, 0);
        assert_eq!(stats.total_input_tokens, 300);
        assert_eq!(stats.total_output_tokens, 70);
        assert_eq!(stats.total_cache_read_tokens, 83);
        assert_eq!(stats.cache_hit_rate, 0.2767);
        assert_eq!(stats.avg_duration_ms, Some(151));
        assert_eq!(stats.total_tool_calls, 3);
        assert_eq!(stats.total_denied, 1);
        assert_eq!(stats.groups.len(), 2);
        assert_eq!(stats.groups[0].key, "p1");
        assert_eq!(stats.groups[1].key, "unset");

        assert!(compute_trace_stats(&dir, None, "invalid").is_err());

        let _ = fs::remove_dir_all(&dir);
    }
}
