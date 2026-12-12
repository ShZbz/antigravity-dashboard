use std::path::Path;
use std::time::Duration;

use rusqlite::types::ValueRef;
use rusqlite::{Connection, OpenFlags, Row};

/// Opens a live Antigravity trajectory SQLite database in read-only mode with bounded memory
/// and without `mmap_size` (preserving Win32 WAL checkpoint safety for `language_server.exe`).
pub(crate) fn open_readonly_db(db_path: &str) -> Option<Connection> {
    let p = Path::new(db_path);
    if !p.is_file() {
        return None;
    }
    let flags = OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX;
    let conn = Connection::open_with_flags(p, flags).ok()?;
    let _ = conn.busy_timeout(Duration::from_millis(500));
    let _ = conn.execute_batch(
        "PRAGMA query_only = ON;
         PRAGMA temp_store = MEMORY;
         PRAGMA cache_size = -1024;",
    );
    Some(conn)
}

/// Zero-copy BLOB reference reader for a nullable SQLite column.
#[inline]
pub(crate) fn row_blob_opt<'a>(row: &'a Row<'_>, idx: usize) -> rusqlite::Result<Option<&'a [u8]>> {
    match row.get_ref(idx)? {
        ValueRef::Blob(b) => Ok(Some(b)),
        ValueRef::Null => Ok(None),
        ValueRef::Text(t) => Ok(Some(t)),
        _ => Ok(None),
    }
}

/// Strict 36-character hyphenated UUID normalizer matching SQLite trajectory projection rules.
pub(crate) fn normalize_strict_guid(val: &str) -> Option<String> {
    let b = val.as_bytes();
    if b.len() != 36 {
        return None;
    }
    for (i, &ch) in b.iter().enumerate() {
        if i == 8 || i == 13 || i == 18 || i == 23 {
            if ch != b'-' {
                return None;
            }
        } else if !ch.is_ascii_hexdigit() {
            return None;
        }
    }
    Some(val.to_ascii_lowercase())
}
