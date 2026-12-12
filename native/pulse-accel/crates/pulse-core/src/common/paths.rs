use std::fs;
use std::path::{Component, Path, PathBuf};
use std::sync::Mutex;

pub const SHARED_CACHE_SUBDIR: &str = "antigravity-pulse";

static TEMP_ROOTS_CACHE: Mutex<Option<(PathBuf, Vec<PathBuf>)>> = Mutex::new(None);

pub fn non_empty_env_path(key: &str) -> Option<PathBuf> {
    let val = std::env::var(key).ok()?;
    let trimmed = val.trim();
    if trimmed.is_empty() {
        None
    } else {
        Some(PathBuf::from(trimmed))
    }
}

/// Resolves the active process home directory (`USERPROFILE`/`HOME` on Windows, `HOME`/`USERPROFILE` on Unix).
pub fn resolve_home_dir() -> Option<PathBuf> {
    #[cfg(target_os = "windows")]
    {
        non_empty_env_path("USERPROFILE").or_else(|| non_empty_env_path("HOME"))
    }
    #[cfg(not(target_os = "windows"))]
    {
        non_empty_env_path("HOME").or_else(|| non_empty_env_path("USERPROFILE"))
    }
}

/// Strips `.antigravity-vertex/home` back to the real user home directory so dual-instance
/// Pro and Vertex processes resolve the same base home and shared desktop preferences.
pub fn strip_vertex_home(home: PathBuf) -> PathBuf {
    let is_home = home
        .file_name()
        .and_then(|s| s.to_str())
        .is_some_and(|s| s.eq_ignore_ascii_case("home"));
    let is_vertex_dir = home
        .parent()
        .and_then(|p| p.file_name())
        .and_then(|s| s.to_str())
        .is_some_and(|s| s.eq_ignore_ascii_case(".antigravity-vertex"));
    if is_home && is_vertex_dir {
        if let Some(root_home) = home.parent().and_then(|p| p.parent()) {
            if !root_home.as_os_str().is_empty() {
                return root_home.to_path_buf();
            }
        }
    }
    home
}

/// Resolves the shared base user home directory, stripping `.antigravity-vertex/home` when set.
pub fn shared_base_home() -> Option<PathBuf> {
    resolve_home_dir().map(strip_vertex_home)
}

/// Resolves the per-user local application data directory (e.g. `AntigravityPulse/preferences.json`).
pub fn resolve_local_data_dir() -> Option<PathBuf> {
    #[cfg(target_os = "windows")]
    {
        if let Some(local) = non_empty_env_path("LOCALAPPDATA") {
            return Some(local);
        }
        let home = shared_base_home()?;
        Some(home.join("AppData").join("Local"))
    }
    #[cfg(target_os = "macos")]
    {
        let home = shared_base_home()?;
        Some(home.join("Library").join("Application Support"))
    }
    #[cfg(all(unix, not(target_os = "macos")))]
    {
        if let Some(xdg) = non_empty_env_path("XDG_DATA_HOME") {
            return Some(xdg);
        }
        let home = shared_base_home()?;
        Some(home.join(".local").join("share"))
    }
}

/// Resolves the shared cross-instance SQLite cache directory (`antigravity-pulse`).
pub fn default_shared_cache_dir() -> Option<PathBuf> {
    #[cfg(target_os = "windows")]
    {
        if let Some(local) = non_empty_env_path("LOCALAPPDATA") {
            return Some(local.join(SHARED_CACHE_SUBDIR));
        }
        let home = shared_base_home()?;
        Some(home.join("AppData").join("Local").join(SHARED_CACHE_SUBDIR))
    }
    #[cfg(target_os = "macos")]
    {
        if let Some(xdg) = non_empty_env_path("XDG_CACHE_HOME") {
            return Some(xdg.join(SHARED_CACHE_SUBDIR));
        }
        let home = shared_base_home()?;
        Some(home.join("Library").join("Caches").join(SHARED_CACHE_SUBDIR))
    }
    #[cfg(all(unix, not(target_os = "macos")))]
    {
        if let Some(xdg) = non_empty_env_path("XDG_CACHE_HOME") {
            return Some(xdg.join(SHARED_CACHE_SUBDIR));
        }
        let home = shared_base_home()?;
        Some(home.join(".cache").join(SHARED_CACHE_SUBDIR))
    }
}

/// Case-insensitive, separator-agnostic check for `/.antigravity-vertex/` path segments without allocating.
pub fn is_vertex_path_str(p: &str) -> bool {
    const NEEDLE: &[u8] = b"/.antigravity-vertex/";
    let bytes = p.as_bytes();
    if bytes.len() < NEEDLE.len() {
        return false;
    }
    'outer: for start in 0..=bytes.len() - NEEDLE.len() {
        for (offset, &nb) in NEEDLE.iter().enumerate() {
            let b = bytes[start + offset];
            let norm = if b == b'\\' { b'/' } else { b.to_ascii_lowercase() };
            if norm != nb {
                continue 'outer;
            }
        }
        return true;
    }
    false
}

fn lexically_normalize_path(path: &Path) -> PathBuf {
    let mut out = PathBuf::new();
    for comp in path.components() {
        match comp {
            Component::CurDir => {}
            Component::ParentDir => {
                if !matches!(
                    out.components().next_back(),
                    None | Some(Component::Prefix(_)) | Some(Component::RootDir)
                ) {
                    out.pop();
                }
            }
            other => out.push(other.as_os_str()),
        }
    }
    out
}

fn normalize_path_for_prefix_check(path: &Path) -> PathBuf {
    let raw = path.to_string_lossy();
    let stripped = raw.strip_prefix(r"\\?\").unwrap_or(&raw);
    let lex = lexically_normalize_path(Path::new(stripped));
    let lex_str = lex.to_string_lossy();
    #[cfg(windows)]
    let normalized = lex_str.replace('/', "\\").to_ascii_lowercase();
    #[cfg(not(windows))]
    let normalized = lex_str.into_owned();
    PathBuf::from(normalized)
}

fn cached_temp_roots() -> Vec<PathBuf> {
    let temp = std::env::temp_dir();
    let mut guard = TEMP_ROOTS_CACHE.lock().unwrap_or_else(|e| e.into_inner());
    if let Some((ref cached_temp, ref roots)) = *guard {
        if cached_temp == &temp {
            return roots.clone();
        }
    }
    let mut roots = vec![normalize_path_for_prefix_check(&temp)];
    if let Ok(canon_temp) = fs::canonicalize(&temp) {
        let norm = normalize_path_for_prefix_check(&canon_temp);
        if !roots.contains(&norm) {
            roots.push(norm);
        }
    }
    *guard = Some((temp, roots.clone()));
    roots
}

/// Returns `true` if `path` resides inside `std::env::temp_dir()`.
/// Uses a cached temp-root prefix fast path before falling back to `fs::canonicalize`.
pub fn is_inside_temp_dir(path: &Path) -> bool {
    let temp_roots = cached_temp_roots();
    let abs_path = if path.is_relative() {
        std::env::current_dir()
            .map(|cwd| cwd.join(path))
            .unwrap_or_else(|_| path.to_path_buf())
    } else {
        path.to_path_buf()
    };

    let lex_cand = normalize_path_for_prefix_check(&abs_path);
    if temp_roots.iter().any(|root| lex_cand.starts_with(root)) {
        return true;
    }

    if let Ok(canon) = fs::canonicalize(&abs_path) {
        let cand = normalize_path_for_prefix_check(&canon);
        if temp_roots.iter().any(|root| cand.starts_with(root)) {
            return true;
        }
    } else if let Some(parent) = abs_path.parent() {
        if let Ok(canon_parent) = fs::canonicalize(parent) {
            let joined = match abs_path.file_name() {
                Some(name) => canon_parent.join(name),
                None => canon_parent,
            };
            let cand = normalize_path_for_prefix_check(&joined);
            if temp_roots.iter().any(|root| cand.starts_with(root)) {
                return true;
            }
        }
    }

    false
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn detects_vertex_paths_cross_platform() {
        assert!(is_vertex_path_str(
            r"C:\Users\Alice\.antigravity-vertex\home\.gemini\a.db"
        ));
        assert!(is_vertex_path_str(
            "/Users/alice/.Antigravity-Vertex/home/.gemini/a.db"
        ));
        assert!(!is_vertex_path_str(r"C:\Users\Alice\.gemini\a.db"));
        assert!(!is_vertex_path_str("short"));
    }

    #[test]
    fn strips_vertex_home_directory() {
        let vertex = PathBuf::from("Users")
            .join("Alice")
            .join(".antigravity-vertex")
            .join("home");
        assert_eq!(strip_vertex_home(vertex), PathBuf::from("Users").join("Alice"));

        let normal = PathBuf::from("Users").join("Alice");
        assert_eq!(strip_vertex_home(normal.clone()), normal);
    }
}
