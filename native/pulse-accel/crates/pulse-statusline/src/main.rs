mod normalize;
mod render;
mod snapshot;
#[cfg(test)]
mod tests;

use std::env;
use std::io::{self, IsTerminal, Read, Write};

use pulse_core::common::time::now_epoch_ms;
use serde_json::Value;

use crate::normalize::normalize;
use crate::render::{render, RenderOptions};
use crate::snapshot::{read_saved_language, read_snapshot_payload};

const MAX_INPUT: usize = 256 * 1024;

const HELP_TEXT: &str = "\
Antigrative Dashboard for Antigravity CLI (Native Rust)
Reads the official statusLine JSON from stdin or reads local ledger/snapshot state.
  --preview              Render synthetic data; does not write statistics
  --language en|zh-CN    Override shared desktop language preference
  --width 1..500         Override terminal columns
  --details, --full      Include capacity and current request token counts
  --compact              Compact view (omit details line)
  --no-color             Disable ANSI (also honors NO_COLOR and TERM=dumb)
  --json                 Print only normalized, whitelisted metrics
  --instance pro|vertex|all  Select desktop instance for preferences/snapshot
  --stale-minutes N      Staleness threshold in minutes for snapshot mode
  --snapshot             Read local instance snapshot/SQLite cache instead of stdin
  --help                 Show this help
";

#[derive(Debug, Clone, Default)]
pub struct CliOptions {
    pub preview: bool,
    pub details: bool,
    pub compact: bool,
    pub json: bool,
    pub help: bool,
    pub no_color: bool,
    pub snapshot: bool,
    pub language: Option<String>,
    pub width: Option<usize>,
    pub instance: Option<String>,
    pub stale_minutes: Option<u64>,
}

pub fn parse_options(args: &[String]) -> Result<CliOptions, &'static str> {
    let mut opts = CliOptions::default();
    let mut i = 0;
    while i < args.len() {
        let arg = args[i].as_str();
        match arg {
            "--preview" => opts.preview = true,
            "--details" | "--full" => {
                opts.details = true;
                opts.compact = false;
            }
            "--compact" => {
                opts.compact = true;
                opts.details = false;
            }
            "--json" => opts.json = true,
            "--help" | "-h" => opts.help = true,
            "--no-color" => opts.no_color = true,
            "--snapshot" => opts.snapshot = true,
            "--language" => {
                i += 1;
                let value = args.get(i).ok_or("Invalid option")?;
                if value != "en" && value != "zh-CN" {
                    return Err("Invalid option");
                }
                opts.language = Some(value.clone());
            }
            "--width" => {
                i += 1;
                let value = args.get(i).ok_or("Invalid option")?;
                let parsed: usize = value.parse().map_err(|_| "Invalid option")?;
                if !(1..=500).contains(&parsed) {
                    return Err("Invalid option");
                }
                opts.width = Some(parsed);
            }
            "--instance" => {
                i += 1;
                let value = args.get(i).ok_or("Invalid option")?;
                if value != "pro" && value != "vertex" && value != "all" {
                    return Err("Invalid option");
                }
                opts.instance = Some(value.clone());
            }
            "--stale-minutes" => {
                i += 1;
                let value = args.get(i).ok_or("Invalid option")?;
                let parsed: u64 = value.parse().map_err(|_| "Invalid option")?;
                opts.stale_minutes = Some(parsed);
            }
            _ => return Err("Invalid option"),
        }
        i += 1;
    }
    Ok(opts)
}

fn preview_payload() -> Value {
    serde_json::json!({
        "version": "1.3.2",
        "model": { "id": "claude-sonnet-4-6", "display_name": "Claude Sonnet 4.6 (Thinking)" },
        "agent_state": "working",
        "terminal_width": 100,
        "context_window": {
            "used_percentage": 44.2,
            "context_window_size": 1048576,
            "current_usage": {
                "input_tokens": 190,
                "output_tokens": 346,
                "cache_read_input_tokens": 17244,
                "cache_creation_input_tokens": 0
            }
        },
        "quota": {
            "gemini-5h": { "remaining_fraction": 0.72, "reset_in_seconds": 8100 },
            "gemini-weekly": { "remaining_fraction": 0.9378, "reset_in_seconds": 560580 }
        }
    })
}

fn read_stdin_bytes_limited() -> Result<Vec<u8>, &'static str> {
    let mut buf = Vec::new();
    let mut chunk = [0u8; 8192];
    let stdin = io::stdin();
    let mut handle = stdin.lock();
    loop {
        let n = handle.read(&mut chunk).map_err(|_| "Read error")?;
        if n == 0 {
            break;
        }
        if buf.len() + n > MAX_INPUT {
            return Err("Oversized input");
        }
        buf.extend_from_slice(&chunk[..n]);
    }
    Ok(buf)
}

fn is_light_background() -> bool {
    let Ok(val) = env::var("COLORFGBG") else {
        return false;
    };
    let tail = val.rsplit(';').next().unwrap_or("");
    tail == "7" || tail == "15"
}

fn run() -> Result<String, &'static str> {
    let args: Vec<String> = env::args().skip(1).collect();
    let opts = parse_options(&args)?;
    if opts.help {
        return Ok(HELP_TEXT.to_string());
    }

    let now_ms = now_epoch_ms();
    let payload: Value = if opts.preview {
        preview_payload()
    } else if opts.snapshot {
        read_snapshot_payload(
            opts.instance.as_deref().unwrap_or("pro"),
            opts.stale_minutes,
            now_ms,
        )?
    } else if (opts.instance.is_some() || opts.stale_minutes.is_some()) && io::stdin().is_terminal()
    {
        read_snapshot_payload(
            opts.instance.as_deref().unwrap_or("pro"),
            opts.stale_minutes,
            now_ms,
        )?
    } else {
        let bytes = read_stdin_bytes_limited()?;
        if bytes.is_empty() && (opts.instance.is_some() || opts.stale_minutes.is_some()) {
            read_snapshot_payload(
                opts.instance.as_deref().unwrap_or("pro"),
                opts.stale_minutes,
                now_ms,
            )?
        } else {
            let text = std::str::from_utf8(&bytes).map_err(|_| "Invalid UTF-8")?;
            let clean = text.strip_prefix('\u{FEFF}').unwrap_or(text);
            serde_json::from_str(clean).map_err(|_| "Invalid JSON")?
        }
    };

    let metrics = normalize(&payload)?;
    let language = opts.language.unwrap_or_else(read_saved_language);
    let output = if opts.json {
        serde_json::to_string(&metrics).map_err(|_| "Serialize error")?
    } else {
        let color = !opts.no_color
            && env::var_os("NO_COLOR").is_none()
            && env::var("TERM").as_deref() != Ok("dumb");
        render(
            &metrics,
            &RenderOptions {
                language,
                width: opts.width.unwrap_or(metrics.width),
                color,
                details: opts.details && !opts.compact,
                light_background: is_light_background(),
                now_ms,
            },
        )
    };
    Ok(format!("{output}\n"))
}

fn main() {
    match run() {
        Ok(out) => {
            let _ = io::stdout().write_all(out.as_bytes());
        }
        Err(_) => {
            let _ = io::stdout().write_all(b"Antigrative Dashboard: --\n");
            std::process::exit(1);
        }
    }
}
