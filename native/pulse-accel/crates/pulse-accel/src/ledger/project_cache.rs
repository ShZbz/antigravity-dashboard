use std::collections::{BTreeMap, HashMap, HashSet};
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};

use pulse_core::common::atomic_fs::{
    atomic_write_file, mtime_ns_from_metadata, read_cache_file_stamp,
};
use pulse_core::common::bin_codec::{
    append_checksum_tail, verify_checksum_tail, write_str, BinCursor,
};
use pulse_core::common::parallel::{try_parallel_map, DEFAULT_MAX_WORKERS};
use pulse_core::common::time::format_date_buf;
use serde::ser::SerializeMap;
use serde::Serialize;
use sha2::{Digest, Sha256};

use crate::ledger::parser::{parse_ledger_doc_bytes, LedgerParseMode};
use crate::ledger::types::{
    date_ymd_hour_from_tz, is_ledger_file_name, nn_i64, ProjectDayBucket, ProjectModelCounts,
    ProjectUnknownBucket, StringPoolBuilder, TzSpec, MAX_RECORD_FILE_BYTES, MAX_SAFE_INT,
    PARALLEL_DIRTY_THRESHOLD,
};

pub(crate) const PROJECT_CACHE_FILE: &str = "project-ledger-v1.bin";
pub(crate) const PROJECT_CACHE_MAGIC: &[u8; 8] = b"AGPPRJ01";
pub(crate) const PROJECT_CACHE_VERSION: u32 = 3;
pub(crate) const PROJECT_DEDUP_VERSION: u32 = 3;
pub(crate) const MAX_SHARED_SNAPSHOT_SLOTS: usize = 4;
pub(crate) const MAX_DIR_SLOTS: usize = 4;

/// Compact per-day bucket with interned `u16` model indices (avoiding duplicate model Strings in RAM).
#[derive(Debug, Clone)]
pub(crate) struct PackedProjectDayBucket {
    pub date: Box<str>,
    pub uncached: i64,
    pub cache_read: i64,
    pub cache_write: i64,
    pub output: i64,
    pub requests: i64,
    pub max_at: i64,
    pub models: Vec<(u16, ProjectModelCounts)>,
}

#[derive(Debug, Clone, Default)]
pub(crate) struct PackedProjectUnknownBucket {
    pub uncached: i64,
    pub cache_read: i64,
    pub cache_write: i64,
    pub output: i64,
    pub requests: i64,
    pub models: Vec<(u16, ProjectModelCounts)>,
}

impl PackedProjectUnknownBucket {
    #[inline]
    pub(crate) fn is_zero(&self) -> bool {
        self.requests == 0
    }
}

#[derive(Debug, Clone)]
pub(crate) struct CachedProjectFileEntry {
    pub mtime_ns: i128,
    pub file_size: u64,
    pub unreadable: bool,
    pub strict_valid: bool,
    pub doc_id: String,
    pub source: String,
    pub project_name: String,
    pub note: String,
    pub min_at: Option<i64>,
    pub days: Vec<PackedProjectDayBucket>,
    pub unknown: PackedProjectUnknownBucket,
    pub record_ids: Vec<[u8; 32]>,
}

pub(crate) type ProjectEntriesMap = HashMap<u16, HashMap<Box<str>, Arc<CachedProjectFileEntry>>>;

pub(crate) struct InMemProjectCache {
    pub directory: String,
    pub bin_mtime_ns: Option<i128>,
    pub bin_size: Option<u64>,
    pub tz_signature: [u8; 32],
    pub scope_pool: Vec<String>,
    pub model_pool: Vec<String>,
    pub entries: Arc<ProjectEntriesMap>,
}

pub(crate) struct CachedSharedProjectSnapshot {
    pub directory: String,
    pub scope: String,
    pub include_all: bool,
    pub tz_signature: [u8; 32],
    pub ownership_stamp: (Option<i128>, Option<u64>),
    pub accounts_stamp: (Option<i128>, Option<u64>),
    pub shared_files_stamp: [u8; 32],
    pub known_accounts_hash: [u8; 32],
    pub target_hashes_hash: [u8; 32],
    pub output_json: Arc<str>,
}

#[derive(Default)]
pub(crate) struct ProjectMemCacheState {
    pub single_scope: Vec<InMemProjectCache>,
    pub shared: Vec<CachedSharedProjectSnapshot>,
}

pub(crate) static PROJECT_MEM_CACHE: Mutex<ProjectMemCacheState> = Mutex::new(ProjectMemCacheState {
    single_scope: Vec::new(),
    shared: Vec::new(),
});

fn upsert_single_scope_slot(slots: &mut Vec<InMemProjectCache>, item: InMemProjectCache) {
    slots.retain(|c| c.directory != item.directory);
    if slots.len() >= MAX_DIR_SLOTS {
        slots.remove(0);
    }
    slots.push(item);
}

/// Releases all cached single-scope and shared-file entries from `PROJECT_MEM_CACHE`.
pub fn release_project_mem_cache() -> bool {
    let mut guard = PROJECT_MEM_CACHE.lock().unwrap_or_else(|e| e.into_inner());
    let single_cleared = !guard.single_scope.is_empty();
    guard.single_scope.clear();
    guard.single_scope.shrink_to_fit();
    let shared_cleared = !guard.shared.is_empty();
    guard.shared.clear();
    guard.shared.shrink_to_fit();
    single_cleared || shared_cleared
}

/// Zero-allocation JSON serializer for interned `(model_idx, ProjectModelCounts)` slices,
/// preserving deterministic lexicographic model-key ordering.
pub(crate) struct InternedModelsMap<'a> {
    pub entries: &'a [(u16, ProjectModelCounts)],
    pub model_pool: &'a [String],
}

impl<'a> Serialize for InternedModelsMap<'a> {
    fn serialize<S: serde::Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        let mut pairs: Vec<(&str, &ProjectModelCounts)> = Vec::with_capacity(self.entries.len());
        for (m_idx, counts) in self.entries {
            if let Some(name) = self.model_pool.get(*m_idx as usize) {
                pairs.push((name.as_str(), counts));
            }
        }
        pairs.sort_by(|a, b| a.0.cmp(b.0));
        let mut map = serializer.serialize_map(Some(pairs.len()))?;
        for (k, v) in pairs {
            map.serialize_entry(k, v)?;
        }
        map.end()
    }
}

pub(crate) fn add_day_bucket_record(
    days: &mut BTreeMap<String, ProjectDayBucket>,
    tz: TzSpec<'_>,
    at_ms: i64,
    model: &str,
    uncached: i64,
    cache_read: i64,
    cache_write: i64,
    output: i64,
) -> Option<()> {
    let date_buf;
    let (date_str, rec_max_at): (&str, i64) = if at_ms == 0 {
        (tz.zero_at_date, 0)
    } else {
        let (y, m, d, _hour) = date_ymd_hour_from_tz(
            tz.fixed_offset_secs,
            tz.tz_min_ms,
            tz.tz_max_ms,
            tz.tz_transitions,
            at_ms,
        )?;
        date_buf = format_date_buf(y, m, d);
        (std::str::from_utf8(&date_buf).ok()?, at_ms)
    };
    if let Some(bucket) = days.get_mut(date_str) {
        bucket.uncached = bucket.uncached.saturating_add(uncached);
        bucket.cache_read = bucket.cache_read.saturating_add(cache_read);
        bucket.cache_write = bucket.cache_write.saturating_add(cache_write);
        bucket.output = bucket.output.saturating_add(output);
        bucket.requests += 1;
        if rec_max_at > bucket.max_at {
            bucket.max_at = rec_max_at;
        }
        if let Some(m) = bucket.models.get_mut(model) {
            m.add_record(uncached, cache_read, cache_write, output);
        } else {
            let mut m = ProjectModelCounts::default();
            m.add_record(uncached, cache_read, cache_write, output);
            bucket.models.insert(model.to_string(), m);
        }
    } else {
        let mut models = BTreeMap::new();
        let mut m = ProjectModelCounts::default();
        m.add_record(uncached, cache_read, cache_write, output);
        models.insert(model.to_string(), m);
        days.insert(
            date_str.to_string(),
            ProjectDayBucket {
                date: date_str.to_string(),
                uncached,
                cache_read,
                cache_write,
                output,
                requests: 1,
                max_at: rec_max_at,
                models,
            },
        );
    }
    Some(())
}

struct ParsedProjectFile {
    mtime_ns: i128,
    file_size: u64,
    unreadable: bool,
    strict_valid: bool,
    doc_id: String,
    source: String,
    project_name: String,
    note: String,
    min_at: Option<i64>,
    days: Vec<ProjectDayBucket>,
    unknown: ProjectUnknownBucket,
    record_ids: Vec<[u8; 32]>,
}

enum ParseProjectFileStatus {
    Parsed(ParsedProjectFile),
    Missing,
    TransientError,
    TzOutOfBounds,
}

fn parse_project_ledger_file(
    scope: &str,
    tz: TzSpec<'_>,
    path: &Path,
    mtime_ns: i128,
    file_size: u64,
) -> ParseProjectFileStatus {
    let make_unreadable = || {
        ParseProjectFileStatus::Parsed(ParsedProjectFile {
            mtime_ns,
            file_size,
            unreadable: true,
            strict_valid: false,
            doc_id: String::new(),
            source: String::new(),
            project_name: String::new(),
            note: String::new(),
            min_at: None,
            days: Vec::new(),
            unknown: ProjectUnknownBucket::default(),
            record_ids: Vec::new(),
        })
    };

    if file_size > MAX_RECORD_FILE_BYTES {
        return make_unreadable();
    }
    let bytes = match fs::read(path) {
        Ok(b) => b,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
            return ParseProjectFileStatus::Missing;
        }
        Err(_) => return ParseProjectFileStatus::TransientError,
    };
    if bytes.len() as u64 > MAX_RECORD_FILE_BYTES {
        return make_unreadable();
    }

    let Some(doc) = parse_ledger_doc_bytes(scope, &bytes, LedgerParseMode::ProjectCache) else {
        return make_unreadable();
    };
    if !doc.has_records {
        return make_unreadable();
    }

    let mut days: BTreeMap<String, ProjectDayBucket> = BTreeMap::new();
    let mut unknown = ProjectUnknownBucket::default();
    let mut record_ids: Vec<[u8; 32]> = Vec::with_capacity(doc.records.len());
    for rec in &doc.records {
        record_ids.push(rec.id);
        let unc = nn_i64(rec.uncached);
        let rd = nn_i64(rec.cache_read);
        let wr = nn_i64(rec.cache_write);
        let out = nn_i64(rec.output);
        if rec.at < 0 {
            unknown.add_record(&rec.model, unc, rd, wr, out);
        } else if add_day_bucket_record(&mut days, tz, rec.at, &rec.model, unc, rd, wr, out)
            .is_none()
        {
            return ParseProjectFileStatus::TzOutOfBounds;
        }
    }
    record_ids.shrink_to_fit();

    let strict_valid = doc.has_records && doc.schema_ok && doc.account_ok && doc.all_rows_valid;
    ParseProjectFileStatus::Parsed(ParsedProjectFile {
        mtime_ns,
        file_size,
        unreadable: false,
        strict_valid,
        doc_id: doc.doc_id,
        source: doc.meta.source,
        project_name: doc.meta.project_name,
        note: doc.meta.note,
        min_at: doc.min_at,
        days: days.into_values().collect(),
        unknown,
        record_ids,
    })
}

fn intern_project_file(
    parsed: ParsedProjectFile,
    model_interner: &mut StringPoolBuilder,
) -> Option<Arc<CachedProjectFileEntry>> {
    let mut days = Vec::with_capacity(parsed.days.len());
    for d in parsed.days {
        let mut models = Vec::with_capacity(d.models.len());
        for (m_name, counts) in d.models {
            let m_idx = model_interner.intern(&m_name)?;
            models.push((m_idx, counts));
        }
        days.push(PackedProjectDayBucket {
            date: d.date.into_boxed_str(),
            uncached: d.uncached,
            cache_read: d.cache_read,
            cache_write: d.cache_write,
            output: d.output,
            requests: d.requests,
            max_at: d.max_at,
            models,
        });
    }
    let mut unk_models = Vec::with_capacity(parsed.unknown.models.len());
    for (m_name, counts) in parsed.unknown.models {
        let m_idx = model_interner.intern(&m_name)?;
        unk_models.push((m_idx, counts));
    }
    Some(Arc::new(CachedProjectFileEntry {
        mtime_ns: parsed.mtime_ns,
        file_size: parsed.file_size,
        unreadable: parsed.unreadable,
        strict_valid: parsed.strict_valid,
        doc_id: parsed.doc_id,
        source: parsed.source,
        project_name: parsed.project_name,
        note: parsed.note,
        min_at: parsed.min_at,
        days,
        unknown: PackedProjectUnknownBucket {
            uncached: parsed.unknown.uncached,
            cache_read: parsed.unknown.cache_read,
            cache_write: parsed.unknown.cache_write,
            output: parsed.unknown.output,
            requests: parsed.unknown.requests,
            models: unk_models,
        },
        record_ids: parsed.record_ids,
    }))
}

fn read_model_counts_vec(
    cur: &mut BinCursor<'_>,
    model_interner: &mut StringPoolBuilder,
) -> Option<Vec<(u16, ProjectModelCounts)>> {
    let model_count = cur.read_u32()? as usize;
    let mut models = Vec::with_capacity(model_count.min(64));
    for _ in 0..model_count {
        let m_name = cur.read_str_ref()?;
        let uncached = cur.read_i64()?;
        let cache_read = cur.read_i64()?;
        let cache_write = cur.read_i64()?;
        let output = cur.read_i64()?;
        let requests = cur.read_i64()?;
        if uncached < 0 || cache_read < 0 || cache_write < 0 || output < 0 || requests < 0 {
            return None;
        }
        let m_idx = model_interner.intern(m_name)?;
        models.push((
            m_idx,
            ProjectModelCounts {
                uncached,
                cache_read,
                cache_write,
                output,
                requests,
            },
        ));
    }
    Some(models)
}

fn write_model_counts_vec(
    buf: &mut Vec<u8>,
    models: &[(u16, ProjectModelCounts)],
    model_pool: &[String],
) {
    let mut pairs: Vec<(&str, &ProjectModelCounts)> = Vec::with_capacity(models.len());
    for (m_idx, mc) in models {
        if let Some(name) = model_pool.get(*m_idx as usize) {
            pairs.push((name.as_str(), mc));
        }
    }
    pairs.sort_by(|a, b| a.0.cmp(b.0));
    buf.extend_from_slice(&(pairs.len() as u32).to_le_bytes());
    for (m_name, mc) in pairs {
        write_str(buf, m_name);
        buf.extend_from_slice(&mc.uncached.to_le_bytes());
        buf.extend_from_slice(&mc.cache_read.to_le_bytes());
        buf.extend_from_slice(&mc.cache_write.to_le_bytes());
        buf.extend_from_slice(&mc.output.to_le_bytes());
        buf.extend_from_slice(&mc.requests.to_le_bytes());
    }
}

pub(crate) fn decode_project_binary_payload(
    payload: &[u8],
    scope_interner: &mut StringPoolBuilder,
    model_interner: &mut StringPoolBuilder,
) -> Option<([u8; 32], ProjectEntriesMap)> {
    let mut cur = BinCursor::new(payload);
    if cur.read_bytes(8)? != PROJECT_CACHE_MAGIC {
        return None;
    }
    if cur.read_u32()? != PROJECT_CACHE_VERSION {
        return None;
    }
    let tz_sig: [u8; 32] = cur.read_bytes(32)?.try_into().ok()?;
    let count = cur.read_u32()? as usize;
    let mut out: ProjectEntriesMap = HashMap::new();
    for _ in 0..count {
        let scope_ref = cur.read_str_ref()?;
        let scope_idx = scope_interner.intern(scope_ref)?;
        let file_name: Box<str> = cur.read_str_ref()?.into();
        let mtime_ns = cur.read_i128()?;
        let file_size = cur.read_u64()?;
        let flags = cur.read_u8()?;
        let unreadable = (flags & 0x01) != 0;
        let strict_valid = (flags & 0x02) != 0;
        let has_min_at = (flags & 0x04) != 0;
        let has_unknown = (flags & 0x08) != 0;

        let mut doc_id = String::new();
        let mut source = String::new();
        let mut project_name = String::new();
        let mut note = String::new();
        let mut min_at = None;
        let mut unknown = PackedProjectUnknownBucket::default();
        let mut days = Vec::new();
        let mut record_ids = Vec::new();

        if !unreadable {
            doc_id = cur.read_str()?;
            source = cur.read_str()?;
            project_name = cur.read_str()?;
            note = cur.read_str()?;
            if has_min_at {
                let raw_min = cur.read_i64()?;
                if !(0..=MAX_SAFE_INT).contains(&raw_min) {
                    return None;
                }
                min_at = Some(raw_min);
            }
            if has_unknown {
                let uncached = cur.read_i64()?;
                let cache_read = cur.read_i64()?;
                let cache_write = cur.read_i64()?;
                let output = cur.read_i64()?;
                let requests = cur.read_i64()?;
                if uncached < 0 || cache_read < 0 || cache_write < 0 || output < 0 || requests <= 0 {
                    return None;
                }
                let models = read_model_counts_vec(&mut cur, model_interner)?;
                unknown = PackedProjectUnknownBucket {
                    uncached,
                    cache_read,
                    cache_write,
                    output,
                    requests,
                    models,
                };
            }
            let day_count = cur.read_u32()? as usize;
            days.reserve(day_count.min(1024));
            for _ in 0..day_count {
                let date_ref = cur.read_str_ref()?;
                if date_ref.is_empty() || date_ref.len() > 32 {
                    return None;
                }
                let uncached = cur.read_i64()?;
                let cache_read = cur.read_i64()?;
                let cache_write = cur.read_i64()?;
                let output = cur.read_i64()?;
                let requests = cur.read_i64()?;
                let max_at = cur.read_i64()?;
                if uncached < 0
                    || cache_read < 0
                    || cache_write < 0
                    || output < 0
                    || requests < 0
                    || !(0..=MAX_SAFE_INT).contains(&max_at)
                {
                    return None;
                }
                let models = read_model_counts_vec(&mut cur, model_interner)?;
                days.push(PackedProjectDayBucket {
                    date: date_ref.into(),
                    uncached,
                    cache_read,
                    cache_write,
                    output,
                    requests,
                    max_at,
                    models,
                });
            }
            let rid_count = cur.read_u32()? as usize;
            let raw_bytes = cur.read_bytes(rid_count.checked_mul(32)?)?;
            record_ids = Vec::with_capacity(rid_count);
            for chunk in raw_bytes.chunks_exact(32) {
                let arr: [u8; 32] = chunk.try_into().ok()?;
                record_ids.push(arr);
            }
        }
        out.entry(scope_idx).or_default().insert(
            file_name,
            Arc::new(CachedProjectFileEntry {
                mtime_ns,
                file_size,
                unreadable,
                strict_valid,
                doc_id,
                source,
                project_name,
                note,
                min_at,
                days,
                unknown,
                record_ids,
            }),
        );
    }
    if cur.pos != payload.len() {
        return None;
    }
    Some((tz_sig, out))
}

fn shrink_project_entries(entries: &mut ProjectEntriesMap) {
    entries.retain(|_, files| !files.is_empty());
    for files in entries.values_mut() {
        files.shrink_to_fit();
    }
    entries.shrink_to_fit();
}

type LoadedProjectBinary = (
    ProjectEntriesMap,
    StringPoolBuilder,
    StringPoolBuilder,
    bool,
);

fn load_project_binary_cache(path: &Path, expected_tz_sig: &[u8; 32]) -> LoadedProjectBinary {
    let empty = || {
        (
            HashMap::new(),
            StringPoolBuilder::new(),
            StringPoolBuilder::new(),
            true,
        )
    };
    let Ok(bytes) = fs::read(path) else {
        return empty();
    };
    let Some(payload) = verify_checksum_tail(&bytes, 8 + 4 + 32 + 4 + 8) else {
        return empty();
    };
    let mut scope_interner = StringPoolBuilder::new();
    let mut model_interner = StringPoolBuilder::new();
    let Some((cached_tz_sig, mut map)) =
        decode_project_binary_payload(payload, &mut scope_interner, &mut model_interner)
    else {
        return empty();
    };
    if &cached_tz_sig != expected_tz_sig {
        return empty();
    }
    shrink_project_entries(&mut map);
    (map, scope_interner, model_interner, false)
}

fn encode_project_binary_cache(
    tz_signature: &[u8; 32],
    entries: &[(&str, &str, &CachedProjectFileEntry)],
    model_pool: &[String],
) -> Vec<u8> {
    let mut buf = Vec::with_capacity(entries.len() * 256 + 64);
    buf.extend_from_slice(PROJECT_CACHE_MAGIC);
    buf.extend_from_slice(&PROJECT_CACHE_VERSION.to_le_bytes());
    buf.extend_from_slice(tz_signature);
    buf.extend_from_slice(&(entries.len() as u32).to_le_bytes());

    for &(scope, file_name, e) in entries {
        write_str(&mut buf, scope);
        write_str(&mut buf, file_name);
        buf.extend_from_slice(&e.mtime_ns.to_le_bytes());
        buf.extend_from_slice(&e.file_size.to_le_bytes());
        let flags: u8 = if e.unreadable {
            0x01
        } else {
            (if e.strict_valid { 0x02 } else { 0 })
                | (if e.min_at.is_some() { 0x04 } else { 0 })
                | (if !e.unknown.is_zero() { 0x08 } else { 0 })
        };
        buf.push(flags);
        if !e.unreadable {
            write_str(&mut buf, &e.doc_id);
            write_str(&mut buf, &e.source);
            write_str(&mut buf, &e.project_name);
            write_str(&mut buf, &e.note);
            if let Some(min_at) = e.min_at {
                buf.extend_from_slice(&min_at.to_le_bytes());
            }
            if !e.unknown.is_zero() {
                buf.extend_from_slice(&e.unknown.uncached.to_le_bytes());
                buf.extend_from_slice(&e.unknown.cache_read.to_le_bytes());
                buf.extend_from_slice(&e.unknown.cache_write.to_le_bytes());
                buf.extend_from_slice(&e.unknown.output.to_le_bytes());
                buf.extend_from_slice(&e.unknown.requests.to_le_bytes());
                write_model_counts_vec(&mut buf, &e.unknown.models, model_pool);
            }
            buf.extend_from_slice(&(e.days.len() as u32).to_le_bytes());
            for d in &e.days {
                write_str(&mut buf, &d.date);
                buf.extend_from_slice(&d.uncached.to_le_bytes());
                buf.extend_from_slice(&d.cache_read.to_le_bytes());
                buf.extend_from_slice(&d.cache_write.to_le_bytes());
                buf.extend_from_slice(&d.output.to_le_bytes());
                buf.extend_from_slice(&d.requests.to_le_bytes());
                buf.extend_from_slice(&d.max_at.to_le_bytes());
                write_model_counts_vec(&mut buf, &d.models, model_pool);
            }
            buf.extend_from_slice(&(e.record_ids.len() as u32).to_le_bytes());
            for rid in &e.record_ids {
                buf.extend_from_slice(rid);
            }
        }
    }

    append_checksum_tail(&mut buf);
    buf
}

fn persist_project_cache(
    dir: &Path,
    tz_signature: &[u8; 32],
    entries: &ProjectEntriesMap,
    scope_pool: &[String],
    model_pool: &[String],
) -> bool {
    if !dir.is_dir() {
        return false;
    }
    let cache_path = dir.join(PROJECT_CACHE_FILE);
    let total: usize = entries.values().map(|m| m.len()).sum();
    if total == 0 && !cache_path.exists() {
        return true;
    }
    let mut sorted: Vec<(&str, &str, &CachedProjectFileEntry)> = Vec::with_capacity(total);
    for (&s_idx, files) in entries {
        let Some(scope) = scope_pool.get(s_idx as usize) else {
            continue;
        };
        for (file_name, entry) in files {
            sorted.push((scope.as_str(), file_name.as_ref(), entry.as_ref()));
        }
    }
    sorted.sort_by(|a, b| a.0.cmp(b.0).then_with(|| a.1.cmp(b.1)));
    let encoded = encode_project_binary_cache(tz_signature, &sorted, model_pool);
    atomic_write_file(dir, PROJECT_CACHE_FILE, &encoded)
}

struct ProjectDirtyTask {
    scope: String,
    name: String,
    path: PathBuf,
    mtime_ns: i128,
    file_size: u64,
}

pub(crate) struct SyncedProjectCache {
    pub entries: Arc<ProjectEntriesMap>,
    pub model_pool: Vec<String>,
    pub scope_files: Vec<(u16, String, Vec<(String, u64)>)>,
    pub files_stamp: [u8; 32],
    pub any_dirty: bool,
    pub cache_dirty: bool,
}

pub(crate) fn sync_scopes_in_project_cache(
    directory: &str,
    scopes: &[String],
    tz: TzSpec<'_>,
    tz_signature: [u8; 32],
    dirty_rel_paths: &[String],
    allowed_scopes: Option<&HashSet<String>>,
) -> Option<SyncedProjectCache> {
    let dir = Path::new(directory);
    let cache_path = dir.join(PROJECT_CACHE_FILE);
    let (bin_mtime_ns, bin_size) = read_cache_file_stamp(&cache_path);

    let mem_hit = if bin_size.is_none() || bin_mtime_ns.is_some() {
        let mut guard = PROJECT_MEM_CACHE.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(idx) = guard.single_scope.iter().position(|c| {
            c.directory == directory
                && c.bin_mtime_ns == bin_mtime_ns
                && c.bin_size == bin_size
                && c.tz_signature == tz_signature
        }) {
            guard.single_scope[idx..].rotate_left(1);
            let c = guard.single_scope.last().unwrap();
            Some((
                Arc::clone(&c.entries),
                c.scope_pool.clone(),
                c.model_pool.clone(),
            ))
        } else {
            None
        }
    } else {
        None
    };

    let was_mem_hit = mem_hit.is_some();
    let (mut cache_arc, mut scope_interner, mut model_interner, mut cache_dirty) = match mem_hit {
        Some((arc, spool, mpool)) => (
            arc,
            StringPoolBuilder::from_pool(spool),
            StringPoolBuilder::from_pool(mpool),
            false,
        ),
        None => {
            let (map, s_builder, m_builder, dirty) =
                load_project_binary_cache(&cache_path, &tz_signature);
            (Arc::new(map), s_builder, m_builder, dirty)
        }
    };

    if let Some(allowed) = allowed_scopes {
        let stale: Vec<u16> = cache_arc
            .keys()
            .copied()
            .filter(|&s_idx| {
                scope_interner
                    .pool
                    .get(s_idx as usize)
                    .is_none_or(|cs| !allowed.contains(cs))
            })
            .collect();
        if !stale.is_empty() {
            let map = Arc::make_mut(&mut cache_arc);
            for s_idx in stale {
                map.remove(&s_idx);
                cache_dirty = true;
            }
        }
    }

    let mut dirty_by_scope: HashMap<String, HashSet<String>> = HashMap::new();
    for raw in dirty_rel_paths {
        let norm = raw.replace('\\', "/");
        if let Some((scope_part, file_part)) = norm.split_once('/') {
            dirty_by_scope
                .entry(scope_part.to_string())
                .or_default()
                .insert(file_part.to_string());
        }
    }

    let mut scope_files: Vec<(u16, String, Vec<(String, u64)>)> = Vec::with_capacity(scopes.len());
    let mut dirty_tasks: Vec<ProjectDirtyTask> = Vec::new();
    let mut stamp_hasher = Sha256::new();
    let mut any_dirty = false;

    for s in scopes {
        let s_idx = scope_interner.intern(s)?;
        let scope_dir = dir.join(s);
        let scope_dirty = dirty_by_scope.get(s.as_str());
        let mut scanned: Vec<(String, PathBuf, i128, u64)> = Vec::new();
        match fs::read_dir(&scope_dir) {
            Ok(rd) => {
                for entry in rd {
                    let Ok(entry) = entry else {
                        return None;
                    };
                    let ft = entry.file_type().ok();
                    let is_symlink = ft.as_ref().is_some_and(|t| t.is_symlink());
                    if !is_symlink && ft.as_ref().is_some_and(|t| t.is_dir()) {
                        continue;
                    }
                    let os_name = entry.file_name();
                    let Some(name_str) = os_name.to_str() else {
                        continue;
                    };
                    if !is_ledger_file_name(name_str) {
                        continue;
                    }
                    let full_path = entry.path();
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
                    if !file_meta.is_file() {
                        continue;
                    }
                    let mtime_ns = mtime_ns_from_metadata(&file_meta)?;
                    let file_size = file_meta.len();
                    scanned.push((name_str.to_string(), full_path, mtime_ns, file_size));
                }
            }
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
            Err(_) => return None,
        }
        scanned.sort_by(|a, b| a.0.cmp(&b.0));
        let valid_set: HashSet<&str> = scanned.iter().map(|(n, ..)| n.as_str()).collect();

        let has_removed = cache_arc
            .get(&s_idx)
            .is_some_and(|m| m.keys().any(|cname| !valid_set.contains(cname.as_ref())));
        if has_removed {
            let map = Arc::make_mut(&mut cache_arc);
            if let Some(scope_map) = map.get_mut(&s_idx) {
                scope_map.retain(|cname, _| valid_set.contains(cname.as_ref()));
                cache_dirty = true;
            }
        }

        stamp_hasher.update(s.as_bytes());
        stamp_hasher.update([0u8]);
        let mut existing = Vec::with_capacity(scanned.len());

        for (name, full_path, mtime_ns, file_size) in scanned {
            let is_dirty = scope_dirty.is_some_and(|set| set.contains(name.as_str()));
            if is_dirty {
                any_dirty = true;
            }
            stamp_hasher.update(name.as_bytes());
            stamp_hasher.update(mtime_ns.to_le_bytes());
            stamp_hasher.update(file_size.to_le_bytes());

            let cache_hit = !is_dirty
                && cache_arc
                    .get(&s_idx)
                    .and_then(|m| m.get(name.as_str()))
                    .is_some_and(|e| e.mtime_ns == mtime_ns && e.file_size == file_size);
            if !cache_hit {
                dirty_tasks.push(ProjectDirtyTask {
                    scope: s.clone(),
                    name: name.clone(),
                    path: full_path,
                    mtime_ns,
                    file_size,
                });
            }
            existing.push((name, file_size));
        }
        scope_files.push((s_idx, s.clone(), existing));
    }

    if !dirty_tasks.is_empty() {
        let parsed_results = try_parallel_map(
            dirty_tasks,
            PARALLEL_DIRTY_THRESHOLD + 1,
            DEFAULT_MAX_WORKERS,
            |task| {
                let status = parse_project_ledger_file(
                    &task.scope,
                    tz,
                    &task.path,
                    task.mtime_ns,
                    task.file_size,
                );
                if matches!(
                    status,
                    ParseProjectFileStatus::TransientError
                        | ParseProjectFileStatus::TzOutOfBounds
                ) {
                    Err(())
                } else {
                    Ok((task.scope, task.name, status))
                }
            },
        )
        .ok()?;

        let cache_map = Arc::make_mut(&mut cache_arc);
        for (scope, name, status) in parsed_results {
            let s_idx = scope_interner.intern(&scope)?;
            match status {
                ParseProjectFileStatus::Parsed(parsed) => {
                    let entry = intern_project_file(parsed, &mut model_interner)?;
                    cache_map
                        .entry(s_idx)
                        .or_default()
                        .insert(name.into_boxed_str(), entry);
                    cache_dirty = true;
                }
                ParseProjectFileStatus::Missing => {
                    if let Some(scope_map) = cache_map.get_mut(&s_idx) {
                        if scope_map.remove(name.as_str()).is_some() {
                            cache_dirty = true;
                        }
                    }
                }
                ParseProjectFileStatus::TransientError
                | ParseProjectFileStatus::TzOutOfBounds => return None,
            }
        }
    }

    if cache_dirty {
        shrink_project_entries(Arc::make_mut(&mut cache_arc));
    }
    let scope_pool = scope_interner.into_pool();
    let model_pool = model_interner.into_pool();

    if cache_dirty {
        let persisted = persist_project_cache(
            dir,
            &tz_signature,
            &cache_arc,
            &scope_pool,
            &model_pool,
        );
        let (new_mtime_ns, new_size) = read_cache_file_stamp(&cache_path);
        let mut guard = PROJECT_MEM_CACHE.lock().unwrap_or_else(|e| e.into_inner());
        guard.shared.retain(|c| c.directory != directory);
        if persisted && (new_size.is_none() || new_mtime_ns.is_some()) {
            upsert_single_scope_slot(
                &mut guard.single_scope,
                InMemProjectCache {
                    directory: directory.to_string(),
                    bin_mtime_ns: new_mtime_ns,
                    bin_size: new_size,
                    tz_signature,
                    scope_pool,
                    model_pool: model_pool.clone(),
                    entries: Arc::clone(&cache_arc),
                },
            );
        } else {
            guard.single_scope.retain(|c| c.directory != directory);
        }
    } else if any_dirty || (!was_mem_hit && (bin_size.is_none() || bin_mtime_ns.is_some())) {
        let mut guard = PROJECT_MEM_CACHE.lock().unwrap_or_else(|e| e.into_inner());
        if any_dirty {
            guard.shared.retain(|c| c.directory != directory);
        }
        if !was_mem_hit && (bin_size.is_none() || bin_mtime_ns.is_some()) {
            upsert_single_scope_slot(
                &mut guard.single_scope,
                InMemProjectCache {
                    directory: directory.to_string(),
                    bin_mtime_ns,
                    bin_size,
                    tz_signature,
                    scope_pool,
                    model_pool: model_pool.clone(),
                    entries: Arc::clone(&cache_arc),
                },
            );
        }
    }

    Some(SyncedProjectCache {
        entries: cache_arc,
        model_pool,
        scope_files,
        files_stamp: stamp_hasher.finalize().into(),
        any_dirty,
        cache_dirty,
    })
}
