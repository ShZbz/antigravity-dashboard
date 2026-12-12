use std::collections::HashMap;
use std::path::Path;

use pulse_core::common::hash::sha256_hex;
use pulse_core::common::time::{parse_iso_to_epoch_ms, parse_iso_to_epoch_ns, MAX_SAFE_INT_U64};
use pulse_core::shared_cache::{
    lookup_cached_usage, stat_trajectory_files, store_cached_usage_with_stamp,
};
use rusqlite::Connection;
use serde::Serialize;

use crate::sqlite::conn::{open_readonly_db, row_blob_opt};
use crate::sqlite::proto_decode::{
    decode_step_metadata, read_gen_metadata_rows, DecodedChatModel, DecodedChatStartMeta,
    DecodedContextWindow, DecodedGeneratorMeta, DecodedStepMeta,
};

#[derive(Debug, Clone, Serialize)]
pub struct UsageRecord {
    pub id: String,
    pub at: Option<i64>,
    pub model: String,
    pub uncached: Option<i64>,
    #[serde(rename = "cacheRead")]
    pub cache_read: Option<i64>,
    #[serde(rename = "cacheWrite")]
    pub cache_write: Option<i64>,
    pub output: Option<i64>,
    pub partial: bool,
    #[serde(rename = "timeBasis")]
    pub time_basis: &'static str,
}

fn format_duration_ns(ns: i128) -> String {
    let whole = ns / 1_000_000_000;
    let sub = (ns % 1_000_000_000) as u32;
    if sub == 0 {
        format!("{whole}s")
    } else {
        let frac = format!("{sub:09}");
        let trimmed = frac.trim_end_matches('0');
        format!("{whole}.{trimmed}s")
    }
}

fn iso_diff_duration(start_iso: Option<&str>, end_iso: Option<&str>) -> Option<(i128, String)> {
    let a = parse_iso_to_epoch_ns(start_iso?)?;
    let b = parse_iso_to_epoch_ns(end_iso?)?;
    let diff = b - a;
    if diff >= 0 {
        Some((diff, format_duration_ns(diff)))
    } else {
        None
    }
}

fn clean_model_name(candidates: &[Option<&str>]) -> String {
    let raw = candidates
        .iter()
        .flatten()
        .copied()
        .find(|s| !s.is_empty())
        .unwrap_or("Unknown");
    let cleaned: String = raw
        .chars()
        .filter(|&c| (c as u32) > 0x1F && (c as u32) != 0x7F)
        .take(120)
        .collect();
    if cleaned.is_empty() {
        "Unknown".to_string()
    } else {
        cleaned
    }
}

fn infer_api_provider(
    explicit: Option<&str>,
    step_meta: &DecodedStepMeta,
    raw_model_name: &str,
) -> Option<String> {
    if let Some(p) = explicit {
        if !p.is_empty() {
            return Some(p.to_string());
        }
    }
    let mut hint = String::new();
    for part in [
        step_meta.generator_model.as_deref(),
        step_meta.requested_model.as_deref(),
        step_meta
            .model_info
            .as_ref()
            .and_then(|m| m.model_name.as_deref()),
        step_meta
            .model_info
            .as_ref()
            .and_then(|m| m.display_name.as_deref()),
        Some(raw_model_name),
    ]
    .into_iter()
    .flatten()
    {
        hint.push_str(part);
        hint.push(' ');
    }
    let upper = hint.to_ascii_uppercase();
    if upper.contains("GEMINI") || upper.contains("GOOGLE") {
        Some("API_PROVIDER_GOOGLE_GEMINI".to_string())
    } else if upper.contains("ANTHROPIC") || upper.contains("CLAUDE") {
        Some("API_PROVIDER_ANTHROPIC".to_string())
    } else if upper.contains("OPENAI") || upper.contains("GPT") {
        Some("API_PROVIDER_OPENAI".to_string())
    } else {
        None
    }
}

pub(crate) fn is_valid_cache_provider(provider: Option<&str>) -> bool {
    let Some(p) = provider else {
        return false;
    };
    let core = p.strip_prefix("API_PROVIDER_").unwrap_or(p);
    matches!(
        core,
        "GOOGLE_GEMINI"
            | "GOOGLE_VERTEX"
            | "GOOGLE_EVERGREEN"
            | "OPENAI"
            | "OPENAI_VERTEX"
            | "OPENAI_RESPONSES_VERTEX"
            | "ANTHROPIC"
            | "ANTHROPIC_VERTEX"
            | "INTERNAL"
    )
}

#[inline]
fn safe_token_opt(v: Option<u64>) -> Option<i64> {
    v.and_then(|n| (n <= MAX_SAFE_INT_U64).then_some(n as i64))
}

/// Synthesizes generator metadata records directly from borrowed step metadata references
/// (avoiding cloning `DecodedStepMeta` vectors in trajectory projection).
pub(crate) fn synthesize_generators_from_step_metas<'a, I>(
    step_metas: I,
    existing_gens: &[DecodedGeneratorMeta],
) -> Vec<DecodedGeneratorMeta>
where
    I: IntoIterator<Item = &'a DecodedStepMeta>,
{
    let metas: Vec<&'a DecodedStepMeta> = step_metas.into_iter().collect();
    let mut gen_by_step: HashMap<u32, &DecodedGeneratorMeta> = HashMap::new();
    for g in existing_gens {
        for &si in &g.step_indices {
            gen_by_step.entry(si).or_insert(g);
        }
    }
    let last_usage_local_idx = metas
        .iter()
        .enumerate()
        .rev()
        .find(|(_, meta)| meta.model_usage.is_some())
        .map(|(i, _)| i);
    let mut synthesized_context: Option<DecodedContextWindow> = None;
    if let Some(last_i) = last_usage_local_idx {
        let lm = metas[last_i];
        if let Some(ref lu) = lm.model_usage {
            if let Some(in_tok) = safe_token_opt(lu.input_tokens) {
                let rd = safe_token_opt(lu.cache_read_tokens).unwrap_or(0);
                let wr = safe_token_opt(lu.cache_write_tokens).unwrap_or(0);
                let out = safe_token_opt(lu.output_tokens).unwrap_or(0);
                let used = in_tok
                    .saturating_add(rd)
                    .saturating_add(wr)
                    .saturating_add(out);
                let max_ctx = lm
                    .model_info
                    .as_ref()
                    .and_then(|mi| mi.max_tokens)
                    .filter(|&m| m > 0)
                    .map(|m| m as i64);
                synthesized_context = Some(DecodedContextWindow {
                    estimated_tokens_used: Some(used),
                    max_context_tokens: max_ctx,
                    breakdown: None,
                    has_breakdown_field: false,
                });
            }
        }
    }
    let mut synthesized = Vec::new();
    for (local_pos, meta) in metas.iter().enumerate() {
        let Some(ref u) = meta.model_usage else {
            continue;
        };
        let global_idx = meta.source_step_index.unwrap_or(local_pos as u32);
        let matched_gen = gen_by_step
            .get(&global_idx)
            .or_else(|| gen_by_step.get(&(local_pos as u32)))
            .copied();
        let raw_model_name = meta
            .model_info
            .as_ref()
            .and_then(|mi| mi.display_name.as_deref().or(mi.model_name.as_deref()))
            .or_else(|| {
                matched_gen
                    .and_then(|g| g.planner_config.as_ref())
                    .and_then(|pc| pc.model_name.as_deref().or(pc.plan_model.as_deref()))
            })
            .or(u.model.as_deref())
            .or(meta.requested_model.as_deref())
            .or(meta.generator_model.as_deref())
            .unwrap_or("");
        let api_provider = infer_api_provider(u.api_provider.as_deref(), meta, raw_model_name);
        let response_id = u
            .response_id
            .clone()
            .or_else(|| meta.model_api_content_id.clone());
        let model_str = u.model.clone().or_else(|| {
            if raw_model_name.is_empty() {
                None
            } else {
                Some(raw_model_name.to_string())
            }
        });
        let mut usage = u.clone();
        if api_provider.is_some() {
            usage.api_provider = api_provider;
        }
        if response_id.is_some() {
            usage.response_id = response_id;
        }
        if model_str.is_some() {
            usage.model = model_str;
        }
        let ttft = iso_diff_duration(meta.created_at.as_deref(), meta.viewable_at.as_deref())
            .map(|(_, dur)| dur);
        let stream_dur = iso_diff_duration(
            meta.viewable_at.as_deref(),
            meta.finished_generating_at.as_deref(),
        )
        .and_then(|(ns, dur)| if ns > 0 { Some(dur) } else { None });
        let is_last = Some(local_pos) == last_usage_local_idx;
        synthesized.push(DecodedGeneratorMeta {
            idx: local_pos as i64,
            step_indices: vec![global_idx],
            chat_model: Some(DecodedChatModel {
                model: if raw_model_name.is_empty() {
                    None
                } else {
                    Some(raw_model_name.to_string())
                },
                response_model: if raw_model_name.is_empty() {
                    None
                } else {
                    Some(raw_model_name.to_string())
                },
                model_display_name: meta
                    .model_info
                    .as_ref()
                    .and_then(|mi| mi.display_name.clone()),
                usage: Some(usage),
                time_to_first_token: ttft,
                streaming_duration: stream_dur,
                chat_start_metadata: Some(DecodedChatStartMeta {
                    created_at: meta.created_at.clone(),
                    context_window_metadata: if is_last {
                        synthesized_context.clone()
                    } else {
                        None
                    },
                }),
                ..Default::default()
            }),
            planner_config: None,
            execution_id: meta.execution_id.clone(),
        });
    }
    synthesized
}

fn read_planner_step_timestamps(conn: &Connection) -> rusqlite::Result<HashMap<usize, i64>> {
    let mut stmt = conn.prepare("SELECT step_type, metadata FROM steps ORDER BY idx ASC")?;
    let mut rows = stmt.query([])?;
    let mut out = HashMap::new();
    let mut pos: usize = 0;
    while let Some(row) = rows.next()? {
        let step_type: i32 = row.get(0)?;
        if step_type == 15 {
            if let Some(blob) = row_blob_opt(row, 1)? {
                let meta = decode_step_metadata(blob);
                if let Some(ts) = meta.created_at.as_deref().and_then(parse_iso_to_epoch_ms) {
                    out.insert(pos, ts);
                }
            }
        }
        pos += 1;
    }
    Ok(out)
}

pub fn extract_sqlite_usage_records_from_conn(
    conn: &Connection,
    conversation_id: &str,
) -> Option<Vec<UsageRecord>> {
    let _tx = conn.unchecked_transaction().ok()?;

    // Read gen_metadata FIRST (without decoding unused context breakdowns).
    // When native usage records exist and all carry request_start timestamps,
    // we skip scanning the steps table completely.
    let raw_gens = read_gen_metadata_rows(conn, false).ok()?;
    let has_native_usage = raw_gens
        .iter()
        .any(|g| g.chat_model.as_ref().and_then(|c| c.usage.as_ref()).is_some());

    let (effective_gens, planner_timestamps): (Vec<DecodedGeneratorMeta>, HashMap<usize, i64>) =
        if has_native_usage {
            let needs_step_fallback = raw_gens.iter().any(|g| {
                let Some(ref chat) = g.chat_model else {
                    return false;
                };
                if chat.usage.is_none() || g.step_indices.is_empty() {
                    return false;
                }
                chat.chat_start_metadata
                    .as_ref()
                    .and_then(|csm| csm.created_at.as_deref())
                    .and_then(parse_iso_to_epoch_ms)
                    .is_none()
            });
            let ts_map = if needs_step_fallback {
                read_planner_step_timestamps(conn).ok()?
            } else {
                HashMap::new()
            };
            (raw_gens, ts_map)
        } else {
            let mut step_stmt = conn
                .prepare("SELECT step_type, metadata FROM steps ORDER BY idx ASC")
                .ok()?;
            let mut step_rows = step_stmt.query([]).ok()?;
            let mut metas: Vec<DecodedStepMeta> = Vec::new();
            let mut ts_map: HashMap<usize, i64> = HashMap::new();
            let mut pos: usize = 0;
            while let Ok(Some(row)) = step_rows.next() {
                let step_type: i32 = row.get(0).ok()?;
                let meta = row_blob_opt(row, 1)
                    .ok()?
                    .map(decode_step_metadata)
                    .unwrap_or_default();
                if step_type == 15 {
                    if let Some(ts) = meta.created_at.as_deref().and_then(parse_iso_to_epoch_ms) {
                        ts_map.insert(pos, ts);
                    }
                }
                metas.push(meta);
                pos += 1;
            }
            let synth = synthesize_generators_from_step_metas(metas.iter(), &raw_gens);
            (synth, ts_map)
        };

    let mut ordered_ids: Vec<String> = Vec::new();
    let mut records_map: HashMap<String, UsageRecord> = HashMap::new();

    for (index, g) in effective_gens.iter().enumerate() {
        let Some(ref chat) = g.chat_model else {
            continue;
        };
        let Some(ref u) = chat.usage else {
            continue;
        };

        let uncached_opt = safe_token_opt(u.input_tokens);
        let read_opt = match u.cache_read_tokens {
            Some(v) => safe_token_opt(Some(v)),
            None => Some(0),
        };
        let write_opt = match u.cache_write_tokens {
            Some(v) => safe_token_opt(Some(v)),
            None => Some(0),
        };
        let output_opt = safe_token_opt(u.output_tokens);

        if uncached_opt.unwrap_or(0) == 0
            && read_opt.unwrap_or(0) == 0
            && write_opt.unwrap_or(0) == 0
            && output_opt.unwrap_or(0) == 0
        {
            continue;
        }

        let has_valid_cache = match (uncached_opt, read_opt, write_opt) {
            (Some(unc), Some(rd), Some(wr)) => {
                let total = unc.saturating_add(rd).saturating_add(wr);
                total == 0 || is_valid_cache_provider(u.api_provider.as_deref())
            }
            _ => false,
        };
        let partial = uncached_opt.is_none()
            || read_opt.is_none()
            || write_opt.is_none()
            || output_opt.is_none()
            || (!has_valid_cache
                && (uncached_opt.unwrap_or(0) > 0
                    || read_opt.unwrap_or(0) > 0
                    || write_opt.unwrap_or(0) > 0));

        let request_start = chat
            .chat_start_metadata
            .as_ref()
            .and_then(|csm| csm.created_at.as_deref())
            .and_then(parse_iso_to_epoch_ms);

        let planner_earliest = if request_start.is_none() && !planner_timestamps.is_empty() {
            g.step_indices
                .iter()
                .filter_map(|&si| planner_timestamps.get(&(si as usize)).copied())
                .min()
        } else {
            None
        };

        let at = request_start.or(planner_earliest);
        let time_basis = if request_start.is_some() {
            "request-start"
        } else if at.is_some() {
            "planner-created"
        } else {
            "unknown"
        };

        let api_provider = u.api_provider.as_deref().unwrap_or("");
        let response_id = u.response_id.as_deref().unwrap_or("");
        let message_id = u.message_id.as_deref().unwrap_or("");

        let key = if !response_id.is_empty() {
            format!("response:{api_provider}:{response_id}")
        } else if !message_id.is_empty() {
            format!("message:{api_provider}:{message_id}")
        } else {
            let indices_part = if g.step_indices.is_empty() {
                format!("[{index}]")
            } else {
                let parts: Vec<String> = g.step_indices.iter().map(|v| v.to_string()).collect();
                format!("[{}]", parts.join(","))
            };
            let at_str = at
                .map(|v| v.to_string())
                .unwrap_or_else(|| "undated".to_string());
            format!("fallback:{conversation_id}:{indices_part}:{at_str}")
        };

        let id = sha256_hex(&key);
        let model = clean_model_name(&[
            chat.model_display_name.as_deref(),
            chat.response_model.as_deref(),
            u.model.as_deref(),
            chat.model.as_deref(),
        ]);

        let row = UsageRecord {
            id: id.clone(),
            at,
            model,
            uncached: uncached_opt,
            cache_read: read_opt,
            cache_write: write_opt,
            output: output_opt,
            partial,
            time_basis,
        };

        let row_sum = row
            .uncached
            .unwrap_or(0)
            .saturating_add(row.cache_read.unwrap_or(0))
            .saturating_add(row.cache_write.unwrap_or(0))
            .saturating_add(row.output.unwrap_or(0));
        if let Some(old) = records_map.get_mut(&id) {
            let old_sum = old
                .uncached
                .unwrap_or(0)
                .saturating_add(old.cache_read.unwrap_or(0))
                .saturating_add(old.cache_write.unwrap_or(0))
                .saturating_add(old.output.unwrap_or(0));
            if row_sum > old_sum {
                *old = row;
            }
        } else {
            ordered_ids.push(id.clone());
            records_map.insert(id, row);
        }
    }

    let out: Vec<UsageRecord> = ordered_ids
        .into_iter()
        .filter_map(|id| records_map.remove(&id))
        .collect();
    Some(out)
}

pub fn extract_sqlite_usage_records_json(
    db_path: &str,
    conversation_id: &str,
) -> Option<String> {
    if let Some(cached) = lookup_cached_usage(db_path) {
        return Some(cached);
    }
    let stamp_before = stat_trajectory_files(Path::new(db_path));
    let conn = open_readonly_db(db_path)?;
    let records = extract_sqlite_usage_records_from_conn(&conn, conversation_id)?;
    let json = serde_json::to_string(&records).ok()?;
    if let Some(stamp) = stamp_before {
        let _ = store_cached_usage_with_stamp(db_path, &stamp, &json);
    }
    Some(json)
}
