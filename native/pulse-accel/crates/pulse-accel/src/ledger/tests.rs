use std::fs;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::{SystemTime, UNIX_EPOCH};

use pulse_core::common::atomic_fs::read_cache_file_stamp;
use pulse_core::common::bin_codec::BinCursor;
use pulse_core::common::hash::sha256_hex;
use pulse_core::common::time::{
    civil_from_days, days_from_civil, format_date_ymd, format_iso_utc, week_start,
};
use serde_json::Value;
use sha2::{Digest, Sha256};

use crate::ledger::parser::{parse_ledger_doc_bytes, LedgerParseMode};
use crate::ledger::project_cache::{
    decode_project_binary_payload, release_project_mem_cache, MAX_DIR_SLOTS as PROJECT_MAX_DIR_SLOTS,
    PROJECT_CACHE_FILE, PROJECT_CACHE_MAGIC, PROJECT_CACHE_VERSION, PROJECT_DEDUP_VERSION,
    PROJECT_MEM_CACHE,
};
use crate::ledger::project_query::read_ledger_shared_project_summaries_json;
use crate::ledger::summary_cache::{
    join_background_persist, release_ledger_mem_cache, ASYNC_PERSIST_MIN_ENTRIES, LEDGER_CACHE_FILE,
    LEDGER_CACHE_MAGIC, LEDGER_MEM_CACHE, MAX_DIR_SLOTS,
};
use crate::ledger::summary_query::{query_usage_ledger_summary_json, LedgerSummaryQuery};
use crate::ledger::types::{
    date_ymd_hour_from_tz, validate_cached_sentinel_i64, PackedUsageRecord, RecordId,
    StringPoolBuilder, CACHE_TEST_LOCK, MAX_SAFE_INT, REC_FLAG_LEGACY, REC_FLAG_PARTIAL,
};

fn temp_dir(label: &str) -> PathBuf {
    static TEST_SEQ: AtomicU64 = AtomicU64::new(0);
    let n = TEST_SEQ.fetch_add(1, Ordering::Relaxed);
    let ts = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    let dir = std::env::temp_dir().join(format!(
        "pulse-accel-ledger-{label}-{}-{ts}-{n}",
        std::process::id()
    ));
    fs::create_dir_all(&dir).unwrap();
    dir
}

fn hex64(ch: char) -> String {
    std::iter::repeat_n(ch, 64).collect()
}

fn write_ledger_doc(
    dir: &Path,
    scope: &str,
    file_hash: &str,
    records_json: Value,
    extra: Option<(&str, Value)>,
) -> PathBuf {
    let scope_dir = dir.join(scope);
    fs::create_dir_all(&scope_dir).unwrap();
    let file_path = scope_dir.join(format!("{file_hash}.json"));
    let mut doc = serde_json::json!({
        "schema": 1,
        "account": scope,
        "records": records_json,
    });
    if let Some((k, v)) = extra {
        doc.as_object_mut().unwrap().insert(k.to_string(), v);
    }
    fs::write(&file_path, serde_json::to_vec(&doc).unwrap()).unwrap();
    file_path
}

fn write_raw_doc(dir: &Path, scope: &str, file_hash: &str, doc: Value) -> PathBuf {
    let scope_dir = dir.join(scope);
    fs::create_dir_all(&scope_dir).unwrap();
    let file_path = scope_dir.join(format!("{file_hash}.json"));
    fs::write(&file_path, serde_json::to_vec(&doc).unwrap()).unwrap();
    file_path
}

fn query_date_time_parts(query: &LedgerSummaryQuery, at_ms: i64) -> Option<(String, usize)> {
    let (y, m, d, hour) = date_ymd_hour_from_tz(
        query.fixed_offset_secs,
        query.tz_min_ms,
        query.tz_max_ms,
        query.tz_transitions.as_deref(),
        at_ms,
    )?;
    Some((format_date_ymd(y, m, d), hour))
}

#[test]
fn test_civil_dates_and_week_start() {
    assert_eq!(civil_from_days(0), (1970, 1, 1));
    assert_eq!(days_from_civil(1970, 1, 1), 0);
    assert_eq!(civil_from_days(days_from_civil(2026, 2, 28)), (2026, 2, 28));
    assert_eq!(civil_from_days(days_from_civil(2024, 2, 29)), (2024, 2, 29));
    assert_eq!(week_start("2026-10-11").as_deref(), Some("2026-10-05"));
    assert_eq!(week_start("2026-10-05").as_deref(), Some("2026-10-05"));
    assert_eq!(week_start("2026-01-01").as_deref(), Some("2025-12-29"));
    assert_eq!(
        format_iso_utc(1791684000000).as_deref(),
        Some("2026-10-11T02:00:00.000Z")
    );
}

#[test]
fn test_tz_transitions_lookup() {
    let query: LedgerSummaryQuery = serde_json::from_value(serde_json::json!({
        "directory": "/tmp/x",
        "scope": "all",
        "nowMs": 1770000000000i64,
        "today": "2026-06-01",
        "timeZone": "America/New_York",
        "source": "desktop-local",
        "knownAccounts": {},
        "tzMinMs": 1767225600000i64,
        "tzMaxMs": 1798761600000i64,
        "tzTransitions": [
            { "atMs": 1767225600000i64, "offsetSecs": -18000 },
            { "atMs": 1772953200000i64, "offsetSecs": -14400 },
            { "atMs": 1793512800000i64, "offsetSecs": -18000 }
        ]
    }))
    .unwrap();
    assert_eq!(
        query_date_time_parts(&query, 1768478400000),
        Some(("2026-01-15".to_string(), 7))
    );
    assert_eq!(
        query_date_time_parts(&query, 1781524800000),
        Some(("2026-06-15".to_string(), 8))
    );
    assert_eq!(query_date_time_parts(&query, 1700000000000), None);
}

#[test]
fn test_binary_cache_cold_warm_corrupt_dirty_and_delete() {
    let _lock = CACHE_TEST_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let dir = temp_dir("cache");
    let scope_a = hex64('a');
    let rid1 = hex64('1');
    let fhash1 = hex64('b');
    let rid2 = hex64('2');
    let fhash2 = hex64('c');

    let f1 = write_ledger_doc(
        &dir,
        &scope_a,
        &fhash1,
        serde_json::json!([{
            "id": rid1,
            "at": 1791684000000i64,
            "model": "Gemini 3.8",
            "uncached": 100,
            "cacheRead": 900,
            "cacheWrite": 20,
            "output": 80,
            "partial": false,
            "timeBasis": "planner-created"
        }]),
        None,
    );
    let f2 = write_ledger_doc(
        &dir,
        &scope_a,
        &fhash2,
        serde_json::json!([{
            "id": rid2,
            "at": null,
            "model": "Gemini 3.8",
            "uncached": 50,
            "cacheRead": 0,
            "cacheWrite": 0,
            "output": 50,
            "partial": true,
            "timeBasis": "unknown"
        }]),
        None,
    );

    let base_query = serde_json::json!({
        "directory": dir.to_string_lossy(),
        "scope": scope_a,
        "nowMs": 1791684000000i64,
        "today": "2026-10-11",
        "timeZone": "Asia/Shanghai",
        "source": "desktop-local",
        "knownAccounts": {},
        "fixedOffsetSecs": 28800,
        "dirtyRelPaths": []
    });

    let out1: Value =
        serde_json::from_str(&query_usage_ledger_summary_json(&base_query.to_string()).unwrap())
            .unwrap();
    assert_eq!(out1["totalTokens"], 1200);
    assert_eq!(out1["todayTokens"], 1100);
    assert_eq!(out1["unknownTokens"], 100);
    assert_eq!(out1["unknownRequests"], 1);
    assert_eq!(out1["partialRequests"], 1);
    assert_eq!(out1["requests"], 2);
    assert_eq!(out1["todayHours"][10], 1100);
    assert_eq!(out1["todayHourRequests"][10], 1);
    assert_eq!(out1["days"][0]["hourRequests"][10], 1);
    assert_eq!(out1["todayHourRequests"][0], 0);
    assert_eq!(out1["todayHourModels"]["10"]["Gemini 3.8"]["uncached"], 100);
    assert_eq!(out1["todayHourModels"]["10"]["Gemini 3.8"]["cacheRead"], 900);
    assert_eq!(out1["todayHourModels"]["10"]["Gemini 3.8"]["cacheWrite"], 20);
    assert_eq!(out1["todayHourModels"]["10"]["Gemini 3.8"]["output"], 80);
    assert_eq!(out1["todayHourModels"]["10"]["Gemini 3.8"]["total"], 1100);
    assert_eq!(out1["todayHourModels"]["10"]["Gemini 3.8"]["requests"], 1);
    assert_eq!(out1["days"][0]["hourModels"]["10"]["Gemini 3.8"]["total"], 1100);
    assert!(out1["todayHourModels"].get("0").is_none());
    assert!(dir.join(LEDGER_CACHE_FILE).exists());

    fs::write(dir.join(LEDGER_CACHE_FILE), b"BADMAGIC").unwrap();
    let out2: Value =
        serde_json::from_str(&query_usage_ledger_summary_json(&base_query.to_string()).unwrap())
            .unwrap();
    assert_eq!(out2["totalTokens"], 1200);

    write_ledger_doc(
        &dir,
        &scope_a,
        &fhash1,
        serde_json::json!([{
            "id": rid1,
            "at": 1791684000000i64,
            "model": "Gemini 3.8",
            "uncached": 200,
            "cacheRead": 800,
            "cacheWrite": 20,
            "output": 90,
            "partial": false,
            "timeBasis": "planner-created"
        }]),
        None,
    );
    let mut dirty_query = base_query.clone();
    dirty_query["dirtyRelPaths"] = serde_json::json!([format!("{scope_a}/{fhash1}.json")]);
    let out3: Value =
        serde_json::from_str(&query_usage_ledger_summary_json(&dirty_query.to_string()).unwrap())
            .unwrap();
    assert_eq!(out3["totalTokens"], 1210);

    fs::remove_file(&f2).unwrap();
    fs::write(&f1, b"{broken").unwrap();
    let mut dirty_query2 = base_query.clone();
    dirty_query2["dirtyRelPaths"] = serde_json::json!([format!("{scope_a}/{fhash1}.json")]);
    let out4: Value =
        serde_json::from_str(&query_usage_ledger_summary_json(&dirty_query2.to_string()).unwrap())
            .unwrap();
    assert_eq!(out4["totalTokens"], 0);
    assert_eq!(out4["unreadableFiles"], 1);
    assert_eq!(out4["requests"], 0);

    let _ = fs::remove_dir_all(&dir);
}

#[test]
fn test_parallel_dirty_and_multi_account_ownership_and_manual() {
    let _lock = CACHE_TEST_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let dir = temp_dir("multi");
    let scope_a = hex64('a');
    let scope_b = hex64('b');
    let shared_conv = "33333333-3333-3333-3333-333333333333";
    let shared_hash = sha256_hex(shared_conv);
    let shared_rid = hex64('9');

    fs::write(
        dir.join("accounts-v1.json"),
        serde_json::json!({
            "schema": 1,
            "accounts": {
                scope_a.clone(): { "email": "alpha@example.test", "primary": true },
                scope_b.clone(): { "email": "beta@example.test", "primary": false }
            }
        })
        .to_string(),
    )
    .unwrap();
    fs::write(
        dir.join("ownership-v1.json"),
        serde_json::json!({ shared_conv: scope_b.clone() }).to_string(),
    )
    .unwrap();

    for sc in [&scope_a, &scope_b] {
        write_ledger_doc(
            &dir,
            sc,
            &shared_hash,
            serde_json::json!([{
                "id": shared_rid,
                "at": 1791684000000i64,
                "model": "Gemini 2.5 Pro",
                "uncached": 500,
                "cacheRead": 0,
                "cacheWrite": 0,
                "output": 50,
                "partial": false,
                "timeBasis": "request-start"
            }]),
            None,
        );
    }

    for i in 0..12u8 {
        let h = format!("{:064x}", i + 10);
        let rid = format!("{:064x}", i + 100);
        write_ledger_doc(
            &dir,
            &scope_a,
            &h,
            serde_json::json!([{
                "id": rid,
                "at": 1791684000000i64,
                "model": "Gemini 2.5 Pro",
                "uncached": 10,
                "cacheRead": 0,
                "cacheWrite": 0,
                "output": 0,
                "partial": false,
                "timeBasis": "request-start"
            }]),
            None,
        );
    }

    let man_hash = hex64('f');
    write_ledger_doc(
        &dir,
        &scope_a,
        &man_hash,
        serde_json::json!([{
            "id": man_hash,
            "at": 1791687600000i64,
            "model": "manual-m",
            "uncached": 40,
            "cacheRead": 0,
            "cacheWrite": 0,
            "output": 10,
            "partial": false,
            "timeBasis": "request-start"
        }]),
        Some((
            "metadata",
            serde_json::json!({
                "source": "remote-manual",
                "timestamp": 1791687600000i64,
                "model": "manual-m",
                "tokens": { "prompt": 40, "candidates": 10, "total": 50 },
                "projectName": "Proj",
                "note": "Test"
            }),
        )),
    );

    let query_all = serde_json::json!({
        "directory": dir.to_string_lossy(),
        "scope": "all",
        "nowMs": 1791687600000i64,
        "today": "2026-10-11",
        "timeZone": "Asia/Shanghai",
        "source": "desktop-local",
        "knownAccounts": {},
        "fixedOffsetSecs": 28800,
        "dirtyRelPaths": []
    });
    let out_all: Value =
        serde_json::from_str(&query_usage_ledger_summary_json(&query_all.to_string()).unwrap())
            .unwrap();
    assert_eq!(out_all["totalTokens"], 550 + 120 + 50);
    assert_eq!(out_all["legacyTokens"], 0);
    assert_eq!(out_all["manualEntries"].as_array().unwrap().len(), 1);
    assert_eq!(out_all["manualEntries"][0]["projectName"], "Proj");

    let mut query_a = query_all.clone();
    query_a["scope"] = Value::String(scope_a.clone());
    let out_a: Value =
        serde_json::from_str(&query_usage_ledger_summary_json(&query_a.to_string()).unwrap())
            .unwrap();
    assert_eq!(out_a["totalTokens"], 170);

    let mut query_b = query_all.clone();
    query_b["scope"] = Value::String(scope_b.clone());
    let out_b: Value =
        serde_json::from_str(&query_usage_ledger_summary_json(&query_b.to_string()).unwrap())
            .unwrap();
    assert_eq!(out_b["totalTokens"], 550);

    let mut query_bad_fb = query_all.clone();
    query_bad_fb["scope"] = Value::String("all".to_string());
    query_bad_fb["fallbackScope"] = Value::String("非ASCII/../bad_scope".to_string());
    let out_bad_fb: Value =
        serde_json::from_str(&query_usage_ledger_summary_json(&query_bad_fb.to_string()).unwrap())
            .unwrap();
    assert_eq!(out_bad_fb["totalTokens"], 720);

    assert!(validate_cached_sentinel_i64(MAX_SAFE_INT + 1).is_none());
    assert!(validate_cached_sentinel_i64(-2).is_none());
    assert_eq!(validate_cached_sentinel_i64(-1), Some(-1));
    assert_eq!(validate_cached_sentinel_i64(42), Some(42));

    let _ = fs::remove_dir_all(&dir);
}

#[test]
fn test_in_mem_ledger_cache_invalidation() {
    let _lock = CACHE_TEST_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let dir = temp_dir("mem-cache");
    let scope_a = hex64('a');
    let rid1 = hex64('1');
    let fhash1 = hex64('b');
    let cache_path = dir.join(LEDGER_CACHE_FILE);

    let f1 = write_ledger_doc(
        &dir,
        &scope_a,
        &fhash1,
        serde_json::json!([{
            "id": rid1,
            "at": 1791684000000i64,
            "model": "Gemini 3.8",
            "uncached": 100,
            "cacheRead": 200,
            "cacheWrite": 0,
            "output": 50,
            "partial": false
        }]),
        None,
    );

    let query = serde_json::json!({
        "directory": dir.to_string_lossy(),
        "scope": scope_a,
        "nowMs": 1791684000000i64,
        "today": "2026-10-11",
        "timeZone": "Asia/Shanghai",
        "source": "desktop-local",
        "knownAccounts": {},
        "fixedOffsetSecs": 28800,
        "dirtyRelPaths": []
    });

    let out1: Value =
        serde_json::from_str(&query_usage_ledger_summary_json(&query.to_string()).unwrap())
            .unwrap();
    assert_eq!(out1["totalTokens"], 350);
    let stamp1 = read_cache_file_stamp(&cache_path);
    assert!(stamp1.0.is_some() && stamp1.1.is_some());

    let out2: Value =
        serde_json::from_str(&query_usage_ledger_summary_json(&query.to_string()).unwrap())
            .unwrap();
    assert_eq!(out2["totalTokens"], 350);
    assert_eq!(read_cache_file_stamp(&cache_path), stamp1);

    fs::write(&cache_path, b"BAD").unwrap();
    let out3: Value =
        serde_json::from_str(&query_usage_ledger_summary_json(&query.to_string()).unwrap())
            .unwrap();
    assert_eq!(out3["totalTokens"], 350);
    let bin_bytes = fs::read(&cache_path).unwrap();
    assert_eq!(&bin_bytes[..8], LEDGER_CACHE_MAGIC);

    fs::remove_file(&cache_path).unwrap();
    let out4: Value =
        serde_json::from_str(&query_usage_ledger_summary_json(&query.to_string()).unwrap())
            .unwrap();
    assert_eq!(out4["totalTokens"], 350);
    assert!(cache_path.exists());

    write_ledger_doc(
        &dir,
        &scope_a,
        &fhash1,
        serde_json::json!([{
            "id": rid1,
            "at": 1791684000000i64,
            "model": "Gemini 3.8",
            "uncached": 1000,
            "cacheRead": 200,
            "cacheWrite": 0,
            "output": 50,
            "partial": false
        }]),
        None,
    );
    let out5: Value =
        serde_json::from_str(&query_usage_ledger_summary_json(&query.to_string()).unwrap())
            .unwrap();
    assert_eq!(out5["totalTokens"], 1250);

    fs::remove_file(&f1).unwrap();
    let out6: Value =
        serde_json::from_str(&query_usage_ledger_summary_json(&query.to_string()).unwrap())
            .unwrap();
    assert_eq!(out6["totalTokens"], 0);
    assert_eq!(out6["requests"], 0);

    let _ = fs::remove_dir_all(&dir);
}

#[test]
fn test_in_mem_snapshot_cache_invalidation_and_updated_at() {
    let _lock = CACHE_TEST_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let dir = temp_dir("snap-cache");
    let scope_a = hex64('a');
    let scope_b = hex64('b');
    let shared_conv = "44444444-4444-4444-8444-444444444444";
    let shared_hash = sha256_hex(shared_conv);
    let shared_rid = hex64('9');

    fs::write(
        dir.join("accounts-v1.json"),
        serde_json::json!({
            "schema": 1,
            "accounts": {
                scope_a.clone(): { "email": "alpha-1@example.test", "primary": true },
                scope_b.clone(): { "email": "beta-1@example.test", "primary": false }
            }
        })
        .to_string(),
    )
    .unwrap();
    fs::write(
        dir.join("ownership-v1.json"),
        serde_json::json!({ shared_conv: scope_a.clone() }).to_string(),
    )
    .unwrap();

    for sc in [&scope_a, &scope_b] {
        write_ledger_doc(
            &dir,
            sc,
            &shared_hash,
            serde_json::json!([{
                "id": shared_rid,
                "at": 1791684000000i64,
                "model": "Gemini 3.8",
                "uncached": 300,
                "cacheRead": 0,
                "cacheWrite": 0,
                "output": 50,
                "partial": false
            }]),
            None,
        );
    }

    let mut base_query = serde_json::json!({
        "directory": dir.to_string_lossy(),
        "scope": scope_a.clone(),
        "nowMs": 1791684000000i64,
        "today": "2026-10-11",
        "timeZone": "Asia/Shanghai",
        "source": "desktop-local",
        "knownAccounts": {},
        "fixedOffsetSecs": 28800,
        "dirtyRelPaths": []
    });

    let out1: Value =
        serde_json::from_str(&query_usage_ledger_summary_json(&base_query.to_string()).unwrap())
            .unwrap();
    assert_eq!(out1["totalTokens"], 350);
    assert_eq!(out1["todayTokens"], 350);
    assert_eq!(out1["updatedAt"], "2026-10-11T02:00:00.000Z");
    assert_eq!(out1["userMeta"][&scope_a]["email"], "alpha-1@example.test");

    base_query["nowMs"] = serde_json::json!(1791687600000i64);
    let out_warm: Value =
        serde_json::from_str(&query_usage_ledger_summary_json(&base_query.to_string()).unwrap())
            .unwrap();
    assert_eq!(out_warm["updatedAt"], "2026-10-11T03:00:00.000Z");
    assert_eq!(out_warm["totalTokens"], 350);
    assert_eq!(out_warm["userMeta"][&scope_a]["email"], "alpha-1@example.test");

    fs::write(
        dir.join("accounts-v1.json"),
        serde_json::json!({
            "schema": 1,
            "accounts": {
                scope_a.clone(): { "email": "alpha-2@example.test", "primary": true },
                scope_b.clone(): { "email": "beta-1@example.test", "primary": false }
            }
        })
        .to_string(),
    )
    .unwrap();
    let out_acc: Value =
        serde_json::from_str(&query_usage_ledger_summary_json(&base_query.to_string()).unwrap())
            .unwrap();
    assert_eq!(out_acc["userMeta"][&scope_a]["email"], "alpha-2@example.test");

    fs::write(
        dir.join("ownership-v1.json"),
        serde_json::json!({ shared_conv: scope_b.clone() }).to_string(),
    )
    .unwrap();
    let out_own: Value =
        serde_json::from_str(&query_usage_ledger_summary_json(&base_query.to_string()).unwrap())
            .unwrap();
    assert_eq!(out_own["totalTokens"], 0);

    let mut q_all = base_query.clone();
    q_all["scope"] = Value::String("all".to_string());
    let out_all: Value =
        serde_json::from_str(&query_usage_ledger_summary_json(&q_all.to_string()).unwrap())
            .unwrap();
    assert_eq!(out_all["totalTokens"], 350);
    assert_eq!(out_all["todayTokens"], 350);

    let mut q_today = q_all.clone();
    q_today["today"] = Value::String("2026-10-12".to_string());
    let out_today: Value =
        serde_json::from_str(&query_usage_ledger_summary_json(&q_today.to_string()).unwrap())
            .unwrap();
    assert_eq!(out_today["totalTokens"], 350);
    assert_eq!(out_today["todayTokens"], 0);

    fs::remove_file(dir.join("accounts-v1.json")).unwrap();
    let mut q_known1 = q_all.clone();
    q_known1["knownAccounts"] = serde_json::json!({
        scope_b.clone(): { "email": "beta-known-1@example.test" }
    });
    let out_k1: Value =
        serde_json::from_str(&query_usage_ledger_summary_json(&q_known1.to_string()).unwrap())
            .unwrap();
    assert_eq!(out_k1["userMeta"][&scope_b]["email"], "beta-known-1@example.test");

    let mut q_known2 = q_all.clone();
    q_known2["knownAccounts"] = serde_json::json!({
        scope_b.clone(): { "email": "beta-known-2@example.test" }
    });
    let out_k2: Value =
        serde_json::from_str(&query_usage_ledger_summary_json(&q_known2.to_string()).unwrap())
            .unwrap();
    assert_eq!(out_k2["userMeta"][&scope_b]["email"], "beta-known-2@example.test");

    let _ = fs::remove_dir_all(&dir);
}

#[test]
fn test_compact_record_id_flags_sentinels_and_interning() {
    let hex_id = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";
    let rid_sha = RecordId::from_str_id(hex_id);
    assert!(matches!(rid_sha, RecordId::Sha256(_)));
    assert_eq!(rid_sha.to_string_id(), hex_id);

    let upper_id = "0123456789ABCDEF0123456789abcdef0123456789abcdef0123456789abcdef";
    let rid_raw = RecordId::from_str_id(upper_id);
    assert!(matches!(rid_raw, RecordId::Raw(_)));
    assert_eq!(rid_raw.to_string_id(), upper_id);

    let mut bin_out = Vec::new();
    rid_sha.write_bin_str(&mut bin_out);
    let mut cur = BinCursor::new(&bin_out);
    assert_eq!(cur.read_str_ref(), Some(hex_id));

    let mut pool = StringPoolBuilder::new();
    let idx1 = pool.intern("Gemini 3.8 Flash").unwrap();
    let idx2 = pool.intern("Claude 4.5 Sonnet").unwrap();
    let idx1_again = pool.intern("Gemini 3.8 Flash").unwrap();
    assert_eq!(idx1, idx1_again);
    assert_ne!(idx1, idx2);
    let finalized = pool.into_pool();
    assert_eq!(finalized, vec!["Gemini 3.8 Flash", "Claude 4.5 Sonnet"]);

    let rec = PackedUsageRecord {
        id: rid_sha,
        at: -1,
        uncached: -1,
        cache_read: 120,
        cache_write: -1,
        output: 30,
        model_idx: idx1,
        flags: REC_FLAG_PARTIAL | REC_FLAG_LEGACY,
    };
    assert_eq!(rec.sum(), 150);
    assert!(rec.is_partial());
    assert!(rec.is_legacy());
    assert_eq!(validate_cached_sentinel_i64(-1), Some(-1));
    assert_eq!(validate_cached_sentinel_i64(0), Some(0));
    assert!(validate_cached_sentinel_i64(-2).is_none());
    assert!(validate_cached_sentinel_i64(MAX_SAFE_INT + 1).is_none());
}

#[test]
fn test_unified_streaming_parser_modes() {
    let scope_a = hex64('a');
    let rid = hex64('1');
    let bytes = serde_json::to_vec(&serde_json::json!({
        "schema": 1,
        "account": scope_a,
        "id": "conv-stream",
        "records": [
            { "id": rid, "at": 1000, "model": "m", "uncached": 10, "cacheRead": 0, "cacheWrite": 0, "output": 5 },
            { "id": rid, "at": 2000, "model": "m", "uncached": 50, "cacheRead": 0, "cacheWrite": 0, "output": 5 },
            { "id": "bad", "at": 3000, "model": "m", "uncached": 1, "cacheRead": 0, "cacheWrite": 0, "output": 0 }
        ]
    }))
    .unwrap();

    let proj = parse_ledger_doc_bytes(&scope_a, &bytes, LedgerParseMode::ProjectCache).unwrap();
    assert!(proj.schema_ok && proj.account_ok && proj.has_records && !proj.all_rows_valid);
    assert_eq!(proj.records.len(), 1); // intra-file dedup keeps higher sum (55)
    assert_eq!(proj.records[0].uncached, 50);
    assert_eq!(proj.min_at, Some(1000));

    let strict = parse_ledger_doc_bytes(&scope_a, &bytes, LedgerParseMode::SharedDedup).unwrap();
    assert!(!strict.all_rows_valid);
}

#[test]
fn test_release_ledger_mem_cache_soft_snapshot_hit_reload_and_full() {
    let _lock = CACHE_TEST_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    release_ledger_mem_cache("full");

    let dir = temp_dir("release-modes");
    let scope_a = hex64('a');
    let rid1 = hex64('1');
    let rid2 = hex64('2');
    let fhash1 = hex64('b');
    let fhash2 = hex64('c');

    let f1 = write_ledger_doc(
        &dir,
        &scope_a,
        &fhash1,
        serde_json::json!([{
            "id": rid1,
            "at": 1791684000000i64,
            "model": "Gemini 3.8",
            "uncached": 100,
            "cacheRead": 200,
            "cacheWrite": 0,
            "output": 50,
            "partial": false
        }]),
        None,
    );

    let mut query = serde_json::json!({
        "directory": dir.to_string_lossy(),
        "scope": scope_a,
        "nowMs": 1791684000000i64,
        "today": "2026-10-11",
        "timeZone": "Asia/Shanghai",
        "source": "desktop-local",
        "knownAccounts": {},
        "fixedOffsetSecs": 28800,
        "dirtyRelPaths": []
    });

    let out1: Value =
        serde_json::from_str(&query_usage_ledger_summary_json(&query.to_string()).unwrap())
            .unwrap();
    assert_eq!(out1["totalTokens"], 350);

    let dir_str = dir.to_string_lossy().to_string();
    {
        let guard = LEDGER_MEM_CACHE.lock().unwrap_or_else(|e| e.into_inner());
        let c = guard.iter().find(|c| c.directory == dir_str).unwrap();
        assert!(!c.soft_released);
        assert!(!c.entries.is_empty());
        assert_eq!(c.model_pool, vec!["Gemini 3.8".to_string()]);
        assert_eq!(c.scope_pool, vec![scope_a.clone()]);
    }

    assert!(release_ledger_mem_cache("soft"));
    assert!(!release_ledger_mem_cache("soft"));
    assert!(!release_ledger_mem_cache("invalid"));

    {
        let guard = LEDGER_MEM_CACHE.lock().unwrap_or_else(|e| e.into_inner());
        let c = guard.iter().find(|c| c.directory == dir_str).unwrap();
        assert!(c.soft_released);
        assert!(c.entries.is_empty());
        assert!(c.model_pool.is_empty());
        assert!(c.scope_pool.is_empty());
        assert!(c.last_snapshot.is_some());
        assert_eq!(
            c.file_stamps.get(scope_a.as_str()).map(|m| m.len()).unwrap_or(0),
            1
        );
    }

    query["nowMs"] = serde_json::json!(1791687600000i64);
    let out_soft_hit: Value =
        serde_json::from_str(&query_usage_ledger_summary_json(&query.to_string()).unwrap())
            .unwrap();
    assert_eq!(out_soft_hit["totalTokens"], 350);
    assert_eq!(out_soft_hit["updatedAt"], "2026-10-11T03:00:00.000Z");

    {
        let guard = LEDGER_MEM_CACHE.lock().unwrap_or_else(|e| e.into_inner());
        let c = guard.iter().find(|c| c.directory == dir_str).unwrap();
        assert!(c.soft_released, "unchanged disk must stay soft-released on snapshot hit");
        assert!(c.entries.is_empty());
    }

    let mut q_day2 = query.clone();
    q_day2["today"] = serde_json::json!("2026-10-12");
    let out_reloaded_bin: Value =
        serde_json::from_str(&query_usage_ledger_summary_json(&q_day2.to_string()).unwrap())
            .unwrap();
    assert_eq!(out_reloaded_bin["totalTokens"], 350);
    assert_eq!(out_reloaded_bin["todayTokens"], 0);
    {
        let guard = LEDGER_MEM_CACHE.lock().unwrap_or_else(|e| e.into_inner());
        let c = guard.iter().find(|c| c.directory == dir_str).unwrap();
        assert!(!c.soft_released);
        assert!(!c.entries.is_empty());
    }

    assert!(release_ledger_mem_cache("soft"));
    write_ledger_doc(
        &dir,
        &scope_a,
        &fhash2,
        serde_json::json!([{
            "id": rid2,
            "at": 1791684000000i64,
            "model": "Claude 4.5",
            "uncached": 40,
            "cacheRead": 0,
            "cacheWrite": 0,
            "output": 10,
            "partial": false
        }]),
        None,
    );
    let out_disk_add: Value =
        serde_json::from_str(&query_usage_ledger_summary_json(&query.to_string()).unwrap())
            .unwrap();
    assert_eq!(out_disk_add["totalTokens"], 400);
    assert_eq!(out_disk_add["requests"], 2);

    assert!(release_ledger_mem_cache("soft"));
    write_ledger_doc(
        &dir,
        &scope_a,
        &fhash1,
        serde_json::json!([{
            "id": rid1,
            "at": 1791684000000i64,
            "model": "Gemini 3.8",
            "uncached": 500,
            "cacheRead": 200,
            "cacheWrite": 0,
            "output": 50,
            "partial": false
        }]),
        None,
    );
    let mut q_dirty = query.clone();
    q_dirty["dirtyRelPaths"] = serde_json::json!([format!("{scope_a}/{fhash1}.json")]);
    let out_dirty: Value =
        serde_json::from_str(&query_usage_ledger_summary_json(&q_dirty.to_string()).unwrap())
            .unwrap();
    assert_eq!(out_dirty["totalTokens"], 800);

    assert!(release_ledger_mem_cache("soft"));
    fs::remove_file(&f1).unwrap();
    let out_del: Value =
        serde_json::from_str(&query_usage_ledger_summary_json(&query.to_string()).unwrap())
            .unwrap();
    assert_eq!(out_del["totalTokens"], 50);

    assert!(release_ledger_mem_cache("full"));
    assert!(!release_ledger_mem_cache("full"));
    assert!(LEDGER_MEM_CACHE
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .is_empty());

    let out_after_full: Value =
        serde_json::from_str(&query_usage_ledger_summary_json(&query.to_string()).unwrap())
            .unwrap();
    assert_eq!(out_after_full["totalTokens"], 50);

    release_ledger_mem_cache("full");
    let _ = fs::remove_dir_all(&dir);
}

#[test]
fn test_project_ledger_cold_warm_dirty_corrupt_and_delete() {
    let _lock = CACHE_TEST_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    release_project_mem_cache();
    let dir = temp_dir("proj-cache");
    let scope_a = hex64('a');
    let fhash1 = hex64('b');
    let fhash2 = hex64('c');
    let fhash_bad = hex64('d');
    let fhash_norec = hex64('e');
    let rid1 = hex64('1');

    let f1 = write_raw_doc(
        &dir,
        &scope_a,
        &fhash1,
        serde_json::json!({
            "schema": 99,
            "account": "unrelated-account",
            "id": "conv-1",
            "metadata": {
                "source": "remote-manual",
                "projectName": "AlphaProj",
                "note": "Initial note"
            },
            "records": [{
                "id": rid1,
                "at": 1791684000000i64,
                "model": "Gemini 3.8",
                "uncached": 100,
                "cacheRead": 900,
                "cacheWrite": 20,
                "output": 80
            }]
        }),
    );
    let f2 = write_raw_doc(
        &dir,
        &scope_a,
        &fhash2,
        serde_json::json!({
            "records": [{
                "id": hex64('2'),
                "at": null,
                "model": "Gemini 3.8",
                "uncached": 50,
                "cacheRead": null,
                "cacheWrite": 0,
                "output": 25
            }]
        }),
    );
    let scope_dir = dir.join(&scope_a);
    fs::write(scope_dir.join(format!("{fhash_bad}.json")), b"{broken").unwrap();
    write_raw_doc(&dir, &scope_a, &fhash_norec, serde_json::json!({ "id": "x" }));

    let base_query = serde_json::json!({
        "directory": dir.to_string_lossy(),
        "scope": scope_a,
        "timeZone": "Asia/Shanghai",
        "fixedOffsetSecs": 28800,
        "zeroAtDate": "1970-01-01",
        "includeAll": true,
        "dirtyRelPaths": []
    });

    let out1: Value = serde_json::from_str(
        &read_ledger_shared_project_summaries_json(&base_query.to_string()).unwrap(),
    )
    .unwrap();
    assert_eq!(out1["scope"], scope_a);
    assert_eq!(out1["timeZone"], "Asia/Shanghai");
    let files1 = out1["files"].as_array().unwrap();
    assert_eq!(files1.len(), 2);

    let f1_out = files1.iter().find(|f| f["fileHash"] == fhash1).unwrap();
    assert_eq!(f1_out["docId"], "conv-1");
    assert_eq!(f1_out["source"], "remote-manual");
    assert_eq!(f1_out["projectName"], "AlphaProj");
    assert_eq!(f1_out["note"], "Initial note");
    assert_eq!(f1_out["days"][0]["date"], "2026-10-11");
    assert_eq!(f1_out["days"][0]["uncached"], 100);
    assert_eq!(f1_out["days"][0]["cacheRead"], 900);
    assert_eq!(f1_out["days"][0]["cacheWrite"], 20);
    assert_eq!(f1_out["days"][0]["output"], 80);
    assert_eq!(f1_out["days"][0]["requests"], 1);
    assert_eq!(f1_out["days"][0]["maxAt"], 1791684000000i64);

    let f2_out = files1.iter().find(|f| f["fileHash"] == fhash2).unwrap();
    assert_eq!(f2_out["docId"], "");
    assert_eq!(f2_out["source"], "");
    assert_eq!(f2_out["days"].as_array().unwrap().len(), 0);
    assert_eq!(f2_out["unknown"]["uncached"], 50);
    assert_eq!(f2_out["unknown"]["cacheRead"], 0);
    assert_eq!(f2_out["unknown"]["cacheWrite"], 0);
    assert_eq!(f2_out["unknown"]["output"], 25);
    assert_eq!(f2_out["unknown"]["requests"], 1);
    assert!(f1_out.get("unknown").is_none());

    let cache_path = dir.join(PROJECT_CACHE_FILE);
    assert!(cache_path.exists());
    assert!(!dir.join("ledger-compact-v1.bin").exists());
    let bin_bytes = fs::read(&cache_path).unwrap();
    assert_eq!(&bin_bytes[..8], PROJECT_CACHE_MAGIC);
    let stamp1 = read_cache_file_stamp(&cache_path);

    let out_warm: Value = serde_json::from_str(
        &read_ledger_shared_project_summaries_json(&base_query.to_string()).unwrap(),
    )
    .unwrap();
    assert_eq!(out_warm, out1);
    assert_eq!(read_cache_file_stamp(&cache_path), stamp1);

    fs::write(&cache_path, b"BADMAGIC").unwrap();
    let out_rebuilt: Value = serde_json::from_str(
        &read_ledger_shared_project_summaries_json(&base_query.to_string()).unwrap(),
    )
    .unwrap();
    assert_eq!(out_rebuilt, out1);

    fs::remove_file(&cache_path).unwrap();
    let out_recreated: Value = serde_json::from_str(
        &read_ledger_shared_project_summaries_json(&base_query.to_string()).unwrap(),
    )
    .unwrap();
    assert_eq!(out_recreated, out1);
    assert!(cache_path.exists());

    write_raw_doc(
        &dir,
        &scope_a,
        &fhash1,
        serde_json::json!({
            "schema": 99,
            "account": "unrelated-account",
            "id": "conv-1",
            "metadata": {
                "source": "remote-manual",
                "projectName": "AlphaProj",
                "note": "Initial note"
            },
            "records": [{
                "id": rid1,
                "at": 1791684000000i64,
                "model": "Gemini 3.8",
                "uncached": 200,
                "cacheRead": 800,
                "cacheWrite": 20,
                "output": 90
            }]
        }),
    );
    let mut dirty_query = base_query.clone();
    dirty_query["dirtyRelPaths"] = serde_json::json!([format!("{scope_a}/{fhash1}.json")]);
    let out_dirty: Value = serde_json::from_str(
        &read_ledger_shared_project_summaries_json(&dirty_query.to_string()).unwrap(),
    )
    .unwrap();
    let f1_dirty = out_dirty["files"]
        .as_array()
        .unwrap()
        .iter()
        .find(|f| f["fileHash"] == fhash1)
        .unwrap();
    assert_eq!(f1_dirty["days"][0]["uncached"], 200);
    assert_eq!(f1_dirty["days"][0]["output"], 90);

    fs::remove_file(&f2).unwrap();
    fs::write(&f1, b"{broken").unwrap();
    let mut dirty_query2 = base_query.clone();
    dirty_query2["dirtyRelPaths"] = serde_json::json!([format!("{scope_a}/{fhash1}.json")]);
    let out_after_del: Value = serde_json::from_str(
        &read_ledger_shared_project_summaries_json(&dirty_query2.to_string()).unwrap(),
    )
    .unwrap();
    assert_eq!(out_after_del["files"].as_array().unwrap().len(), 0);

    let _ = fs::remove_dir_all(&dir);
}

#[test]
fn test_project_ledger_valid_row_filtering_and_at_edge_cases() {
    let _lock = CACHE_TEST_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    release_project_mem_cache();
    let dir = temp_dir("proj-rows");
    let scope_a = hex64('a');
    let fhash = hex64('b');
    let emoji_61: String = std::iter::repeat_n('😀', 61).collect();
    let emoji_60: String = std::iter::repeat_n('😀', 60).collect();

    write_raw_doc(
        &dir,
        &scope_a,
        &fhash,
        serde_json::json!({
            "id": 12345,
            "metadata": { "source": null, "projectName": "P", "note": 42 },
            "records": [
                null,
                "not-an-object",
                [1, 2],
                { "id": "short", "at": 1791684000000i64, "model": "m", "uncached": 10, "cacheRead": 0, "cacheWrite": 0, "output": 0 },
                { "id": hex64('1'), "at": 1791684000000i64, "model": emoji_61, "uncached": 10, "cacheRead": 0, "cacheWrite": 0, "output": 0 },
                { "id": hex64('2'), "at": -1, "model": "m", "uncached": 10, "cacheRead": 0, "cacheWrite": 0, "output": 0 },
                { "id": hex64('3'), "at": 1.5, "model": "m", "uncached": 10, "cacheRead": 0, "cacheWrite": 0, "output": 0 },
                { "id": hex64('4'), "at": 9007199254740992i64, "model": "m", "uncached": 10, "cacheRead": 0, "cacheWrite": 0, "output": 0 },
                { "id": hex64('5'), "at": 0, "model": "m", "uncached": 10, "cacheRead": 0, "cacheWrite": 0 },
                { "id": hex64('6'), "at": null, "model": emoji_60, "uncached": 30, "cacheRead": null, "cacheWrite": 5, "output": 10 },
                { "id": hex64('7'), "at": 0, "model": "m", "uncached": 20, "cacheRead": 1, "cacheWrite": 0, "output": 4 },
                { "id": hex64('8'), "at": 1791684000000i64, "model": "m", "uncached": 100.0, "cacheRead": 0, "cacheWrite": 0, "output": 50 },
                { "id": hex64('9'), "at": 1791684005000i64, "model": "m", "uncached": 10, "cacheRead": 0, "cacheWrite": 0, "output": 5 }
            ]
        }),
    );

    let query = serde_json::json!({
        "directory": dir.to_string_lossy(),
        "scope": scope_a,
        "timeZone": "UTC",
        "fixedOffsetSecs": 0,
        "zeroAtDate": "1970-01-01",
        "includeAll": true,
        "dirtyRelPaths": []
    });

    let out: Value = serde_json::from_str(
        &read_ledger_shared_project_summaries_json(&query.to_string()).unwrap(),
    )
    .unwrap();
    let file = &out["files"][0];
    assert_eq!(file["docId"], "");
    assert_eq!(file["source"], "");
    assert_eq!(file["projectName"], "P");
    assert_eq!(file["note"], "");

    let days = file["days"].as_array().unwrap();
    assert_eq!(days.len(), 2);
    assert_eq!(days[0]["date"], "1970-01-01");
    assert_eq!(days[0]["uncached"], 20);
    assert_eq!(days[0]["cacheRead"], 1);
    assert_eq!(days[0]["cacheWrite"], 0);
    assert_eq!(days[0]["output"], 4);
    assert_eq!(days[0]["requests"], 1);
    assert_eq!(days[0]["maxAt"], 0);

    assert_eq!(file["unknown"]["uncached"], 30);
    assert_eq!(file["unknown"]["cacheRead"], 0);
    assert_eq!(file["unknown"]["cacheWrite"], 5);
    assert_eq!(file["unknown"]["output"], 10);
    assert_eq!(file["unknown"]["requests"], 1);

    assert_eq!(days[1]["date"], "2026-10-11");
    assert_eq!(days[1]["uncached"], 110);
    assert_eq!(days[1]["output"], 55);
    assert_eq!(days[1]["requests"], 2);
    assert_eq!(days[1]["maxAt"], 1791684005000i64);

    let _ = fs::remove_dir_all(&dir);
}

#[test]
fn test_project_ledger_cross_scope_tz_change_and_parallel() {
    let _lock = CACHE_TEST_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    release_project_mem_cache();
    let dir = temp_dir("proj-cross-tz");
    let scope_a = hex64('a');
    let scope_b = hex64('b');
    let at_ms: i64 = 1791662400000;

    for i in 0..12u8 {
        let h = format!("{:064x}", i + 1);
        write_raw_doc(
            &dir,
            &scope_a,
            &h,
            serde_json::json!({
                "id": format!("conv-a-{i}"),
                "records": [{
                    "id": format!("{:064x}", i + 100),
                    "at": at_ms,
                    "model": "m",
                    "uncached": 10,
                    "cacheRead": 0,
                    "cacheWrite": 0,
                    "output": 5
                }]
            }),
        );
    }
    write_raw_doc(
        &dir,
        &scope_b,
        &hex64('f'),
        serde_json::json!({
            "id": "conv-b-0",
            "records": [{
                "id": hex64('9'),
                "at": at_ms,
                "model": "m",
                "uncached": 40,
                "cacheRead": 0,
                "cacheWrite": 0,
                "output": 10
            }]
        }),
    );

    let q_a_utc = serde_json::json!({
        "directory": dir.to_string_lossy(),
        "scope": scope_a,
        "timeZone": "UTC",
        "fixedOffsetSecs": 0,
        "zeroAtDate": "1970-01-01",
        "includeAll": true,
        "dirtyRelPaths": []
    });
    let out_a_utc: Value = serde_json::from_str(
        &read_ledger_shared_project_summaries_json(&q_a_utc.to_string()).unwrap(),
    )
    .unwrap();
    assert_eq!(out_a_utc["files"].as_array().unwrap().len(), 12);
    assert_eq!(out_a_utc["files"][0]["days"][0]["date"], "2026-10-10");

    let q_b_utc = serde_json::json!({
        "directory": dir.to_string_lossy(),
        "scope": scope_b,
        "timeZone": "UTC",
        "fixedOffsetSecs": 0,
        "zeroAtDate": "1970-01-01",
        "includeAll": true,
        "dirtyRelPaths": []
    });
    let out_b_utc: Value = serde_json::from_str(
        &read_ledger_shared_project_summaries_json(&q_b_utc.to_string()).unwrap(),
    )
    .unwrap();
    assert_eq!(out_b_utc["files"].as_array().unwrap().len(), 1);
    assert_eq!(out_b_utc["files"][0]["docId"], "conv-b-0");

    let payload = fs::read(dir.join(PROJECT_CACHE_FILE)).unwrap();
    let mut scope_interner = StringPoolBuilder::new();
    let mut model_interner = StringPoolBuilder::new();
    let (_sig, entries) = decode_project_binary_payload(
        &payload[..payload.len() - 8],
        &mut scope_interner,
        &mut model_interner,
    )
    .unwrap();
    let total_entries: usize = entries.values().map(|m| m.len()).sum();
    assert_eq!(total_entries, 13);

    let q_a_sh = serde_json::json!({
        "directory": dir.to_string_lossy(),
        "scope": scope_a,
        "timeZone": "Asia/Shanghai",
        "fixedOffsetSecs": 28800,
        "zeroAtDate": "1970-01-01",
        "includeAll": true,
        "dirtyRelPaths": []
    });
    let out_a_sh: Value = serde_json::from_str(
        &read_ledger_shared_project_summaries_json(&q_a_sh.to_string()).unwrap(),
    )
    .unwrap();
    assert_eq!(out_a_sh["files"].as_array().unwrap().len(), 12);
    assert_eq!(out_a_sh["files"][0]["days"][0]["date"], "2026-10-11");

    let q_oob = serde_json::json!({
        "directory": dir.to_string_lossy(),
        "scope": scope_a,
        "timeZone": "America/New_York",
        "tzMinMs": 1798761600000i64,
        "tzMaxMs": 1830297600000i64,
        "tzTransitions": [{ "atMs": 1798761600000i64, "offsetSecs": -18000 }],
        "zeroAtDate": "1969-12-31",
        "includeAll": true,
        "dirtyRelPaths": []
    });
    assert!(read_ledger_shared_project_summaries_json(&q_oob.to_string()).is_none());

    let _ = fs::remove_dir_all(&dir);
}

#[test]
fn test_shared_project_summaries_parity_and_cache_release() {
    let _lock = CACHE_TEST_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    release_project_mem_cache();

    let dir = temp_dir("shared-parity");
    let scope_a = hex64('a');
    let scope_b = hex64('b');
    let conv_owned_b = "aaaaaaaa-1111-4111-8111-111111111111";
    let conv_legacy = "bbbbbbbb-2222-4222-8222-222222222222";
    let conv_split = "cccccccc-3333-4333-8333-333333333333";
    let conv_invalid = "dddddddd-4444-4444-8444-444444444444";

    let h_owned_b = sha256_hex(conv_owned_b);
    let h_legacy = sha256_hex(conv_legacy);
    let h_split = sha256_hex(conv_split);
    let h_invalid = sha256_hex(conv_invalid);

    fs::write(
        dir.join("accounts-v1.json"),
        serde_json::json!({
            "schema": 1,
            "accounts": {
                scope_a.clone(): { "email": "a@example.test", "primary": true },
                scope_b.clone(): { "email": "b@example.test", "primary": false }
            }
        })
        .to_string(),
    )
    .unwrap();
    fs::write(
        dir.join("ownership-v1.json"),
        serde_json::json!({
            conv_owned_b: scope_b.clone(),
            conv_split: scope_a.clone()
        })
        .to_string(),
    )
    .unwrap();

    let at_ms = 1791691200000i64;

    write_raw_doc(
        &dir,
        &scope_a,
        &h_owned_b,
        serde_json::json!({
            "schema": 1, "account": scope_a, "id": conv_owned_b,
            "metadata": { "note": "From A" },
            "records": [{
                "id": hex64('1'), "at": at_ms, "model": "m",
                "uncached": 500, "cacheRead": 0, "cacheWrite": 0, "output": 200
            }]
        }),
    );
    write_raw_doc(
        &dir,
        &scope_b,
        &h_owned_b,
        serde_json::json!({
            "schema": 1, "account": scope_b, "id": conv_owned_b,
            "metadata": { "note": "Owner B note" },
            "records": [{
                "id": hex64('1'), "at": at_ms, "model": "m",
                "uncached": 500, "cacheRead": 0, "cacheWrite": 0, "output": 200
            }]
        }),
    );

    write_raw_doc(
        &dir,
        &scope_a,
        &h_legacy,
        serde_json::json!({
            "schema": 1, "account": scope_a, "id": conv_legacy,
            "records": [
                { "id": hex64('2'), "at": at_ms, "model": "m", "uncached": 200, "cacheRead": 0, "cacheWrite": 0, "output": 100 },
                { "id": hex64('3'), "at": null, "model": "m", "uncached": 40, "cacheRead": 0, "cacheWrite": 0, "output": 10 }
            ]
        }),
    );
    write_raw_doc(
        &dir,
        &scope_b,
        &h_legacy,
        serde_json::json!({
            "schema": 1, "account": scope_b, "id": conv_legacy,
            "records": [
                { "id": hex64('2'), "at": at_ms, "model": "m", "uncached": 250, "cacheRead": 0, "cacheWrite": 0, "output": 100 }
            ]
        }),
    );

    write_raw_doc(
        &dir,
        &scope_a,
        &h_split,
        serde_json::json!({
            "schema": 1, "account": scope_a, "id": conv_split,
            "records": [
                { "id": hex64('4'), "at": at_ms, "model": "m", "uncached": 200, "cacheRead": 0, "cacheWrite": 0, "output": 50 }
            ]
        }),
    );
    write_raw_doc(
        &dir,
        &scope_b,
        &h_split,
        serde_json::json!({
            "schema": 1, "account": scope_b, "id": conv_split,
            "records": [
                { "id": hex64('5'), "at": at_ms + 1000, "model": "m", "uncached": 100, "cacheRead": 0, "cacheWrite": 0, "output": 50 }
            ]
        }),
    );

    write_raw_doc(
        &dir,
        &scope_a,
        &h_invalid,
        serde_json::json!({
            "schema": 99, "account": scope_a, "id": conv_invalid,
            "records": [
                { "id": hex64('6'), "at": at_ms, "model": "m", "uncached": 999, "cacheRead": 0, "cacheWrite": 0, "output": 0 }
            ]
        }),
    );
    write_raw_doc(
        &dir,
        &scope_b,
        &h_invalid,
        serde_json::json!({
            "schema": 1, "account": scope_b, "id": conv_invalid,
            "records": [
                { "id": hex64('6'), "at": at_ms, "model": "m", "uncached": 20, "cacheRead": 0, "cacheWrite": 0, "output": 5 }
            ]
        }),
    );

    let sum_day_tokens = |val: &Value, file_hash: &str| -> i64 {
        val["files"]
            .as_array()
            .unwrap()
            .iter()
            .find(|f| f["fileHash"] == file_hash)
            .map(|f| {
                f["days"]
                    .as_array()
                    .unwrap()
                    .iter()
                    .map(|d| {
                        d["uncached"].as_i64().unwrap()
                            + d["cacheRead"].as_i64().unwrap()
                            + d["cacheWrite"].as_i64().unwrap()
                            + d["output"].as_i64().unwrap()
                    })
                    .sum()
            })
            .unwrap_or(0)
    };
    let sum_unknown_tokens = |val: &Value, file_hash: &str| -> i64 {
        val["files"]
            .as_array()
            .unwrap()
            .iter()
            .find(|f| f["fileHash"] == file_hash)
            .and_then(|f| f.get("unknown"))
            .map(|u| {
                u["uncached"].as_i64().unwrap()
                    + u["cacheRead"].as_i64().unwrap()
                    + u["cacheWrite"].as_i64().unwrap()
                    + u["output"].as_i64().unwrap()
            })
            .unwrap_or(0)
    };
    let sum_tokens = |val: &Value, file_hash: &str| {
        sum_day_tokens(val, file_hash) + sum_unknown_tokens(val, file_hash)
    };

    let q_a = serde_json::json!({
        "directory": dir.to_string_lossy(),
        "scope": scope_a,
        "timeZone": "Asia/Shanghai",
        "fixedOffsetSecs": 28800,
        "zeroAtDate": "1970-01-01",
        "knownAccounts": {
            scope_a.clone(): { "email": "a@example.test", "primary": true },
            scope_b.clone(): { "email": "b@example.test", "primary": false }
        },
        "dirtyRelPaths": []
    });
    let out_a: Value = serde_json::from_str(
        &read_ledger_shared_project_summaries_json(&q_a.to_string()).unwrap(),
    )
    .unwrap();
    assert_eq!(sum_tokens(&out_a, &h_owned_b), 0);
    assert_eq!(sum_day_tokens(&out_a, &h_legacy), 300);
    assert_eq!(sum_unknown_tokens(&out_a, &h_legacy), 50);
    assert_eq!(sum_tokens(&out_a, &h_legacy), 350);
    assert_eq!(sum_tokens(&out_a, &h_split), 250);
    assert_eq!(sum_tokens(&out_a, &h_invalid), 0);

    let mut q_b = q_a.clone();
    q_b["scope"] = Value::String(scope_b.clone());
    let out_b: Value = serde_json::from_str(
        &read_ledger_shared_project_summaries_json(&q_b.to_string()).unwrap(),
    )
    .unwrap();
    assert_eq!(sum_tokens(&out_b, &h_owned_b), 700);
    let owned_b_file = out_b["files"]
        .as_array()
        .unwrap()
        .iter()
        .find(|f| f["fileHash"] == h_owned_b)
        .unwrap();
    assert_eq!(owned_b_file["note"], "Owner B note");
    assert_eq!(sum_tokens(&out_b, &h_legacy), 0);
    assert_eq!(sum_tokens(&out_b, &h_split), 150);
    assert_eq!(sum_tokens(&out_b, &h_invalid), 25);

    let mut q_all = q_a.clone();
    q_all["scope"] = Value::String("all".to_string());
    let out_all: Value = serde_json::from_str(
        &read_ledger_shared_project_summaries_json(&q_all.to_string()).unwrap(),
    )
    .unwrap();
    assert_eq!(sum_tokens(&out_all, &h_owned_b), 700);
    assert_eq!(sum_tokens(&out_all, &h_legacy), 400);
    assert_eq!(sum_tokens(&out_all, &h_split), 400);
    assert_eq!(sum_tokens(&out_all, &h_invalid), 25);

    let mut q_sub = q_all.clone();
    q_sub["targetHashes"] = serde_json::json!([h_split]);
    let out_sub: Value = serde_json::from_str(
        &read_ledger_shared_project_summaries_json(&q_sub.to_string()).unwrap(),
    )
    .unwrap();
    assert_eq!(out_sub["files"].as_array().unwrap().len(), 1);
    assert_eq!(out_sub["files"][0]["fileHash"], h_split);

    assert!(!PROJECT_MEM_CACHE
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .shared
        .is_empty());
    write_raw_doc(
        &dir,
        &scope_b,
        &h_split,
        serde_json::json!({
            "schema": 1, "account": scope_b, "id": conv_split,
            "records": [{
                "id": hex64('5'), "at": at_ms + 1000, "model": "m",
                "uncached": 300, "cacheRead": 0, "cacheWrite": 0, "output": 50
            }]
        }),
    );
    let mut q_dirty = q_sub.clone();
    q_dirty["dirtyRelPaths"] = serde_json::json!([format!("{scope_b}/{h_split}.json")]);
    let out_dirty: Value = serde_json::from_str(
        &read_ledger_shared_project_summaries_json(&q_dirty.to_string()).unwrap(),
    )
    .unwrap();
    assert_eq!(sum_tokens(&out_dirty, &h_split), 600);

    assert!(release_project_mem_cache());
    assert!(!release_project_mem_cache());

    let _ = fs::remove_dir_all(&dir);
}

#[test]
fn test_fork_dedup_same_scope_tie_breakers_target_filter_and_intra_file() {
    let _lock = CACHE_TEST_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    release_project_mem_cache();

    let dir = temp_dir("fork-same-scope");
    let scope_a = hex64('a');
    let at1 = 1791691200000i64;
    let at2 = at1 + 60_000;
    let at3 = at1 + 120_000;

    let h_early = format!("{:064x}", 0x20u8);
    let h_late = format!("{:064x}", 0x10u8);
    let h_pure_dup = format!("{:064x}", 0x30u8);
    let h_owner_cid = "11111111-aaaa-4111-8111-111111111111";
    let h_owner = sha256_hex(h_owner_cid);
    let h_unowned = format!("{:064x}", 0x01u8);
    let h_hash_lo = format!("{:064x}", 0x40u8);
    let h_hash_hi = format!("{:064x}", 0x50u8);
    let h_fast = format!("{:064x}", 0x60u8);

    fs::write(
        dir.join("ownership-v1.json"),
        serde_json::json!({ h_owner_cid: scope_a.clone() }).to_string(),
    )
    .unwrap();

    let r_min_at = hex64('1');
    let r_sum_win = hex64('2');
    let r_owner_win = hex64('3');
    let r_hash_tie = hex64('4');
    let r_suffix = hex64('5');
    let r_intra = hex64('6');
    let r_zero_vs_null = hex64('7');

    write_raw_doc(
        &dir,
        &scope_a,
        &h_early,
        serde_json::json!({
            "schema": 1, "account": scope_a, "id": "conv-early",
            "records": [
                { "id": r_min_at, "at": at1, "model": "m", "uncached": 500, "cacheRead": 0, "cacheWrite": 0, "output": 0 },
                { "id": r_sum_win, "at": at2, "model": "m", "uncached": 200, "cacheRead": 0, "cacheWrite": 0, "output": 0 }
            ]
        }),
    );
    write_raw_doc(
        &dir,
        &scope_a,
        &h_late,
        serde_json::json!({
            "schema": 1, "account": scope_a, "id": "conv-late",
            "records": [
                { "id": r_min_at, "at": at2, "model": "m", "uncached": 500, "cacheRead": 0, "cacheWrite": 0, "output": 0 },
                { "id": r_sum_win, "at": at2, "model": "m", "uncached": 350, "cacheRead": 0, "cacheWrite": 0, "output": 0 },
                { "id": r_suffix, "at": at3, "model": "m", "uncached": 100, "cacheRead": 0, "cacheWrite": 0, "output": 0 }
            ]
        }),
    );
    write_raw_doc(
        &dir,
        &scope_a,
        &h_pure_dup,
        serde_json::json!({
            "schema": 1, "account": scope_a, "id": "conv-pure-dup",
            "records": [
                { "id": r_min_at, "at": at3, "model": "m", "uncached": 500, "cacheRead": 0, "cacheWrite": 0, "output": 0 }
            ]
        }),
    );

    write_raw_doc(
        &dir,
        &scope_a,
        &h_unowned,
        serde_json::json!({
            "schema": 1, "account": scope_a, "id": "conv-unowned",
            "records": [
                { "id": r_owner_win, "at": at1, "model": "m", "uncached": 400, "cacheRead": 0, "cacheWrite": 0, "output": 0 }
            ]
        }),
    );
    write_raw_doc(
        &dir,
        &scope_a,
        &h_owner,
        serde_json::json!({
            "schema": 1, "account": scope_a, "id": h_owner_cid,
            "records": [
                { "id": r_owner_win, "at": at3, "model": "m", "uncached": 400, "cacheRead": 0, "cacheWrite": 0, "output": 0 }
            ]
        }),
    );

    write_raw_doc(
        &dir,
        &scope_a,
        &h_hash_lo,
        serde_json::json!({
            "schema": 1, "account": scope_a, "id": "conv-hash-lo",
            "records": [
                { "id": r_hash_tie, "at": at1, "model": "m", "uncached": 250, "cacheRead": 0, "cacheWrite": 0, "output": 0 },
                { "id": r_zero_vs_null, "at": null, "model": "m", "uncached": 75, "cacheRead": 0, "cacheWrite": 0, "output": 0 }
            ]
        }),
    );
    write_raw_doc(
        &dir,
        &scope_a,
        &h_hash_hi,
        serde_json::json!({
            "schema": 1, "account": scope_a, "id": "conv-hash-hi",
            "records": [
                { "id": r_hash_tie, "at": at1, "model": "m", "uncached": 250, "cacheRead": 0, "cacheWrite": 0, "output": 0 }
            ]
        }),
    );
    let h_zero = format!("{:064x}", 0x70u8);
    write_raw_doc(
        &dir,
        &scope_a,
        &h_zero,
        serde_json::json!({
            "schema": 1, "account": scope_a, "id": "conv-zero",
            "records": [
                { "id": r_zero_vs_null, "at": 0, "model": "m", "uncached": 75, "cacheRead": 0, "cacheWrite": 0, "output": 0 }
            ]
        }),
    );

    write_raw_doc(
        &dir,
        &scope_a,
        &h_fast,
        serde_json::json!({
            "schema": 1, "account": scope_a, "id": "conv-fast",
            "records": [
                { "id": r_intra, "at": at1, "model": "m", "uncached": 150, "cacheRead": 0, "cacheWrite": 0, "output": 0 },
                { "id": r_intra, "at": at2, "model": "m", "uncached": 900, "cacheRead": 0, "cacheWrite": 0, "output": 0 }
            ]
        }),
    );

    let q = serde_json::json!({
        "directory": dir.to_string_lossy(),
        "scope": scope_a,
        "timeZone": "UTC",
        "fixedOffsetSecs": 0,
        "zeroAtDate": "1970-01-01",
        "knownAccounts": {},
        "includeAll": true,
        "dirtyRelPaths": []
    });
    let out: Value = serde_json::from_str(
        &read_ledger_shared_project_summaries_json(&q.to_string()).unwrap(),
    )
    .unwrap();
    assert_eq!(out["dedupVersion"], PROJECT_DEDUP_VERSION);

    let file_total = |val: &Value, fh: &str| -> i64 {
        val["files"]
            .as_array()
            .unwrap()
            .iter()
            .find(|f| f["fileHash"] == fh)
            .map(|f| {
                let d: i64 = f["days"]
                    .as_array()
                    .unwrap()
                    .iter()
                    .map(|x| x["uncached"].as_i64().unwrap() + x["output"].as_i64().unwrap())
                    .sum();
                let u: i64 = f
                    .get("unknown")
                    .map(|x| x["uncached"].as_i64().unwrap() + x["output"].as_i64().unwrap())
                    .unwrap_or(0);
                d + u
            })
            .unwrap_or(0)
    };

    assert_eq!(file_total(&out, &h_early), 500);
    assert_eq!(file_total(&out, &h_late), 450);
    assert_eq!(file_total(&out, &h_pure_dup), 0);
    assert!(out["files"]
        .as_array()
        .unwrap()
        .iter()
        .all(|f| f["fileHash"] != h_pure_dup));
    assert_eq!(file_total(&out, &h_owner), 400);
    assert_eq!(file_total(&out, &h_unowned), 0);
    assert_eq!(file_total(&out, &h_hash_lo), 250);
    assert_eq!(file_total(&out, &h_hash_hi), 0);
    assert_eq!(file_total(&out, &h_zero), 75);
    let zero_file = out["files"]
        .as_array()
        .unwrap()
        .iter()
        .find(|f| f["fileHash"] == h_zero)
        .unwrap();
    assert_eq!(zero_file["days"][0]["date"], "1970-01-01");
    assert!(zero_file.get("unknown").is_none());
    assert_eq!(file_total(&out, &h_fast), 900);

    let mut q_l2 = q.clone();
    q_l2["targetHashes"] = serde_json::json!([h_late, h_pure_dup]);
    let out_l2: Value = serde_json::from_str(
        &read_ledger_shared_project_summaries_json(&q_l2.to_string()).unwrap(),
    )
    .unwrap();
    assert_eq!(out_l2["files"].as_array().unwrap().len(), 1);
    assert_eq!(file_total(&out_l2, &h_late), 450);

    let _ = fs::remove_dir_all(&dir);
}

#[test]
fn test_fork_dedup_cross_scope_additivity_and_v1_cache_upgrade() {
    let _lock = CACHE_TEST_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    release_project_mem_cache();

    let dir = temp_dir("fork-cross-scope");
    let scope_a = hex64('a');
    let scope_b = hex64('b');
    let cid_a = "aaaaaaaa-0000-4000-8000-000000000001";
    let cid_b = "bbbbbbbb-0000-4000-8000-000000000002";
    let h_a = sha256_hex(cid_a);
    let h_b = sha256_hex(cid_b);
    let at1 = 1791691200000i64;
    let at2 = at1 + 60_000;

    fs::write(
        dir.join("ownership-v1.json"),
        serde_json::json!({ cid_a: scope_a.clone(), cid_b: scope_b.clone() }).to_string(),
    )
    .unwrap();

    let r_shared = hex64('1');
    let r_a_only = hex64('2');
    let r_b_orig = hex64('3');

    write_raw_doc(
        &dir,
        &scope_a,
        &h_a,
        serde_json::json!({
            "schema": 1, "account": scope_a, "id": cid_a,
            "records": [
                { "id": r_shared, "at": at2, "model": "m", "uncached": 500, "cacheRead": 0, "cacheWrite": 0, "output": 0 },
                { "id": r_a_only, "at": at2 + 1000, "model": "m", "uncached": 120, "cacheRead": 0, "cacheWrite": 0, "output": 0 }
            ]
        }),
    );
    write_raw_doc(
        &dir,
        &scope_b,
        &h_b,
        serde_json::json!({
            "schema": 1, "account": scope_b, "id": cid_b,
            "records": [
                { "id": r_b_orig, "at": at1, "model": "m", "uncached": 80, "cacheRead": 0, "cacheWrite": 0, "output": 0 },
                { "id": r_shared, "at": at2, "model": "m", "uncached": 500, "cacheRead": 0, "cacheWrite": 0, "output": 0 }
            ]
        }),
    );

    let mut fake_v1 = Vec::new();
    fake_v1.extend_from_slice(PROJECT_CACHE_MAGIC);
    fake_v1.extend_from_slice(&1u32.to_le_bytes());
    fake_v1.extend_from_slice(&[0u8; 32]);
    fake_v1.extend_from_slice(&0u32.to_le_bytes());
    let digest = Sha256::digest(&fake_v1);
    fake_v1.extend_from_slice(&digest[..8]);
    fs::write(dir.join(PROJECT_CACHE_FILE), &fake_v1).unwrap();

    let query_scope = |sc: &str| -> i64 {
        let q = serde_json::json!({
            "directory": dir.to_string_lossy(),
            "scope": sc,
            "timeZone": "UTC",
            "fixedOffsetSecs": 0,
            "zeroAtDate": "1970-01-01",
            "knownAccounts": {},
            "includeAll": true,
            "dirtyRelPaths": []
        });
        let val: Value = serde_json::from_str(
            &read_ledger_shared_project_summaries_json(&q.to_string()).unwrap(),
        )
        .unwrap();
        val["files"]
            .as_array()
            .unwrap()
            .iter()
            .flat_map(|f| f["days"].as_array().unwrap().iter())
            .map(|d| d["uncached"].as_i64().unwrap())
            .sum()
    };

    let tot_a = query_scope(&scope_a);
    let tot_b = query_scope(&scope_b);
    let tot_all = query_scope("all");
    assert_eq!(tot_a, 120);
    assert_eq!(tot_b, 580);
    assert_eq!(tot_a + tot_b, tot_all);
    assert_eq!(tot_all, 700);

    let bin_after = fs::read(dir.join(PROJECT_CACHE_FILE)).unwrap();
    let ver = u32::from_le_bytes(bin_after[8..12].try_into().unwrap());
    assert_eq!(ver, PROJECT_CACHE_VERSION);

    let _ = fs::remove_dir_all(&dir);
}

#[test]
fn test_multi_dir_dual_instance_cache_lru_and_release_all_slots() {
    let _lock = CACHE_TEST_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    release_ledger_mem_cache("full");
    release_project_mem_cache();

    let scope = hex64('a');
    let dir_pro = temp_dir("dual-pro");
    let dir_vertex = temp_dir("dual-vertex");

    write_ledger_doc(
        &dir_pro,
        &scope,
        &hex64('1'),
        serde_json::json!([{
            "id": hex64('2'),
            "at": 1791684000000i64,
            "model": "Gemini Pro",
            "uncached": 100,
            "cacheRead": 50,
            "cacheWrite": 0,
            "output": 25,
            "partial": false
        }]),
        None,
    );
    write_ledger_doc(
        &dir_vertex,
        &scope,
        &hex64('3'),
        serde_json::json!([{
            "id": hex64('4'),
            "at": 1791684000000i64,
            "model": "Gemini Vertex",
            "uncached": 300,
            "cacheRead": 100,
            "cacheWrite": 0,
            "output": 50,
            "partial": false
        }]),
        None,
    );

    let make_summary_query = |dir: &Path, now_ms: i64| {
        serde_json::json!({
            "directory": dir.to_string_lossy(),
            "scope": scope,
            "nowMs": now_ms,
            "today": "2026-10-11",
            "timeZone": "Asia/Shanghai",
            "source": "desktop-local",
            "knownAccounts": {},
            "fixedOffsetSecs": 28800,
            "dirtyRelPaths": []
        })
        .to_string()
    };
    let make_project_query = |dir: &Path| {
        serde_json::json!({
            "directory": dir.to_string_lossy(),
            "scope": scope,
            "timeZone": "Asia/Shanghai",
            "fixedOffsetSecs": 28800,
            "zeroAtDate": "1970-01-01",
            "knownAccounts": {},
            "includeAll": true,
            "dirtyRelPaths": []
        })
        .to_string()
    };

    // Alternating Pro & Vertex queries populate 2 distinct slots without eviction.
    let out_pro_1: Value = serde_json::from_str(
        &query_usage_ledger_summary_json(&make_summary_query(&dir_pro, 1791684000000)).unwrap(),
    )
    .unwrap();
    let out_vtx_1: Value = serde_json::from_str(
        &query_usage_ledger_summary_json(&make_summary_query(&dir_vertex, 1791684000000)).unwrap(),
    )
    .unwrap();
    assert_eq!(out_pro_1["totalTokens"], 175);
    assert_eq!(out_vtx_1["totalTokens"], 450);

    let pro_str = dir_pro.to_string_lossy().to_string();
    let vtx_str = dir_vertex.to_string_lossy().to_string();
    {
        let guard = LEDGER_MEM_CACHE.lock().unwrap_or_else(|e| e.into_inner());
        assert_eq!(guard.len(), 2);
        assert_eq!(guard[0].directory, pro_str);
        assert_eq!(guard[1].directory, vtx_str);
        assert!(guard[0].last_snapshot.is_some());
        assert!(guard[1].last_snapshot.is_some());
    }

    // Re-querying Pro hits memory cache and promotes Pro to MRU (back).
    let out_pro_2: Value = serde_json::from_str(
        &query_usage_ledger_summary_json(&make_summary_query(&dir_pro, 1791687600000)).unwrap(),
    )
    .unwrap();
    assert_eq!(out_pro_2["totalTokens"], 175);
    assert_eq!(out_pro_2["updatedAt"], "2026-10-11T03:00:00.000Z");
    {
        let guard = LEDGER_MEM_CACHE.lock().unwrap_or_else(|e| e.into_inner());
        assert_eq!(guard.len(), 2);
        assert_eq!(guard[0].directory, vtx_str);
        assert_eq!(guard[1].directory, pro_str);
    }

    // Soft release clears raw entries/pools in ALL slots while keeping snapshots & file stamps.
    assert!(release_ledger_mem_cache("soft"));
    assert!(!release_ledger_mem_cache("soft"));
    {
        let guard = LEDGER_MEM_CACHE.lock().unwrap_or_else(|e| e.into_inner());
        assert_eq!(guard.len(), 2);
        for slot in guard.iter() {
            assert!(slot.soft_released);
            assert!(slot.entries.is_empty());
            assert!(slot.model_pool.is_empty());
            assert!(slot.scope_pool.is_empty());
            assert!(slot.last_snapshot.is_some());
        }
    }

    // Both soft-released slots still serve hot snapshot hits with updated timestamps!
    let out_vtx_soft: Value = serde_json::from_str(
        &query_usage_ledger_summary_json(&make_summary_query(&dir_vertex, 1791691200000)).unwrap(),
    )
    .unwrap();
    assert_eq!(out_vtx_soft["totalTokens"], 450);
    assert_eq!(out_vtx_soft["updatedAt"], "2026-10-11T04:00:00.000Z");
    {
        let guard = LEDGER_MEM_CACHE.lock().unwrap_or_else(|e| e.into_inner());
        assert!(guard.iter().all(|s| s.soft_released));
    }

    // Project single_scope cache also holds both Pro & Vertex directories simultaneously.
    let proj_pro: Value = serde_json::from_str(
        &read_ledger_shared_project_summaries_json(&make_project_query(&dir_pro)).unwrap(),
    )
    .unwrap();
    let proj_vtx: Value = serde_json::from_str(
        &read_ledger_shared_project_summaries_json(&make_project_query(&dir_vertex)).unwrap(),
    )
    .unwrap();
    assert_eq!(proj_pro["files"].as_array().unwrap().len(), 1);
    assert_eq!(proj_vtx["files"].as_array().unwrap().len(), 1);
    {
        let guard = PROJECT_MEM_CACHE.lock().unwrap_or_else(|e| e.into_inner());
        assert_eq!(guard.single_scope.len(), 2);
        assert_eq!(guard.single_scope[0].directory, pro_str);
        assert_eq!(guard.single_scope[1].directory, vtx_str);
    }

    // Exceeding MAX_DIR_SLOTS evicts LRU front while keeping MRU entries.
    let mut extra_dirs = Vec::new();
    for i in 0..MAX_DIR_SLOTS {
        let d = temp_dir(&format!("lru-extra-{i}"));
        write_ledger_doc(
            &d,
            &scope,
            &format!("{:064x}", i + 50),
            serde_json::json!([{
                "id": format!("{:064x}", i + 90),
                "at": 1791684000000i64,
                "model": "m",
                "uncached": 10,
                "cacheRead": 0,
                "cacheWrite": 0,
                "output": 5,
                "partial": false
            }]),
            None,
        );
        let _ = query_usage_ledger_summary_json(&make_summary_query(&d, 1791684000000)).unwrap();
        let _ = read_ledger_shared_project_summaries_json(&make_project_query(&d)).unwrap();
        extra_dirs.push(d);
    }
    {
        let guard = LEDGER_MEM_CACHE.lock().unwrap_or_else(|e| e.into_inner());
        assert_eq!(guard.len(), MAX_DIR_SLOTS);
        assert!(!guard.iter().any(|c| c.directory == pro_str));
        assert!(!guard.iter().any(|c| c.directory == vtx_str));
    }
    {
        let guard = PROJECT_MEM_CACHE.lock().unwrap_or_else(|e| e.into_inner());
        assert_eq!(guard.single_scope.len(), PROJECT_MAX_DIR_SLOTS);
    }

    // Full release clears ALL slots in both caches.
    assert!(release_ledger_mem_cache("full"));
    assert!(!release_ledger_mem_cache("full"));
    assert!(LEDGER_MEM_CACHE.lock().unwrap_or_else(|e| e.into_inner()).is_empty());

    assert!(release_project_mem_cache());
    assert!(!release_project_mem_cache());
    {
        let guard = PROJECT_MEM_CACHE.lock().unwrap_or_else(|e| e.into_inner());
        assert!(guard.single_scope.is_empty());
        assert!(guard.shared.is_empty());
    }

    let _ = fs::remove_dir_all(&dir_pro);
    let _ = fs::remove_dir_all(&dir_vertex);
    for d in extra_dirs {
        let _ = fs::remove_dir_all(&d);
    }
}

#[test]
fn test_concurrent_async_persist_two_directories_no_clobber() {
    let _lock = CACHE_TEST_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    release_ledger_mem_cache("full");

    let scope = hex64('a');
    let dir_a = temp_dir("async-dir-a");
    let dir_b = temp_dir("async-dir-b");

    // Seed >= ASYNC_PERSIST_MIN_ENTRIES files in both directories so subsequent dirty writes
    // take the background async persist path (cache_dirty && had_valid_bin && total >= 32).
    let count = ASYNC_PERSIST_MIN_ENTRIES + 4;
    for i in 0..count {
        let fh_a = format!("{:064x}", i + 1);
        let rid_a = format!("{:064x}", i + 1000);
        write_ledger_doc(
            &dir_a,
            &scope,
            &fh_a,
            serde_json::json!([{
                "id": rid_a,
                "at": 1791684000000i64,
                "model": "Gemini Pro",
                "uncached": 10,
                "cacheRead": 0,
                "cacheWrite": 0,
                "output": 5,
                "partial": false
            }]),
            None,
        );
        let fh_b = format!("{:064x}", i + 500);
        let rid_b = format!("{:064x}", i + 2000);
        write_ledger_doc(
            &dir_b,
            &scope,
            &fh_b,
            serde_json::json!([{
                "id": rid_b,
                "at": 1791684000000i64,
                "model": "Gemini Vertex",
                "uncached": 20,
                "cacheRead": 0,
                "cacheWrite": 0,
                "output": 10,
                "partial": false
            }]),
            None,
        );
    }

    let make_q = |dir: &Path, dirty: Vec<String>| {
        serde_json::json!({
            "directory": dir.to_string_lossy(),
            "scope": scope,
            "nowMs": 1791684000000i64,
            "today": "2026-10-11",
            "timeZone": "Asia/Shanghai",
            "source": "desktop-local",
            "knownAccounts": {},
            "fixedOffsetSecs": 28800,
            "dirtyRelPaths": dirty
        })
        .to_string()
    };

    // Initial cold queries write binary caches synchronously for both directories.
    let init_a: Value =
        serde_json::from_str(&query_usage_ledger_summary_json(&make_q(&dir_a, vec![])).unwrap())
            .unwrap();
    let init_b: Value =
        serde_json::from_str(&query_usage_ledger_summary_json(&make_q(&dir_b, vec![])).unwrap())
            .unwrap();
    assert_eq!(init_a["totalTokens"], (count as i64) * 15);
    assert_eq!(init_b["totalTokens"], (count as i64) * 30);

    // Dirty one file in dir_a and one file in dir_b back-to-back to trigger concurrent async persists.
    let fh_a0 = format!("{:064x}", 1usize);
    let fh_b0 = format!("{:064x}", 500usize);
    write_ledger_doc(
        &dir_a,
        &scope,
        &fh_a0,
        serde_json::json!([{
            "id": format!("{:064x}", 1000usize),
            "at": 1791684000000i64,
            "model": "Gemini Pro",
            "uncached": 110,
            "cacheRead": 0,
            "cacheWrite": 0,
            "output": 5,
            "partial": false
        }]),
        None,
    );
    write_ledger_doc(
        &dir_b,
        &scope,
        &fh_b0,
        serde_json::json!([{
            "id": format!("{:064x}", 2000usize),
            "at": 1791684000000i64,
            "model": "Gemini Vertex",
            "uncached": 220,
            "cacheRead": 0,
            "cacheWrite": 0,
            "output": 10,
            "partial": false
        }]),
        None,
    );

    let upd_a: Value = serde_json::from_str(
        &query_usage_ledger_summary_json(&make_q(&dir_a, vec![format!("{scope}/{fh_a0}.json")]))
            .unwrap(),
    )
    .unwrap();
    let upd_b: Value = serde_json::from_str(
        &query_usage_ledger_summary_json(&make_q(&dir_b, vec![format!("{scope}/{fh_b0}.json")]))
            .unwrap(),
    )
    .unwrap();
    assert_eq!(upd_a["totalTokens"], (count as i64) * 15 + 100);
    assert_eq!(upd_b["totalTokens"], (count as i64) * 30 + 200);

    join_background_persist();

    let dir_a_str = dir_a.to_string_lossy().to_string();
    let dir_b_str = dir_b.to_string_lossy().to_string();
    {
        let guard = LEDGER_MEM_CACHE.lock().unwrap_or_else(|e| e.into_inner());
        assert_eq!(guard.len(), 2);
        let slot_a = guard.iter().find(|c| c.directory == dir_a_str).unwrap();
        let slot_b = guard.iter().find(|c| c.directory == dir_b_str).unwrap();
        assert!(!slot_a.persist_pending, "dir_a persist_pending must be cleared");
        assert!(!slot_b.persist_pending, "dir_b persist_pending must be cleared");
        assert_eq!(
            (slot_a.bin_mtime_ns, slot_a.bin_size),
            read_cache_file_stamp(&dir_a.join(LEDGER_CACHE_FILE))
        );
        assert_eq!(
            (slot_b.bin_mtime_ns, slot_b.bin_size),
            read_cache_file_stamp(&dir_b.join(LEDGER_CACHE_FILE))
        );
    }

    // After full memory cache release, reloading from disk binary caches reflects BOTH async persists.
    release_ledger_mem_cache("full");
    let reload_a: Value =
        serde_json::from_str(&query_usage_ledger_summary_json(&make_q(&dir_a, vec![])).unwrap())
            .unwrap();
    let reload_b: Value =
        serde_json::from_str(&query_usage_ledger_summary_json(&make_q(&dir_b, vec![])).unwrap())
            .unwrap();
    assert_eq!(reload_a["totalTokens"], (count as i64) * 15 + 100);
    assert_eq!(reload_b["totalTokens"], (count as i64) * 30 + 200);

    release_ledger_mem_cache("full");
    let _ = fs::remove_dir_all(&dir_a);
    let _ = fs::remove_dir_all(&dir_b);
}

#[test]
fn test_preserialized_hot_hit_matches_fresh_serialization() {
    let _lock = CACHE_TEST_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    release_ledger_mem_cache("full");

    let dir = temp_dir("preserialized-hot");
    let scope = hex64('a');
    let man_hash = hex64('f');
    // Include a decoy `"updatedAt"` inside manual entry note and escaped quotes in `source`
    // to prove updated_at_range anchors to the true top-level field.
    write_ledger_doc(
        &dir,
        &scope,
        &man_hash,
        serde_json::json!([{
            "id": man_hash,
            "at": 1791684000000i64,
            "model": "Gemini 3.8",
            "uncached": 120,
            "cacheRead": 80,
            "cacheWrite": 10,
            "output": 40,
            "partial": false
        }]),
        Some((
            "metadata",
            serde_json::json!({
                "source": "remote-manual",
                "timestamp": 1791684000000i64,
                "model": "Gemini 3.8",
                "tokens": { "prompt": 120, "candidates": 40, "total": 160 },
                "projectName": "Decoy",
                "note": "decoy,\"updatedAt\":\"2026-10-11T02:00:00.000Z\",\"source\":\"fake\""
            }),
        )),
    );

    let make_q = |now_ms: i64| {
        serde_json::json!({
            "directory": dir.to_string_lossy(),
            "scope": scope,
            "nowMs": now_ms,
            "today": "2026-10-11",
            "timeZone": "Asia/Shanghai",
            "source": "desktop-\"quoted\"\\local",
            "knownAccounts": {},
            "fixedOffsetSecs": 28800,
            "dirtyRelPaths": []
        })
        .to_string()
    };

    let t1 = 1791684000000i64;
    let t2 = 1791691234567i64;
    let cold_t1 = query_usage_ledger_summary_json(&make_q(t1)).unwrap();
    let hot_t2 = query_usage_ledger_summary_json(&make_q(t2)).unwrap();

    // Clear mem cache and compute a fresh serialization at t2; must be byte-for-byte identical.
    release_ledger_mem_cache("full");
    let fresh_t2 = query_usage_ledger_summary_json(&make_q(t2)).unwrap();
    assert_ne!(cold_t1, hot_t2);
    assert_eq!(hot_t2, fresh_t2);

    let parsed: Value = serde_json::from_str(&hot_t2).unwrap();
    assert_eq!(parsed["updatedAt"], "2026-10-11T04:00:34.567Z");
    assert_eq!(
        parsed["manualEntries"][0]["note"],
        "decoy,\"updatedAt\":\"2026-10-11T02:00:00.000Z\",\"source\":\"fake\""
    );

    release_ledger_mem_cache("full");
    let _ = fs::remove_dir_all(&dir);
}
