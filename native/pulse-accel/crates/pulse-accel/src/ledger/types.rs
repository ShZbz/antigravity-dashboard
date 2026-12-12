use std::collections::{BTreeMap, HashMap};
#[cfg(test)]
use std::sync::Mutex;

use pulse_core::common::bin_codec::write_str;
use pulse_core::common::hash::{
    decode_hex64, format_hex32, hash_opt_i32, hash_opt_i64, is_hex64,
};
use pulse_core::common::time::{civil_from_days, MAX_SAFE_INT_I64};
use serde::de::{MapAccess, Visitor};
use serde::{Deserialize, Deserializer, Serialize};
use serde_json::Value;
use sha2::{Digest, Sha256};

pub(crate) const MAX_LEDGER_JSON_BYTES: usize = 8 * 1024 * 1024;
pub(crate) const MAX_RECORD_FILE_BYTES: u64 = 16 * 1024 * 1024;
pub(crate) const MAX_SAFE_INT: i64 = MAX_SAFE_INT_I64;
pub(crate) const PARALLEL_DIRTY_THRESHOLD: usize = 8;
pub(crate) const LEGACY_DISPLAY_NAME: &str = "早期历史未区分用量";

pub(crate) const REC_FLAG_PARTIAL: u8 = 0x01;
pub(crate) const REC_FLAG_LEGACY: u8 = 0x02;

#[cfg(test)]
pub(crate) static CACHE_TEST_LOCK: Mutex<()> = Mutex::new(());

#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct KnownAccountInfo {
    #[serde(default)]
    pub email: Option<String>,
    #[serde(default)]
    pub name: Option<String>,
    #[serde(default)]
    pub primary: Option<bool>,
    #[serde(default)]
    pub secondary: Option<bool>,
    #[serde(default)]
    pub added_at: Option<f64>,
    #[serde(default)]
    pub created_at: Option<f64>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TzTransition {
    pub at_ms: i64,
    pub offset_secs: i32,
}

#[derive(Clone, Copy)]
pub(crate) struct TzSpec<'a> {
    pub fixed_offset_secs: Option<i32>,
    pub tz_min_ms: Option<i64>,
    pub tz_max_ms: Option<i64>,
    pub tz_transitions: Option<&'a [TzTransition]>,
    pub zero_at_date: &'a str,
}

pub(crate) fn parse_known_account_value(val: &Value) -> Option<KnownAccountInfo> {
    let obj = val.as_object()?;
    Some(KnownAccountInfo {
        email: obj
            .get("email")
            .and_then(|v| v.as_str())
            .map(|s| s.to_string()),
        name: obj
            .get("name")
            .and_then(|v| v.as_str())
            .map(|s| s.to_string()),
        primary: obj.get("primary").and_then(|v| v.as_bool()),
        secondary: obj.get("secondary").and_then(|v| v.as_bool()),
        added_at: obj.get("addedAt").and_then(|v| v.as_f64()),
        created_at: obj.get("createdAt").and_then(|v| v.as_f64()),
    })
}

pub(crate) fn deserialize_known_accounts<'de, D>(
    deserializer: D,
) -> Result<Vec<(String, KnownAccountInfo)>, D::Error>
where
    D: Deserializer<'de>,
{
    struct KnownAccountsVisitor;

    impl<'de> Visitor<'de> for KnownAccountsVisitor {
        type Value = Vec<(String, KnownAccountInfo)>;

        fn expecting(&self, formatter: &mut std::fmt::Formatter) -> std::fmt::Result {
            formatter.write_str("a map of known accounts")
        }

        fn visit_map<A>(self, mut map: A) -> Result<Self::Value, A::Error>
        where
            A: MapAccess<'de>,
        {
            let mut out = Vec::new();
            while let Some((k, v)) = map.next_entry::<String, Value>()? {
                if let Some(info) = parse_known_account_value(&v) {
                    out.push((k, info));
                }
            }
            Ok(out)
        }

        fn visit_unit<E>(self) -> Result<Self::Value, E>
        where
            E: serde::de::Error,
        {
            Ok(Vec::new())
        }
    }

    deserializer.deserialize_any(KnownAccountsVisitor)
}

#[inline]
pub(crate) fn is_ledger_file_name(name: &str) -> bool {
    name.len() == 69 && name.ends_with(".json") && is_hex64(&name[..64])
}

#[inline]
pub(crate) fn opt_non_empty(s: Option<&str>) -> Option<&str> {
    s.filter(|v| !v.is_empty())
}

#[inline]
pub(crate) fn nn_i64(v: i64) -> i64 {
    if v >= 0 {
        v
    } else {
        0
    }
}

#[inline]
pub(crate) fn validate_cached_sentinel_i64(raw: i64) -> Option<i64> {
    if raw == -1 || (0..=MAX_SAFE_INT).contains(&raw) {
        Some(raw)
    } else {
        None
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub(crate) enum RecordId {
    Sha256([u8; 32]),
    Raw(Box<str>),
}

impl RecordId {
    #[inline]
    pub(crate) fn from_str_id(s: &str) -> Self {
        match decode_hex64(s) {
            Some(bytes) => Self::Sha256(bytes),
            None => Self::Raw(s.into()),
        }
    }

    pub(crate) fn write_bin_str(&self, out: &mut Vec<u8>) {
        match self {
            Self::Sha256(bytes) => {
                let hex = format_hex32(bytes);
                out.extend_from_slice(&(hex.len() as u32).to_le_bytes());
                out.extend_from_slice(&hex);
            }
            Self::Raw(s) => write_str(out, s),
        }
    }

    #[cfg(test)]
    pub(crate) fn to_string_id(&self) -> String {
        match self {
            Self::Sha256(bytes) => {
                let hex = format_hex32(bytes);
                std::str::from_utf8(&hex).unwrap_or_default().to_string()
            }
            Self::Raw(s) => s.to_string(),
        }
    }
}

pub(crate) struct StringPoolBuilder {
    pub(crate) pool: Vec<String>,
    index: HashMap<String, u16>,
}

impl StringPoolBuilder {
    pub(crate) fn new() -> Self {
        Self {
            pool: Vec::new(),
            index: HashMap::new(),
        }
    }

    pub(crate) fn from_pool(pool: Vec<String>) -> Self {
        let mut index = HashMap::with_capacity(pool.len());
        for (i, s) in pool.iter().enumerate() {
            if let Ok(idx) = u16::try_from(i) {
                index.insert(s.clone(), idx);
            }
        }
        Self { pool, index }
    }

    pub(crate) fn intern(&mut self, s: &str) -> Option<u16> {
        if let Some(&idx) = self.index.get(s) {
            return Some(idx);
        }
        let idx = u16::try_from(self.pool.len()).ok()?;
        let owned = s.to_string();
        self.pool.push(owned.clone());
        self.index.insert(owned, idx);
        Some(idx)
    }

    pub(crate) fn into_pool(mut self) -> Vec<String> {
        self.pool.shrink_to_fit();
        self.pool
    }
}

#[derive(Debug, Clone)]
pub(crate) struct PackedUsageRecord {
    pub id: RecordId,
    pub at: i64,
    pub uncached: i64,
    pub cache_read: i64,
    pub cache_write: i64,
    pub output: i64,
    pub model_idx: u16,
    pub flags: u8,
}

impl PackedUsageRecord {
    #[inline]
    pub(crate) fn sum(&self) -> i64 {
        nn_i64(self.uncached)
            .saturating_add(nn_i64(self.cache_read))
            .saturating_add(nn_i64(self.cache_write))
            .saturating_add(nn_i64(self.output))
    }

    #[inline]
    pub(crate) fn is_partial(&self) -> bool {
        (self.flags & REC_FLAG_PARTIAL) != 0
    }

    #[inline]
    pub(crate) fn is_legacy(&self) -> bool {
        (self.flags & REC_FLAG_LEGACY) != 0
    }
}

#[derive(Debug, Clone)]
pub(crate) struct ManualEntryMeta {
    pub doc_id: String,
    pub timestamp: f64,
    pub model: String,
    pub tokens_json: String,
    pub project_name: String,
    pub note: String,
}

#[derive(Debug, Clone)]
pub(crate) struct CachedFileEntry {
    pub mtime_ns: i128,
    pub file_size: u64,
    pub unreadable: bool,
    pub file_marked_legacy: bool,
    pub manual_meta: Option<Box<ManualEntryMeta>>,
    pub records: Vec<PackedUsageRecord>,
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ProjectModelCounts {
    pub uncached: i64,
    pub cache_read: i64,
    pub cache_write: i64,
    pub output: i64,
    pub requests: i64,
}

impl ProjectModelCounts {
    #[inline]
    pub(crate) fn add_record(
        &mut self,
        uncached: i64,
        cache_read: i64,
        cache_write: i64,
        output: i64,
    ) {
        self.uncached = self.uncached.saturating_add(uncached);
        self.cache_read = self.cache_read.saturating_add(cache_read);
        self.cache_write = self.cache_write.saturating_add(cache_write);
        self.output = self.output.saturating_add(output);
        self.requests += 1;
    }
}

#[derive(Debug, Clone)]
pub(crate) struct ProjectDayBucket {
    pub date: String,
    pub uncached: i64,
    pub cache_read: i64,
    pub cache_write: i64,
    pub output: i64,
    pub requests: i64,
    pub max_at: i64,
    pub models: BTreeMap<String, ProjectModelCounts>,
}

#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub(crate) struct ProjectUnknownBucket {
    pub uncached: i64,
    pub cache_read: i64,
    pub cache_write: i64,
    pub output: i64,
    pub requests: i64,
    pub models: BTreeMap<String, ProjectModelCounts>,
}

impl ProjectUnknownBucket {
    #[inline]
    pub(crate) fn is_zero(&self) -> bool {
        self.requests == 0
    }

    #[inline]
    pub(crate) fn add_record(
        &mut self,
        model: &str,
        uncached: i64,
        cache_read: i64,
        cache_write: i64,
        output: i64,
    ) {
        self.uncached = self.uncached.saturating_add(uncached);
        self.cache_read = self.cache_read.saturating_add(cache_read);
        self.cache_write = self.cache_write.saturating_add(cache_write);
        self.output = self.output.saturating_add(output);
        self.requests += 1;
        if let Some(m) = self.models.get_mut(model) {
            m.add_record(uncached, cache_read, cache_write, output);
        } else {
            let mut m = ProjectModelCounts::default();
            m.add_record(uncached, cache_read, cache_write, output);
            self.models.insert(model.to_string(), m);
        }
    }
}

pub(crate) fn resolve_offset_secs_parts(
    fixed_offset_secs: Option<i32>,
    tz_min_ms: Option<i64>,
    tz_max_ms: Option<i64>,
    tz_transitions: Option<&[TzTransition]>,
    at_ms: i64,
) -> Option<i32> {
    if let Some(min_ms) = tz_min_ms {
        if at_ms < min_ms {
            return None;
        }
    }
    if let Some(max_ms) = tz_max_ms {
        if at_ms >= max_ms {
            return None;
        }
    }
    if let Some(fixed) = fixed_offset_secs {
        return Some(fixed);
    }
    let transitions = tz_transitions?;
    if transitions.is_empty() {
        return None;
    }
    let idx = transitions.partition_point(|t| t.at_ms <= at_ms);
    if idx == 0 {
        return None;
    }
    Some(transitions[idx - 1].offset_secs)
}

pub(crate) fn date_ymd_hour_from_tz(
    fixed_offset_secs: Option<i32>,
    tz_min_ms: Option<i64>,
    tz_max_ms: Option<i64>,
    tz_transitions: Option<&[TzTransition]>,
    at_ms: i64,
) -> Option<(i64, u32, u32, usize)> {
    let offset_secs = resolve_offset_secs_parts(
        fixed_offset_secs,
        tz_min_ms,
        tz_max_ms,
        tz_transitions,
        at_ms,
    )?;
    let local_ms = at_ms.checked_add((offset_secs as i64) * 1000)?;
    let local_secs = local_ms.div_euclid(1000);
    let days = local_secs.div_euclid(86_400);
    let sec_of_day = local_secs.rem_euclid(86_400);
    let hour = (sec_of_day / 3_600) as usize;
    let (y, m, d) = civil_from_days(days);
    if !(0..=9999).contains(&y) {
        return None;
    }
    Some((y, m, d, hour))
}

pub(crate) fn compute_tz_signature_parts(
    time_zone: &str,
    fixed_offset_secs: Option<i32>,
    tz_min_ms: Option<i64>,
    tz_max_ms: Option<i64>,
    tz_transitions: Option<&[TzTransition]>,
    zero_at_date: &str,
) -> [u8; 32] {
    let mut hasher = Sha256::new();
    let tz_bytes = time_zone.as_bytes();
    hasher.update((tz_bytes.len() as u32).to_le_bytes());
    hasher.update(tz_bytes);
    hash_opt_i32(&mut hasher, fixed_offset_secs);
    hash_opt_i64(&mut hasher, tz_min_ms);
    hash_opt_i64(&mut hasher, tz_max_ms);
    match tz_transitions {
        Some(list) => {
            hasher.update([1u8]);
            hasher.update((list.len() as u32).to_le_bytes());
            for t in list {
                hasher.update(t.at_ms.to_le_bytes());
                hasher.update(t.offset_secs.to_le_bytes());
            }
        }
        None => hasher.update([0u8]),
    }
    let zero_bytes = zero_at_date.as_bytes();
    hasher.update((zero_bytes.len() as u32).to_le_bytes());
    hasher.update(zero_bytes);
    hasher.finalize().into()
}
