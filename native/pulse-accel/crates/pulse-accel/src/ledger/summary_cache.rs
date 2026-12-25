use std::collections::HashMap;
use std::fs;
use std::ops::Range;
use std::path::Path;
use std::sync::{Arc, Mutex};
use std::thread::JoinHandle;

use pulse_core::common::atomic_fs::{atomic_write_file, read_cache_file_stamp};
use pulse_core::common::bin_codec::{
    append_checksum_tail, verify_checksum_tail, write_str, BinCursor,
};

use crate::ledger::types::{
    validate_cached_sentinel_i64, CachedFileEntry, ManualEntryMeta, PackedUsageRecord, RecordId,
    StringPoolBuilder, REC_FLAG_LEGACY, REC_FLAG_PARTIAL,
};

pub(crate) const LEDGER_CACHE_FILE: &str = "ledger-compact-v1.bin";
pub(crate) const LEDGER_CACHE_MAGIC: &[u8; 8] = b"AGPLDG01";
pub(crate) const LEDGER_CACHE_VERSION: u32 = 1;
pub(crate) const ASYNC_PERSIST_MIN_ENTRIES: usize = 32;
pub(crate) const MAX_DIR_SLOTS: usize = 4;

pub(crate) type SummaryEntriesMap = HashMap<u16, HashMap<Box<str>, Arc<CachedFileEntry>>>;

pub(crate) struct CachedSummarySnapshot {
    pub snapshot_sig: [u8; 32],
    pub accounts_stamp: (Option<i128>, Option<u64>),
    pub ownership_stamp: (Option<i128>, Option<u64>),
    pub all_scopes: Vec<String>,
    pub output_json: String,
    pub updated_at_range: Range<usize>,
}

#[derive(Default)]
pub(crate) struct InMemLedgerCache {
    pub directory: String,
    pub bin_mtime_ns: Option<i128>,
    pub bin_size: Option<u64>,
    pub model_pool: Vec<String>,
    pub scope_pool: Vec<String>,
    pub entries: Arc<SummaryEntriesMap>,
    pub file_stamps: HashMap<String, HashMap<Box<str>, (i128, u64)>>,
    pub soft_released: bool,
    pub last_snapshot: Option<CachedSummarySnapshot>,
    pub persist_gen: u64,
    pub persist_pending: bool,
}

pub(crate) static LEDGER_MEM_CACHE: Mutex<Vec<InMemLedgerCache>> = Mutex::new(Vec::new());

pub(crate) fn upsert_ledger_mem_slot(slots: &mut Vec<InMemLedgerCache>, item: InMemLedgerCache) {
    slots.retain(|c| c.directory != item.directory);
    if slots.len() >= MAX_DIR_SLOTS {
        slots.remove(0);
    }
    slots.push(item);
}

pub(crate) fn remove_ledger_mem_slot(slots: &mut Vec<InMemLedgerCache>, directory: &str) {
    slots.retain(|c| c.directory != directory);
}

struct PendingPersistJob {
    gen: u64,
    directory: String,
    entries: Arc<SummaryEntriesMap>,
    model_pool: Vec<String>,
    scope_pool: Vec<String>,
}

struct PersistWorkerState {
    next_gen: u64,
    running: bool,
    pending_jobs: Vec<PendingPersistJob>,
    active_handle: Option<JoinHandle<()>>,
}

static PERSIST_WORKER: Mutex<PersistWorkerState> = Mutex::new(PersistWorkerState {
    next_gen: 0,
    running: false,
    pending_jobs: Vec::new(),
    active_handle: None,
});

pub(crate) fn allocate_persist_gen() -> u64 {
    let mut state = PERSIST_WORKER.lock().unwrap_or_else(|e| e.into_inner());
    state.next_gen = state.next_gen.saturating_add(1).max(1);
    state.next_gen
}

fn run_persist_worker_loop() {
    loop {
        let job = {
            let mut state = PERSIST_WORKER.lock().unwrap_or_else(|e| e.into_inner());
            if state.pending_jobs.is_empty() {
                state.running = false;
                return;
            }
            state.pending_jobs.remove(0)
        };

        let dir = Path::new(&job.directory);
        let cache_path = dir.join(LEDGER_CACHE_FILE);
        let persisted = persist_binary_cache(dir, &job.entries, &job.model_pool, &job.scope_pool);
        let (new_mtime_ns, new_size) = read_cache_file_stamp(&cache_path);
        let ok = persisted && (new_size.is_none() || new_mtime_ns.is_some());

        let mut guard = LEDGER_MEM_CACHE.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(idx) = guard
            .iter()
            .position(|c| c.directory == job.directory && c.persist_gen == job.gen)
        {
            if ok {
                let c = &mut guard[idx];
                c.persist_pending = false;
                c.bin_mtime_ns = new_mtime_ns;
                c.bin_size = new_size;
            } else {
                guard.remove(idx);
            }
        }
    }
}

pub(crate) fn enqueue_background_binary_persist(
    gen: u64,
    directory: String,
    entries: Arc<SummaryEntriesMap>,
    model_pool: Vec<String>,
    scope_pool: Vec<String>,
) {
    let finished_handle = {
        let mut state = PERSIST_WORKER.lock().unwrap_or_else(|e| e.into_inner());
        let new_job = PendingPersistJob {
            gen,
            directory,
            entries,
            model_pool,
            scope_pool,
        };
        if let Some(existing) = state
            .pending_jobs
            .iter_mut()
            .find(|j| j.directory == new_job.directory)
        {
            *existing = new_job;
        } else {
            state.pending_jobs.push(new_job);
        }
        if state.running {
            return;
        }
        state.running = true;
        state.active_handle.take()
    };

    if let Some(h) = finished_handle {
        let _ = h.join();
    }

    match std::thread::Builder::new()
        .name("pulse-ledger-persist".to_string())
        .spawn(run_persist_worker_loop)
    {
        Ok(handle) => {
            let mut state = PERSIST_WORKER.lock().unwrap_or_else(|e| e.into_inner());
            state.active_handle = Some(handle);
        }
        Err(_) => {
            // Fallback to synchronous execution on the caller thread if thread spawn fails.
            run_persist_worker_loop();
        }
    }
}

pub(crate) fn join_background_persist() {
    loop {
        let handle = {
            let mut state = PERSIST_WORKER.lock().unwrap_or_else(|e| e.into_inner());
            state.active_handle.take()
        };
        match handle {
            Some(h) => {
                let _ = h.join();
            }
            None => break,
        }
    }
}

/// Releases cached in-memory ledger structures in `soft` (keep snapshot + file stamps) or `full` mode.
pub fn release_ledger_mem_cache(mode: &str) -> bool {
    match mode {
        "full" => {
            // Flush any in-flight async persist BEFORE acquiring LEDGER_MEM_CACHE to avoid lock inversion
            // and prevent races with temp-dir teardown or shutdown.
            join_background_persist();
            let mut guard = LEDGER_MEM_CACHE.lock().unwrap_or_else(|e| e.into_inner());
            let had_any = !guard.is_empty();
            guard.clear();
            guard.shrink_to_fit();
            had_any
        }
        "soft" => {
            let mut guard = LEDGER_MEM_CACHE.lock().unwrap_or_else(|e| e.into_inner());
            let mut released_any = false;
            for cache in guard.iter_mut() {
                let had_raw = !cache.entries.is_empty()
                    || !cache.model_pool.is_empty()
                    || !cache.scope_pool.is_empty();
                if !cache.soft_released {
                    let mut stamps: HashMap<String, HashMap<Box<str>, (i128, u64)>> =
                        HashMap::with_capacity(cache.entries.len());
                    for (&scope_idx, files) in cache.entries.iter() {
                        let Some(scope_name) = cache.scope_pool.get(scope_idx as usize) else {
                            continue;
                        };
                        if files.is_empty() {
                            continue;
                        }
                        let mut inner: HashMap<Box<str>, (i128, u64)> =
                            HashMap::with_capacity(files.len());
                        for (fname, entry) in files.iter() {
                            inner.insert(fname.clone(), (entry.mtime_ns, entry.file_size));
                        }
                        inner.shrink_to_fit();
                        stamps.insert(scope_name.clone(), inner);
                    }
                    stamps.shrink_to_fit();
                    cache.file_stamps = stamps;
                    cache.soft_released = true;
                }
                cache.entries = Arc::new(HashMap::new());
                cache.model_pool.clear();
                cache.model_pool.shrink_to_fit();
                cache.scope_pool.clear();
                cache.scope_pool.shrink_to_fit();
                if had_raw {
                    released_any = true;
                }
            }
            released_any
        }
        _ => false,
    }
}

pub(crate) fn shrink_entries_map(entries: &mut SummaryEntriesMap) {
    entries.retain(|_, files| !files.is_empty());
    for files in entries.values_mut() {
        files.shrink_to_fit();
    }
    entries.shrink_to_fit();
}

pub(crate) type LoadedBinaryCache = (
    SummaryEntriesMap,
    StringPoolBuilder,
    StringPoolBuilder,
    bool,
);

pub(crate) fn load_binary_cache(path: &Path) -> LoadedBinaryCache {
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
    let Some(payload) = verify_checksum_tail(&bytes, 8 + 4 + 4 + 8) else {
        return empty();
    };

    let mut model_interner = StringPoolBuilder::new();
    let mut scope_interner = StringPoolBuilder::new();
    let Some(mut map) =
        decode_binary_cache_payload(payload, &mut model_interner, &mut scope_interner)
    else {
        return empty();
    };
    shrink_entries_map(&mut map);
    (map, model_interner, scope_interner, false)
}

fn decode_binary_cache_payload(
    payload: &[u8],
    model_interner: &mut StringPoolBuilder,
    scope_interner: &mut StringPoolBuilder,
) -> Option<SummaryEntriesMap> {
    let mut cur = BinCursor::new(payload);
    if cur.read_bytes(8)? != LEDGER_CACHE_MAGIC {
        return None;
    }
    if cur.read_u32()? != LEDGER_CACHE_VERSION {
        return None;
    }
    let count = cur.read_u32()? as usize;
    let mut out: SummaryEntriesMap = HashMap::new();
    for _ in 0..count {
        let scope_ref = cur.read_str_ref()?;
        let scope_idx = scope_interner.intern(scope_ref)?;
        let file_name: Box<str> = cur.read_str_ref()?.into();
        let mtime_ns = cur.read_i128()?;
        let file_size = cur.read_u64()?;
        let flags = cur.read_u8()?;
        let unreadable = (flags & 0x01) != 0;
        let file_marked_legacy = (flags & 0x02) != 0;
        let has_manual = (flags & 0x04) != 0;

        let mut manual_meta = None;
        let mut records = Vec::new();
        if !unreadable {
            if has_manual {
                let doc_id = cur.read_str()?;
                let timestamp = cur.read_f64()?;
                if !timestamp.is_finite() {
                    return None;
                }
                let model = cur.read_str()?;
                let tokens_json = cur.read_str()?;
                let project_name = cur.read_str()?;
                let note = cur.read_str()?;
                manual_meta = Some(Box::new(ManualEntryMeta {
                    doc_id,
                    timestamp,
                    model,
                    tokens_json,
                    project_name,
                    note,
                }));
            }
            let rec_count = cur.read_u32()? as usize;
            records.reserve(rec_count.min(4096));
            for _ in 0..rec_count {
                let rid_ref = cur.read_str_ref()?;
                let model_ref = cur.read_str_ref()?;
                let at = validate_cached_sentinel_i64(cur.read_i64()?)?;
                let uncached = validate_cached_sentinel_i64(cur.read_i64()?)?;
                let cache_read = validate_cached_sentinel_i64(cur.read_i64()?)?;
                let cache_write = validate_cached_sentinel_i64(cur.read_i64()?)?;
                let output = validate_cached_sentinel_i64(cur.read_i64()?)?;
                let r_flags = cur.read_u8()?;
                let model_idx = model_interner.intern(model_ref)?;
                records.push(PackedUsageRecord {
                    id: RecordId::from_str_id(rid_ref),
                    at,
                    uncached,
                    cache_read,
                    cache_write,
                    output,
                    model_idx,
                    flags: r_flags & (REC_FLAG_PARTIAL | REC_FLAG_LEGACY),
                });
            }
            records.shrink_to_fit();
        }
        out.entry(scope_idx).or_default().insert(
            file_name,
            Arc::new(CachedFileEntry {
                mtime_ns,
                file_size,
                unreadable,
                file_marked_legacy,
                manual_meta,
                records,
            }),
        );
    }
    if cur.pos != payload.len() {
        return None;
    }
    Some(out)
}

fn encode_binary_cache(
    entries: &[(&str, &str, &CachedFileEntry)],
    model_pool: &[String],
) -> Vec<u8> {
    let mut buf = Vec::with_capacity(entries.len() * 256 + 64);
    buf.extend_from_slice(LEDGER_CACHE_MAGIC);
    buf.extend_from_slice(&LEDGER_CACHE_VERSION.to_le_bytes());
    buf.extend_from_slice(&(entries.len() as u32).to_le_bytes());

    for &(scope, file_name, e) in entries {
        write_str(&mut buf, scope);
        write_str(&mut buf, file_name);
        buf.extend_from_slice(&e.mtime_ns.to_le_bytes());
        buf.extend_from_slice(&e.file_size.to_le_bytes());
        let flags: u8 = if e.unreadable {
            0x01
        } else {
            (if e.file_marked_legacy { 0x02 } else { 0 })
                | (if e.manual_meta.is_some() { 0x04 } else { 0 })
        };
        buf.push(flags);
        if !e.unreadable {
            if let Some(m) = &e.manual_meta {
                write_str(&mut buf, &m.doc_id);
                buf.extend_from_slice(&m.timestamp.to_le_bytes());
                write_str(&mut buf, &m.model);
                write_str(&mut buf, &m.tokens_json);
                write_str(&mut buf, &m.project_name);
                write_str(&mut buf, &m.note);
            }
            buf.extend_from_slice(&(e.records.len() as u32).to_le_bytes());
            for r in &e.records {
                r.id.write_bin_str(&mut buf);
                let model = model_pool
                    .get(r.model_idx as usize)
                    .map(|s| s.as_str())
                    .unwrap_or("");
                write_str(&mut buf, model);
                buf.extend_from_slice(&r.at.to_le_bytes());
                buf.extend_from_slice(&r.uncached.to_le_bytes());
                buf.extend_from_slice(&r.cache_read.to_le_bytes());
                buf.extend_from_slice(&r.cache_write.to_le_bytes());
                buf.extend_from_slice(&r.output.to_le_bytes());
                buf.push(r.flags & (REC_FLAG_PARTIAL | REC_FLAG_LEGACY));
            }
        }
    }

    append_checksum_tail(&mut buf);
    buf
}

pub(crate) fn persist_binary_cache(
    dir: &Path,
    entries: &SummaryEntriesMap,
    model_pool: &[String],
    scope_pool: &[String],
) -> bool {
    if !dir.is_dir() {
        return false;
    }
    let cache_path = dir.join(LEDGER_CACHE_FILE);
    let total_entries: usize = entries.values().map(|m| m.len()).sum();
    if total_entries == 0 && !cache_path.exists() {
        return true;
    }
    let mut sorted: Vec<(&str, &str, &CachedFileEntry)> = Vec::with_capacity(total_entries);
    for (&scope_idx, files) in entries {
        let Some(scope) = scope_pool.get(scope_idx as usize) else {
            continue;
        };
        for (file_name, entry) in files {
            sorted.push((scope.as_str(), file_name.as_ref(), entry.as_ref()));
        }
    }
    sorted.sort_by(|a, b| a.0.cmp(b.0).then_with(|| a.1.cmp(b.1)));
    let encoded = encode_binary_cache(&sorted, model_pool);
    atomic_write_file(dir, LEDGER_CACHE_FILE, &encoded)
}
