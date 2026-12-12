use std::collections::{BTreeMap, HashMap, HashSet};
use std::path::Path;
use std::sync::Arc;

use pulse_core::common::atomic_fs::read_cache_file_stamp;
use pulse_core::common::hash::{is_hex64, sha256_hex};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};

use crate::ledger::accounts::{
    compute_known_accounts_hash, list_scope_directories, load_ownership,
};
use crate::ledger::project_cache::{
    sync_scopes_in_project_cache, CachedProjectFileEntry, CachedSharedProjectSnapshot,
    InternedModelsMap, MAX_SHARED_SNAPSHOT_SLOTS, PROJECT_DEDUP_VERSION, PROJECT_MEM_CACHE,
};
use crate::ledger::project_dedup::{
    deduplicate_parsed_docs, parse_shared_doc_tasks, SharedDocTask,
};
use crate::ledger::types::{
    compute_tz_signature_parts, deserialize_known_accounts, KnownAccountInfo, ProjectModelCounts,
    TzSpec, TzTransition,
};

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LedgerSharedProjectQuery {
    pub directory: String,
    pub scope: String,
    pub time_zone: String,
    #[serde(default)]
    pub fixed_offset_secs: Option<i32>,
    #[serde(default)]
    pub tz_min_ms: Option<i64>,
    #[serde(default)]
    pub tz_max_ms: Option<i64>,
    #[serde(default)]
    pub tz_transitions: Option<Vec<TzTransition>>,
    pub zero_at_date: String,
    #[serde(default, deserialize_with = "deserialize_known_accounts")]
    pub known_accounts: Vec<(String, KnownAccountInfo)>,
    #[serde(default)]
    pub fallback_scope: Option<String>,
    #[serde(default)]
    pub target_hashes: Option<Vec<String>>,
    #[serde(default)]
    pub dirty_rel_paths: Vec<String>,
    #[serde(default)]
    pub include_all: bool,
}

enum ModelsMapOut<'a> {
    Owned(&'a BTreeMap<String, ProjectModelCounts>),
    Interned(InternedModelsMap<'a>),
}

impl<'a> ModelsMapOut<'a> {
    #[inline]
    fn is_empty(&self) -> bool {
        match self {
            Self::Owned(m) => m.is_empty(),
            Self::Interned(m) => m.entries.is_empty(),
        }
    }
}

impl<'a> Serialize for ModelsMapOut<'a> {
    fn serialize<S: serde::Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        match self {
            Self::Owned(m) => m.serialize(serializer),
            Self::Interned(m) => m.serialize(serializer),
        }
    }
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct ProjectDayBucketOut<'a> {
    date: &'a str,
    uncached: i64,
    cache_read: i64,
    cache_write: i64,
    output: i64,
    requests: i64,
    max_at: i64,
    #[serde(skip_serializing_if = "ModelsMapOut::is_empty")]
    models: ModelsMapOut<'a>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct ProjectUnknownBucketOut<'a> {
    uncached: i64,
    cache_read: i64,
    cache_write: i64,
    output: i64,
    requests: i64,
    #[serde(skip_serializing_if = "ModelsMapOut::is_empty")]
    models: ModelsMapOut<'a>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct ProjectFileSummaryOut<'a> {
    file_hash: &'a str,
    doc_id: &'a str,
    source: &'a str,
    project_name: &'a str,
    note: &'a str,
    days: Vec<ProjectDayBucketOut<'a>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    unknown: Option<ProjectUnknownBucketOut<'a>>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct ProjectSummariesOut<'a> {
    scope: &'a str,
    time_zone: &'a str,
    files: Vec<ProjectFileSummaryOut<'a>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    dedup_version: Option<u32>,
}

fn cached_entry_to_summary_out<'a>(
    file_hash: &'a str,
    entry: &'a CachedProjectFileEntry,
    model_pool: &'a [String],
) -> ProjectFileSummaryOut<'a> {
    let days = entry
        .days
        .iter()
        .map(|d| ProjectDayBucketOut {
            date: d.date.as_ref(),
            uncached: d.uncached,
            cache_read: d.cache_read,
            cache_write: d.cache_write,
            output: d.output,
            requests: d.requests,
            max_at: d.max_at,
            models: ModelsMapOut::Interned(InternedModelsMap {
                entries: &d.models,
                model_pool,
            }),
        })
        .collect();
    let unknown = if entry.unknown.is_zero() {
        None
    } else {
        Some(ProjectUnknownBucketOut {
            uncached: entry.unknown.uncached,
            cache_read: entry.unknown.cache_read,
            cache_write: entry.unknown.cache_write,
            output: entry.unknown.output,
            requests: entry.unknown.requests,
            models: ModelsMapOut::Interned(InternedModelsMap {
                entries: &entry.unknown.models,
                model_pool,
            }),
        })
    };
    ProjectFileSummaryOut {
        file_hash,
        doc_id: &entry.doc_id,
        source: &entry.source,
        project_name: &entry.project_name,
        note: &entry.note,
        days,
        unknown,
    }
}

fn empty_shared_summaries_arc(scope: &str, time_zone: &str) -> Option<Arc<str>> {
    let out = ProjectSummariesOut {
        scope,
        time_zone,
        files: Vec::new(),
        dedup_version: Some(PROJECT_DEDUP_VERSION),
    };
    serde_json::to_string(&out).ok().map(Arc::<str>::from)
}

/// Deduplicates and summarizes ledger files across all `scanScopes` in Rust,
/// returning a zero-copy `Arc<str>` on cache hit so the N-API bridge can write
/// directly into V8 without cloning the payload string.
pub fn read_ledger_shared_project_summaries_arc(query_json: &str) -> Option<Arc<str>> {
    let query: LedgerSharedProjectQuery = serde_json::from_str(query_json).ok()?;
    if query.directory.is_empty()
        || query.zero_at_date.is_empty()
        || (!is_hex64(&query.scope) && query.scope != "all")
    {
        return None;
    }

    let tz = TzSpec {
        fixed_offset_secs: query.fixed_offset_secs,
        tz_min_ms: query.tz_min_ms,
        tz_max_ms: query.tz_max_ms,
        tz_transitions: query.tz_transitions.as_deref(),
        zero_at_date: &query.zero_at_date,
    };
    let tz_signature = compute_tz_signature_parts(
        &query.time_zone,
        query.fixed_offset_secs,
        query.tz_min_ms,
        query.tz_max_ms,
        query.tz_transitions.as_deref(),
        &query.zero_at_date,
    );
    let known_accounts_hash = compute_known_accounts_hash(&query.known_accounts);
    let dir = Path::new(&query.directory);
    let accounts_stamp = read_cache_file_stamp(&dir.join("accounts-v1.json"));
    let ownership_stamp = read_cache_file_stamp(&dir.join("ownership-v1.json"));
    let stamps_valid = (accounts_stamp.1.is_none() || accounts_stamp.0.is_some())
        && (ownership_stamp.1.is_none() || ownership_stamp.0.is_some());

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
    if target_scopes.is_empty() {
        return empty_shared_summaries_arc(&query.scope, &query.time_zone);
    }

    let target_set: HashSet<String> = target_scopes.iter().cloned().collect();
    let scan_scopes: Vec<String> = if all_scopes.len() > 1 {
        let mut seen_sc = HashSet::new();
        let mut merged = Vec::new();
        for s in all_scopes.iter().chain(target_scopes.iter()) {
            if seen_sc.insert(s.clone()) {
                merged.push(s.clone());
            }
        }
        merged
    } else {
        target_scopes.clone()
    };
    let allowed_scopes: HashSet<String> = all_scopes
        .iter()
        .chain(scan_scopes.iter())
        .cloned()
        .collect();

    let synced = sync_scopes_in_project_cache(
        &query.directory,
        &scan_scopes,
        tz,
        tz_signature,
        &query.dirty_rel_paths,
        Some(&allowed_scopes),
    )?;

    let req_filter: Option<HashSet<&str>> = query
        .target_hashes
        .as_ref()
        .map(|list| list.iter().map(|s| s.as_str()).collect());
    let mut target_hasher = Sha256::new();
    match &req_filter {
        None => target_hasher.update([0u8]),
        Some(set) => {
            let mut sorted: Vec<&str> = set.iter().copied().collect();
            sorted.sort();
            target_hasher.update([1u8]);
            target_hasher.update((sorted.len() as u32).to_le_bytes());
            for h in sorted {
                let hb = h.as_bytes();
                target_hasher.update((hb.len() as u32).to_le_bytes());
                target_hasher.update(hb);
            }
        }
    }
    let target_hashes_hash: [u8; 32] = target_hasher.finalize().into();

    if !synced.any_dirty && !synced.cache_dirty && stamps_valid {
        let guard = PROJECT_MEM_CACHE.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(hit) = guard.shared.iter().find(|c| {
            c.directory == query.directory
                && c.scope == query.scope
                && c.include_all == query.include_all
                && c.tz_signature == tz_signature
                && c.ownership_stamp == ownership_stamp
                && c.accounts_stamp == accounts_stamp
                && c.shared_files_stamp == synced.files_stamp
                && c.known_accounts_hash == known_accounts_hash
                && c.target_hashes_hash == target_hashes_hash
        }) {
            return Some(Arc::clone(&hit.output_json));
        }
    }

    let ownership = load_ownership(dir).ok()?;
    let mut owner_by_hash: HashMap<String, String> = HashMap::new();
    for (conv_id, owner_scope) in &ownership {
        if !conv_id.is_empty() && is_hex64(owner_scope) {
            owner_by_hash.insert(
                sha256_hex(&conv_id.to_ascii_lowercase()),
                owner_scope.clone(),
            );
        }
    }

    struct ScanEntryRef<'a> {
        scope: &'a str,
        file_name: &'a str,
        file_hash: &'a str,
        file_size: u64,
        entry: &'a CachedProjectFileEntry,
        is_target: bool,
        in_req_filter: bool,
    }

    let mut scopes_by_hash: HashMap<&str, Vec<&str>> = HashMap::new();
    let mut target_filtered_hashes: HashSet<&str> = HashSet::new();
    let mut scan_entries: Vec<ScanEntryRef<'_>> = Vec::new();

    for (s_idx, s, files) in &synced.scope_files {
        let is_target = target_set.contains(s.as_str());
        let scope_entries = synced.entries.get(s_idx);
        for (name, file_size) in files {
            let file_hash = &name[..64];
            let in_req_filter = req_filter.as_ref().is_none_or(|f| f.contains(file_hash));
            scopes_by_hash
                .entry(file_hash)
                .or_default()
                .push(s.as_str());
            if is_target && in_req_filter {
                target_filtered_hashes.insert(file_hash);
            }
            let Some(entry) = scope_entries.and_then(|m| m.get(name.as_str())) else {
                continue;
            };
            if entry.unreadable {
                continue;
            }
            scan_entries.push(ScanEntryRef {
                scope: s.as_str(),
                file_name: name.as_str(),
                file_hash,
                file_size: *file_size,
                entry: entry.as_ref(),
                is_target,
                in_req_filter,
            });
        }
    }

    let mut same_hash_shared: HashSet<&str> = HashSet::new();
    for (&file_hash, scopes_with_file) in &scopes_by_hash {
        let explicit_owner = owner_by_hash.get(file_hash).map(|v| v.as_str());
        if scopes_with_file.len() > 1
            || explicit_owner.is_some_and(|eo| scopes_with_file.iter().any(|&s| s != eo))
        {
            same_hash_shared.insert(file_hash);
        }
    }

    // Detect cross-file record.id collisions across ALL files in scanScopes.
    let mut first_seen: HashMap<[u8; 32], usize> = HashMap::new();
    let mut colliding_rids: HashSet<[u8; 32]> = HashSet::new();
    let mut entry_collides = vec![false; scan_entries.len()];
    for (idx, item) in scan_entries.iter().enumerate() {
        for &rid in &item.entry.record_ids {
            match first_seen.get_mut(&rid) {
                Some(prev) => {
                    if *prev != usize::MAX {
                        entry_collides[*prev] = true;
                        *prev = usize::MAX;
                    }
                    entry_collides[idx] = true;
                    colliding_rids.insert(rid);
                }
                None => {
                    first_seen.insert(rid, idx);
                }
            }
        }
    }
    drop(first_seen);

    let is_dedup: Vec<bool> = scan_entries
        .iter()
        .enumerate()
        .map(|(idx, item)| same_hash_shared.contains(item.file_hash) || entry_collides[idx])
        .collect();

    let mut needed_rids: HashSet<[u8; 32]> = HashSet::new();
    for (idx, item) in scan_entries.iter().enumerate() {
        if item.is_target && item.in_req_filter && is_dedup[idx] && item.entry.strict_valid {
            for &rid in &item.entry.record_ids {
                if colliding_rids.contains(&rid) {
                    needed_rids.insert(rid);
                }
            }
        }
    }

    let mut tasks: Vec<SharedDocTask> = Vec::new();
    for (idx, item) in scan_entries.iter().enumerate() {
        if !is_dedup[idx] || !item.entry.strict_valid {
            continue;
        }
        let needed = (same_hash_shared.contains(item.file_hash)
            && target_filtered_hashes.contains(item.file_hash))
            || (item.is_target && item.in_req_filter)
            || (!needed_rids.is_empty()
                && item
                    .entry
                    .record_ids
                    .iter()
                    .any(|rid| needed_rids.contains(rid)));
        if needed {
            tasks.push(SharedDocTask {
                scope: item.scope.to_string(),
                file_hash: item.file_hash.to_string(),
                path: dir.join(item.scope).join(item.file_name),
                file_size: item.file_size,
            });
        }
    }

    let parsed_docs = parse_shared_doc_tasks(tasks)?;
    let owned_files = deduplicate_parsed_docs(
        dir,
        &query,
        tz,
        &target_set,
        &owner_by_hash,
        req_filter.as_ref(),
        &parsed_docs,
    )?;

    let mut files_out: Vec<ProjectFileSummaryOut<'_>> = Vec::with_capacity(
        owned_files.len() + if query.include_all { scan_entries.len() } else { 0 },
    );
    for f in &owned_files {
        files_out.push(ProjectFileSummaryOut {
            file_hash: &f.file_hash,
            doc_id: &f.doc_id,
            source: &f.source,
            project_name: &f.project_name,
            note: &f.note,
            days: f
                .days
                .iter()
                .map(|d| ProjectDayBucketOut {
                    date: &d.date,
                    uncached: d.uncached,
                    cache_read: d.cache_read,
                    cache_write: d.cache_write,
                    output: d.output,
                    requests: d.requests,
                    max_at: d.max_at,
                    models: ModelsMapOut::Owned(&d.models),
                })
                .collect(),
            unknown: if f.unknown.is_zero() {
                None
            } else {
                Some(ProjectUnknownBucketOut {
                    uncached: f.unknown.uncached,
                    cache_read: f.unknown.cache_read,
                    cache_write: f.unknown.cache_write,
                    output: f.unknown.output,
                    requests: f.unknown.requests,
                    models: ModelsMapOut::Owned(&f.unknown.models),
                })
            },
        });
    }
    if query.include_all {
        for (idx, item) in scan_entries.iter().enumerate() {
            if item.is_target && item.in_req_filter && !is_dedup[idx] {
                files_out.push(cached_entry_to_summary_out(
                    item.file_hash,
                    item.entry,
                    &synced.model_pool,
                ));
            }
        }
    }
    files_out.sort_by(|a, b| a.file_hash.cmp(b.file_hash));

    let out = ProjectSummariesOut {
        scope: &query.scope,
        time_zone: &query.time_zone,
        files: files_out,
        dedup_version: Some(PROJECT_DEDUP_VERSION),
    };
    let out_arc: Arc<str> = Arc::from(serde_json::to_string(&out).ok()?);

    if stamps_valid {
        let mut guard = PROJECT_MEM_CACHE.lock().unwrap_or_else(|e| e.into_inner());
        guard.shared.retain(|c| {
            !(c.directory == query.directory
                && c.scope == query.scope
                && c.include_all == query.include_all
                && c.tz_signature == tz_signature
                && c.target_hashes_hash == target_hashes_hash)
        });
        if guard.shared.len() >= MAX_SHARED_SNAPSHOT_SLOTS {
            guard.shared.remove(0);
        }
        guard.shared.push(CachedSharedProjectSnapshot {
            directory: query.directory,
            scope: query.scope,
            include_all: query.include_all,
            tz_signature,
            ownership_stamp,
            accounts_stamp,
            shared_files_stamp: synced.files_stamp,
            known_accounts_hash,
            target_hashes_hash,
            output_json: Arc::clone(&out_arc),
        });
        guard.shared.shrink_to_fit();
    }

    Some(out_arc)
}

/// String-returning wrapper around [`read_ledger_shared_project_summaries_arc`] for Rust callers/tests.
pub fn read_ledger_shared_project_summaries_json(query_json: &str) -> Option<String> {
    read_ledger_shared_project_summaries_arc(query_json).map(|s| s.to_string())
}
