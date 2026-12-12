use std::collections::HashMap;
use std::fs;
use std::path::Path;

use pulse_core::common::hash::{hash_opt_bool, hash_opt_f64, hash_opt_str, is_hex64};
use serde_json::Value;
use sha2::{Digest, Sha256};

use crate::ledger::types::{
    parse_known_account_value, KnownAccountInfo, MAX_LEDGER_JSON_BYTES, MAX_SAFE_INT,
};

pub(crate) fn load_accounts_meta(dir: &Path) -> Result<HashMap<String, KnownAccountInfo>, ()> {
    let path = dir.join("accounts-v1.json");
    let bytes = match fs::read(&path) {
        Ok(b) => b,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(HashMap::new()),
        Err(_) => return Err(()),
    };
    if bytes.len() > MAX_LEDGER_JSON_BYTES {
        return Ok(HashMap::new());
    }
    let Ok(val) = serde_json::from_slice::<Value>(&bytes) else {
        return Ok(HashMap::new());
    };
    let Some(obj) = val.as_object() else {
        return Ok(HashMap::new());
    };
    let raw = obj
        .get("accounts")
        .and_then(|v| v.as_object())
        .unwrap_or(obj);
    let mut out = HashMap::new();
    for (k, v) in raw {
        if is_hex64(k) {
            if let Some(info) = parse_known_account_value(v) {
                out.insert(k.clone(), info);
            }
        }
    }
    Ok(out)
}

pub(crate) fn load_ownership(dir: &Path) -> Result<HashMap<String, String>, ()> {
    let path = dir.join("ownership-v1.json");
    let bytes = match fs::read(&path) {
        Ok(b) => b,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(HashMap::new()),
        Err(_) => return Err(()),
    };
    if bytes.len() > MAX_LEDGER_JSON_BYTES {
        return Ok(HashMap::new());
    }
    let Ok(val) = serde_json::from_slice::<Value>(&bytes) else {
        return Ok(HashMap::new());
    };
    let Some(obj) = val.as_object() else {
        return Ok(HashMap::new());
    };
    let raw = obj.get("owners").and_then(|v| v.as_object()).unwrap_or(obj);
    let mut out = HashMap::new();
    for (k, v) in raw {
        if let Some(s) = v.as_str() {
            if is_hex64(s) {
                out.insert(k.to_ascii_lowercase(), s.to_string());
            }
        }
    }
    Ok(out)
}

pub(crate) fn list_scope_directories(dir: &Path) -> Result<Vec<String>, ()> {
    let entries = match fs::read_dir(dir) {
        Ok(rd) => rd,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(Vec::new()),
        Err(_) => return Err(()),
    };
    let mut scopes = Vec::new();
    for entry in entries {
        let Ok(entry) = entry else {
            return Err(());
        };
        let Ok(ft) = entry.file_type() else {
            continue;
        };
        if ft.is_dir() {
            if let Some(name) = entry.file_name().to_str() {
                if is_hex64(name) {
                    scopes.push(name.to_string());
                }
            }
        }
    }
    scopes.sort();
    Ok(scopes)
}

pub(crate) fn compute_known_accounts_hash(
    known_accounts: &[(String, KnownAccountInfo)],
) -> [u8; 32] {
    let mut h = Sha256::new();
    h.update((known_accounts.len() as u32).to_le_bytes());
    for (k, info) in known_accounts {
        let kb = k.as_bytes();
        h.update((kb.len() as u32).to_le_bytes());
        h.update(kb);
        hash_opt_str(&mut h, info.email.as_deref());
        hash_opt_str(&mut h, info.name.as_deref());
        hash_opt_bool(&mut h, info.primary);
        hash_opt_bool(&mut h, info.secondary);
        hash_opt_f64(&mut h, info.added_at.map(|f| if f == 0.0 { 0.0 } else { f }));
        hash_opt_f64(&mut h, info.created_at.map(|f| if f == 0.0 { 0.0 } else { f }));
    }
    h.finalize().into()
}

pub(crate) fn pick_primary_scope(
    scopes_list: &[String],
    meta: &HashMap<String, KnownAccountInfo>,
    known_map: &HashMap<String, &KnownAccountInfo>,
    known_index: &HashMap<&str, usize>,
) -> Option<String> {
    if scopes_list.is_empty() {
        return None;
    }
    let primary_rank = |s: &str| -> i32 {
        let m = meta.get(s);
        let k = known_map.get(s).copied();
        if m.and_then(|v| v.primary) == Some(true) || k.and_then(|v| v.primary) == Some(true) {
            return 0;
        }
        if m.and_then(|v| v.primary) == Some(false)
            || k.and_then(|v| v.primary) == Some(false)
            || m.and_then(|v| v.secondary) == Some(true)
            || k.and_then(|v| v.secondary) == Some(true)
        {
            return 2;
        }
        if k.is_some() && known_index.get(s).copied().unwrap_or(0) > 0 {
            return 2;
        }
        1
    };
    let mut sorted = scopes_list.to_vec();
    sorted.sort_by(|a, b| {
        let ra = primary_rank(a);
        let rb = primary_rank(b);
        if ra != rb {
            return ra.cmp(&rb);
        }
        let ta = meta
            .get(a)
            .and_then(|v| v.added_at.or(v.created_at))
            .unwrap_or(MAX_SAFE_INT as f64);
        let tb = meta
            .get(b)
            .and_then(|v| v.added_at.or(v.created_at))
            .unwrap_or(MAX_SAFE_INT as f64);
        if ta != tb {
            return ta.partial_cmp(&tb).unwrap_or(std::cmp::Ordering::Equal);
        }
        let ia = known_index.get(a.as_str()).copied();
        let ib = known_index.get(b.as_str()).copied();
        if let (Some(i_a), Some(i_b)) = (ia, ib) {
            if i_a != i_b {
                return i_a.cmp(&i_b);
            }
        }
        a.cmp(b)
    });
    sorted.into_iter().next()
}
