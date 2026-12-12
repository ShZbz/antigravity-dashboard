use std::cmp::Ordering;
use std::collections::{BTreeMap, HashMap, HashSet};
use std::fs;
use std::path::{Path, PathBuf};

use pulse_core::common::parallel::{try_parallel_map, DEFAULT_MAX_WORKERS};

use crate::ledger::accounts::{load_accounts_meta, pick_primary_scope};
use crate::ledger::parser::{parse_ledger_doc_bytes, LedgerParseMode};
use crate::ledger::project_cache::add_day_bucket_record;
use crate::ledger::project_query::LedgerSharedProjectQuery;
use crate::ledger::types::{
    nn_i64, KnownAccountInfo, ProjectDayBucket, ProjectUnknownBucket, TzSpec,
    MAX_RECORD_FILE_BYTES, PARALLEL_DIRTY_THRESHOLD,
};

pub(crate) struct SharedRecord {
    pub id: [u8; 32],
    pub model: String,
    pub at: i64,
    pub uncached: i64,
    pub cache_read: i64,
    pub cache_write: i64,
    pub output: i64,
}

impl SharedRecord {
    #[inline]
    pub(crate) fn sum(&self) -> i64 {
        self.uncached
            .saturating_add(self.cache_read)
            .saturating_add(self.cache_write)
            .saturating_add(self.output)
    }
}

pub(crate) struct ParsedSharedDoc {
    pub scope: String,
    pub file_hash: String,
    pub doc_id: String,
    pub source: String,
    pub project_name: String,
    pub note: String,
    pub min_at: Option<i64>,
    pub records: Vec<SharedRecord>,
}

struct DedupCandidate<'a> {
    record: &'a SharedRecord,
    sum: i64,
    explicit_owner_match: bool,
    file_min_at: Option<i64>,
    file_hash: &'a str,
    scope: &'a str,
    record_idx: usize,
    doc_idx: usize,
}

/// Strict total ordering for colliding `record.id` candidates (`Ordering::Less` wins):
/// 1) Higher `recordSum`
/// 2) Explicit `ownerByHash` match (`ownerByHash[fileHash] == scope`)
/// 3) Earlier file `minAt` (`None` sorts after any non-negative timestamp)
/// 4) Smaller `fileHash` (lexicographic)
/// 5) Smaller `scope` (lexicographic)
/// 6) Earlier `record_idx` within the same `(scope, fileHash)` document
#[inline]
fn compare_dedup_candidates(a: &DedupCandidate<'_>, b: &DedupCandidate<'_>) -> Ordering {
    b.sum
        .cmp(&a.sum)
        .then_with(|| b.explicit_owner_match.cmp(&a.explicit_owner_match))
        .then_with(|| match (a.file_min_at, b.file_min_at) {
            (Some(ta), Some(tb)) => ta.cmp(&tb),
            (Some(_), None) => Ordering::Less,
            (None, Some(_)) => Ordering::Greater,
            (None, None) => Ordering::Equal,
        })
        .then_with(|| a.file_hash.cmp(b.file_hash))
        .then_with(|| a.scope.cmp(b.scope))
        .then_with(|| a.record_idx.cmp(&b.record_idx))
}

enum ParseSharedDocStatus {
    Valid(ParsedSharedDoc),
    InvalidOrMissing,
    TransientError,
}

pub(crate) struct SharedDocTask {
    pub scope: String,
    pub file_hash: String,
    pub path: PathBuf,
    pub file_size: u64,
}

fn read_validated_shared_doc(
    scope: &str,
    file_hash: &str,
    path: &Path,
    file_size: u64,
) -> ParseSharedDocStatus {
    if file_size > MAX_RECORD_FILE_BYTES {
        return ParseSharedDocStatus::InvalidOrMissing;
    }
    let bytes = match fs::read(path) {
        Ok(b) => b,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
            return ParseSharedDocStatus::InvalidOrMissing;
        }
        Err(_) => return ParseSharedDocStatus::TransientError,
    };
    if bytes.len() as u64 > MAX_RECORD_FILE_BYTES {
        return ParseSharedDocStatus::InvalidOrMissing;
    }
    let Some(doc) = parse_ledger_doc_bytes(scope, &bytes, LedgerParseMode::SharedDedup) else {
        return ParseSharedDocStatus::InvalidOrMissing;
    };
    if !doc.schema_ok || !doc.account_ok || !doc.has_records || !doc.all_rows_valid {
        return ParseSharedDocStatus::InvalidOrMissing;
    }

    let mut records = Vec::with_capacity(doc.records.len());
    for rec in doc.records {
        records.push(SharedRecord {
            id: rec.id,
            model: rec.model,
            at: rec.at,
            uncached: nn_i64(rec.uncached),
            cache_read: nn_i64(rec.cache_read),
            cache_write: nn_i64(rec.cache_write),
            output: nn_i64(rec.output),
        });
    }

    ParseSharedDocStatus::Valid(ParsedSharedDoc {
        scope: scope.to_string(),
        file_hash: file_hash.to_string(),
        doc_id: doc.doc_id,
        source: doc.meta.source,
        project_name: doc.meta.project_name,
        note: doc.meta.note,
        min_at: doc.min_at,
        records,
    })
}

pub(crate) fn parse_shared_doc_tasks(tasks: Vec<SharedDocTask>) -> Option<Vec<ParsedSharedDoc>> {
    if tasks.is_empty() {
        return Some(Vec::new());
    }
    let results = try_parallel_map(
        tasks,
        PARALLEL_DIRTY_THRESHOLD + 1,
        DEFAULT_MAX_WORKERS,
        |t| match read_validated_shared_doc(&t.scope, &t.file_hash, &t.path, t.file_size) {
            ParseSharedDocStatus::Valid(doc) => Ok(Some(doc)),
            ParseSharedDocStatus::InvalidOrMissing => Ok(None),
            ParseSharedDocStatus::TransientError => Err(()),
        },
    )
    .ok()?;
    Some(results.into_iter().flatten().collect())
}

pub(crate) struct OwnedFileSummary {
    pub file_hash: String,
    pub doc_id: String,
    pub source: String,
    pub project_name: String,
    pub note: String,
    pub days: Vec<ProjectDayBucket>,
    pub unknown: ProjectUnknownBucket,
}

pub(crate) fn deduplicate_parsed_docs(
    dir: &Path,
    query: &LedgerSharedProjectQuery,
    tz: TzSpec<'_>,
    target_set: &HashSet<String>,
    owner_by_hash: &HashMap<String, String>,
    req_filter: Option<&HashSet<&str>>,
    parsed_docs: &[ParsedSharedDoc],
) -> Option<Vec<OwnedFileSummary>> {
    if parsed_docs.is_empty() {
        return Some(Vec::new());
    }
    let mut doc_by_scope_hash: HashMap<(&str, &str), usize> =
        HashMap::with_capacity(parsed_docs.len());
    let mut candidates_by_rid: HashMap<[u8; 32], Vec<DedupCandidate<'_>>> = HashMap::new();
    for (doc_idx, doc) in parsed_docs.iter().enumerate() {
        doc_by_scope_hash.insert((doc.scope.as_str(), doc.file_hash.as_str()), doc_idx);
        let explicit_match = owner_by_hash
            .get(&doc.file_hash)
            .is_some_and(|eo| eo == &doc.scope);
        for (record_idx, rec) in doc.records.iter().enumerate() {
            candidates_by_rid.entry(rec.id).or_default().push(DedupCandidate {
                record: rec,
                sum: rec.sum(),
                explicit_owner_match: explicit_match,
                file_min_at: doc.min_at,
                file_hash: doc.file_hash.as_str(),
                scope: doc.scope.as_str(),
                record_idx,
                doc_idx,
            });
        }
    }

    let meta = load_accounts_meta(dir).ok()?;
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

    struct SharedGroup<'a> {
        records: Vec<&'a SharedRecord>,
        doc_indices: Vec<usize>,
    }
    let mut by_hash: BTreeMap<&str, SharedGroup<'_>> = BTreeMap::new();

    for candidates in candidates_by_rid.values() {
        if let Some(filter) = req_filter {
            if !candidates.iter().any(|c| filter.contains(c.file_hash)) {
                continue;
            }
        }
        let first_hash = candidates[0].file_hash;
        let single_hash = candidates.iter().all(|c| c.file_hash == first_hash);

        let winner: &DedupCandidate<'_> = if single_hash && query.scope != "all" {
            let mut scopes_for_record: Vec<String> = Vec::new();
            for c in candidates {
                if !scopes_for_record.iter().any(|s| s == c.scope) {
                    scopes_for_record.push(c.scope.to_string());
                }
            }
            scopes_for_record.sort();
            let explicit_owner = owner_by_hash.get(first_hash).map(|v| v.as_str());
            let resolved_owner =
                explicit_owner.filter(|eo| scopes_for_record.iter().any(|s| s == eo));
            let winning_scope: String = if let Some(ro) = resolved_owner {
                ro.to_string()
            } else if scopes_for_record.len() > 1 {
                pick_primary_scope(&scopes_for_record, &meta, &known_map, &known_index)?
            } else {
                scopes_for_record[0].clone()
            };
            if !target_set.contains(&winning_scope) {
                continue;
            }
            let Some(best) = candidates
                .iter()
                .filter(|c| c.scope == winning_scope)
                .min_by(|a, b| compare_dedup_candidates(a, b))
            else {
                continue;
            };
            best
        } else {
            let best = candidates
                .iter()
                .min_by(|a, b| compare_dedup_candidates(a, b))?;
            if !target_set.contains(best.scope) {
                continue;
            }
            best
        };

        if let Some(filter) = req_filter {
            if !filter.contains(winner.file_hash) {
                continue;
            }
        }
        let group = by_hash
            .entry(winner.file_hash)
            .or_insert_with(|| SharedGroup {
                records: Vec::new(),
                doc_indices: Vec::new(),
            });
        group.records.push(winner.record);
        if !group.doc_indices.contains(&winner.doc_idx) {
            group.doc_indices.push(winner.doc_idx);
        }
    }

    let mut owned_files = Vec::with_capacity(by_hash.len());
    for (file_hash, mut group) in by_hash {
        group
            .doc_indices
            .sort_by(|&a, &b| parsed_docs[a].scope.cmp(&parsed_docs[b].scope));
        let explicit_owner = owner_by_hash.get(file_hash);
        let owner_doc_idx = explicit_owner
            .and_then(|eo| doc_by_scope_hash.get(&(eo.as_str(), file_hash)).copied());
        let mut doc_id = String::new();
        let mut source = String::new();
        let mut project_name = String::new();
        let mut note = String::new();
        for doc_idx in owner_doc_idx
            .into_iter()
            .chain(group.doc_indices.iter().copied())
        {
            let d = &parsed_docs[doc_idx];
            if doc_id.is_empty() && !d.doc_id.is_empty() {
                doc_id = d.doc_id.clone();
            }
            if source.is_empty() && !d.source.is_empty() {
                source = d.source.clone();
            }
            if project_name.is_empty() && !d.project_name.is_empty() {
                project_name = d.project_name.clone();
            }
            if note.is_empty() && !d.note.is_empty() {
                note = d.note.clone();
            }
        }

        let mut days_map: BTreeMap<String, ProjectDayBucket> = BTreeMap::new();
        let mut unknown = ProjectUnknownBucket::default();
        for rec in &group.records {
            if rec.at < 0 {
                unknown.add_record(
                    &rec.model,
                    rec.uncached,
                    rec.cache_read,
                    rec.cache_write,
                    rec.output,
                );
                continue;
            }
            add_day_bucket_record(
                &mut days_map,
                tz,
                rec.at,
                &rec.model,
                rec.uncached,
                rec.cache_read,
                rec.cache_write,
                rec.output,
            )?;
        }

        owned_files.push(OwnedFileSummary {
            file_hash: file_hash.to_string(),
            doc_id,
            source,
            project_name,
            note,
            days: days_map.into_values().collect(),
            unknown,
        });
    }
    Some(owned_files)
}
