mod redact;
mod supervise;
mod trace;

use std::io::{self, Read, Write};
use std::path::Path;
use std::process::ExitCode;

use serde::Serialize;

const APP_NAME: &str = "zcl-core";
const APP_VERSION: &str = env!("CARGO_PKG_VERSION");
const MAX_STDIN_BYTES: u64 = 64 * 1024 * 1024;

#[derive(Serialize)]
struct VersionInfo<'a> {
    name: &'a str,
    version: &'a str,
    platform: &'a str,
    features: &'a [&'a str],
}

fn print_json<T: Serialize>(value: &T) -> Result<(), String> {
    let mut stdout = io::stdout().lock();
    serde_json::to_writer(&mut stdout, value)
        .map_err(|e| format!("Failed to serialize JSON: {e}"))?;
    stdout
        .write_all(b"\n")
        .map_err(|e| format!("Failed to write stdout: {e}"))?;
    stdout
        .flush()
        .map_err(|e| format!("Failed to flush stdout: {e}"))
}

fn parse_flag_value(args: &[String], flag: &str) -> Result<String, String> {
    let mut i = 0;
    while i < args.len() {
        if args[i] == flag {
            let val = args
                .get(i + 1)
                .ok_or_else(|| format!("Option {flag} requires a value"))?;
            return Ok(val.clone());
        }
        if let Some(rest) = args[i].strip_prefix(flag).and_then(|s| s.strip_prefix('=')) {
            return Ok(rest.to_string());
        }
        i += 1;
    }
    Err(format!("Missing required option {flag}"))
}

fn take_flag_value(
    args: &[String],
    index: &mut usize,
    flag: &str,
) -> Result<Option<String>, String> {
    let arg = &args[*index];
    if arg == flag {
        let val = args
            .get(*index + 1)
            .ok_or_else(|| format!("Option {flag} requires a value"))?;
        *index += 2;
        return Ok(Some(val.clone()));
    }
    if let Some(rest) = arg.strip_prefix(flag).and_then(|s| s.strip_prefix('=')) {
        *index += 1;
        return Ok(Some(rest.to_string()));
    }
    Ok(None)
}

fn run_trace(args: &[String]) -> Result<ExitCode, String> {
    let sub = args.first().map(String::as_str).unwrap_or("");
    match sub {
        "list" => {
            let dir = parse_flag_value(&args[1..], "--dir")?;
            let items = trace::list_traces(Path::new(&dir));
            print_json(&items)?;
            Ok(ExitCode::SUCCESS)
        }
        "summarize" => {
            let file = parse_flag_value(&args[1..], "--file")?;
            let summary = trace::summarize_trace_file(Path::new(&file))?;
            print_json(&summary)?;
            Ok(ExitCode::SUCCESS)
        }
        "search" => {
            let mut dir: Option<String> = None;
            let mut filters = trace::TraceSearchFilters::default();
            let mut i = 1;
            while i < args.len() {
                if args[i] == "--denied" {
                    filters.denied = true;
                    i += 1;
                } else if let Some(val) = take_flag_value(args, &mut i, "--dir")? {
                    dir = Some(val);
                } else if let Some(val) = take_flag_value(args, &mut i, "--tool")? {
                    filters.tool = Some(val);
                } else if let Some(val) = take_flag_value(args, &mut i, "--model")? {
                    filters.model = Some(val);
                } else if let Some(val) = take_flag_value(args, &mut i, "--status")? {
                    filters.status = Some(val);
                } else if let Some(val) = take_flag_value(args, &mut i, "--query")? {
                    filters.query = Some(val);
                } else if let Some(val) = take_flag_value(args, &mut i, "--since-ms")? {
                    let parsed = val
                        .parse::<f64>()
                        .ok()
                        .filter(|n| n.is_finite())
                        .ok_or_else(|| format!("Invalid numeric value for --since-ms: {val}"))?;
                    filters.since_ms = Some(parsed);
                } else if let Some(val) = take_flag_value(args, &mut i, "--limit")? {
                    let parsed = val
                        .parse::<usize>()
                        .map_err(|_| format!("Invalid integer value for --limit: {val}"))?;
                    filters.limit = Some(parsed);
                } else {
                    return Err(format!("Unknown trace search option: {}", args[i]));
                }
            }
            let dir = dir.ok_or_else(|| "Missing required option --dir".to_string())?;
            let items = trace::search_traces(Path::new(&dir), &filters);
            print_json(&items)?;
            Ok(ExitCode::SUCCESS)
        }
        "stats" => {
            let mut dir: Option<String> = None;
            let mut since_ms: Option<f64> = None;
            let mut group_by = "model".to_string();
            let mut i = 1;
            while i < args.len() {
                if let Some(val) = take_flag_value(args, &mut i, "--dir")? {
                    dir = Some(val);
                } else if let Some(val) = take_flag_value(args, &mut i, "--since-ms")? {
                    let parsed = val
                        .parse::<f64>()
                        .ok()
                        .filter(|n| n.is_finite())
                        .ok_or_else(|| format!("Invalid numeric value for --since-ms: {val}"))?;
                    since_ms = Some(parsed);
                } else if let Some(val) = take_flag_value(args, &mut i, "--group-by")? {
                    group_by = val;
                } else {
                    return Err(format!("Unknown trace stats option: {}", args[i]));
                }
            }
            let dir = dir.ok_or_else(|| "Missing required option --dir".to_string())?;
            let stats = trace::compute_trace_stats(Path::new(&dir), since_ms, &group_by)?;
            print_json(&stats)?;
            Ok(ExitCode::SUCCESS)
        }
        "redact" => {
            let mut buf = Vec::new();
            let mut limited = io::stdin().take(MAX_STDIN_BYTES + 1);
            limited
                .read_to_end(&mut buf)
                .map_err(|e| format!("Failed to read stdin: {e}"))?;
            if u64::try_from(buf.len()).unwrap_or(u64::MAX) > MAX_STDIN_BYTES {
                return Err(format!(
                    "Stdin exceeds maximum allowed size ({MAX_STDIN_BYTES} bytes)"
                ));
            }
            let value: serde_json::Value =
                serde_json::from_slice(&buf).map_err(|e| format!("Invalid JSON input: {e}"))?;
            let redacted = redact::redact_value(value);
            print_json(&redacted)?;
            Ok(ExitCode::SUCCESS)
        }
        _ => Err(
            "Usage: zcl-core trace <list --dir <path> | summarize --file <path> | search --dir <path> [...] | stats --dir <path> [...] | redact>"
                .to_string(),
        ),
    }
}

fn run_supervise(args: &[String]) -> Result<ExitCode, String> {
    let mut cwd: Option<String> = None;
    let mut cmd_start: Option<usize> = None;
    let mut i = 0;
    while i < args.len() {
        if args[i] == "--" {
            cmd_start = Some(i + 1);
            break;
        }
        if args[i] == "--cwd" {
            let val = args
                .get(i + 1)
                .ok_or_else(|| "Option --cwd requires a value".to_string())?;
            cwd = Some(val.clone());
            i += 2;
            continue;
        }
        if let Some(rest) = args[i].strip_prefix("--cwd=") {
            cwd = Some(rest.to_string());
            i += 1;
            continue;
        }
        return Err(format!("Unknown supervise option: {}", args[i]));
    }
    let start = cmd_start
        .ok_or_else(|| "Usage: zcl-core supervise [--cwd <dir>] -- <cmd> [args...]".to_string())?;
    let cmd_args = &args[start..];
    if cmd_args.is_empty() {
        return Err("Missing command after --".to_string());
    }
    let code = supervise::run_supervised(cwd.as_deref(), &cmd_args[0], &cmd_args[1..])?;
    let byte = if code == 0 {
        0
    } else if (1..=255).contains(&code) {
        code as u8
    } else {
        1
    };
    Ok(ExitCode::from(byte))
}

fn dispatch() -> Result<ExitCode, String> {
    let args: Vec<String> = std::env::args().skip(1).collect();
    let cmd = args.first().map(String::as_str).unwrap_or("version");
    match cmd {
        "version" | "--version" | "-v" => {
            let info = VersionInfo {
                name: APP_NAME,
                version: APP_VERSION,
                platform: std::env::consts::OS,
                features: &["supervise", "trace"],
            };
            print_json(&info)?;
            Ok(ExitCode::SUCCESS)
        }
        "supervise" => run_supervise(&args[1..]),
        "trace" => run_trace(&args[1..]),
        _ => Err(format!(
            "Unknown command \"{cmd}\". Use: version | supervise | trace"
        )),
    }
}

fn main() -> ExitCode {
    match dispatch() {
        Ok(code) => code,
        Err(err) => {
            let _ = writeln!(io::stderr(), "[zcl-core] {err}");
            ExitCode::from(1)
        }
    }
}
