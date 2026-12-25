use std::ffi::OsString;
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Mutex;
use std::time::{Duration, UNIX_EPOCH};

use rusqlite::{params, Connection, OpenFlags};

use crate::common::paths::{default_shared_cache_dir, is_inside_temp_dir, non_empty_env_path};
use crate::common::time::now_epoch_ms;

pub const SHARED_CACHE_FILENAME: &str = "shared-usage-cache-v1.db";
pub const SHARED_CACHE_USER_VERSION: i64 = 3;
/// Minimum `user_version` readable by read-only snapshot consumers (`pulse-statusline`).
/// v2 and v3 share identical columns, covering index, and `payload_json` schema; v3 only
/// adds Windows `COLLATE NOCASE` on the `db_path` PK, which `pulse-statusline` does not need
/// because it queries back by the exact `db_path` string returned from `usage_cache`.
pub const SHARED_CACHE_MIN_SNAPSHOT_USER_VERSION: i64 = 2;

const CACHE_BUSY_TIMEOUT_MS: u64 = 3000;
const EVICTION_WRITE_INTERVAL: u64 = 64;
const EVICTION_TTL_MS: i64 = 90 * 24 * 60 * 60 * 1000;
const EVICTION_MAX_ROWS: i64 = 2_000;

#[cfg(windows)]
const CREATE_USAGE_CACHE_TABLE_SQL: &str = "CREATE TABLE IF NOT EXISTS usage_cache (
    db_path TEXT PRIMARY KEY COLLATE NOCASE,
    db_mtime_ms INTEGER NOT NULL,
    db_size_bytes INTEGER NOT NULL,
    wal_mtime_ms INTEGER NOT NULL,
    wal_size_bytes INTEGER NOT NULL,
    payload_json TEXT NOT NULL,
    updated_at_ms INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_usage_cache_updated_at
    ON usage_cache(updated_at_ms DESC, db_path);";

#[cfg(not(windows))]
const CREATE_USAGE_CACHE_TABLE_SQL: &str = "CREATE TABLE IF NOT EXISTS usage_cache (
    db_path TEXT PRIMARY KEY,
    db_mtime_ms INTEGER NOT NULL,
    db_size_bytes INTEGER NOT NULL,
    wal_mtime_ms INTEGER NOT NULL,
    wal_size_bytes INTEGER NOT NULL,
    payload_json TEXT NOT NULL,
    updated_at_ms INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_usage_cache_updated_at
    ON usage_cache(updated_at_ms DESC, db_path);";

struct PooledCacheConn {
    cache_path: PathBuf,
    conn: Connection,
    writable: bool,
    schema_verified: bool,
    write_pragmas_ready: bool,
}

static SHARED_CACHE_POOL: Mutex<Option<PooledCacheConn>> = Mutex::new(None);
static WRITE_COUNT: AtomicU64 = AtomicU64::new(0);

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct TrajectoryFileStamp {
    pub db_mtime_ms: i64,
    pub db_size_bytes: i64,
    pub wal_mtime_ms: i64,
    pub wal_size_bytes: i64,
}

/// Drops any pooled shared-cache SQLite connection to release file descriptors and page cache.
pub fn release_shared_cache_conn() -> bool {
    let mut guard = SHARED_CACHE_POOL.lock().unwrap_or_else(|e| e.into_inner());
    guard.take().is_some()
}

/// Returns `true` when `PULSE_DISABLE_SHARED_CACHE` is set to `"1"` or `"true"`.
pub fn is_shared_cache_disabled() -> bool {
    match std::env::var("PULSE_DISABLE_SHARED_CACHE") {
        Ok(val) => {
            let trimmed = val.trim();
            trimmed == "1" || trimmed.eq_ignore_ascii_case("true")
        }
        Err(_) => false,
    }
}

fn explicit_shared_cache_path() -> Option<PathBuf> {
    non_empty_env_path("PULSE_SHARED_CACHE_PATH")
}

/// Resolves the shared cache SQLite path for a trajectory `db_path`, returning `None`
/// when caching is disabled or bypassed by the `temp_dir` isolation guard.
pub fn resolve_shared_cache_path(db_path: &Path) -> Option<PathBuf> {
    if is_shared_cache_disabled() {
        return None;
    }
    if let Some(explicit) = explicit_shared_cache_path() {
        return Some(explicit);
    }
    if is_inside_temp_dir(db_path) {
        return None;
    }
    Some(default_shared_cache_dir()?.join(SHARED_CACHE_FILENAME))
}

fn companion_wal_path(db_path: &Path) -> PathBuf {
    let mut os: OsString = db_path.as_os_str().to_os_string();
    os.push("-wal");
    PathBuf::from(os)
}

fn metadata_mtime_ms(meta: &fs::Metadata) -> Option<i64> {
    let modified = meta.modified().ok()?;
    let dur = modified.duration_since(UNIX_EPOCH).ok()?;
    i64::try_from(dur.as_millis()).ok()
}

pub fn stat_trajectory_files(db_path: &Path) -> Option<TrajectoryFileStamp> {
    let db_meta = fs::metadata(db_path).ok()?;
    if !db_meta.is_file() {
        return None;
    }
    let db_mtime_ms = metadata_mtime_ms(&db_meta)?;
    let db_size_bytes = i64::try_from(db_meta.len()).ok()?;

    let wal_path = companion_wal_path(db_path);
    let (wal_mtime_ms, wal_size_bytes) = match fs::metadata(&wal_path) {
        Ok(wal_meta) if wal_meta.is_file() => (
            metadata_mtime_ms(&wal_meta).unwrap_or(0),
            i64::try_from(wal_meta.len()).unwrap_or(0),
        ),
        _ => (0, 0),
    };

    Some(TrajectoryFileStamp {
        db_mtime_ms,
        db_size_bytes,
        wal_mtime_ms,
        wal_size_bytes,
    })
}

fn should_pool_cache(cache_path: &Path) -> bool {
    !is_inside_temp_dir(cache_path)
}

fn configure_read_conn(conn: &Connection) {
    let _ = conn.busy_timeout(Duration::from_millis(CACHE_BUSY_TIMEOUT_MS));
    let _ = conn.execute_batch("PRAGMA temp_store = MEMORY; PRAGMA cache_size = -1024;");
}

fn open_cache_read_conn(cache_path: &Path) -> Option<Connection> {
    if !cache_path.is_file() {
        return None;
    }
    let ro_flags = OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX;
    let conn = match Connection::open_with_flags(cache_path, ro_flags) {
        Ok(c) => c,
        Err(_) => {
            let rw_flags = OpenFlags::SQLITE_OPEN_READ_WRITE | OpenFlags::SQLITE_OPEN_NO_MUTEX;
            Connection::open_with_flags(cache_path, rw_flags).ok()?
        }
    };
    configure_read_conn(&conn);
    Some(conn)
}

/// Opens an existing cache DB for pooled sidecar access, preferring READ_WRITE (without
/// CREATE or write PRAGMAs) so a subsequent cache-miss backfill reuses the connection
/// without closing and reopening, while falling back to READ_ONLY on read-only files.
fn open_cache_pooled_read_conn(cache_path: &Path) -> Option<(Connection, bool)> {
    if !cache_path.is_file() {
        return None;
    }
    let rw_flags = OpenFlags::SQLITE_OPEN_READ_WRITE | OpenFlags::SQLITE_OPEN_NO_MUTEX;
    if let Ok(conn) = Connection::open_with_flags(cache_path, rw_flags) {
        configure_read_conn(&conn);
        return Some((conn, true));
    }
    let ro_flags = OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX;
    let conn = Connection::open_with_flags(cache_path, ro_flags).ok()?;
    configure_read_conn(&conn);
    Some((conn, false))
}

fn ensure_write_schema(conn: &Connection) -> Result<(), rusqlite::Error> {
    conn.busy_timeout(Duration::from_millis(CACHE_BUSY_TIMEOUT_MS))?;
    conn.execute_batch(
        "PRAGMA journal_mode = WAL;
         PRAGMA synchronous = NORMAL;
         PRAGMA temp_store = MEMORY;
         PRAGMA cache_size = -1024;",
    )?;
    let user_ver: i64 = conn
        .query_row("PRAGMA user_version", [], |r| r.get(0))
        .unwrap_or(0);
    if user_ver < SHARED_CACHE_USER_VERSION {
        conn.execute_batch(&format!(
            "BEGIN IMMEDIATE;
             DROP TABLE IF EXISTS usage_cache;
             {CREATE_USAGE_CACHE_TABLE_SQL}
             PRAGMA user_version = {SHARED_CACHE_USER_VERSION};
             COMMIT;"
        ))?;
    } else {
        conn.execute_batch(CREATE_USAGE_CACHE_TABLE_SQL)?;
    }
    Ok(())
}

fn open_cache_write_conn(cache_path: &Path) -> Option<Connection> {
    if let Some(parent) = cache_path.parent() {
        if !parent.as_os_str().is_empty() && fs::create_dir_all(parent).is_err() {
            return None;
        }
    }
    let flags = OpenFlags::SQLITE_OPEN_READ_WRITE
        | OpenFlags::SQLITE_OPEN_CREATE
        | OpenFlags::SQLITE_OPEN_NO_MUTEX;
    let conn = Connection::open_with_flags(cache_path, flags).ok()?;
    ensure_write_schema(&conn).ok()?;
    Some(conn)
}

type CachedRow = (i64, i64, i64, i64, String);

fn check_schema_version(conn: &Connection) -> Result<bool, rusqlite::Error> {
    let user_ver: i64 = conn.query_row("PRAGMA user_version", [], |r| r.get(0))?;
    Ok(user_ver >= SHARED_CACHE_USER_VERSION)
}

fn query_cached_row_on_conn(
    conn: &Connection,
    db_path: &str,
) -> Result<Option<CachedRow>, rusqlite::Error> {
    let mut stmt = conn.prepare_cached(
        "SELECT db_mtime_ms, db_size_bytes, wal_mtime_ms, wal_size_bytes, payload_json
         FROM usage_cache
         WHERE db_path = ?1
         LIMIT 1",
    )?;
    match stmt.query_row([db_path], |r| {
        Ok((
            r.get::<_, i64>(0)?,
            r.get::<_, i64>(1)?,
            r.get::<_, i64>(2)?,
            r.get::<_, i64>(3)?,
            r.get::<_, String>(4)?,
        ))
    }) {
        Ok(row) => Ok(Some(row)),
        Err(rusqlite::Error::QueryReturnedNoRows) => Ok(None),
        Err(err) => Err(err),
    }
}

fn lookup_cached_row_pooled(cache_path: &Path, db_path: &str) -> Option<CachedRow> {
    let mut guard = SHARED_CACHE_POOL.lock().unwrap_or_else(|e| e.into_inner());
    let needs_open = match guard.as_ref() {
        Some(pooled) => pooled.cache_path != cache_path,
        None => true,
    };
    if needs_open {
        let (conn, writable) = open_cache_pooled_read_conn(cache_path)?;
        let schema_verified = match check_schema_version(&conn) {
            Ok(v) => v,
            Err(_) => return None,
        };
        *guard = Some(PooledCacheConn {
            cache_path: cache_path.to_path_buf(),
            conn,
            writable,
            schema_verified,
            write_pragmas_ready: false,
        });
    }

    let first_res = {
        let pooled = guard.as_mut()?;
        if !pooled.schema_verified {
            match check_schema_version(&pooled.conn) {
                Ok(true) => {
                    pooled.schema_verified = true;
                    Ok(())
                }
                Ok(false) => return None,
                Err(err) => Err(err),
            }
        } else {
            Ok(())
        }
        .and_then(|()| query_cached_row_on_conn(&pooled.conn, db_path))
    };
    match first_res {
        Ok(row) => row,
        Err(_) => {
            *guard = None;
            let (conn, writable) = open_cache_pooled_read_conn(cache_path)?;
            let schema_verified = check_schema_version(&conn).ok()?;
            let row = if schema_verified {
                query_cached_row_on_conn(&conn, db_path).ok()?
            } else {
                None
            };
            *guard = Some(PooledCacheConn {
                cache_path: cache_path.to_path_buf(),
                conn,
                writable,
                schema_verified,
                write_pragmas_ready: false,
            });
            row
        }
    }
}

fn match_stamp(row: CachedRow, stamp: &TrajectoryFileStamp) -> Option<String> {
    if row.0 == stamp.db_mtime_ms
        && row.1 == stamp.db_size_bytes
        && row.2 == stamp.wal_mtime_ms
        && row.3 == stamp.wal_size_bytes
    {
        Some(row.4)
    } else {
        None
    }
}

/// Looks up cached usage JSON for `db_path`, returning `Some(payload_json)` only when
/// `db_mtime_ms`, `db_size_bytes`, `wal_mtime_ms`, and `wal_size_bytes` all match identically.
pub fn lookup_cached_usage(db_path: &str) -> Option<String> {
    let target = Path::new(db_path);
    let cache_path = resolve_shared_cache_path(target)?;
    let stamp = stat_trajectory_files(target)?;
    if !cache_path.is_file() {
        return None;
    }

    if !should_pool_cache(&cache_path) {
        let conn = open_cache_read_conn(&cache_path)?;
        if !check_schema_version(&conn).ok()? {
            return None;
        }
        let row = query_cached_row_on_conn(&conn, db_path).ok()??;
        return match_stamp(row, &stamp);
    }

    let row = lookup_cached_row_pooled(&cache_path, db_path)?;
    match_stamp(row, &stamp)
}

fn upsert_on_conn(
    conn: &Connection,
    db_path: &str,
    stamp: &TrajectoryFileStamp,
    payload_json: &str,
    updated_at_ms: i64,
) -> Result<(), rusqlite::Error> {
    let mut stmt = conn.prepare_cached(
        "INSERT INTO usage_cache (
             db_path, db_mtime_ms, db_size_bytes, wal_mtime_ms, wal_size_bytes, payload_json, updated_at_ms
         ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)
         ON CONFLICT(db_path) DO UPDATE SET
             db_mtime_ms = excluded.db_mtime_ms,
             db_size_bytes = excluded.db_size_bytes,
             wal_mtime_ms = excluded.wal_mtime_ms,
             wal_size_bytes = excluded.wal_size_bytes,
             payload_json = excluded.payload_json,
             updated_at_ms = excluded.updated_at_ms",
    )?;
    stmt.execute(params![
        db_path,
        stamp.db_mtime_ms,
        stamp.db_size_bytes,
        stamp.wal_mtime_ms,
        stamp.wal_size_bytes,
        payload_json,
        updated_at_ms
    ])?;
    Ok(())
}

fn run_cache_maintenance(conn: &Connection, now_ms: i64, max_rows: i64, ttl_ms: i64) {
    let cutoff = now_ms.saturating_sub(ttl_ms);
    let _ = conn.execute("DELETE FROM usage_cache WHERE updated_at_ms < ?1", [cutoff]);
    let _ = conn.execute(
        "DELETE FROM usage_cache
         WHERE db_path NOT IN (
             SELECT db_path FROM usage_cache ORDER BY updated_at_ms DESC LIMIT ?1
         )",
        [max_rows],
    );
    let _ = conn.execute_batch("PRAGMA wal_checkpoint(TRUNCATE);");
}

fn store_cached_row_pooled(
    cache_path: &Path,
    db_path: &str,
    expected_stamp: &TrajectoryFileStamp,
    payload_json: &str,
    updated_at_ms: i64,
    run_maint: bool,
) -> bool {
    let mut guard = SHARED_CACHE_POOL.lock().unwrap_or_else(|e| e.into_inner());
    let needs_open = match guard.as_ref() {
        Some(pooled) => pooled.cache_path != cache_path || !pooled.writable,
        None => true,
    };
    if needs_open {
        let Some(conn) = open_cache_write_conn(cache_path) else {
            return false;
        };
        *guard = Some(PooledCacheConn {
            cache_path: cache_path.to_path_buf(),
            conn,
            writable: true,
            schema_verified: true,
            write_pragmas_ready: true,
        });
    }

    let write_res = {
        let pooled = guard.as_mut().unwrap();
        let prep = if !pooled.schema_verified {
            ensure_write_schema(&pooled.conn).map(|()| {
                pooled.schema_verified = true;
                pooled.write_pragmas_ready = true;
            })
        } else if !pooled.write_pragmas_ready {
            pooled
                .conn
                .execute_batch("PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL;")
                .map(|()| {
                    pooled.write_pragmas_ready = true;
                })
        } else {
            Ok(())
        };
        prep.and_then(|()| {
            let res = upsert_on_conn(
                &pooled.conn,
                db_path,
                expected_stamp,
                payload_json,
                updated_at_ms,
            );
            if res.is_ok() && run_maint {
                run_cache_maintenance(&pooled.conn, updated_at_ms, EVICTION_MAX_ROWS, EVICTION_TTL_MS);
            }
            res
        })
    };
    if write_res.is_ok() {
        return true;
    }

    // Reopen once in case the cache DB file was removed or rotated externally.
    *guard = None;
    let Some(conn) = open_cache_write_conn(cache_path) else {
        return false;
    };
    if upsert_on_conn(&conn, db_path, expected_stamp, payload_json, updated_at_ms).is_err() {
        return false;
    }
    if run_maint {
        run_cache_maintenance(&conn, updated_at_ms, EVICTION_MAX_ROWS, EVICTION_TTL_MS);
    }
    *guard = Some(PooledCacheConn {
        cache_path: cache_path.to_path_buf(),
        conn,
        writable: true,
        schema_verified: true,
        write_pragmas_ready: true,
    });
    true
}

/// Best-effort upsert of extracted usage JSON using a pre-read file stamp so
/// concurrent writes between reading and caching never stamp stale data.
pub fn store_cached_usage_with_stamp(
    db_path: &str,
    expected_stamp: &TrajectoryFileStamp,
    payload_json: &str,
) -> bool {
    let target = Path::new(db_path);
    let Some(cache_path) = resolve_shared_cache_path(target) else {
        return false;
    };
    let Some(stamp_after) = stat_trajectory_files(target) else {
        return false;
    };
    if &stamp_after != expected_stamp {
        return false;
    }

    let updated_at_ms = now_epoch_ms();
    let run_maint = (WRITE_COUNT.fetch_add(1, Ordering::Relaxed) + 1) % EVICTION_WRITE_INTERVAL == 0;

    if !should_pool_cache(&cache_path) {
        let Some(conn) = open_cache_write_conn(&cache_path) else {
            return false;
        };
        if upsert_on_conn(&conn, db_path, expected_stamp, payload_json, updated_at_ms).is_err() {
            return false;
        }
        if run_maint {
            run_cache_maintenance(&conn, updated_at_ms, EVICTION_MAX_ROWS, EVICTION_TTL_MS);
        }
        return true;
    }

    store_cached_row_pooled(
        &cache_path,
        db_path,
        expected_stamp,
        payload_json,
        updated_at_ms,
        run_maint,
    )
}

/// Best-effort upsert of extracted usage JSON and `(db, wal)` file metadata into the shared cache.
pub fn store_cached_usage(db_path: &str, payload_json: &str) -> bool {
    let Some(stamp) = stat_trajectory_files(Path::new(db_path)) else {
        return false;
    };
    store_cached_usage_with_stamp(db_path, &stamp, payload_json)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::ffi::OsString;
    use std::fs::OpenOptions;
    use std::io::Write;
    use std::sync::atomic::{AtomicU64, Ordering};
    use std::sync::Mutex;

    static ENV_LOCK: Mutex<()> = Mutex::new(());
    static TEST_SEQ: AtomicU64 = AtomicU64::new(0);

    struct EnvVarGuard {
        saved: Vec<(&'static str, Option<OsString>)>,
    }

    impl EnvVarGuard {
        fn capture(keys: &[&'static str]) -> Self {
            let saved = keys
                .iter()
                .map(|&k| (k, std::env::var_os(k)))
                .collect();
            Self { saved }
        }

        fn set(&self, key: &'static str, val: Option<&str>) {
            match val {
                Some(v) => std::env::set_var(key, v),
                None => std::env::remove_var(key),
            }
        }
    }

    impl Drop for EnvVarGuard {
        fn drop(&mut self) {
            for (k, v) in &self.saved {
                match v {
                    Some(prev) => std::env::set_var(k, prev),
                    None => std::env::remove_var(k),
                }
            }
        }
    }

    fn make_temp_dir(label: &str) -> PathBuf {
        let seq = TEST_SEQ.fetch_add(1, Ordering::Relaxed);
        let dir = std::env::temp_dir().join(format!(
            "pulse-shared-cache-{label}-{}-{seq}",
            std::process::id()
        ));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).expect("create temp test dir");
        dir
    }

    #[test]
    fn test_cache_miss_populate_and_hit() {
        let _lock = ENV_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        let env = EnvVarGuard::capture(&["PULSE_SHARED_CACHE_PATH", "PULSE_DISABLE_SHARED_CACHE"]);

        let dir = make_temp_dir("hit");
        let db_path = dir.join("conv-1.db");
        fs::write(&db_path, b"sqlite-fixture-bytes").expect("write fixture");
        let cache_path = dir.join("shared-usage-cache-v1.db");

        env.set("PULSE_DISABLE_SHARED_CACHE", None);
        env.set("PULSE_SHARED_CACHE_PATH", Some(cache_path.to_str().unwrap()));

        let db_str = db_path.to_str().unwrap();
        assert_eq!(lookup_cached_usage(db_str), None);
        assert!(!cache_path.exists(), "miss must not create empty cache db");

        let payload = r#"[{"id":"r1","uncached":100}]"#;
        assert!(store_cached_usage(db_str, payload));
        assert!(cache_path.exists());
        assert_eq!(lookup_cached_usage(db_str).as_deref(), Some(payload));

        // Verify WAL mode, updated_at covering index, and overwrite sentinel.
        let conn = Connection::open(&cache_path).expect("open cache db");
        let mode: String = conn
            .query_row("PRAGMA journal_mode", [], |r| r.get(0))
            .expect("journal_mode");
        assert_eq!(mode.to_ascii_lowercase(), "wal");
        let has_idx: i64 = conn
            .query_row(
                "SELECT COUNT(*) FROM sqlite_master WHERE type = 'index' AND name = 'idx_usage_cache_updated_at'",
                [],
                |r| r.get(0),
            )
            .expect("index query");
        assert_eq!(has_idx, 1);

        conn.execute(
            "UPDATE usage_cache SET payload_json = ?1 WHERE db_path = ?2",
            params![r#"[{"id":"cached-sentinel"}]"#, db_str],
        )
        .expect("update sentinel");
        drop(conn);

        assert_eq!(
            lookup_cached_usage(db_str).as_deref(),
            Some(r#"[{"id":"cached-sentinel"}]"#)
        );

        #[cfg(windows)]
        {
            let upper = db_str.to_ascii_uppercase();
            assert_eq!(
                lookup_cached_usage(&upper).as_deref(),
                Some(r#"[{"id":"cached-sentinel"}]"#)
            );
        }

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn test_wal_append_invalidates_cache() {
        let _lock = ENV_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        let env = EnvVarGuard::capture(&["PULSE_SHARED_CACHE_PATH", "PULSE_DISABLE_SHARED_CACHE"]);

        let dir = make_temp_dir("wal");
        let db_path = dir.join("conv-wal.db");
        fs::write(&db_path, b"base-db-content").expect("write base db");
        let cache_path = dir.join("shared-usage-cache-v1.db");

        env.set("PULSE_DISABLE_SHARED_CACHE", None);
        env.set("PULSE_SHARED_CACHE_PATH", Some(cache_path.to_str().unwrap()));

        let db_str = db_path.to_str().unwrap();
        assert!(store_cached_usage(db_str, r#"[{"id":"v1"}]"#));
        assert_eq!(lookup_cached_usage(db_str).as_deref(), Some(r#"[{"id":"v1"}]"#));

        let wal_path = companion_wal_path(&db_path);
        fs::write(&wal_path, b"wal-frame-1").expect("write wal");
        assert_eq!(lookup_cached_usage(db_str), None);

        assert!(store_cached_usage(db_str, r#"[{"id":"v2"}]"#));
        assert_eq!(lookup_cached_usage(db_str).as_deref(), Some(r#"[{"id":"v2"}]"#));

        let mut wal_file = OpenOptions::new().append(true).open(&wal_path).expect("open wal");
        wal_file.write_all(b"-frame-2").expect("append wal");
        wal_file.flush().expect("flush wal");
        drop(wal_file);
        assert_eq!(lookup_cached_usage(db_str), None);

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn test_disable_shared_cache_env_bypasses_read_and_write() {
        let _lock = ENV_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        let env = EnvVarGuard::capture(&["PULSE_SHARED_CACHE_PATH", "PULSE_DISABLE_SHARED_CACHE"]);

        let dir = make_temp_dir("disable");
        let db_path = dir.join("conv-disabled.db");
        fs::write(&db_path, b"db-bytes").expect("write db");
        let cache_path = dir.join("disabled-cache.db");
        let db_str = db_path.to_str().unwrap();

        env.set("PULSE_SHARED_CACHE_PATH", Some(cache_path.to_str().unwrap()));
        env.set("PULSE_DISABLE_SHARED_CACHE", Some("1"));
        assert!(!store_cached_usage(db_str, r#"[{"id":"never"}]"#));
        assert!(!cache_path.exists());
        assert_eq!(lookup_cached_usage(db_str), None);

        env.set("PULSE_DISABLE_SHARED_CACHE", None);
        assert!(store_cached_usage(db_str, r#"[{"id":"stored"}]"#));
        assert_eq!(lookup_cached_usage(db_str).as_deref(), Some(r#"[{"id":"stored"}]"#));

        env.set("PULSE_DISABLE_SHARED_CACHE", Some("1"));
        assert_eq!(lookup_cached_usage(db_str), None);
        assert!(!store_cached_usage(db_str, r#"[{"id":"ignored"}]"#));

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn test_temp_dir_isolation_guard() {
        let _lock = ENV_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        let env = EnvVarGuard::capture(&["PULSE_SHARED_CACHE_PATH", "PULSE_DISABLE_SHARED_CACHE"]);

        env.set("PULSE_DISABLE_SHARED_CACHE", None);
        env.set("PULSE_SHARED_CACHE_PATH", None);

        let temp_db = std::env::temp_dir().join("isolated-unit-test.db");
        assert!(is_inside_temp_dir(&temp_db));
        assert_eq!(resolve_shared_cache_path(&temp_db), None);

        #[cfg(windows)]
        let non_temp_db = Path::new("C:\\antigravity-non-temp\\conversations\\abc.db");
        #[cfg(not(windows))]
        let non_temp_db = Path::new("/antigravity-non-temp/conversations/abc.db");
        if !is_inside_temp_dir(non_temp_db) {
            if let Some(resolved) = resolve_shared_cache_path(non_temp_db) {
                assert_eq!(
                    resolved.file_name().and_then(|s| s.to_str()),
                    Some(SHARED_CACHE_FILENAME)
                );
            }
        }

        let explicit = std::env::temp_dir().join("explicit-cache.db");
        env.set("PULSE_SHARED_CACHE_PATH", Some(explicit.to_str().unwrap()));
        assert_eq!(resolve_shared_cache_path(&temp_db), Some(explicit));
    }

    #[test]
    fn test_legacy_cache_user_version_invalidates_stale_rows() {
        let _lock = ENV_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        let env = EnvVarGuard::capture(&["PULSE_SHARED_CACHE_PATH", "PULSE_DISABLE_SHARED_CACHE"]);

        let dir = make_temp_dir("user-ver");
        let db_path = dir.join("conv-ver.db");
        fs::write(&db_path, b"db-v1-content").expect("write db");
        let cache_path = dir.join("legacy-v1-cache.db");
        let db_str = db_path.to_str().unwrap();

        env.set("PULSE_DISABLE_SHARED_CACHE", None);
        env.set("PULSE_SHARED_CACHE_PATH", Some(cache_path.to_str().unwrap()));

        let stamp = stat_trajectory_files(&db_path).expect("stamp");
        let legacy_conn = Connection::open(&cache_path).expect("open legacy db");
        legacy_conn
            .execute_batch(
                "CREATE TABLE usage_cache (
                    db_path TEXT PRIMARY KEY,
                    db_mtime_ms INTEGER NOT NULL,
                    db_size_bytes INTEGER NOT NULL,
                    wal_mtime_ms INTEGER NOT NULL,
                    wal_size_bytes INTEGER NOT NULL,
                    payload_json TEXT NOT NULL,
                    updated_at_ms INTEGER NOT NULL
                );
                PRAGMA user_version = 1;",
            )
            .expect("create legacy schema");
        legacy_conn
            .execute(
                "INSERT INTO usage_cache VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)",
                params![
                    db_str,
                    stamp.db_mtime_ms,
                    stamp.db_size_bytes,
                    stamp.wal_mtime_ms,
                    stamp.wal_size_bytes,
                    r#"[{"id":"stale","partial":true}]"#,
                    1000i64
                ],
            )
            .expect("insert legacy row");
        drop(legacy_conn);

        assert_eq!(lookup_cached_usage(db_str), None);
        assert!(store_cached_usage(db_str, r#"[{"id":"fresh","partial":false}]"#));
        assert_eq!(
            lookup_cached_usage(db_str).as_deref(),
            Some(r#"[{"id":"fresh","partial":false}]"#)
        );

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn test_maintenance_evicts_expired_and_excess_rows() {
        let dir = make_temp_dir("evict");
        let cache_path = dir.join("evict-cache.db");
        let conn = open_cache_write_conn(&cache_path).expect("open write conn");
        let now = 1_800_000_000_000i64;
        // Insert 1 expired row + 4 fresh rows with distinct timestamps.
        let rows = [
            ("expired.db", now - EVICTION_TTL_MS - 1_000),
            ("keep-1.db", now - 4_000),
            ("keep-2.db", now - 3_000),
            ("keep-3.db", now - 2_000),
            ("keep-4.db", now - 1_000),
        ];
        for (p, ts) in rows {
            conn.execute(
                "INSERT INTO usage_cache VALUES (?1, 1, 1, 0, 0, '[]', ?2)",
                params![p, ts],
            )
            .expect("insert");
        }

        // Enforce TTL + max_rows=2 -> should keep only keep-3.db and keep-4.db.
        run_cache_maintenance(&conn, now, 2, EVICTION_TTL_MS);
        let mut stmt = conn
            .prepare("SELECT db_path FROM usage_cache ORDER BY updated_at_ms ASC")
            .expect("select");
        let remaining: Vec<String> = stmt
            .query_map([], |r| r.get(0))
            .expect("query")
            .filter_map(|r| r.ok())
            .collect();
        assert_eq!(remaining, vec!["keep-3.db".to_string(), "keep-4.db".to_string()]);
        drop(stmt);
        drop(conn);
        let _ = release_shared_cache_conn();
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn test_explain_query_plan_uses_indexed_pk_and_v2_to_v3_migration() {
        let _lock = ENV_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        let env = EnvVarGuard::capture(&["PULSE_SHARED_CACHE_PATH", "PULSE_DISABLE_SHARED_CACHE"]);

        let dir = make_temp_dir("v2-v3-eqp");
        let db_path = dir.join("MixedCase-Conv.db");
        fs::write(&db_path, b"db-v2-content").expect("write db");
        let cache_path = dir.join("shared-usage-cache-v1.db");
        let db_str = db_path.to_str().unwrap();

        env.set("PULSE_DISABLE_SHARED_CACHE", None);
        env.set("PULSE_SHARED_CACHE_PATH", Some(cache_path.to_str().unwrap()));

        // Seed a legacy v2 cache without COLLATE NOCASE on db_path.
        let stamp = stat_trajectory_files(&db_path).expect("stamp");
        let v2_conn = Connection::open(&cache_path).expect("open v2 db");
        v2_conn
            .execute_batch(
                "CREATE TABLE usage_cache (
                    db_path TEXT PRIMARY KEY,
                    db_mtime_ms INTEGER NOT NULL,
                    db_size_bytes INTEGER NOT NULL,
                    wal_mtime_ms INTEGER NOT NULL,
                    wal_size_bytes INTEGER NOT NULL,
                    payload_json TEXT NOT NULL,
                    updated_at_ms INTEGER NOT NULL
                );
                PRAGMA user_version = 2;",
            )
            .expect("create v2 schema");
        v2_conn
            .execute(
                "INSERT INTO usage_cache VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)",
                params![
                    db_str,
                    stamp.db_mtime_ms,
                    stamp.db_size_bytes,
                    stamp.wal_mtime_ms,
                    stamp.wal_size_bytes,
                    r#"[{"id":"stale-v2"}]"#,
                    1000i64
                ],
            )
            .expect("insert v2 row");
        drop(v2_conn);

        // v2 must be rejected on read; write cleanly drops & recreates v3 schema.
        assert_eq!(lookup_cached_usage(db_str), None);
        let fresh = r#"[{"id":"fresh-v3","uncached":42}]"#;
        assert!(store_cached_usage(db_str, fresh));
        assert_eq!(lookup_cached_usage(db_str).as_deref(), Some(fresh));

        // Verify user_version == 3, original casing preserved, and EXPLAIN QUERY PLAN uses index SEARCH (no SCAN).
        let conn = Connection::open(&cache_path).expect("open v3 db");
        let ver: i64 = conn
            .query_row("PRAGMA user_version", [], |r| r.get(0))
            .expect("user_version");
        assert_eq!(ver, SHARED_CACHE_USER_VERSION);

        let stored_path: String = conn
            .query_row("SELECT db_path FROM usage_cache LIMIT 1", [], |r| r.get(0))
            .expect("stored db_path");
        assert_eq!(stored_path, db_str, "original path casing must be preserved");

        let mut eqp = conn
            .prepare(
                "EXPLAIN QUERY PLAN
                 SELECT db_mtime_ms, db_size_bytes, wal_mtime_ms, wal_size_bytes, payload_json
                 FROM usage_cache
                 WHERE db_path = ?1
                 LIMIT 1",
            )
            .expect("prepare EQP");
        let plan_lines: Vec<String> = eqp
            .query_map([db_str], |r| r.get::<_, String>(3))
            .expect("run EQP")
            .filter_map(|r| r.ok())
            .collect();
        let joined = plan_lines.join(" | ");
        assert!(
            joined.contains("SEARCH usage_cache USING"),
            "expected indexed SEARCH in query plan, got: {joined}"
        );
        assert!(
            !joined.contains("SCAN usage_cache"),
            "must not fall back to full-table SCAN usage_cache, got: {joined}"
        );

        #[cfg(windows)]
        {
            let ddl: String = conn
                .query_row(
                    "SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'usage_cache'",
                    [],
                    |r| r.get(0),
                )
                .expect("table sql");
            assert!(
                ddl.to_ascii_uppercase().contains("COLLATE NOCASE"),
                "Windows table DDL must define COLLATE NOCASE PK, got: {ddl}"
            );
            drop(eqp);
            drop(conn);

            let lower = db_str.to_ascii_lowercase();
            let upper = db_str.to_ascii_uppercase();
            assert_eq!(lookup_cached_usage(&lower).as_deref(), Some(fresh));
            assert_eq!(lookup_cached_usage(&upper).as_deref(), Some(fresh));

            // Upserting with different casing updates the existing row in place without duplicating.
            let updated = r#"[{"id":"fresh-v3-updated","uncached":99}]"#;
            assert!(store_cached_usage(&upper, updated));
            let check_conn = Connection::open(&cache_path).expect("reopen v3");
            let count: i64 = check_conn
                .query_row("SELECT COUNT(*) FROM usage_cache", [], |r| r.get(0))
                .expect("count");
            assert_eq!(count, 1, "case-only variants must deduplicate on PK");
            assert_eq!(lookup_cached_usage(db_str).as_deref(), Some(updated));
            drop(check_conn);
        }

        #[cfg(not(windows))]
        {
            drop(eqp);
            drop(conn);
        }

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn test_pooled_conn_verifies_schema_once_and_avoids_ro_to_rw_reopen() {
        let _lock = ENV_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        let _ = release_shared_cache_conn();

        let dir = make_temp_dir("pooled-rw");
        let db_path = dir.join("pooled-conv.db");
        fs::write(&db_path, b"pooled-bytes").expect("write db");
        let cache_path = dir.join("shared-usage-cache-v1.db");
        let stamp = stat_trajectory_files(&db_path).expect("stamp");
        let db_str = db_path.to_str().unwrap();

        // Seed v3 cache DB on disk, then clear pool so lookup opens it cold.
        let init_conn = open_cache_write_conn(&cache_path).expect("seed cache");
        drop(init_conn);

        // Cold pooled lookup on existing writable cache DB opens RW directly and verifies schema once.
        assert!(lookup_cached_row_pooled(&cache_path, db_str).is_none());
        let handle_ptr_after_lookup = {
            let guard = SHARED_CACHE_POOL.lock().unwrap_or_else(|e| e.into_inner());
            let pooled = guard.as_ref().expect("pooled conn populated");
            assert!(pooled.writable, "writable cache DB should open RW without RO->RW churn");
            assert!(pooled.schema_verified, "schema_verified should be cached after initial open");
            assert!(!pooled.write_pragmas_ready);
            unsafe { pooled.conn.handle() as usize }
        };

        // Subsequent cache-miss backfill reuses the exact same SQLite connection handle without reopen.
        assert!(store_cached_row_pooled(
            &cache_path,
            db_str,
            &stamp,
            r#"[{"id":"p1"}]"#,
            1_800_000_000_000,
            false,
        ));
        let handle_ptr_after_store = {
            let guard = SHARED_CACHE_POOL.lock().unwrap_or_else(|e| e.into_inner());
            let pooled = guard.as_ref().expect("pooled conn still alive");
            assert!(pooled.writable);
            assert!(pooled.schema_verified);
            assert!(pooled.write_pragmas_ready);
            unsafe { pooled.conn.handle() as usize }
        };
        assert_eq!(
            handle_ptr_after_lookup, handle_ptr_after_store,
            "store after lookup miss must reuse existing RW connection without reopening"
        );

        let hit = lookup_cached_row_pooled(&cache_path, db_str).expect("pooled hit");
        assert_eq!(hit.4, r#"[{"id":"p1"}]"#);

        assert!(release_shared_cache_conn());
        let _ = fs::remove_dir_all(&dir);
    }
}
