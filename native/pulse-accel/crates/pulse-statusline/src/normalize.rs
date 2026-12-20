use pulse_core::common::time::{parse_iso_flexible_ms, MAX_SAFE_INT_U64};
use serde::Serialize;
use serde_json::{Map, Value};

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CliCacheRate {
    pub percentage: Option<f64>,
    pub basis: Option<String>,
    pub reason: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CliQuotaWindow {
    pub id: String,
    pub remaining: Option<f64>,
    pub reset_in_seconds: Option<f64>,
    pub reset_time: Option<i64>,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CliContextMetrics {
    pub used_percentage: Option<f64>,
    pub capacity: Option<u64>,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CliNormalizedMetrics {
    pub model: Option<String>,
    pub state: Option<String>,
    pub width: usize,
    pub context: CliContextMetrics,
    pub cache_read_tokens: Option<u64>,
    pub cache_creation_tokens: Option<u64>,
    pub cache_rate: CliCacheRate,
    pub input_tokens: Option<u64>,
    pub output_tokens: Option<u64>,
    pub quotas: Vec<CliQuotaWindow>,
}

fn as_object(value: Option<&Value>) -> Option<&Map<String, Value>> {
    value.and_then(|v| v.as_object())
}

fn non_negative_number(value: Option<&Value>) -> Option<f64> {
    let v = value?.as_f64()?;
    if v.is_finite() && v >= 0.0 {
        Some(v)
    } else {
        None
    }
}

fn token_count(value: Option<&Value>) -> Option<u64> {
    let val = value?;
    if let Some(u) = val.as_u64() {
        (u <= MAX_SAFE_INT_U64).then_some(u)
    } else if let Some(f) = val.as_f64() {
        if f.is_finite() && f >= 0.0 && f.fract() == 0.0 && f <= MAX_SAFE_INT_U64 as f64 {
            Some(f as u64)
        } else {
            None
        }
    } else {
        None
    }
}

fn is_busy_state(state: &str) -> bool {
    matches!(state, "thinking" | "working" | "tool_use" | "initializing")
}

fn is_known_state(state: &str) -> bool {
    matches!(
        state,
        "idle" | "thinking" | "working" | "tool_use" | "initializing"
    )
}

fn eq_sep_ascii(b: u8, allow_dot: bool) -> bool {
    b == b'-' || b == b' ' || (allow_dot && b == b'.')
}

fn matches_sonnet_4_6(identity: &str) -> bool {
    let s = identity.trim().to_ascii_lowercase();
    let bytes = s.as_bytes();
    if !bytes.starts_with(b"claude") || bytes.len() < 17 {
        return false;
    }
    let mut i = 6;
    if !eq_sep_ascii(bytes[i], false) {
        return false;
    }
    i += 1;
    if !bytes[i..].starts_with(b"sonnet") {
        return false;
    }
    i += 6;
    if i >= bytes.len() || !eq_sep_ascii(bytes[i], false) {
        return false;
    }
    i += 1;
    if i + 2 >= bytes.len()
        || bytes[i] != b'4'
        || !eq_sep_ascii(bytes[i + 1], true)
        || bytes[i + 2] != b'6'
    {
        return false;
    }
    let rest = &bytes[i + 3..];
    rest.is_empty() || rest == b" (thinking)"
}

fn matches_gpt_oss_120b(identity: &str) -> bool {
    let s = identity.trim().to_ascii_lowercase();
    let bytes = s.as_bytes();
    if !bytes.starts_with(b"gpt-oss") || bytes.len() < 12 {
        return false;
    }
    let mut i = 7;
    if !eq_sep_ascii(bytes[i], false) {
        return false;
    }
    i += 1;
    if !bytes[i..].starts_with(b"120b") {
        return false;
    }
    let rest = &bytes[i + 4..];
    rest.is_empty() || rest == b"-medium" || rest == b" (medium)"
}

fn matches_gemini_3_8_flash_high(identity: &str) -> bool {
    let s = identity.trim().to_ascii_lowercase();
    s == "gemini-3.8-flash-high" || s == "gemini 3.8 flash (high)"
}

fn is_valid_tier_suffix(
    rest: &str,
    allow_thinking: bool,
    allow_xhigh: bool,
    allow_minimal_extra: bool,
) -> bool {
    matches!(
        rest,
        "" | "-high" | " (high)" | "-medium" | " (medium)" | "-low" | " (low)"
    ) || (allow_thinking && matches!(rest, "-thinking" | " (thinking)"))
        || (allow_xhigh && matches!(rest, "-xhigh" | " (xhigh)"))
        || (allow_minimal_extra
            && matches!(
                rest,
                "-minimal"
                    | " (minimal)"
                    | "-extra"
                    | " (extra)"
                    | "-extra-high"
                    | " (extra high)"
            ))
}

fn strip_sep(s: &str, allow_dot: bool) -> Option<&str> {
    let b = *s.as_bytes().first()?;
    if eq_sep_ascii(b, allow_dot) {
        Some(&s[1..])
    } else {
        None
    }
}

fn matches_verified_1_5_model(identity: &str) -> bool {
    let s = identity.trim().to_ascii_lowercase();
    if matches!(
        s.as_str(),
        "orchestrator (argon)"
            | "orchestrator (neon)"
            | "orchestrator (carbon)"
            | "orchestrator (hydrogen)"
            | "orchestrator (helium)"
            | "orchestrator-argon"
            | "orchestrator-neon"
            | "orchestrator-carbon"
            | "orchestrator-hydrogen"
            | "orchestrator-helium"
            | "gemini-pro-orchestrator"
            | "gemini-pro-orchestrator-g1-pro"
            | "gemini-pro-orchestrator-argon"
            | "gemini-pro-orchestrator-neon"
            | "gemini-pro-orchestrator-carbon"
            | "gemini-pro-orchestrator-hydrogen"
            | "gemini-pro-orchestrator-helium"
    ) {
        return true;
    }

    if let Some(after) = s.strip_prefix("claude").and_then(|r| strip_sep(r, false)) {
        let family = after
            .strip_prefix("sonnet")
            .or_else(|| after.strip_prefix("opus"));
        if let Some(after_ver) = family.and_then(|r| strip_sep(r, false)) {
            let bytes = after_ver.as_bytes();
            let ver_ok = bytes.len() >= 3
                && matches!(bytes[1], b'-' | b'.')
                && ((bytes[0] == b'4' && bytes[2] == b'6')
                    || (bytes[0] == b'5' && bytes[2] == b'5'));
            if ver_ok {
                let mut rest = &after_ver[3..];
                if rest.len() >= 9 {
                    let tail = &rest.as_bytes()[rest.len() - 9..];
                    if tail[0] == b'-' && tail[1..].iter().all(|c| c.is_ascii_digit()) {
                        rest = &rest[..rest.len() - 9];
                    }
                }
                return is_valid_tier_suffix(rest, true, false, false);
            }
        }
        return false;
    }

    if let Some(after) = s.strip_prefix("gpt-oss").and_then(|r| strip_sep(r, false)) {
        if let Some(rest) = after.strip_prefix("120b") {
            return is_valid_tier_suffix(rest, false, false, false);
        }
        return false;
    }

    if let Some(after) = s.strip_prefix("gemini").and_then(|r| strip_sep(r, false)) {
        let elem_tail = after
            .strip_prefix('4')
            .and_then(|r| strip_sep(r, false))
            .unwrap_or(after);
        let fam = elem_tail
            .strip_prefix("argon")
            .or_else(|| elem_tail.strip_prefix("hydrogen"))
            .or_else(|| elem_tail.strip_prefix("helium"))
            .or_else(|| elem_tail.strip_prefix("carbon"))
            .or_else(|| elem_tail.strip_prefix("neon"));
        if let Some(mut rest) = fam {
            for tag in ["-tiered", "-trial", "-s", "-c"] {
                if let Some(stripped) = rest.strip_prefix(tag) {
                    rest = stripped;
                    break;
                }
            }
            return is_valid_tier_suffix(rest, false, true, true);
        }
        if after.starts_with('4') {
            return false;
        }
        if let Some(after3) = after
            .strip_prefix('3')
            .and_then(|r| r.strip_prefix('-').or_else(|| r.strip_prefix('.')))
        {
            if let Some(after_minor) = after3
                .strip_prefix('7')
                .or_else(|| after3.strip_prefix('8'))
                .and_then(|r| strip_sep(r, false))
                .and_then(|r| r.strip_prefix("flash"))
            {
                let rest = after_minor
                    .strip_prefix("-tiered")
                    .or_else(|| after_minor.strip_prefix("-n"))
                    .unwrap_or(after_minor);
                return is_valid_tier_suffix(rest, false, false, false);
            }
            if let Some(rest) = after3
                .strip_prefix('5')
                .and_then(|r| strip_sep(r, false))
                .and_then(|r| r.strip_prefix("flash"))
                .and_then(|r| strip_sep(r, false))
                .and_then(|r| r.strip_prefix("lite"))
            {
                return is_valid_tier_suffix(rest, false, false, false);
            }
        }
    }

    false
}

fn compute_cache_rate(
    model: Option<&Map<String, Value>>,
    version: Option<&Value>,
    input: Option<u64>,
    read: Option<u64>,
    write: Option<u64>,
    state: Option<&str>,
    snapshot_source: Option<&str>,
) -> CliCacheRate {
    let unavailable = |reason: &str| CliCacheRate {
        percentage: None,
        basis: None,
        reason: Some(reason.to_string()),
    };

    let (Some(input), Some(read), Some(write)) = (input, read, write) else {
        return unavailable("missing-or-invalid-counts");
    };

    if read == 0 && state.is_some_and(is_busy_state) {
        return unavailable("awaiting-stable-usage");
    }

    let total = match input.checked_add(read).and_then(|s| s.checked_add(write)) {
        Some(t) if t <= MAX_SAFE_INT_U64 => t,
        _ => return unavailable("unsafe-total"),
    };

    if total == 0 {
        return unavailable("empty-input");
    }
    if read == 0 {
        return CliCacheRate {
            percentage: Some(0.0),
            basis: Some("zero-read".to_string()),
            reason: None,
        };
    }
    if snapshot_source == Some("sqlite-cache") {
        return CliCacheRate {
            percentage: Some((read as f64 / total as f64) * 100.0),
            basis: Some("sqlite-cache".to_string()),
            reason: None,
        };
    }
    if write != 0 {
        return unavailable("unverified-cache-write");
    }

    let ver = match version.and_then(|v| v.as_str()) {
        Some(v) if v == "1.3.2" || v == "1.3.3" || v == "1.5.20" => v,
        _ => return unavailable("unverified-cli-version"),
    };

    let identity = model
        .and_then(|m| m.get("id").and_then(|v| v.as_str()))
        .filter(|s| !s.trim().is_empty())
        .or_else(|| model.and_then(|m| m.get("display_name").and_then(|v| v.as_str())));

    let supported = match identity {
        Some(id) if ver == "1.5.20" => matches_verified_1_5_model(id),
        Some(id) => {
            matches_sonnet_4_6(id)
                || matches_gpt_oss_120b(id)
                || (ver == "1.3.3" && matches_gemini_3_8_flash_high(id))
        }
        None => false,
    };

    if !supported {
        return unavailable("unverified-model");
    }

    CliCacheRate {
        percentage: Some((read as f64 / total as f64) * 100.0),
        basis: Some(format!("separate-input-cli-{ver}")),
        reason: None,
    }
}

pub fn clean_text_str(raw: &str, limit: usize) -> String {
    let bytes = raw.as_bytes();
    let mut stripped = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == 0x1b && i + 1 < bytes.len() {
            if bytes[i + 1] == b']' {
                i += 2;
                while i < bytes.len() {
                    if bytes[i] == 0x07 {
                        i += 1;
                        break;
                    }
                    if bytes[i] == 0x1b && i + 1 < bytes.len() && bytes[i + 1] == b'\\' {
                        i += 2;
                        break;
                    }
                    i += 1;
                }
                continue;
            }
            if bytes[i + 1] == b'[' {
                i += 2;
                while i < bytes.len() && (0x30..=0x3f).contains(&bytes[i]) {
                    i += 1;
                }
                while i < bytes.len() && (0x20..=0x2f).contains(&bytes[i]) {
                    i += 1;
                }
                if i < bytes.len() && (0x40..=0x7e).contains(&bytes[i]) {
                    i += 1;
                }
                continue;
            }
        }
        stripped.push(bytes[i]);
        i += 1;
    }

    let text = String::from_utf8_lossy(&stripped);
    let mut out = String::with_capacity(text.len().min(limit));
    let mut prev_space = true;
    for ch in text.chars() {
        let code = ch as u32;
        if code <= 0x1f
            || (0x7f..=0x9f).contains(&code)
            || (0x202a..=0x202e).contains(&code)
            || (0x2066..=0x2069).contains(&code)
        {
            continue;
        }
        if ch.is_whitespace() {
            if !prev_space {
                out.push(' ');
                prev_space = true;
            }
        } else {
            out.push(ch);
            prev_space = false;
        }
    }
    if out.ends_with(' ') {
        out.pop();
    }
    let mut utf16_len = 0usize;
    let mut byte_end = 0usize;
    for (idx, ch) in out.char_indices() {
        let u16_len = ch.len_utf16();
        if utf16_len + u16_len > limit {
            break;
        }
        utf16_len += u16_len;
        byte_end = idx + ch.len_utf8();
    }
    out.truncate(byte_end);
    out
}

pub fn clean_text(value: Option<&Value>, limit: usize) -> String {
    match value.and_then(|v| v.as_str()) {
        Some(raw) => clean_text_str(raw, limit),
        None => String::new(),
    }
}

pub fn normalize(payload: &Value) -> Result<CliNormalizedMetrics, &'static str> {
    let raw = payload.as_object().ok_or("Invalid status payload")?;
    let context = as_object(raw.get("context_window"));
    let usage = as_object(context.and_then(|c| c.get("current_usage")));
    let model = as_object(raw.get("model"));

    let input = token_count(usage.and_then(|u| u.get("input_tokens")));
    let read = token_count(usage.and_then(|u| u.get("cache_read_input_tokens")));
    let write = token_count(usage.and_then(|u| u.get("cache_creation_input_tokens")));
    let used = non_negative_number(context.and_then(|c| c.get("used_percentage")));
    let remaining = non_negative_number(context.and_then(|c| c.get("remaining_percentage")));

    let mut quotas = Vec::new();
    if let Some(quota_map) = as_object(raw.get("quota")) {
        for (key, item) in quota_map.iter().take(16) {
            let id = clean_text_str(key, 64);
            if id.is_empty() {
                continue;
            }
            let value_obj = as_object(Some(item));
            let fraction =
                non_negative_number(value_obj.and_then(|v| v.get("remaining_fraction")));
            let remaining_pct = fraction.filter(|&f| f <= 1.0).map(|f| f * 100.0);
            let reset_in_seconds =
                non_negative_number(value_obj.and_then(|v| v.get("reset_in_seconds")));
            let reset_time = value_obj
                .and_then(|v| v.get("reset_time"))
                .and_then(|v| v.as_str())
                .and_then(parse_iso_flexible_ms);
            quotas.push(CliQuotaWindow {
                id,
                remaining: remaining_pct,
                reset_in_seconds,
                reset_time,
            });
        }
    }

    let raw_state = raw.get("agent_state").and_then(|v| v.as_str());
    let state = raw_state.filter(|s| is_known_state(s)).map(|s| s.to_string());

    let width = raw
        .get("terminal_width")
        .and_then(|v| token_count(Some(v)))
        .filter(|&w| w > 0)
        .map(|w| (w as usize).min(500))
        .unwrap_or(80);

    let model_name = model
        .and_then(|m| {
            let disp = m
                .get("display_name")
                .filter(|v| v.as_str().is_some_and(|s| !s.is_empty()));
            disp.or_else(|| m.get("id"))
        })
        .map(|v| clean_text(Some(v), 120))
        .filter(|s| !s.is_empty());

    let used_percentage = used.or_else(|| remaining.filter(|&r| r <= 100.0).map(|r| 100.0 - r));
    let capacity = token_count(context.and_then(|c| c.get("context_window_size"))).filter(|&v| v > 0);
    let output = token_count(usage.and_then(|u| u.get("output_tokens")));
    let snapshot_source = raw.get("snapshot_source").and_then(|v| v.as_str());
    let cache_rate = compute_cache_rate(
        model,
        raw.get("version"),
        input,
        read,
        write,
        raw_state,
        snapshot_source,
    );

    Ok(CliNormalizedMetrics {
        model: model_name,
        state,
        width,
        context: CliContextMetrics {
            used_percentage,
            capacity,
        },
        cache_read_tokens: read,
        cache_creation_tokens: write,
        cache_rate,
        input_tokens: input,
        output_tokens: output,
        quotas,
    })
}
