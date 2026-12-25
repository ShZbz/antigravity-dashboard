use std::env;
use std::ffi::{OsStr, OsString};
use std::fs;
use std::sync::Mutex;

use rusqlite::Connection;
use serde_json::{json, Value};

use crate::normalize::{clean_text, normalize};
use crate::parse_options;
use crate::render::{display_width, render, truncate, RenderOptions};
use crate::snapshot::{
    read_snapshot_for_data_dir, read_snapshot_payload, read_sqlite_latest_usage,
    resolve_instance_data_dir,
};

static ENV_LOCK: Mutex<()> = Mutex::new(());

struct EnvGuard(Vec<(&'static str, Option<OsString>)>);

impl EnvGuard {
    fn capture(keys: &[&'static str]) -> Self {
        Self(keys.iter().map(|&k| (k, env::var_os(k))).collect())
    }

    fn set(&self, key: &'static str, val: Option<&OsStr>) {
        match val {
            Some(v) => env::set_var(key, v),
            None => env::remove_var(key),
        }
    }
}

impl Drop for EnvGuard {
    fn drop(&mut self) {
        for (k, v) in &self.0 {
            match v {
                Some(prev) => env::set_var(k, prev),
                None => env::remove_var(k),
            }
        }
    }
}

fn cache_payload(input: Value, read: Value, write: Value, model: Value, version: Value) -> Value {
    json!({
        "version": version,
        "model": model,
        "context_window": {
            "used_percentage": 8.6,
            "total_input_tokens": 999999,
            "total_output_tokens": 888888,
            "current_usage": {
                "input_tokens": input,
                "cache_read_input_tokens": read,
                "cache_creation_input_tokens": write,
                "output_tokens": 777777
            }
        }
    })
}

#[test]
fn parses_cli_options_and_rejects_invalid() {
    let opts = parse_options(&[
        "--compact".into(),
        "--json".into(),
        "--no-color".into(),
        "--width".into(),
        "120".into(),
        "--instance".into(),
        "vertex".into(),
        "--stale-minutes".into(),
        "15".into(),
    ])
    .unwrap();
    assert!(opts.compact);
    assert!(!opts.details);
    assert!(opts.json);
    assert!(opts.no_color);
    assert_eq!(opts.width, Some(120));
    assert_eq!(opts.instance.as_deref(), Some("vertex"));
    assert_eq!(opts.stale_minutes, Some(15));

    let full = parse_options(&["--full".into()]).unwrap();
    assert!(full.details);
    assert!(!full.compact);

    assert!(parse_options(&["--width".into(), "0".into()]).is_err());
    assert!(parse_options(&["--width".into(), "501".into()]).is_err());
    assert!(parse_options(&["--language".into(), "fr".into()]).is_err());
    assert!(parse_options(&["--instance".into(), "other".into()]).is_err());
    assert!(parse_options(&["--unknown".into()]).is_err());
}

#[test]
fn cache_policy_matches_ts_semantics() {
    let m1 = normalize(&cache_payload(
        json!(190),
        json!(17244),
        json!(0),
        json!({ "id": "claude-sonnet-4-6" }),
        json!("1.3.2"),
    ))
    .unwrap();
    assert!((m1.cache_rate.percentage.unwrap() - 98.9101755).abs() < 0.005);

    let m2 = normalize(&cache_payload(
        json!(2100),
        json!(130000),
        json!(0),
        json!({ "id": "gemini-3.8-flash-high" }),
        json!("1.3.3"),
    ))
    .unwrap();
    assert!((m2.cache_rate.percentage.unwrap() - (130000.0 / 132100.0 * 100.0)).abs() < 0.001);

    let m2_old = normalize(&cache_payload(
        json!(2100),
        json!(130000),
        json!(0),
        json!({ "id": "gemini-3.8-flash-high" }),
        json!("1.3.2"),
    ))
    .unwrap();
    assert_eq!(m2_old.cache_rate.percentage, None);
    assert_eq!(m2_old.cache_rate.reason.as_deref(), Some("unverified-model"));

    for id in [
        "gemini-4-neon-xhigh",
        "Gemini Neon (High)",
        "gemini-neon-s",
        "Gemini Neon (Extra)",
        "Gemini Helium (Minimal)",
        "gemini-helium-minimal",
        "gemini-helium-c",
        "Gemini 4 Hydrogen (Low)",
        "Gemini Hydrogen (Minimal)",
        "Gemini Carbon (Extra)",
        "gemini-3.8-flash-tiered",
        "Gemini 3.7 Flash (Medium)",
        "gemini-3.5-flash-lite",
        "claude-sonnet-5-5-high",
        "Claude Opus 5.5 (Medium)",
        "claude-sonnet-5-5-20261001",
        "Orchestrator (Neon)",
        "Orchestrator (Carbon)",
        "Orchestrator (Hydrogen)",
        "Orchestrator (Helium)",
        "gemini-pro-orchestrator",
        "gemini-pro-orchestrator-helium",
        "gpt-oss-120b-high",
    ] {
        let m = normalize(&cache_payload(
            json!(2251),
            json!(17127),
            json!(0),
            json!({ "id": id }),
            json!("1.5.20"),
        ))
        .unwrap();
        assert!(
            (m.cache_rate.percentage.unwrap() - (17127.0 / 19378.0 * 100.0)).abs() < 0.001,
            "expected 1.5.20 support for {id}"
        );
        assert_eq!(
            m.cache_rate.basis.as_deref(),
            Some("separate-input-cli-1.5.20")
        );
    }
    for id in ["Gemini", "gpt-oss-20b", "future-model"] {
        let m = normalize(&cache_payload(
            json!(100),
            json!(900),
            json!(0),
            json!({ "id": id }),
            json!("1.5.20"),
        ))
        .unwrap();
        assert_eq!(m.cache_rate.reason.as_deref(), Some("unverified-model"));
    }
    let m_unver = normalize(&cache_payload(
        json!(100),
        json!(900),
        json!(0),
        json!({ "id": "gemini-4-neon-xhigh" }),
        json!("1.5.21"),
    ))
    .unwrap();
    assert_eq!(
        m_unver.cache_rate.reason.as_deref(),
        Some("unverified-cli-version")
    );

    let mut busy = cache_payload(
        json!(2100),
        json!(0),
        json!(0),
        json!({ "id": "claude-sonnet-4-6" }),
        json!("1.3.2"),
    );
    busy.as_object_mut()
        .unwrap()
        .insert("agent_state".into(), json!("working"));
    let busy_norm = normalize(&busy).unwrap();
    assert_eq!(
        busy_norm.cache_rate.reason.as_deref(),
        Some("awaiting-stable-usage")
    );
    assert_eq!(busy_norm.cache_rate.percentage, None);

    let invalid_float = normalize(&cache_payload(
        json!(0.5),
        json!(10),
        json!(0),
        json!({ "id": "claude-sonnet-4-6" }),
        json!("1.3.2"),
    ))
    .unwrap();
    assert_eq!(
        invalid_float.cache_rate.reason.as_deref(),
        Some("missing-or-invalid-counts")
    );
}

#[test]
fn clean_text_and_display_width_match_ts() {
    let hostile = "\x1b]0;SECRET_TITLE\x07\x1b[31mGemini\n\r\x08\u{202e}";
    assert_eq!(clean_text(Some(&json!(hostile)), 120), "Gemini");
    assert_eq!(display_width("中文"), 4);
    assert_eq!(display_width("e\u{0301}"), 1);
    assert_eq!(display_width("👨‍👩‍👧‍👦"), 2);
    assert_eq!(truncate("A🧪B", 3), "A…");
}

#[test]
fn ansi_and_plain_rendering_match_ts() {
    let payload = json!({
        "version": "1.3.2",
        "model": { "id": "claude-sonnet-4-6" },
        "agent_state": "working",
        "context_window": {
            "used_percentage": 95,
            "context_window_size": 1000000,
            "current_usage": {
                "input_tokens": 6000,
                "cache_read_input_tokens": 24000,
                "cache_creation_input_tokens": 0,
                "output_tokens": 500
            }
        },
        "quota": {
            "gemini-5h": { "remaining_fraction": 0.08, "reset_in_seconds": 3600 }
        }
    });
    let metrics = normalize(&payload).unwrap();
    let colored = render(
        &metrics,
        &RenderOptions {
            language: "en".into(),
            width: 120,
            color: true,
            details: true,
            light_background: false,
            now_ms: 0,
        },
    );
    let plain = render(
        &metrics,
        &RenderOptions {
            language: "en".into(),
            width: 120,
            color: false,
            details: true,
            light_background: false,
            now_ms: 0,
        },
    );
    assert!(colored.contains("\x1b[1;31m95%"));
    assert!(colored.contains("\x1b[1;35m80%"));
    assert!(colored.contains("\x1b[2;39m · 24K read"));
    assert!(colored.contains("\x1b[1;31m8%"));
    assert!(plain.contains("Capacity 1M"));

    for w in [1, 10, 20, 30, 55, 80, 100] {
        let text = render(
            &metrics,
            &RenderOptions {
                language: "zh-CN".into(),
                width: w,
                color: false,
                details: true,
                light_background: false,
                now_ms: 0,
            },
        );
        for line in text.lines() {
            assert!(display_width(line) <= w, "width={w} exceeded by {line}");
        }
    }
}

#[test]
fn snapshot_reader_reads_sqlite_cache_and_health() {
    let _lock = ENV_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let env_guard = EnvGuard::capture(&["PULSE_SHARED_CACHE_PATH"]);
    env_guard.set("PULSE_SHARED_CACHE_PATH", None);

    let dir = env::temp_dir().join(format!("pulse-statusline-test-{}", std::process::id()));
    let _ = fs::remove_dir_all(&dir);
    let data_dir = dir.join("panel").join("data");
    fs::create_dir_all(&data_dir).unwrap();
    fs::write(
        data_dir.join("integration-state.json"),
        r#"{"connected":true,"updatedAt":1776429000000}"#,
    )
    .unwrap();

    let db_path = dir.join("shared-usage-cache-v1.db");
    let conn = Connection::open(&db_path).unwrap();
    conn.execute_batch(
        "CREATE TABLE usage_cache (db_path TEXT PRIMARY KEY, db_mtime_ms INTEGER NOT NULL, db_size_bytes INTEGER NOT NULL, wal_mtime_ms INTEGER NOT NULL, wal_size_bytes INTEGER NOT NULL, payload_json TEXT NOT NULL, updated_at_ms INTEGER NOT NULL);
         PRAGMA user_version = 1;",
    )
    .unwrap();
    conn.execute(
        "INSERT INTO usage_cache VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)",
        rusqlite::params![
            "/tmp/cid-1.sqlite",
            1000i64,
            2048i64,
            0i64,
            0i64,
            r#"[{"model":"Claude Sonnet 4.6","uncached":100,"cacheRead":900,"cacheWrite":0,"output":50}]"#,
            1776429005000i64
        ],
    )
    .unwrap();
    drop(conn);

    // Legacy user_version = 1 (< SHARED_CACHE_MIN_SNAPSHOT_USER_VERSION) cache must be rejected.
    assert!(read_sqlite_latest_usage(&db_path, false).is_none());

    // Pre-existing user_version = 2 cache must remain readable before a v3 sidecar write occurs.
    let conn = Connection::open(&db_path).unwrap();
    conn.execute_batch(&format!(
        "PRAGMA user_version = {};",
        pulse_core::shared_cache::SHARED_CACHE_MIN_SNAPSHOT_USER_VERSION
    ))
    .unwrap();
    drop(conn);

    let v2_rec = read_sqlite_latest_usage(&db_path, false).expect("v2 cache row must be accepted");
    assert_eq!(v2_rec.model.as_deref(), Some("Claude Sonnet 4.6"));
    assert_eq!(v2_rec.input_tokens, 100);
    assert_eq!(v2_rec.cache_read_tokens, 900);
    assert_eq!(v2_rec.output_tokens, 50);

    // Upgrade user_version to 3 (SHARED_CACHE_USER_VERSION) -> cache row continues to be served.
    let conn = Connection::open(&db_path).unwrap();
    conn.execute_batch(&format!(
        "PRAGMA user_version = {};",
        pulse_core::shared_cache::SHARED_CACHE_USER_VERSION
    ))
    .unwrap();
    drop(conn);

    let snap = read_snapshot_for_data_dir(&data_dir, Some(15), 1776429010000).unwrap();
    let norm = normalize(&snap).unwrap();
    assert_eq!(norm.model.as_deref(), Some("Claude Sonnet 4.6"));
    assert_eq!(norm.input_tokens, Some(100));
    assert_eq!(norm.cache_read_tokens, Some(900));
    assert_eq!(norm.output_tokens, Some(50));
    assert_eq!(norm.cache_rate.percentage, Some(90.0));
    assert_eq!(norm.cache_rate.basis.as_deref(), Some("sqlite-cache"));
    assert_eq!(norm.cache_rate.reason, None);

    let _ = fs::remove_dir_all(&dir);
}

#[test]
fn vertex_shell_env_resolves_pro_vertex_and_all_freshest() {
    let _lock = ENV_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let env_guard = EnvGuard::capture(&[
        "USERPROFILE",
        "HOME",
        "ANTIGRAVITY_EXECUTABLE_DATA_DIR",
        "PULSE_SHARED_CACHE_PATH",
    ]);

    let root = env::temp_dir().join(format!(
        "pulse-statusline-vertex-shell-{}",
        std::process::id()
    ));
    let _ = fs::remove_dir_all(&root);
    let vertex_home = root.join(".antigravity-vertex").join("home");
    let pro_data = root
        .join(".gemini")
        .join("antigravity")
        .join("sidecar_data")
        .join("antigravity-pulse")
        .join("panel")
        .join("data");
    let vertex_data = vertex_home
        .join(".gemini")
        .join("antigravity")
        .join("sidecar_data")
        .join("antigravity-pulse")
        .join("panel")
        .join("data");
    fs::create_dir_all(&pro_data).unwrap();
    fs::create_dir_all(&vertex_data).unwrap();

    env_guard.set("USERPROFILE", Some(vertex_home.as_os_str()));
    env_guard.set("HOME", Some(vertex_home.as_os_str()));
    env_guard.set("ANTIGRAVITY_EXECUTABLE_DATA_DIR", None);

    assert_eq!(resolve_instance_data_dir("pro"), Some(pro_data.clone()));
    assert_eq!(resolve_instance_data_dir("vertex"), Some(vertex_data.clone()));

    fs::write(
        pro_data.join("integration-state.json"),
        r#"{"connected":true,"updatedAt":1776429000000}"#,
    )
    .unwrap();
    fs::write(
        vertex_data.join("integration-state.json"),
        r#"{"connected":true,"updatedAt":1776429010000}"#,
    )
    .unwrap();

    let shared_db = root.join("shared-usage-cache-v1.db");
    env_guard.set("PULSE_SHARED_CACHE_PATH", Some(shared_db.as_os_str()));

    let pro_conv = root
        .join(".gemini")
        .join("antigravity")
        .join("conversations")
        .join("pro-conv.db");
    let vertex_conv = vertex_home
        .join(".gemini")
        .join("antigravity")
        .join("conversations")
        .join("vertex-conv.db");

    let conn = Connection::open(&shared_db).unwrap();
    conn.execute_batch(&format!(
        "CREATE TABLE usage_cache (db_path TEXT PRIMARY KEY, db_mtime_ms INTEGER NOT NULL, db_size_bytes INTEGER NOT NULL, wal_mtime_ms INTEGER NOT NULL, wal_size_bytes INTEGER NOT NULL, payload_json TEXT NOT NULL, updated_at_ms INTEGER NOT NULL);
         CREATE INDEX idx_usage_cache_updated_at ON usage_cache(updated_at_ms DESC, db_path);
         PRAGMA user_version = {};",
        pulse_core::shared_cache::SHARED_CACHE_USER_VERSION
    ))
    .unwrap();
    conn.execute(
        "INSERT INTO usage_cache VALUES (?1, 1000, 2048, 0, 0, ?2, ?3)",
        rusqlite::params![
            pro_conv.to_string_lossy().as_ref(),
            r#"[{"model":"Pro Model","uncached":111,"cacheRead":222,"cacheWrite":0,"output":33}]"#,
            1776429005000i64
        ],
    )
    .unwrap();
    conn.execute(
        "INSERT INTO usage_cache VALUES (?1, 1000, 2048, 0, 0, ?2, ?3)",
        rusqlite::params![
            vertex_conv.to_string_lossy().as_ref(),
            r#"[{"model":"Vertex Model","uncached":444,"cacheRead":555,"cacheWrite":0,"output":66}]"#,
            1776429020000i64
        ],
    )
    .unwrap();
    drop(conn);

    let now_ms = 1776429030000i64;
    let pro_norm = normalize(&read_snapshot_payload("pro", Some(15), now_ms).unwrap()).unwrap();
    assert_eq!(pro_norm.model.as_deref(), Some("Pro Model"));
    assert_eq!(pro_norm.input_tokens, Some(111));

    let vertex_norm =
        normalize(&read_snapshot_payload("vertex", Some(15), now_ms).unwrap()).unwrap();
    assert_eq!(vertex_norm.model.as_deref(), Some("Vertex Model"));
    assert_eq!(vertex_norm.input_tokens, Some(444));

    let all_vertex_fresher =
        normalize(&read_snapshot_payload("all", Some(15), now_ms).unwrap()).unwrap();
    assert_eq!(all_vertex_fresher.model.as_deref(), Some("Vertex Model"));
    assert_eq!(all_vertex_fresher.input_tokens, Some(444));

    let conn = Connection::open(&shared_db).unwrap();
    conn.execute(
        "UPDATE usage_cache SET updated_at_ms = ?1 WHERE db_path = ?2",
        rusqlite::params![1776429050000i64, pro_conv.to_string_lossy().as_ref()],
    )
    .unwrap();
    drop(conn);

    let all_pro_fresher =
        normalize(&read_snapshot_payload("all", Some(15), 1776429060000).unwrap()).unwrap();
    assert_eq!(all_pro_fresher.model.as_deref(), Some("Pro Model"));
    assert_eq!(all_pro_fresher.input_tokens, Some(111));

    let _ = fs::remove_dir_all(&root);
}

#[test]
fn vertex_row_not_starved_behind_over_32_newer_pro_rows() {
    let dir = env::temp_dir().join(format!(
        "pulse-statusline-no-limit32-{}",
        std::process::id()
    ));
    let _ = fs::remove_dir_all(&dir);
    fs::create_dir_all(&dir).unwrap();
    let db_path = dir.join("shared-usage-cache-v1.db");
    let conn = Connection::open(&db_path).unwrap();
    conn.execute_batch(&format!(
        "CREATE TABLE usage_cache (db_path TEXT PRIMARY KEY, db_mtime_ms INTEGER NOT NULL, db_size_bytes INTEGER NOT NULL, wal_mtime_ms INTEGER NOT NULL, wal_size_bytes INTEGER NOT NULL, payload_json TEXT NOT NULL, updated_at_ms INTEGER NOT NULL);
         CREATE INDEX idx_usage_cache_updated_at ON usage_cache(updated_at_ms DESC, db_path);
         PRAGMA user_version = {};",
        pulse_core::shared_cache::SHARED_CACHE_USER_VERSION
    ))
    .unwrap();
    conn.execute(
        "INSERT INTO usage_cache VALUES (?1, 1, 1, 0, 0, ?2, ?3)",
        rusqlite::params![
            r"C:\Users\Alice\.antigravity-vertex\home\.gemini\conversations\v-old.db",
            r#"[{"model":"Vertex Deep","uncached":77,"cacheRead":88,"cacheWrite":0,"output":9}]"#,
            1_700_000_000_000i64
        ],
    )
    .unwrap();
    for i in 0..45i64 {
        conn.execute(
            "INSERT INTO usage_cache VALUES (?1, 1, 1, 0, 0, ?2, ?3)",
            rusqlite::params![
                format!(r"C:\Users\Alice\.gemini\conversations\pro-{i}.db"),
                r#"[{"model":"Pro New","uncached":1,"cacheRead":2,"cacheWrite":0,"output":3}]"#,
                1_700_000_100_000i64 + i * 1_000
            ],
        )
        .unwrap();
    }
    drop(conn);

    let vertex_rec = read_sqlite_latest_usage(&db_path, true).expect("must find vertex row past 32");
    assert_eq!(vertex_rec.model.as_deref(), Some("Vertex Deep"));
    assert_eq!(vertex_rec.input_tokens, 77);
    assert_eq!(vertex_rec.cache_read_tokens, 88);

    let _ = fs::remove_dir_all(&dir);
}
