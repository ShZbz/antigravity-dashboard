use std::collections::BTreeMap;
use std::fmt::Write as _;

use crate::normalize::{CliNormalizedMetrics, CliQuotaWindow};

#[derive(Debug, Clone)]
pub struct RenderOptions {
    pub language: String,
    pub width: usize,
    pub color: bool,
    pub details: bool,
    pub light_background: bool,
    pub now_ms: i64,
}

#[derive(Debug, Clone)]
struct TextSegment {
    text: String,
    code: &'static str,
    bold: bool,
    dim: bool,
}

#[derive(Debug, Clone)]
struct QuotaGroupWindow {
    quota: CliQuotaWindow,
    window: Option<String>,
}

#[derive(Debug, Clone)]
struct QuotaGroup {
    id: String,
    name: String,
    code: &'static str,
    known: bool,
    windows: Vec<QuotaGroupWindow>,
}

struct Labels {
    context: &'static str,
    short_context: &'static str,
    cache: &'static str,
    read: &'static str,
    capacity: &'static str,
    created: &'static str,
    input: &'static str,
    output: &'static str,
    left: &'static str,
    quota: &'static str,
    week: &'static str,
    unknown: &'static str,
    idle: &'static str,
    thinking: &'static str,
    working: &'static str,
    tool_use: &'static str,
    initializing: &'static str,
}

const LABELS_EN: Labels = Labels {
    context: "Context",
    short_context: "Ctx",
    cache: "Cache",
    read: "read",
    capacity: "Capacity",
    created: "Cache write",
    input: "Input",
    output: "Output",
    left: "left",
    quota: "Quota",
    week: "week",
    unknown: "Unknown",
    idle: "Ready",
    thinking: "Thinking",
    working: "Working",
    tool_use: "Tool",
    initializing: "Starting",
};

const LABELS_ZH: Labels = Labels {
    context: "上下文",
    short_context: "上下文",
    cache: "缓存",
    read: "读取",
    capacity: "容量",
    created: "缓存写入",
    input: "输入",
    output: "输出",
    left: "剩余",
    quota: "额度",
    week: "周",
    unknown: "未知",
    idle: "就绪",
    thinking: "思考中",
    working: "生成中",
    tool_use: "工具",
    initializing: "启动中",
};

fn format_trimmed_1(val: f64) -> String {
    if !val.is_finite() {
        return "--".to_string();
    }
    let scaled = (val * 10.0).round();
    if !scaled.is_finite() {
        return if val.is_sign_negative() {
            "-Infinity"
        } else {
            "Infinity"
        }
        .to_string();
    }
    let rounded = scaled / 10.0;
    let rounded = if rounded == -0.0 { 0.0 } else { rounded };
    let mut s = format!("{rounded:.1}");
    if s.ends_with(".0") {
        s.truncate(s.len() - 2);
    }
    s
}

pub fn compact(value: Option<u64>) -> String {
    match value {
        None => "--".to_string(),
        Some(v) if v >= 1_000_000 => format!("{}M", format_trimmed_1(v as f64 / 1_000_000.0)),
        Some(v) if v >= 1_000 => format!("{}K", format_trimmed_1(v as f64 / 1_000.0)),
        Some(v) => v.to_string(),
    }
}

pub fn percentage(value: Option<f64>) -> String {
    match value {
        None => "--".to_string(),
        Some(v) => format!("{}%", format_trimmed_1(v)),
    }
}

pub fn countdown(quota: &CliQuotaWindow, now_ms: i64) -> Option<String> {
    let seconds = if let Some(rt) = quota.reset_time {
        (rt.saturating_sub(now_ms) as f64 / 1000.0).max(0.0)
    } else if let Some(rs) = quota.reset_in_seconds {
        rs
    } else {
        return None;
    };
    if seconds < 60.0 {
        Some("<1m".to_string())
    } else if seconds < 3600.0 {
        Some(format!("{}m", (seconds / 60.0).ceil() as u64))
    } else if seconds < 86_400.0 {
        let h = (seconds / 3600.0).floor() as u64;
        let m = ((seconds % 3600.0) / 60.0).floor() as u64;
        Some(format!("{h}h{m}m"))
    } else {
        let d = (seconds / 86_400.0).floor() as u64;
        let h = ((seconds % 86_400.0) / 3600.0).floor() as u64;
        Some(format!("{d}d{h}h"))
    }
}

fn is_combining_mark(ch: char) -> bool {
    let c = ch as u32;
    (0x0300..=0x036F).contains(&c)
        || (0x1AB0..=0x1AFF).contains(&c)
        || (0x1DC0..=0x1DFF).contains(&c)
        || (0x20D0..=0x20FF).contains(&c)
        || (0xFE20..=0xFE2F).contains(&c)
        || (0xFE00..=0xFE0F).contains(&c)
        || (0xE0100..=0xE01EF).contains(&c)
}

fn is_regional_indicator(ch: char) -> bool {
    (0x1F1E6..=0x1F1FF).contains(&(ch as u32))
}

fn is_extended_pictographic(ch: char) -> bool {
    let c = ch as u32;
    (0x1F300..=0x1FAFF).contains(&c)
        || (0x2600..=0x27BF).contains(&c)
        || (0x231A..=0x231B).contains(&c)
        || (0x23E9..=0x23F3).contains(&c)
        || (0x23F8..=0x23FA).contains(&c)
        || (0x25AA..=0x25AB).contains(&c)
        || c == 0x25B6
        || c == 0x25C0
        || (0x25FB..=0x25FE).contains(&c)
        || c == 0x2B50
        || c == 0x2B55
        || c == 0x3030
        || c == 0x303D
        || c == 0x3297
        || c == 0x3299
}

fn is_emoji_modifier(ch: char) -> bool {
    (0x1F3FB..=0x1F3FF).contains(&(ch as u32))
}

fn split_graphemes(text: &str) -> Vec<&str> {
    let mut clusters = Vec::new();
    let mut start = 0usize;
    let mut prev_ch: Option<char> = None;
    let mut ri_count = 0usize;

    for (idx, ch) in text.char_indices() {
        let join = match prev_ch {
            None => true,
            Some(prev) => {
                is_combining_mark(ch)
                    || is_emoji_modifier(ch)
                    || ch == '\u{200D}'
                    || ch == '\u{20E3}'
                    || prev == '\u{200D}'
                    || (is_regional_indicator(prev) && is_regional_indicator(ch) && ri_count % 2 == 1)
            }
        };
        if !join {
            clusters.push(&text[start..idx]);
            start = idx;
            ri_count = 0;
        }
        if is_regional_indicator(ch) {
            ri_count += 1;
        } else if !is_combining_mark(ch) && !is_emoji_modifier(ch) && ch != '\u{200D}' {
            ri_count = 0;
        }
        prev_ch = Some(ch);
    }
    if start < text.len() {
        clusters.push(&text[start..]);
    }
    clusters
}

fn cell_width(cluster: &str) -> usize {
    if cluster.chars().all(is_combining_mark) {
        return 0;
    }
    if cluster
        .chars()
        .any(|c| is_extended_pictographic(c) || is_regional_indicator(c) || c == '\u{20e3}')
    {
        return 2;
    }
    let code = cluster.chars().next().map(|c| c as u32).unwrap_or(0);
    if code >= 0x1100
        && (code <= 0x115f
            || code == 0x2329
            || code == 0x232a
            || ((0x2e80..=0xa4cf).contains(&code) && code != 0x303f)
            || (0xac00..=0xd7a3).contains(&code)
            || (0xf900..=0xfaff).contains(&code)
            || (0xfe10..=0xfe19).contains(&code)
            || (0xfe30..=0xfe6f).contains(&code)
            || (0xff00..=0xff60).contains(&code)
            || (0xffe0..=0xffe6).contains(&code)
            || (0x20000..=0x3fffd).contains(&code))
    {
        2
    } else {
        1
    }
}

pub fn display_width(text: &str) -> usize {
    if text.is_ascii() {
        return text.len();
    }
    split_graphemes(text).into_iter().map(cell_width).sum()
}

#[cfg(test)]
pub fn truncate(text: &str, width: usize) -> String {
    if display_width(text) <= width {
        return text.to_string();
    }
    let mut result = String::new();
    let mut used = 0usize;
    for item in split_graphemes(text) {
        let size = cell_width(item);
        if used + size > width.saturating_sub(1) {
            break;
        }
        result.push_str(item);
        used += size;
    }
    if width > 0 {
        result.push('…');
    }
    result
}

fn part(text: impl Into<String>, code: &'static str, bold: bool, dim: bool) -> TextSegment {
    TextSegment {
        text: text.into(),
        code,
        bold,
        dim,
    }
}

fn subtle(text: impl Into<String>) -> TextSegment {
    part(text, "39", false, true)
}

fn segments_display_width(parts: &[TextSegment]) -> usize {
    parts.iter().map(|p| display_width(&p.text)).sum()
}

fn fit_segments(parts: &[TextSegment], max_cols: usize) -> Vec<TextSegment> {
    if segments_display_width(parts) <= max_cols {
        return parts.to_vec();
    }
    let mut result = Vec::with_capacity(parts.len() + 1);
    let mut left = max_cols.saturating_sub(1);
    for item in parts {
        let mut text = String::new();
        for cluster in split_graphemes(&item.text) {
            let size = cell_width(cluster);
            if size > left {
                break;
            }
            text.push_str(cluster);
            left -= size;
        }
        let truncated = text.len() != item.text.len();
        if !text.is_empty() {
            result.push(TextSegment {
                text,
                code: item.code,
                bold: item.bold,
                dim: item.dim,
            });
        }
        if truncated {
            break;
        }
    }
    result.push(subtle("…"));
    result
}

fn paint_segments(parts: &[TextSegment], max_cols: usize, color: bool) -> String {
    let fitted = fit_segments(parts, max_cols);
    let cap: usize = fitted.iter().map(|s| s.text.len() + if color { 16 } else { 0 }).sum();
    let mut out = String::with_capacity(cap);
    for item in fitted {
        if color {
            let prefix = if item.bold {
                "1;"
            } else if item.dim {
                "2;"
            } else {
                ""
            };
            let _ = write!(out, "\x1b[{prefix}{}m{}\x1b[0m", item.code, item.text);
        } else {
            out.push_str(&item.text);
        }
    }
    out
}

fn progress_bar(value: Option<f64>, code: &'static str, size: usize) -> Vec<TextSegment> {
    let Some(v) = value else {
        return Vec::new();
    };
    let filled = (((v / 100.0) * size as f64).round() as isize).clamp(0, size as isize) as usize;
    vec![
        part("█".repeat(filled), code, false, false),
        subtle("░".repeat(size - filled)),
    ]
}

fn starts_with_ci_word(s: &str, word: &str) -> bool {
    let bytes = s.as_bytes();
    let wbytes = word.as_bytes();
    if bytes.len() < wbytes.len() || !bytes[..wbytes.len()].eq_ignore_ascii_case(wbytes) {
        return false;
    }
    s[word.len()..]
        .chars()
        .next()
        .is_none_or(|c| !c.is_ascii_alphanumeric() && c != '_')
}

fn detect_active_family(model: Option<&str>) -> Option<&'static str> {
    let m = model?;
    if starts_with_ci_word(m, "gemini") {
        return Some("gemini");
    }
    if starts_with_ci_word(m, "claude") || starts_with_ci_word(m, "gpt") {
        return Some("3p");
    }
    let bytes = m.as_bytes();
    if bytes.len() >= 2
        && bytes[0].eq_ignore_ascii_case(&b'o')
        && matches!(bytes[1], b'1' | b'3' | b'4')
        && (bytes.len() == 2 || bytes[2] == b'-')
    {
        return Some("3p");
    }
    None
}

pub fn render(metrics: &CliNormalizedMetrics, opts: &RenderOptions) -> String {
    let l = if opts.language == "zh-CN" {
        &LABELS_ZH
    } else {
        &LABELS_EN
    };
    let max_cols = opts.width.clamp(1, 500);

    let used = metrics.context.used_percentage;
    let level = match used {
        Some(u) if u >= 90.0 => "31",
        Some(u) if u >= 60.0 => "33",
        _ => "36",
    };
    let rate = metrics.cache_rate.percentage;

    let main_row = |bars: bool, reads: bool, short: bool| -> Vec<TextSegment> {
        let mut row = vec![
            part(
                format!("{} ", if short { l.short_context } else { l.context }),
                "39",
                false,
                false,
            ),
            part(
                percentage(used),
                if used.is_none() { "39" } else { level },
                true,
                false,
            ),
        ];
        if used.is_some_and(|u| u >= 90.0) {
            row.push(part(" !", "31", true, false));
        }
        if bars && used.is_some() {
            row.push(subtle("  "));
            row.extend(progress_bar(used, level, 8));
        }
        row.push(subtle(if short { " │ " } else { "   │   " }));
        row.push(part(format!("{} ", l.cache), "39", false, false));
        row.push(part(
            percentage(rate),
            if rate.is_none() { "39" } else { "35" },
            true,
            false,
        ));
        if reads && metrics.cache_rate.reason.as_deref() != Some("awaiting-stable-usage") {
            row.push(subtle(format!(
                " · {} {}",
                compact(metrics.cache_read_tokens),
                l.read
            )));
        }
        row
    };

    let mut main = main_row(max_cols >= 60, true, false);
    if segments_display_width(&main) > max_cols {
        main = main_row(false, true, false);
    }
    if segments_display_width(&main) > max_cols {
        main = main_row(false, false, false);
    }
    if segments_display_width(&main) > max_cols {
        main = main_row(false, false, true);
    }

    let state_label = match metrics.state.as_deref() {
        Some("idle") => l.idle,
        Some("thinking") => l.thinking,
        Some("working") => l.working,
        Some("tool_use") => l.tool_use,
        Some("initializing") => l.initializing,
        _ => l.unknown,
    };
    let state_segs = [
        subtle("   ·   "),
        part(
            state_label,
            if metrics.state.as_deref() == Some("idle") {
                "32"
            } else {
                "33"
            },
            false,
            false,
        ),
    ];
    if segments_display_width(&main) + segments_display_width(&state_segs) <= max_cols {
        main.extend(state_segs);
    }

    let mut groups: BTreeMap<String, QuotaGroup> = BTreeMap::new();
    let mut group_order: Vec<String> = Vec::new();
    for quota in &metrics.quotas {
        let (id, name, window_label, code, known) = match quota.id.as_str() {
            "gemini-5h" => ("gemini", "Gemini", Some("5h"), "36", true),
            "gemini-weekly" => ("gemini", "Gemini", Some(l.week), "36", true),
            "3p-5h" => ("3p", "Claude/GPT", Some("5h"), "35", true),
            "3p-weekly" => ("3p", "Claude/GPT", Some(l.week), "35", true),
            other => (other, other, None, "36", false),
        };
        if !groups.contains_key(id) {
            group_order.push(id.to_string());
            groups.insert(
                id.to_string(),
                QuotaGroup {
                    id: id.to_string(),
                    name: name.to_string(),
                    code,
                    known,
                    windows: Vec::new(),
                },
            );
        }
        groups.get_mut(id).unwrap().windows.push(QuotaGroupWindow {
            quota: quota.clone(),
            window: window_label.map(|s| s.to_string()),
        });
    }

    let active = detect_active_family(metrics.model.as_deref());
    let mut sorted: Vec<QuotaGroup> = group_order
        .into_iter()
        .filter_map(|id| groups.remove(&id))
        .collect();
    sorted.sort_by(|a, b| {
        let a_active = u8::from(active == Some(a.id.as_str()));
        let b_active = u8::from(active == Some(b.id.as_str()));
        b_active
            .cmp(&a_active)
            .then_with(|| u8::from(b.known).cmp(&u8::from(a.known)))
            .then_with(|| a.name.cmp(&b.name))
    });

    let quota_row = |group: &QuotaGroup, bars: bool, resets: bool| -> Vec<TextSegment> {
        let mut row = if group.id == "3p" && group.known {
            vec![
                part("Claude", "38;2;218;119;86", true, false),
                subtle("/"),
                part(
                    "GPT",
                    if opts.light_background {
                        "39"
                    } else {
                        "38;2;248;250;252"
                    },
                    true,
                    false,
                ),
                part(" ", "39", false, false),
            ]
        } else {
            let mut label = if group.known {
                group.name.clone()
            } else {
                format!("{} ", group.name)
            };
            let chars_len = label.chars().count();
            if group.known && chars_len < 11 {
                label.push_str(&" ".repeat(11 - chars_len));
            }
            vec![part(label, group.code, true, false)]
        };
        row.push(subtle(format!("{}  ", l.left)));

        let mut windows = group.windows.clone();
        windows.sort_by_key(|w| if w.window.as_deref() == Some("5h") { 0 } else { 1 });

        for (index, item) in windows.iter().enumerate() {
            if index > 0 {
                row.push(subtle("   │   "));
            }
            if let Some(win) = &item.window {
                row.push(part(format!("{win} "), "39", false, false));
            }
            let rem = item.quota.remaining;
            let alert = rem.is_some_and(|r| r < 30.0);
            let code = match rem {
                None => "39",
                Some(r) if r >= 70.0 => "32",
                Some(r) if r >= 30.0 => "33",
                _ => "31",
            };
            row.push(part(percentage(rem), code, true, false));
            if alert {
                row.push(part(" !", code, true, false));
            }
            if bars && rem.is_some() {
                row.push(subtle(" "));
                row.extend(progress_bar(rem, code, 5));
            }
            if resets {
                if let Some(reset) = countdown(&item.quota, opts.now_ms) {
                    row.push(subtle(format!("  ↻ {reset}")));
                }
            }
        }
        row
    };

    let mut lines = vec![paint_segments(&main, max_cols, opts.color)];
    if sorted.is_empty() {
        lines.push(paint_segments(
            &[subtle(format!("{} --", l.quota))],
            max_cols,
            opts.color,
        ));
    }
    let total_groups = sorted.len();
    for (idx, group) in sorted.iter().take(2).enumerate() {
        let mut row = quota_row(group, max_cols >= 100, max_cols >= 80);
        if segments_display_width(&row) > max_cols {
            row = quota_row(group, false, max_cols >= 80);
        }
        if segments_display_width(&row) > max_cols {
            row = quota_row(group, false, false);
        }
        if total_groups > 2 && idx == 1 {
            row.push(subtle(format!("  … +{}", total_groups - 2)));
        }
        lines.push(paint_segments(&row, max_cols, opts.color));
    }
    if opts.details {
        let model_label = metrics.model.as_deref().unwrap_or("Antigravity");
        let more = format!(
            "{model_label} · {} {} · {} {} · {} {} · {} {}",
            l.capacity,
            compact(metrics.context.capacity),
            l.input,
            compact(metrics.input_tokens),
            l.output,
            compact(metrics.output_tokens),
            l.created,
            compact(metrics.cache_creation_tokens)
        );
        lines.push(paint_segments(&[subtle(more)], max_cols, opts.color));
    }
    lines.join("\n")
}
