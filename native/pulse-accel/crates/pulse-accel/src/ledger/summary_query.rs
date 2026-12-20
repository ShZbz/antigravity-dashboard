use std::collections::{BTreeMap, HashMap, HashSet};
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::Arc;

use pulse_core::common::atomic_fs::{mtime_ns_from_metadata, read_cache_file_stamp};
use pulse_core::common::guid::is_valid_guid;
use pulse_core::common::hash::{
    hash_opt_i32, hash_opt_i64, hash_opt_str, is_hex64, sha256_hex,
};
use pulse_core::common::parallel::{try_parallel_map, DEFAULT_MAX_WORKERS};
use pulse_core::common::time::{format_date_ymd, format_iso_utc, pack_ymd, week_start};
use serde::{Deserialize, Serialize};
use serde_json::{Number, Value};
use sha2::{Digest, Sha256};

use crate::ledger::accounts::{
    compute_known_accounts_hash, list_scope_directories, load_accounts_meta, load_ownership,
    pick_primary_scope,
};
use crate::ledger::parser::{parse_ledger_doc_bytes, LedgerParseMode, StreamedRecord};
use crate::ledger::summary_cache::{
    allocate_persist_gen, enqueue_background_binary_persist, join_background_persist,
    load_binary_cache, persist_binary_cache, shrink_entries_map, CachedSummarySnapshot,
    InMemLedgerCache, SummaryEntriesMap, ASYNC_PERSIST_MIN_ENTRIES, LEDGER_CACHE_FILE,
    LEDGER_MEM_CACHE,
};
use crate::ledger::types::{
    date_ymd_hour_from_tz, deserialize_known_accounts, is_ledger_file_name, nn_i64, opt_non_empty,
    CachedFileEntry, KnownAccountInfo, ManualEntryMeta, PackedUsageRecord, RecordId,
    StringPoolBuilder, TzTransition, LEGACY_DISPLAY_NAME, MAX_RECORD_FILE_BYTES,
    PARALLEL_DIRTY_THRESHOLD,
};

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LedgerSummaryQuery {
    pub directory: String,
    pub scope: String,
    pub now_ms: i64,
    pub today: String,
    pub time_zone: String,
    pub source: String,
    #[serde(default, deserialize_with = "deserialize_known_accounts")]
    pub known_accounts: Vec<(String, KnownAccountInfo)>,
    #[serde(default)]
    pub fallback_scope: Option<String>,
    #[serde(default)]
    pub fixed_offset_secs: Option<i32>,
    #[serde(default)]
    pub tz_min_ms: Option<i64>,
    #[serde(default)]
    pub tz_max_ms: Option<i64>,
    #[serde(default)]
    pub tz_transitions: Option<Vec<TzTransition>>,
    #[serde(default)]
    pub dirty_rel_paths: Vec<String>,
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct UsageBucketCountsOut {
    pub uncached: i64,
    pub cache_read: i64,
    pub cache_write: i64,
    pub output: i64,
    pub total: i64,
    pub requests: i64,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct UsageUserBucketOut {
    pub name: String,
    pub user_key: String,
    pub is_legacy: bool,
    pub uncached: i64,
    pub cache_read: i64,
    pub cache_write: i64,
    pub output: i64,
    pub total: i64,
    pub requests: i64,
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub models: BTreeMap<String, UsageBucketCountsOut>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct UsageDayBucketOut {
    pub date: String,
    pub models: BTreeMap<String, UsageBucketCountsOut>,
    pub users: BTreeMap<String, UsageUserBucketOut>,
    pub hours: [i64; 24],
    pub hour_requests: [i64; 24],
    pub hour_models: BTreeMap<u8, BTreeMap<String, UsageBucketCountsOut>>,
    pub legacy_tokens: i64,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct UsageUserMetaOut {
    pub name: String,
    pub email: String,
    pub is_legacy: bool,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ManualUsageRecordOut {
    pub id: String,
    pub hash: String,
    pub account: String,
    pub timestamp: Number,
    pub source: String,
    pub model: String,
    pub tokens: Value,
    pub project_name: String,
    pub note: String,
    #[serde(skip)]
    pub ts_sort: f64,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct UsageSummarySnapshotOut {
    pub account_key: String,
    pub view_scope: String,
    pub time_zone: String,
    pub today: String,
    pub today_hours: [i64; 24],
    pub today_hour_requests: [i64; 24],
    pub today_hour_models: BTreeMap<u8, BTreeMap<String, UsageBucketCountsOut>>,
    pub days: Vec<UsageDayBucketOut>,
    pub models: Vec<String>,
    pub users: Vec<String>,
    pub user_meta: BTreeMap<String, UsageUserMetaOut>,
    pub users_summary: BTreeMap<String, UsageUserBucketOut>,
    pub legacy_tokens: i64,
    pub today_tokens: i64,
    pub week_tokens: i64,
    pub month_tokens: i64,
    pub total_tokens: i64,
    pub unknown_tokens: i64,
    pub unknown_requests: i64,
    pub partial_requests: i64,
    pub unreadable_files: i64,
    pub manual_entries: Vec<ManualUsageRecordOut>,
    pub requests: usize,
    pub first_date: Option<String>,
    pub updated_at: String,
    pub source: String,
}

fn json_number_from_f64(v: f64) -> Number {
    if v.is_finite() && v.fract() == 0.0 && v >= (i64::MIN as f64) && v <= (i64::MAX as f64) {
        Number::from(v as i64)
    } else {
        Number::from_f64(v).unwrap_or_else(|| Number::from(0))
    }
}

struct ParsedSummaryEntry {
    mtime_ns: i128,
    file_size: u64,
    unreadable: bool,
    file_marked_legacy: bool,
    manual_meta: Option<Box<ManualEntryMeta>>,
    records: Vec<StreamedRecord>,
}

enum ParseFileStatus {
    Parsed(ParsedSummaryEntry),
    Missing,
    TransientError,
}

fn parse_summary_ledger_file(
    scope: &str,
    path: &Path,
    mtime_ns: i128,
    file_size: u64,
) -> ParseFileStatus {
    let make_unreadable = || {
        ParseFileStatus::Parsed(ParsedSummaryEntry {
            mtime_ns,
            file_size,
            unreadable: true,
            file_marked_legacy: false,
            manual_meta: None,
            records: Vec::new(),
        })
    };

    if file_size > MAX_RECORD_FILE_BYTES {
        return make_unreadable();
    }
    let bytes = match fs::read(path) {
        Ok(b) => b,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return ParseFileStatus::Missing,
        Err(_) => return ParseFileStatus::TransientError,
    };
    if bytes.len() as u64 > MAX_RECORD_FILE_BYTES {
        return make_unreadable();
    }
    let Some(doc) = parse_ledger_doc_bytes(scope, &bytes, LedgerParseMode::Summary) else {
        return make_unreadable();
    };
    if !doc.schema_ok || !doc.account_ok || !doc.has_records || !doc.all_rows_valid {
        return make_unreadable();
    }
    let manual_meta = doc.extract_manual_meta();
    ParseFileStatus::Parsed(ParsedSummaryEntry {
        mtime_ns,
        file_size,
        unreadable: false,
        file_marked_legacy: doc.file_marked_legacy,
        manual_meta,
        records: doc.records,
    })
}

fn intern_parsed_entry(
    parsed: ParsedSummaryEntry,
    model_interner: &mut StringPoolBuilder,
) -> Option<Arc<CachedFileEntry>> {
    let mut records = Vec::with_capacity(parsed.records.len());
    for r in parsed.records {
        let model_idx = model_interner.intern(&r.model)?;
        records.push(PackedUsageRecord {
            id: RecordId::Sha256(r.id),
            at: r.at,
            uncached: r.uncached,
            cache_read: r.cache_read,
            cache_write: r.cache_write,
            output: r.output,
            model_idx,
            flags: r.flags,
        });
    }
    records.shrink_to_fit();
    Some(Arc::new(CachedFileEntry {
        mtime_ns: parsed.mtime_ns,
        file_size: parsed.file_size,
        unreadable: parsed.unreadable,
        file_marked_legacy: parsed.file_marked_legacy,
        manual_meta: parsed.manual_meta,
        records,
    }))
}

struct ScannedLedgerFile {
    name: String,
    path: PathBuf,
    mtime_ns: i128,
    file_size: u64,
    is_dirty: bool,
}

struct DirtyTask {
    scope: String,
    name: String,
    path: PathBuf,
    mtime_ns: i128,
    file_size: u64,
}

struct AttributedRecord<'a> {
    rec: &'a PackedUsageRecord,
    is_legacy: bool,
    user_key: &'a str,
    user_name: &'a str,
}

fn compute_summary_snapshot_sig(query: &LedgerSummaryQuery) -> [u8; 32] {
    let mut h = Sha256::new();
    for s in [
        query.scope.as_str(),
        query.today.as_str(),
        query.time_zone.as_str(),
        query.source.as_str(),
    ] {
        let b = s.as_bytes();
        h.update((b.len() as u32).to_le_bytes());
        h.update(b);
    }
    hash_opt_str(&mut h, query.fallback_scope.as_deref());
    hash_opt_i32(&mut h, query.fixed_offset_secs);
    hash_opt_i64(&mut h, query.tz_min_ms);
    hash_opt_i64(&mut h, query.tz_max_ms);
    match &query.tz_transitions {
        Some(list) => {
            h.update([1u8]);
            h.update((list.len() as u32).to_le_bytes());
            for t in list {
                h.update(t.at_ms.to_le_bytes());
                h.update(t.offset_secs.to_le_bytes());
            }
        }
        None => h.update([0u8]),
    }
    h.update(compute_known_accounts_hash(&query.known_accounts));
    h.finalize().into()
}

pub fn query_usage_ledger_summary_json(query_json: &str) -> Option<String> {
    let query: LedgerSummaryQuery = serde_json::from_str(query_json).ok()?;
    if query.directory.is_empty()
        || query.scope.is_empty()
        || (!is_hex64(&query.scope) && query.scope != "all")
    {
        return None;
    }

    let week_start_str = week_start(&query.today)?;
    let month_prefix = &query.today[..7];
    let updated_at = format_iso_utc(query.now_ms)?;
    let snapshot_sig = compute_summary_snapshot_sig(&query);

    let dir = Path::new(&query.directory);
    let accounts_stamp = read_cache_file_stamp(&dir.join("accounts-v1.json"));
    let ownership_stamp = read_cache_file_stamp(&dir.join("ownership-v1.json"));
    let all_scopes = list_scope_directories(dir).ok()?;

    let target_scopes: Vec<String> = if query.scope == "all" {
        if !all_scopes.is_empty() {
            all_scopes.clone()
        } else if let Some(fb) = query.fallback_scope.as_ref().filter(|s| is_hex64(s)) {
            vec![fb.clone()]
        } else {
            Vec::new()
        }
    } else {
        vec![query.scope.clone()]
    };
    let target_set: HashSet<&str> = target_scopes.iter().map(String::as_str).collect();
    let all_scope_set: HashSet<&str> = all_scopes.iter().map(String::as_str).collect();

    let scan_scopes: Vec<String> = if all_scopes.len() > 1 {
        let mut seen_sc = HashSet::new();
        let mut merged = Vec::new();
        for s in all_scopes.iter().chain(target_scopes.iter()) {
            if seen_sc.insert(s.as_str()) {
                merged.push(s.clone());
            }
        }
        merged
    } else {
        target_scopes.clone()
    };
    let scan_scope_set: HashSet<&str> = scan_scopes.iter().map(String::as_str).collect();

    let mut dirty_by_scope: HashMap<String, HashSet<String>> = HashMap::new();
    for raw in &query.dirty_rel_paths {
        let norm = raw.replace('\\', "/");
        if let Some((scope_part, file_part)) = norm.split_once('/') {
            dirty_by_scope
                .entry(scope_part.to_string())
                .or_default()
                .insert(file_part.to_string());
        }
    }

    let cache_path = dir.join(LEDGER_CACHE_FILE);
    let (mut bin_mtime_ns, mut bin_size) = read_cache_file_stamp(&cache_path);
    let mut bin_stamp_valid = bin_size.is_none() || bin_mtime_ns.is_some();

    let mut scanned_scopes: Vec<(String, Vec<ScannedLedgerFile>)> =
        Vec::with_capacity(scan_scopes.len());
    for s in &scan_scopes {
        let scope_dir = dir.join(s);
        let scope_dirty = dirty_by_scope.get(s.as_str());
        let mut files_meta: Vec<ScannedLedgerFile> = Vec::new();
        match fs::read_dir(&scope_dir) {
            Ok(rd) => {
                for entry in rd {
                    let Ok(entry) = entry else {
                        return None;
                    };
                    let os_name = entry.file_name();
                    let Some(name_str) = os_name.to_str() else {
                        continue;
                    };
                    if !is_ledger_file_name(name_str) {
                        continue;
                    }
                    let full_path = entry.path();
                    let is_symlink = entry
                        .file_type()
                        .map(|ft| ft.is_symlink())
                        .unwrap_or(false);
                    let meta_res = if is_symlink {
                        fs::metadata(&full_path)
                    } else {
                        entry.metadata()
                    };
                    let file_meta = match meta_res {
                        Ok(m) => m,
                        Err(e) if e.kind() == std::io::ErrorKind::NotFound => continue,
                        Err(_) => return None,
                    };
                    let mtime_ns = mtime_ns_from_metadata(&file_meta)?;
                    let file_size = file_meta.len();
                    let is_dirty = scope_dirty.is_some_and(|set| set.contains(name_str));
                    files_meta.push(ScannedLedgerFile {
                        name: name_str.to_string(),
                        path: full_path,
                        mtime_ns,
                        file_size,
                        is_dirty,
                    });
                }
            }
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
            Err(_) => return None,
        }
        files_meta.sort_by(|a, b| a.name.cmp(&b.name));
        scanned_scopes.push((s.clone(), files_meta));
    }

    let stamps_valid = (accounts_stamp.1.is_none() || accounts_stamp.0.is_some())
        && (ownership_stamp.1.is_none() || ownership_stamp.0.is_some());

    let scope_allowed = |s: &str| -> bool {
        scan_scope_set.contains(s) || all_scope_set.contains(s) || target_set.contains(s)
    };

    let mut hot_mem: Option<(Arc<SummaryEntriesMap>, Vec<String>, Vec<String>, u64)> = None;

    if bin_stamp_valid {
        let mut need_join_pending = false;
        {
            let mut guard = LEDGER_MEM_CACHE.lock().unwrap_or_else(|e| e.into_inner());
            if let Some(c) = guard.as_mut() {
                if c.directory == query.directory {
                    let mut stamp_matches =
                        c.bin_mtime_ns == bin_mtime_ns && c.bin_size == bin_size;
                    if !stamp_matches && c.persist_pending {
                        need_join_pending = true;
                    } else if !stamp_matches && c.persist_gen > 0 {
                        // Worker may have finished writing right between our initial stat and lock.
                        let (re_mtime, re_size) = read_cache_file_stamp(&cache_path);
                        if c.bin_mtime_ns == re_mtime && c.bin_size == re_size {
                            bin_mtime_ns = re_mtime;
                            bin_size = re_size;
                            bin_stamp_valid = bin_size.is_none() || bin_mtime_ns.is_some();
                            stamp_matches = true;
                        }
                    }

                    if stamp_matches {
                        let (needs_retain, all_files_match) = if c.soft_released {
                            let retain = c.file_stamps.keys().any(|s| !scope_allowed(s));
                            let files_ok = scanned_scopes.iter().all(|(s, files)| {
                                let stamp_map = c.file_stamps.get(s.as_str());
                                let expected_len = stamp_map.map(|m| m.len()).unwrap_or(0);
                                expected_len == files.len()
                                    && files.iter().all(|f| {
                                        !f.is_dirty
                                            && stamp_map.and_then(|m| m.get(f.name.as_str()))
                                                == Some(&(f.mtime_ns, f.file_size))
                                    })
                            });
                            (retain, files_ok)
                        } else {
                            let retain = c.entries.keys().any(|&s_idx| {
                                c.scope_pool
                                    .get(s_idx as usize)
                                    .is_none_or(|s| !scope_allowed(s))
                            });
                            let files_ok = scanned_scopes.iter().all(|(s, files)| {
                                let scope_entries = c
                                    .scope_pool
                                    .iter()
                                    .position(|x| x == s)
                                    .and_then(|idx| c.entries.get(&(idx as u16)));
                                let expected_len = scope_entries.map(|m| m.len()).unwrap_or(0);
                                expected_len == files.len()
                                    && files.iter().all(|f| {
                                        !f.is_dirty
                                            && scope_entries
                                                .and_then(|m| m.get(f.name.as_str()))
                                                .is_some_and(|e| {
                                                    e.mtime_ns == f.mtime_ns
                                                        && e.file_size == f.file_size
                                                })
                                    })
                            });
                            (retain, files_ok)
                        };

                        if !needs_retain && all_files_match && stamps_valid {
                            if let Some(snap) = c.last_snapshot.as_mut() {
                                if snap.snapshot_sig == snapshot_sig
                                    && snap.accounts_stamp == accounts_stamp
                                    && snap.ownership_stamp == ownership_stamp
                                    && snap.all_scopes == all_scopes
                                {
                                    snap.snapshot.updated_at = updated_at;
                                    return serde_json::to_string(&snap.snapshot).ok();
                                }
                            }
                        }

                        if !c.soft_released {
                            hot_mem = Some((
                                Arc::clone(&c.entries),
                                c.model_pool.clone(),
                                c.scope_pool.clone(),
                                c.persist_gen,
                            ));
                        }
                    }
                }
            }
        }

        if need_join_pending {
            join_background_persist();
            let (re_mtime, re_size) = read_cache_file_stamp(&cache_path);
            bin_mtime_ns = re_mtime;
            bin_size = re_size;
            bin_stamp_valid = bin_size.is_none() || bin_mtime_ns.is_some();
            if bin_stamp_valid {
                let mut guard = LEDGER_MEM_CACHE.lock().unwrap_or_else(|e| e.into_inner());
                if let Some(c) = guard.as_mut() {
                    if c.directory == query.directory
                        && c.bin_mtime_ns == bin_mtime_ns
                        && c.bin_size == bin_size
                    {
                        let (needs_retain, all_files_match) = if c.soft_released {
                            let retain = c.file_stamps.keys().any(|s| !scope_allowed(s));
                            let files_ok = scanned_scopes.iter().all(|(s, files)| {
                                let stamp_map = c.file_stamps.get(s.as_str());
                                let expected_len = stamp_map.map(|m| m.len()).unwrap_or(0);
                                expected_len == files.len()
                                    && files.iter().all(|f| {
                                        !f.is_dirty
                                            && stamp_map.and_then(|m| m.get(f.name.as_str()))
                                                == Some(&(f.mtime_ns, f.file_size))
                                    })
                            });
                            (retain, files_ok)
                        } else {
                            let retain = c.entries.keys().any(|&s_idx| {
                                c.scope_pool
                                    .get(s_idx as usize)
                                    .is_none_or(|s| !scope_allowed(s))
                            });
                            let files_ok = scanned_scopes.iter().all(|(s, files)| {
                                let scope_entries = c
                                    .scope_pool
                                    .iter()
                                    .position(|x| x == s)
                                    .and_then(|idx| c.entries.get(&(idx as u16)));
                                let expected_len = scope_entries.map(|m| m.len()).unwrap_or(0);
                                expected_len == files.len()
                                    && files.iter().all(|f| {
                                        !f.is_dirty
                                            && scope_entries
                                                .and_then(|m| m.get(f.name.as_str()))
                                                .is_some_and(|e| {
                                                    e.mtime_ns == f.mtime_ns
                                                        && e.file_size == f.file_size
                                                })
                                    })
                            });
                            (retain, files_ok)
                        };

                        if !needs_retain && all_files_match && stamps_valid {
                            if let Some(snap) = c.last_snapshot.as_mut() {
                                if snap.snapshot_sig == snapshot_sig
                                    && snap.accounts_stamp == accounts_stamp
                                    && snap.ownership_stamp == ownership_stamp
                                    && snap.all_scopes == all_scopes
                                {
                                    snap.snapshot.updated_at = updated_at;
                                    return serde_json::to_string(&snap.snapshot).ok();
                                }
                            }
                        }

                        if !c.soft_released {
                            hot_mem = Some((
                                Arc::clone(&c.entries),
                                c.model_pool.clone(),
                                c.scope_pool.clone(),
                                c.persist_gen,
                            ));
                        }
                    }
                }
            }
        }
    }

    let was_mem_hit = hot_mem.is_some();
    let (
        mut cache_arc,
        mut model_interner,
        mut scope_interner,
        mut cache_dirty,
        had_valid_bin,
        mem_persist_gen,
    ) = match hot_mem {
        Some((arc, mpool, spool, pgen)) => (
            arc,
            StringPoolBuilder::from_pool(mpool),
            StringPoolBuilder::from_pool(spool),
            false,
            bin_size.is_some() && bin_stamp_valid,
            pgen,
        ),
        None => {
            let (map, m_builder, s_builder, dirty) = load_binary_cache(&cache_path);
            (Arc::new(map), m_builder, s_builder, dirty, !dirty, 0)
        }
    };

    let stale_scope_idxs: Vec<u16> = cache_arc
        .keys()
        .copied()
        .filter(|&s_idx| {
            scope_interner
                .pool
                .get(s_idx as usize)
                .is_none_or(|s| !scope_allowed(s))
        })
        .collect();
    if !stale_scope_idxs.is_empty() {
        let cache_map = Arc::make_mut(&mut cache_arc);
        for s_idx in stale_scope_idxs {
            cache_map.remove(&s_idx);
            cache_dirty = true;
        }
    }

    let mut scope_files: Vec<(u16, String, Vec<String>)> = Vec::with_capacity(scanned_scopes.len());
    let mut dirty_tasks: Vec<DirtyTask> = Vec::new();

    for (s, files) in scanned_scopes {
        let s_idx = scope_interner.intern(&s)?;
        let valid_set: HashSet<&str> = files.iter().map(|f| f.name.as_str()).collect();
        let has_removed = cache_arc
            .get(&s_idx)
            .is_some_and(|m| m.keys().any(|cname| !valid_set.contains(cname.as_ref())));
        if has_removed {
            let cache_map = Arc::make_mut(&mut cache_arc);
            if let Some(scope_map) = cache_map.get_mut(&s_idx) {
                scope_map.retain(|cname, _| valid_set.contains(cname.as_ref()));
                cache_dirty = true;
            }
        }

        let mut existing_files = Vec::with_capacity(files.len());
        let scope_entries = cache_arc.get(&s_idx);
        for f in files {
            let cache_hit = !f.is_dirty
                && scope_entries
                    .and_then(|m| m.get(f.name.as_str()))
                    .is_some_and(|e| e.mtime_ns == f.mtime_ns && e.file_size == f.file_size);
            if !cache_hit {
                dirty_tasks.push(DirtyTask {
                    scope: s.clone(),
                    name: f.name.clone(),
                    path: f.path,
                    mtime_ns: f.mtime_ns,
                    file_size: f.file_size,
                });
            }
            existing_files.push(f.name);
        }
        scope_files.push((s_idx, s, existing_files));
    }

    let meta = load_accounts_meta(dir).ok()?;
    let ownership = load_ownership(dir).ok()?;

    let mut owner_by_name: HashMap<String, String> = HashMap::new();
    for (conv_id, owner_scope) in &ownership {
        if is_hex64(owner_scope) {
            if !is_valid_guid(conv_id) {
                return None;
            }
            let file_name = format!("{}.json", sha256_hex(&conv_id.to_ascii_lowercase()));
            owner_by_name.insert(file_name, owner_scope.clone());
        }
    }

    if !dirty_tasks.is_empty() {
        let parsed_results = try_parallel_map(
            dirty_tasks,
            PARALLEL_DIRTY_THRESHOLD + 1,
            DEFAULT_MAX_WORKERS,
            |task| {
                let status = parse_summary_ledger_file(
                    &task.scope,
                    &task.path,
                    task.mtime_ns,
                    task.file_size,
                );
                if matches!(status, ParseFileStatus::TransientError) {
                    Err(())
                } else {
                    Ok((task.scope, task.name, status))
                }
            },
        )
        .ok()?;

        // Arc::make_mut here only shallow-clones HashMap + Arc refcounts (zero Vec<PackedUsageRecord> deep copy!).
        let cache_map = Arc::make_mut(&mut cache_arc);
        for (scope, name, status) in parsed_results {
            let s_idx = scope_interner.intern(&scope)?;
            match status {
                ParseFileStatus::Parsed(parsed) => {
                    let entry = intern_parsed_entry(parsed, &mut model_interner)?;
                    cache_map
                        .entry(s_idx)
                        .or_default()
                        .insert(name.into_boxed_str(), entry);
                    cache_dirty = true;
                }
                ParseFileStatus::Missing => {
                    if let Some(scope_map) = cache_map.get_mut(&s_idx) {
                        if scope_map.remove(name.as_str()).is_some() {
                            cache_dirty = true;
                        }
                    }
                }
                ParseFileStatus::TransientError => return None,
            }
        }
    }

    if cache_dirty {
        shrink_entries_map(Arc::make_mut(&mut cache_arc));
    }
    let model_pool = model_interner.into_pool();
    let scope_pool = scope_interner.into_pool();

    let total_entries: usize = cache_arc.values().map(|m| m.len()).sum();
    let use_async_persist =
        cache_dirty && had_valid_bin && total_entries >= ASYNC_PERSIST_MIN_ENTRIES;

    let (cache_ok_for_mem, final_bin_mtime_ns, final_bin_size, final_persist_gen) =
        if use_async_persist {
            let persist_gen = allocate_persist_gen();
            {
                let mut guard = LEDGER_MEM_CACHE.lock().unwrap_or_else(|e| e.into_inner());
                *guard = Some(InMemLedgerCache {
                    directory: query.directory.clone(),
                    bin_mtime_ns,
                    bin_size,
                    model_pool: model_pool.clone(),
                    scope_pool: scope_pool.clone(),
                    entries: Arc::clone(&cache_arc),
                    file_stamps: HashMap::new(),
                    soft_released: false,
                    last_snapshot: None,
                    persist_gen,
                    persist_pending: true,
                });
            }
            enqueue_background_binary_persist(
                persist_gen,
                query.directory.clone(),
                Arc::clone(&cache_arc),
                model_pool.clone(),
                scope_pool.clone(),
            );
            (true, bin_mtime_ns, bin_size, persist_gen)
        } else if cache_dirty {
            join_background_persist();
            let persisted = persist_binary_cache(dir, &cache_arc, &model_pool, &scope_pool);
            let (new_mtime_ns, new_size) = read_cache_file_stamp(&cache_path);
            let ok = persisted && (new_size.is_none() || new_mtime_ns.is_some());
            let mut guard = LEDGER_MEM_CACHE.lock().unwrap_or_else(|e| e.into_inner());
            if ok {
                *guard = Some(InMemLedgerCache {
                    directory: query.directory.clone(),
                    bin_mtime_ns: new_mtime_ns,
                    bin_size: new_size,
                    model_pool: model_pool.clone(),
                    scope_pool: scope_pool.clone(),
                    entries: Arc::clone(&cache_arc),
                    file_stamps: HashMap::new(),
                    soft_released: false,
                    last_snapshot: None,
                    persist_gen: 0,
                    persist_pending: false,
                });
            } else if guard
                .as_ref()
                .is_some_and(|c| c.directory == query.directory)
            {
                *guard = None;
            }
            (ok, new_mtime_ns, new_size, 0)
        } else if !was_mem_hit && bin_stamp_valid {
            let mut guard = LEDGER_MEM_CACHE.lock().unwrap_or_else(|e| e.into_inner());
            *guard = Some(InMemLedgerCache {
                directory: query.directory.clone(),
                bin_mtime_ns,
                bin_size,
                model_pool: model_pool.clone(),
                scope_pool: scope_pool.clone(),
                entries: Arc::clone(&cache_arc),
                file_stamps: HashMap::new(),
                soft_released: false,
                last_snapshot: None,
                persist_gen: 0,
                persist_pending: false,
            });
            (true, bin_mtime_ns, bin_size, 0)
        } else {
            (bin_stamp_valid, bin_mtime_ns, bin_size, mem_persist_gen)
        };

    let cache_map = &*cache_arc;
    let multi_scope = scope_files.len() > 1;
    let use_bitmask_dedup = multi_scope && scope_pool.len() <= 64;

    let mut total_records_all: usize = 0;
    let mut total_target_records: usize = 0;
    let mut target_files_count: usize = 0;
    for (s_idx, s, files) in &scope_files {
        let is_target = target_set.contains(s.as_str());
        let Some(scope_entries) = cache_map.get(s_idx) else {
            continue;
        };
        for name in files {
            let Some(entry) = scope_entries.get(name.as_str()) else {
                continue;
            };
            if !entry.unreadable {
                let len = entry.records.len();
                total_records_all = total_records_all.saturating_add(len);
                if is_target {
                    total_target_records = total_target_records.saturating_add(len);
                    target_files_count += 1;
                }
            }
        }
    }

    let mut record_scopes_mask: HashMap<&RecordId, u64> = if use_bitmask_dedup {
        HashMap::with_capacity(total_records_all)
    } else {
        HashMap::new()
    };
    let mut record_scopes_vec: HashMap<&RecordId, Vec<u16>> =
        if multi_scope && !use_bitmask_dedup {
            HashMap::with_capacity(total_records_all)
        } else {
            HashMap::new()
        };
    let mut parsed_entries: Vec<(&str, &str, &CachedFileEntry)> =
        Vec::with_capacity(target_files_count);
    let mut unreadable: i64 = 0;

    for (s_idx, s, files) in &scope_files {
        let is_target = target_set.contains(s.as_str());
        let Some(scope_entries) = cache_map.get(s_idx) else {
            continue;
        };
        let scope_bit = if use_bitmask_dedup {
            1u64 << (*s_idx as u32)
        } else {
            0
        };
        for name in files {
            let Some(entry) = scope_entries.get(name.as_str()) else {
                continue;
            };
            if entry.unreadable {
                if is_target {
                    unreadable += 1;
                }
                continue;
            }
            if use_bitmask_dedup {
                for r in &entry.records {
                    *record_scopes_mask.entry(&r.id).or_insert(0) |= scope_bit;
                }
            } else if multi_scope {
                let mut seen_rids: HashSet<&RecordId> = HashSet::with_capacity(entry.records.len());
                for r in &entry.records {
                    if seen_rids.insert(&r.id) {
                        let list = record_scopes_vec.entry(&r.id).or_default();
                        if !list.contains(s_idx) {
                            list.push(*s_idx);
                        }
                    }
                }
            }
            if is_target {
                parsed_entries.push((s.as_str(), name.as_str(), entry.as_ref()));
            }
        }
    }

    let known_keys: Vec<String> = query.known_accounts.iter().map(|(k, _)| k.clone()).collect();
    let known_map: HashMap<String, &KnownAccountInfo> = query
        .known_accounts
        .iter()
        .map(|(k, v)| (k.clone(), v))
        .collect();
    let known_index: HashMap<&str, usize> = known_keys
        .iter()
        .enumerate()
        .map(|(i, k)| (k.as_str(), i))
        .collect();

    let get_account_name = |s: &str| -> String {
        let m = meta.get(s).or_else(|| known_map.get(s).copied());
        if let Some(info) = m {
            if let Some(email) = opt_non_empty(info.email.as_deref()) {
                return email.to_string();
            }
            if let Some(name) = opt_non_empty(info.name.as_deref()) {
                return name.to_string();
            }
        }
        format!("Account ({})", &s[..8.min(s.len())])
    };

    let mut account_name_cache: HashMap<&str, String> =
        HashMap::with_capacity(scan_scopes.len() + owner_by_name.len());
    for s in &scan_scopes {
        account_name_cache.insert(s.as_str(), get_account_name(s));
    }
    for owner_scope in owner_by_name.values() {
        account_name_cache
            .entry(owner_scope.as_str())
            .or_insert_with(|| get_account_name(owner_scope));
    }

    let scope_bit_by_str: HashMap<&str, u64> = if use_bitmask_dedup {
        scope_pool
            .iter()
            .enumerate()
            .map(|(idx, s)| (s.as_str(), 1u64 << (idx as u32)))
            .collect()
    } else {
        HashMap::new()
    };
    let mut primary_scope_by_mask: HashMap<u64, Option<String>> = HashMap::new();

    let mut manual_entries: Vec<ManualUsageRecordOut> = Vec::new();
    let mut seen_map: HashMap<&RecordId, usize> = HashMap::with_capacity(total_target_records);
    let mut seen_vec: Vec<AttributedRecord<'_>> = Vec::with_capacity(total_target_records);

    for (s, file_name, entry) in parsed_entries {
        if let Some(m) = &entry.manual_meta {
            let tokens_val: Value = if m.tokens_json.is_empty() {
                serde_json::json!({ "prompt": 0, "candidates": 0, "total": 0 })
            } else {
                serde_json::from_str(&m.tokens_json).unwrap_or_else(|_| {
                    serde_json::json!({ "prompt": 0, "candidates": 0, "total": 0 })
                })
            };
            manual_entries.push(ManualUsageRecordOut {
                id: m.doc_id.clone(),
                hash: file_name
                    .strip_suffix(".json")
                    .unwrap_or(file_name)
                    .to_string(),
                account: s.to_string(),
                timestamp: json_number_from_f64(m.timestamp),
                source: "remote-manual".to_string(),
                model: m.model.clone(),
                tokens: tokens_val,
                project_name: m.project_name.clone(),
                note: m.note.clone(),
                ts_sort: m.timestamp,
            });
        }
        let explicit_owner = owner_by_name.get(file_name).map(|v| v.as_str());
        let explicit_owner_bit = if use_bitmask_dedup {
            explicit_owner
                .and_then(|eo| scope_bit_by_str.get(eo).copied())
                .unwrap_or(0)
        } else {
            0
        };
        for r in &entry.records {
            let (is_duplicate, resolved_owner) = if use_bitmask_dedup {
                match record_scopes_mask.get(&r.id).copied() {
                    Some(mask) if mask != 0 => {
                        let dup = (mask & (mask - 1)) != 0;
                        let ro = if explicit_owner_bit != 0 && (mask & explicit_owner_bit) != 0 {
                            explicit_owner
                        } else {
                            None
                        };
                        if query.scope != "all" {
                            if let Some(owner) = ro {
                                if owner != s {
                                    continue;
                                }
                            } else if dup {
                                let primary = primary_scope_by_mask.entry(mask).or_insert_with(
                                    || {
                                        let scopes_list: Vec<String> = scope_files
                                            .iter()
                                            .filter(|(si, _, _)| {
                                                (mask & (1u64 << (*si as u32))) != 0
                                            })
                                            .map(|(_, sc, _)| sc.clone())
                                            .collect();
                                        pick_primary_scope(
                                            &scopes_list,
                                            &meta,
                                            &known_map,
                                            &known_index,
                                        )
                                    },
                                );
                                if primary.as_deref() != Some(s) {
                                    continue;
                                }
                            }
                        }
                        (dup, ro)
                    }
                    _ => (false, explicit_owner.filter(|&eo| eo == s)),
                }
            } else if multi_scope {
                match record_scopes_vec.get(&r.id) {
                    Some(scope_idxs) => {
                        let dup = scope_idxs.len() > 1;
                        let ro = explicit_owner.filter(|&eo| {
                            scope_idxs
                                .iter()
                                .any(|&si| scope_pool.get(si as usize).map(String::as_str) == Some(eo))
                        });
                        if query.scope != "all" {
                            if let Some(owner) = ro {
                                if owner != s {
                                    continue;
                                }
                            } else if dup {
                                let scopes_list: Vec<String> = scope_idxs
                                    .iter()
                                    .filter_map(|&si| scope_pool.get(si as usize).cloned())
                                    .collect();
                                if pick_primary_scope(&scopes_list, &meta, &known_map, &known_index)
                                    .as_deref()
                                    != Some(s)
                                {
                                    continue;
                                }
                            }
                        }
                        (dup, ro)
                    }
                    None => (false, explicit_owner.filter(|&eo| eo == s)),
                }
            } else {
                (false, explicit_owner.filter(|&eo| eo == s))
            };

            let effective_owner = resolved_owner.or(if is_duplicate { None } else { Some(s) });
            let is_legacy = (effective_owner.is_none() && is_duplicate)
                || (resolved_owner.is_none() && entry.file_marked_legacy);
            let user_key_str = if query.scope == "all" && is_legacy {
                "legacy"
            } else {
                effective_owner.unwrap_or(s)
            };
            let resolve_name = |k: &str| -> &str {
                if k == "legacy" {
                    LEGACY_DISPLAY_NAME
                } else {
                    account_name_cache
                        .get(k)
                        .map(String::as_str)
                        .unwrap_or(LEGACY_DISPLAY_NAME)
                }
            };

            let r_sum = r.sum();
            if let Some(&idx) = seen_map.get(&r.id) {
                let prev = &seen_vec[idx];
                let prev_sum = prev.rec.sum();
                if r_sum > prev_sum {
                    seen_vec[idx] = AttributedRecord {
                        rec: r,
                        is_legacy: is_legacy || r.is_legacy(),
                        user_key: user_key_str,
                        user_name: resolve_name(user_key_str),
                    };
                } else if r_sum == prev_sum && effective_owner == Some(s) && prev.is_legacy {
                    seen_vec[idx] = AttributedRecord {
                        rec: r,
                        is_legacy: false,
                        user_key: s,
                        user_name: resolve_name(s),
                    };
                }
            } else {
                let idx = seen_vec.len();
                seen_map.insert(&r.id, idx);
                seen_vec.push(AttributedRecord {
                    rec: r,
                    is_legacy: is_legacy || r.is_legacy(),
                    user_key: user_key_str,
                    user_name: resolve_name(user_key_str),
                });
            }
        }
    }

    let mut daily: BTreeMap<u32, UsageDayBucketOut> = BTreeMap::new();
    let mut models_set: HashSet<u16> = HashSet::new();
    let mut users_order: Vec<String> = Vec::new();
    let mut users_seen: HashSet<&str> = HashSet::new();
    let mut unknown_tokens: i64 = 0;
    let mut unknown_requests: i64 = 0;
    let mut partial_requests: i64 = 0;
    let mut legacy_tokens: i64 = 0;

    for attr in &seen_vec {
        let r = attr.rec;
        models_set.insert(r.model_idx);
        if users_seen.insert(attr.user_key) {
            users_order.push(attr.user_key.to_string());
        }
        let token_sum = r.sum();
        if attr.is_legacy {
            legacy_tokens = legacy_tokens.saturating_add(token_sum);
        }
        if r.is_partial() {
            partial_requests += 1;
        }
        if r.at < 0 {
            unknown_tokens = unknown_tokens.saturating_add(token_sum);
            unknown_requests += 1;
            continue;
        }
        let (y, m, d, hour) = date_ymd_hour_from_tz(
            query.fixed_offset_secs,
            query.tz_min_ms,
            query.tz_max_ms,
            query.tz_transitions.as_deref(),
            r.at,
        )?;
        let model_name = model_pool.get(r.model_idx as usize)?.as_str();
        let ymd_key = pack_ymd(y, m, d);
        let day = daily.entry(ymd_key).or_insert_with(|| UsageDayBucketOut {
            date: format_date_ymd(y, m, d),
            models: BTreeMap::new(),
            users: BTreeMap::new(),
            hours: [0; 24],
            hour_requests: [0; 24],
            hour_models: BTreeMap::new(),
            legacy_tokens: 0,
        });
        if hour < 24 {
            day.hours[hour] = day.hours[hour].saturating_add(token_sum);
            day.hour_requests[hour] += 1;
            let hm_map = day.hour_models.entry(hour as u8).or_default();
            let hmb = if let Some(existing) = hm_map.get_mut(model_name) {
                existing
            } else {
                hm_map
                    .entry(model_name.to_string())
                    .or_insert(UsageBucketCountsOut {
                        uncached: 0,
                        cache_read: 0,
                        cache_write: 0,
                        output: 0,
                        total: 0,
                        requests: 0,
                    })
            };
            hmb.uncached = hmb.uncached.saturating_add(nn_i64(r.uncached));
            hmb.cache_read = hmb.cache_read.saturating_add(nn_i64(r.cache_read));
            hmb.cache_write = hmb.cache_write.saturating_add(nn_i64(r.cache_write));
            hmb.output = hmb.output.saturating_add(nn_i64(r.output));
            hmb.total = hmb.total.saturating_add(token_sum);
            hmb.requests += 1;
        }
        if attr.is_legacy {
            day.legacy_tokens = day.legacy_tokens.saturating_add(token_sum);
        }

        let mb = if let Some(existing) = day.models.get_mut(model_name) {
            existing
        } else {
            day.models
                .entry(model_name.to_string())
                .or_insert(UsageBucketCountsOut {
                    uncached: 0,
                    cache_read: 0,
                    cache_write: 0,
                    output: 0,
                    total: 0,
                    requests: 0,
                })
        };
        mb.uncached = mb.uncached.saturating_add(nn_i64(r.uncached));
        mb.cache_read = mb.cache_read.saturating_add(nn_i64(r.cache_read));
        mb.cache_write = mb.cache_write.saturating_add(nn_i64(r.cache_write));
        mb.output = mb.output.saturating_add(nn_i64(r.output));
        mb.total = mb.total.saturating_add(token_sum);
        mb.requests += 1;

        let ub = if let Some(existing) = day.users.get_mut(attr.user_key) {
            existing
        } else {
            day.users
                .entry(attr.user_key.to_string())
                .or_insert_with(|| UsageUserBucketOut {
                    name: attr.user_name.to_string(),
                    user_key: attr.user_key.to_string(),
                    is_legacy: attr.is_legacy,
                    uncached: 0,
                    cache_read: 0,
                    cache_write: 0,
                    output: 0,
                    total: 0,
                    requests: 0,
                    models: BTreeMap::new(),
                })
        };
        ub.uncached = ub.uncached.saturating_add(nn_i64(r.uncached));
        ub.cache_read = ub.cache_read.saturating_add(nn_i64(r.cache_read));
        ub.cache_write = ub.cache_write.saturating_add(nn_i64(r.cache_write));
        ub.output = ub.output.saturating_add(nn_i64(r.output));
        ub.total = ub.total.saturating_add(token_sum);
        ub.requests += 1;
        let umb = if let Some(existing) = ub.models.get_mut(model_name) {
            existing
        } else {
            ub.models
                .entry(model_name.to_string())
                .or_insert(UsageBucketCountsOut {
                    uncached: 0,
                    cache_read: 0,
                    cache_write: 0,
                    output: 0,
                    total: 0,
                    requests: 0,
                })
        };
        umb.uncached = umb.uncached.saturating_add(nn_i64(r.uncached));
        umb.cache_read = umb.cache_read.saturating_add(nn_i64(r.cache_read));
        umb.cache_write = umb.cache_write.saturating_add(nn_i64(r.cache_write));
        umb.output = umb.output.saturating_add(nn_i64(r.output));
        umb.total = umb.total.saturating_add(token_sum);
        umb.requests += 1;
    }

    let mut days: Vec<UsageDayBucketOut> = daily.into_values().collect();
    for day in &mut days {
        if day.users.len() <= 1 {
            for u_data in day.users.values_mut() {
                u_data.models.clear();
            }
        }
    }
    let day_total = |d: &UsageDayBucketOut| -> i64 {
        d.models
            .values()
            .fold(0_i64, |acc, b| acc.saturating_add(b.total))
    };
    let today_hours = days
        .iter()
        .find(|d| d.date == query.today)
        .map(|d| d.hours)
        .unwrap_or([0; 24]);
    let today_hour_requests = days
        .iter()
        .find(|d| d.date == query.today)
        .map(|d| d.hour_requests)
        .unwrap_or([0; 24]);
    let today_hour_models = days
        .iter()
        .find(|d| d.date == query.today)
        .map(|d| d.hour_models.clone())
        .unwrap_or_default();

    let mut users_summary: BTreeMap<String, UsageUserBucketOut> = BTreeMap::new();
    for day in &days {
        for (u_key, u_data) in &day.users {
            let target = if let Some(existing) = users_summary.get_mut(u_key.as_str()) {
                existing
            } else {
                users_summary
                    .entry(u_key.clone())
                    .or_insert_with(|| UsageUserBucketOut {
                        name: u_data.name.clone(),
                        user_key: u_key.clone(),
                        is_legacy: u_data.is_legacy,
                        uncached: 0,
                        cache_read: 0,
                        cache_write: 0,
                        output: 0,
                        total: 0,
                        requests: 0,
                        models: BTreeMap::new(),
                    })
            };
            target.uncached = target.uncached.saturating_add(u_data.uncached);
            target.cache_read = target.cache_read.saturating_add(u_data.cache_read);
            target.cache_write = target.cache_write.saturating_add(u_data.cache_write);
            target.output = target.output.saturating_add(u_data.output);
            target.total = target.total.saturating_add(u_data.total);
            target.requests += u_data.requests;
        }
    }

    let mut user_meta: BTreeMap<String, UsageUserMetaOut> = BTreeMap::new();
    for k in &users_order {
        if k == "legacy" {
            user_meta.insert(
                k.clone(),
                UsageUserMetaOut {
                    name: LEGACY_DISPLAY_NAME.to_string(),
                    email: LEGACY_DISPLAY_NAME.to_string(),
                    is_legacy: true,
                },
            );
        } else {
            let name = get_account_name(k);
            let email = meta
                .get(k)
                .and_then(|v| opt_non_empty(v.email.as_deref()))
                .or_else(|| {
                    known_map
                        .get(k)
                        .and_then(|v| opt_non_empty(v.email.as_deref()))
                })
                .map(|s| s.to_string())
                .unwrap_or_else(|| name.clone());
            user_meta.insert(
                k.clone(),
                UsageUserMetaOut {
                    name,
                    email,
                    is_legacy: false,
                },
            );
        }
    }

    let mut models: Vec<String> = models_set
        .into_iter()
        .filter_map(|idx| model_pool.get(idx as usize).cloned())
        .collect();
    models.sort();

    let today_tokens: i64 = days
        .iter()
        .filter(|d| d.date == query.today)
        .map(day_total)
        .fold(0_i64, |acc, v| acc.saturating_add(v));
    let week_tokens: i64 = days
        .iter()
        .filter(|d| {
            d.date.as_str() >= week_start_str.as_str() && d.date.as_str() <= query.today.as_str()
        })
        .map(day_total)
        .fold(0_i64, |acc, v| acc.saturating_add(v));
    let month_tokens: i64 = days
        .iter()
        .filter(|d| {
            d.date.len() >= 7
                && &d.date[..7] == month_prefix
                && d.date.as_str() <= query.today.as_str()
        })
        .map(day_total)
        .fold(0_i64, |acc, v| acc.saturating_add(v));
    let total_tokens: i64 = days
        .iter()
        .map(day_total)
        .fold(0_i64, |acc, v| acc.saturating_add(v))
        .saturating_add(unknown_tokens);
    let first_date = days.first().map(|d| d.date.clone());

    manual_entries.sort_by(|a, b| b.ts_sort.total_cmp(&a.ts_sort));

    let snapshot = UsageSummarySnapshotOut {
        account_key: query.scope.clone(),
        view_scope: query.scope,
        time_zone: query.time_zone,
        today: query.today,
        today_hours,
        today_hour_requests,
        today_hour_models,
        days,
        models,
        users: users_order,
        user_meta,
        users_summary,
        legacy_tokens,
        today_tokens,
        week_tokens,
        month_tokens,
        total_tokens,
        unknown_tokens,
        unknown_requests,
        partial_requests,
        unreadable_files: unreadable,
        manual_entries,
        requests: seen_vec.len(),
        first_date,
        updated_at,
        source: query.source,
    };

    let out_json = serde_json::to_string(&snapshot).ok()?;

    if cache_ok_for_mem && stamps_valid {
        let mut guard = LEDGER_MEM_CACHE.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(c) = guard.as_mut() {
            if c.directory == query.directory
                && ((c.bin_mtime_ns == final_bin_mtime_ns && c.bin_size == final_bin_size)
                    || (final_persist_gen != 0 && c.persist_gen == final_persist_gen))
            {
                c.last_snapshot = Some(CachedSummarySnapshot {
                    snapshot_sig,
                    accounts_stamp,
                    ownership_stamp,
                    all_scopes,
                    snapshot,
                });
            }
        }
    }

    Some(out_json)
}
