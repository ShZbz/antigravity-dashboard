use std::ffi::OsString;
use std::fs::{self, File, OpenOptions};
use std::io::{self, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::UNIX_EPOCH;

static TEMP_COUNTER: AtomicU64 = AtomicU64::new(0);

/// RAII guard that removes a sibling temp file on drop unless disarmed after rename.
pub struct TempFileGuard {
    path: PathBuf,
    armed: bool,
}

impl TempFileGuard {
    pub fn new(path: PathBuf) -> Self {
        Self { path, armed: true }
    }

    pub fn path(&self) -> &Path {
        &self.path
    }

    pub fn disarm(&mut self) {
        self.armed = false;
    }
}

impl Drop for TempFileGuard {
    fn drop(&mut self) {
        if self.armed {
            let _ = fs::remove_file(&self.path);
        }
    }
}

/// Allocates a unique sibling temporary file (`<target>.<pid>.<seq>.tmp`) with `create_new(true)`.
pub fn create_unique_temp(target_path: &Path) -> io::Result<(File, TempFileGuard)> {
    let pid = std::process::id();
    for _ in 0..16 {
        let seq = TEMP_COUNTER.fetch_add(1, Ordering::Relaxed);
        let mut os_str: OsString = target_path.as_os_str().to_os_string();
        os_str.push(format!(".{pid}.{seq}.tmp"));
        let tmp_path = PathBuf::from(os_str);
        match OpenOptions::new().create_new(true).write(true).open(&tmp_path) {
            Ok(file) => return Ok((file, TempFileGuard::new(tmp_path))),
            Err(e) if e.kind() == io::ErrorKind::AlreadyExists => continue,
            Err(e) => return Err(e),
        }
    }
    Err(io::Error::new(
        io::ErrorKind::AlreadyExists,
        "failed to allocate unique temp file",
    ))
}

/// Atomically renames `tmp_path` onto `dst_path`, retrying transient Windows AV/lock contention.
pub fn rename_atomic(tmp_path: &Path, dst_path: &Path) -> io::Result<()> {
    const MAX_ATTEMPTS: usize = 5;
    for attempt in 0..MAX_ATTEMPTS {
        match fs::rename(tmp_path, dst_path) {
            Ok(()) => return Ok(()),
            Err(err)
                if attempt + 1 < MAX_ATTEMPTS
                    && matches!(
                        err.kind(),
                        io::ErrorKind::PermissionDenied | io::ErrorKind::AlreadyExists
                    ) =>
            {
                std::thread::sleep(std::time::Duration::from_millis((attempt as u64 + 1) * 2));
            }
            Err(err) => return Err(err),
        }
    }
    Ok(())
}

/// Writes `encoded` to `dir/file_name` via a unique sibling temp file and atomic rename.
pub fn atomic_write_file(dir: &Path, file_name: &str, encoded: &[u8]) -> bool {
    let target_path = dir.join(file_name);
    let write_ok = (|| -> io::Result<()> {
        let (mut f, mut guard) = create_unique_temp(&target_path)?;
        f.write_all(encoded)?;
        f.flush()?;
        drop(f);
        rename_atomic(guard.path(), &target_path)?;
        guard.disarm();
        Ok(())
    })();
    write_ok.is_ok()
}

/// Extracts file modification time in nanoseconds since `UNIX_EPOCH` (negative if pre-epoch).
pub fn mtime_ns_from_metadata(meta: &fs::Metadata) -> Option<i128> {
    let mtime = meta.modified().ok()?;
    match mtime.duration_since(UNIX_EPOCH) {
        Ok(d) => Some(d.as_nanos() as i128),
        Err(e) => Some(-(e.duration().as_nanos() as i128)),
    }
}

/// Returns `(mtime_ns, file_size)` for `path`, or `(None, None)` if unreadable.
pub fn read_cache_file_stamp(path: &Path) -> (Option<i128>, Option<u64>) {
    match fs::metadata(path) {
        Ok(m) => (mtime_ns_from_metadata(&m), Some(m.len())),
        Err(_) => (None, None),
    }
}
