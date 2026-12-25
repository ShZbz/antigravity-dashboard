use std::fs;
use std::path::{Path, PathBuf};
use std::time::Duration;

use pulse_core::common::paths::{
    default_shared_cache_dir, is_vertex_path_str, non_empty_env_path, resolve_local_data_dir,
    shared_base_home,
};
use pulse_core::shared_cache::{
    SHARED_CACHE_FILENAME, SHARED_CACHE_MIN_SNAPSHOT_USER_VERSION,
};
use rusqlite::{Connection, OpenFlags};
use serde_json::Value;

fn read_saved_language_from_path(pref_path: &Path) -> Option<String> {
    let raw = fs::read_to_string(pref_path).ok()?;
    let trimmed = raw.strip_prefix('\u{FEFF}').unwrap_or(&raw);
    let parsed: Value = serde_json::from_str(trimmed).ok()?;
    let obj = parsed.as_object()?;
    if obj.get("schema").and_then(|v| v.as_i64()) != Some(1) {
        return None;
    }
    let lang = obj.get("language").and_then(|v| v.as_str())?;
    if lang == "en" || lang == "zh-CN" {
        Some(lang.to_string())
    } else {
        None
    }
}

pub fn read_saved_language() -> String {
    resolve_local_data_dir()
        .map(|dir| dir.join("AntigravityPulse").join("preferences.json"))
        .and_then(|p| read_saved_language_from_path(&p))
        .unwrap_or_else(|| "en".to_string())
}

pub fn resolve_instance_data_dir(instance: &str) -> Option<PathBuf> {
    if instance == "pro" {
        if let Some(override_dir) = non_empty_env_path("ANTIGRAVITY_EXECUTABLE_DATA_DIR") {
            return Some(override_dir);
        }
    }
    let home = shared_base_home()?;
    let eff_home = if instance == "vertex" {
        home.join(".antigravity-vertex").join("home")
    } else {
        home
    };
    Some(
        eff_home
            .join(".gemini")
            .join("antigravity")
            .join("sidecar_data")
            .join("antigravity-pulse")
            .join("panel")
            .join("data"),
    )
}

#[derive(Debug, Default)]
pub struct SnapshotRecord {
    pub model: Option<String>,
    pub input_tokens: u64,
    pub output_tokens: u64,
    pub cache_read_tokens: u64,
    pub cache_creation_tokens: u64,
    pub updated_at_ms: Option<i64>,
    pub state: Option<String>,
}

/// Reads the freshest usage row matching `is_vertex` from `cache_db_path`.
/// Uses an index-only scan over `(updated_at_ms DESC, db_path)` so older Vertex rows
/// are never starved behind 32+ newer Pro rows, and only fetches `payload_json` for the winner.
pub fn read_sqlite_latest_usage(cache_db_path: &Path, is_vertex: bool) -> Option<SnapshotRecord> {
    if !cache_db_path.is_file() {
        return None;
    }
    let flags = OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX;
    let conn = Connection::open_with_flags(cache_db_path, flags).ok()?;
    let _ = conn.busy_timeout(Duration::from_millis(500));
    let _ = conn.execute_batch("PRAGMA temp_store = MEMORY; PRAGMA cache_size = -1024;");

    let user_ver: i64 = conn
        .query_row("PRAGMA user_version", [], |r| r.get(0))
        .ok()?;
    if user_ver < SHARED_CACHE_MIN_SNAPSHOT_USER_VERSION {
        return None;
    }

    let mut chosen: Option<(String, i64)> = None;
    {
        let mut stmt = conn
            .prepare("SELECT db_path, updated_at_ms FROM usage_cache ORDER BY updated_at_ms DESC")
            .ok()?;
        let rows = stmt
            .query_map([], |r| Ok((r.get::<_, String>(0)?, r.get::<_, i64>(1)?)))
            .ok()?;
        for item in rows {
            let Ok((db_path, updated_at_ms)) = item else {
                continue;
            };
            if is_vertex_path_str(&db_path) == is_vertex {
                chosen = Some((db_path, updated_at_ms));
                break;
            }
        }
    }

    let (chosen_path, updated_at_ms) = chosen?;
    let payload_json: String = conn
        .query_row(
            "SELECT payload_json FROM usage_cache WHERE db_path = ?1 LIMIT 1",
            [&chosen_path],
            |r| r.get(0),
        )
        .ok()?;

    let parsed: Value = serde_json::from_str(&payload_json).ok()?;
    let records = parsed.as_array()?;
    let last = records.last()?.as_object()?;
    Some(SnapshotRecord {
        model: last
            .get("model")
            .and_then(|v| v.as_str())
            .map(|s| s.to_string()),
        input_tokens: last.get("uncached").and_then(|v| v.as_u64()).unwrap_or(0),
        output_tokens: last.get("output").and_then(|v| v.as_u64()).unwrap_or(0),
        cache_read_tokens: last.get("cacheRead").and_then(|v| v.as_u64()).unwrap_or(0),
        cache_creation_tokens: last.get("cacheWrite").and_then(|v| v.as_u64()).unwrap_or(0),
        updated_at_ms: Some(updated_at_ms),
        state: Some("idle".to_string()),
    })
}

fn shared_cache_candidates(data_dir: &Path) -> Vec<PathBuf> {
    let mut out = Vec::new();
    if let Some(p) = non_empty_env_path("PULSE_SHARED_CACHE_PATH") {
        out.push(p);
    }
    if let Some(local_db) = data_dir
        .parent()
        .and_then(|p| p.parent())
        .map(|p| p.join(SHARED_CACHE_FILENAME))
    {
        out.push(local_db);
    }
    if let Some(dir) = default_shared_cache_dir() {
        out.push(dir.join(SHARED_CACHE_FILENAME));
    }
    out
}

pub fn read_snapshot_for_data_dir_with_ts(
    data_dir: &Path,
    stale_minutes: Option<u64>,
    now_ms: i64,
) -> Option<(Value, Option<i64>)> {
    let mut rec = SnapshotRecord::default();

    let health_path = data_dir.join("integration-state.json");
    if let Ok(raw) = fs::read_to_string(&health_path) {
        if let Ok(Value::Object(obj)) =
            serde_json::from_str::<Value>(raw.strip_prefix('\u{FEFF}').unwrap_or(&raw))
        {
            if let Some(updated_at) = obj.get("updatedAt").and_then(|v| v.as_i64()) {
                rec.updated_at_ms = Some(updated_at);
            }
            if let Some(connected) = obj.get("connected").and_then(|v| v.as_bool()) {
                rec.state = Some(if connected { "idle" } else { "initializing" }.to_string());
            }
        }
    }

    let is_vertex = is_vertex_path_str(&data_dir.to_string_lossy());
    for db_path in shared_cache_candidates(data_dir) {
        if let Some(sql_rec) = read_sqlite_latest_usage(&db_path, is_vertex) {
            rec.model = sql_rec.model.or(rec.model);
            rec.input_tokens = sql_rec.input_tokens;
            rec.output_tokens = sql_rec.output_tokens;
            rec.cache_read_tokens = sql_rec.cache_read_tokens;
            rec.cache_creation_tokens = sql_rec.cache_creation_tokens;
            rec.updated_at_ms = match (rec.updated_at_ms, sql_rec.updated_at_ms) {
                (Some(a), Some(b)) => Some(a.max(b)),
                (a, b) => a.or(b),
            };
            if rec.state.is_none() {
                rec.state = sql_rec.state;
            }
            break;
        }
    }

    if rec.model.is_none() && rec.updated_at_ms.is_none() && rec.state.is_none() {
        return None;
    }

    if let (Some(max_mins), Some(updated_ms)) = (stale_minutes, rec.updated_at_ms) {
        let age_ms = now_ms.saturating_sub(updated_ms);
        if age_ms > (max_mins as i64) * 60_000 {
            rec.state = Some("idle".to_string());
        }
    }

    let updated_at_ms = rec.updated_at_ms;
    let payload = serde_json::json!({
        "snapshot_source": "sqlite-cache",
        "model": { "display_name": rec.model.unwrap_or_else(|| "Antigravity".to_string()) },
        "agent_state": rec.state.unwrap_or_else(|| "idle".to_string()),
        "terminal_width": 100,
        "context_window": {
            "current_usage": {
                "input_tokens": rec.input_tokens,
                "output_tokens": rec.output_tokens,
                "cache_read_input_tokens": rec.cache_read_tokens,
                "cache_creation_input_tokens": rec.cache_creation_tokens
            }
        }
    });
    Some((payload, updated_at_ms))
}

#[cfg_attr(not(test), allow(dead_code))]
pub fn read_snapshot_for_data_dir(
    data_dir: &Path,
    stale_minutes: Option<u64>,
    now_ms: i64,
) -> Option<Value> {
    read_snapshot_for_data_dir_with_ts(data_dir, stale_minutes, now_ms).map(|(val, _)| val)
}

pub fn read_snapshot_payload(
    instance: &str,
    stale_minutes: Option<u64>,
    now_ms: i64,
) -> Result<Value, &'static str> {
    if instance == "all" {
        let mut best: Option<(Value, Option<i64>)> = None;
        for inst in ["pro", "vertex"] {
            if let Some(dir) = resolve_instance_data_dir(inst) {
                if let Some((val, updated_at)) =
                    read_snapshot_for_data_dir_with_ts(&dir, stale_minutes, now_ms)
                {
                    let take = match (&best, updated_at) {
                        (None, _) => true,
                        (Some((_, None)), Some(_)) => true,
                        (Some((_, Some(best_ts))), Some(cand_ts)) => cand_ts > *best_ts,
                        _ => false,
                    };
                    if take {
                        best = Some((val, updated_at));
                    }
                }
            }
        }
        return best.map(|(val, _)| val).ok_or("No snapshot available");
    }
    if let Some(dir) = resolve_instance_data_dir(instance) {
        if let Some(val) = read_snapshot_for_data_dir(&dir, stale_minutes, now_ms) {
            return Ok(val);
        }
    }
    Err("No snapshot available")
}
