use std::collections::HashMap;
use std::fmt;

use pulse_core::common::hash::decode_hex64;
use serde::de::{self, DeserializeSeed, IgnoredAny, MapAccess, SeqAccess, Visitor};
use serde::{Deserialize, Deserializer};
use serde_json::Value;

use crate::ledger::types::{
    nn_i64, ManualEntryMeta, MAX_SAFE_INT, REC_FLAG_LEGACY, REC_FLAG_PARTIAL,
};

/// Selects streaming parser behavior for each ledger consumer without constructing a JSON DOM.
#[derive(Clone, Copy, PartialEq, Eq)]
pub(crate) enum LedgerParseMode {
    /// Strict schema/account/row validation, keeps all records + `partial`/`isLegacy`/`manual_meta`.
    Summary,
    /// Lenient file-level read for project cache: skips bad rows (`strict_valid = false`),
    /// intra-file deduplicates by `id` keeping higher token sum, tracks `min_at`.
    ProjectCache,
    /// Strict schema/account/row validation, preserves all records + `min_at` for cross-file dedup.
    SharedDedup,
}

#[derive(Debug)]
pub(crate) struct StreamedRecord {
    pub id: [u8; 32],
    pub model: String,
    pub at: i64,          // -1 sentinel when null
    pub uncached: i64,    // -1 sentinel when null
    pub cache_read: i64,  // -1 sentinel when null
    pub cache_write: i64, // -1 sentinel when null
    pub output: i64,      // -1 sentinel when null
    pub flags: u8,
}

impl StreamedRecord {
    #[inline]
    pub(crate) fn sum(&self) -> i64 {
        nn_i64(self.uncached)
            .saturating_add(nn_i64(self.cache_read))
            .saturating_add(nn_i64(self.cache_write))
            .saturating_add(nn_i64(self.output))
    }
}

#[derive(Default)]
pub(crate) struct DocMetadata {
    pub source: String,
    pub project_name: String,
    pub note: String,
    pub is_legacy: bool,
    pub timestamp: Option<f64>,
    pub model: Option<String>,
    pub tokens_json: String,
}

pub(crate) struct ParsedLedgerDoc {
    pub schema_ok: bool,
    pub account_ok: bool,
    pub has_records: bool,
    pub all_rows_valid: bool,
    pub doc_id: String,
    pub file_marked_legacy: bool,
    pub meta: DocMetadata,
    pub min_at: Option<i64>,
    pub records: Vec<StreamedRecord>,
}

impl ParsedLedgerDoc {
    pub(crate) fn extract_manual_meta(&self) -> Option<Box<ManualEntryMeta>> {
        if self.meta.source != "remote-manual" {
            return None;
        }
        Some(Box::new(ManualEntryMeta {
            doc_id: self.doc_id.clone(),
            timestamp: self.meta.timestamp.unwrap_or(0.0),
            model: self
                .meta
                .model
                .clone()
                .unwrap_or_else(|| "manual-model".to_string()),
            tokens_json: self.meta.tokens_json.clone(),
            project_name: self.meta.project_name.clone(),
            note: self.meta.note.clone(),
        }))
    }
}

struct OptStringSeed;
impl<'de> DeserializeSeed<'de> for OptStringSeed {
    type Value = Option<String>;
    fn deserialize<D: Deserializer<'de>>(self, de: D) -> Result<Self::Value, D::Error> {
        struct V;
        impl<'de> Visitor<'de> for V {
            type Value = Option<String>;
            fn expecting(&self, f: &mut fmt::Formatter) -> fmt::Result {
                f.write_str("optional string")
            }
            fn visit_str<E: de::Error>(self, v: &str) -> Result<Self::Value, E> {
                Ok(Some(v.to_string()))
            }
            fn visit_string<E: de::Error>(self, v: String) -> Result<Self::Value, E> {
                Ok(Some(v))
            }
            fn visit_unit<E: de::Error>(self) -> Result<Self::Value, E> { Ok(None) }
            fn visit_bool<E: de::Error>(self, _: bool) -> Result<Self::Value, E> { Ok(None) }
            fn visit_i64<E: de::Error>(self, _: i64) -> Result<Self::Value, E> { Ok(None) }
            fn visit_u64<E: de::Error>(self, _: u64) -> Result<Self::Value, E> { Ok(None) }
            fn visit_f64<E: de::Error>(self, _: f64) -> Result<Self::Value, E> { Ok(None) }
            fn visit_seq<A: SeqAccess<'de>>(self, mut seq: A) -> Result<Self::Value, A::Error> {
                while seq.next_element::<IgnoredAny>()?.is_some() {}
                Ok(None)
            }
            fn visit_map<A: MapAccess<'de>>(self, mut map: A) -> Result<Self::Value, A::Error> {
                while map.next_entry::<IgnoredAny, IgnoredAny>()?.is_some() {}
                Ok(None)
            }
        }
        de.deserialize_any(V)
    }
}

struct OptBoolTrueSeed;
impl<'de> DeserializeSeed<'de> for OptBoolTrueSeed {
    type Value = bool;
    fn deserialize<D: Deserializer<'de>>(self, de: D) -> Result<Self::Value, D::Error> {
        struct V;
        impl<'de> Visitor<'de> for V {
            type Value = bool;
            fn expecting(&self, f: &mut fmt::Formatter) -> fmt::Result { f.write_str("bool") }
            fn visit_bool<E: de::Error>(self, v: bool) -> Result<Self::Value, E> { Ok(v) }
            fn visit_unit<E: de::Error>(self) -> Result<Self::Value, E> { Ok(false) }
            fn visit_i64<E: de::Error>(self, _: i64) -> Result<Self::Value, E> { Ok(false) }
            fn visit_u64<E: de::Error>(self, _: u64) -> Result<Self::Value, E> { Ok(false) }
            fn visit_f64<E: de::Error>(self, _: f64) -> Result<Self::Value, E> { Ok(false) }
            fn visit_str<E: de::Error>(self, _: &str) -> Result<Self::Value, E> { Ok(false) }
            fn visit_seq<A: SeqAccess<'de>>(self, mut seq: A) -> Result<Self::Value, A::Error> {
                while seq.next_element::<IgnoredAny>()?.is_some() {}
                Ok(false)
            }
            fn visit_map<A: MapAccess<'de>>(self, mut map: A) -> Result<Self::Value, A::Error> {
                while map.next_entry::<IgnoredAny, IgnoredAny>()?.is_some() {}
                Ok(false)
            }
        }
        de.deserialize_any(V)
    }
}

struct JsTruthySeed;
impl<'de> DeserializeSeed<'de> for JsTruthySeed {
    type Value = bool;
    fn deserialize<D: Deserializer<'de>>(self, de: D) -> Result<Self::Value, D::Error> {
        struct V;
        impl<'de> Visitor<'de> for V {
            type Value = bool;
            fn expecting(&self, f: &mut fmt::Formatter) -> fmt::Result { f.write_str("js truthy") }
            fn visit_bool<E: de::Error>(self, v: bool) -> Result<Self::Value, E> { Ok(v) }
            fn visit_unit<E: de::Error>(self) -> Result<Self::Value, E> { Ok(false) }
            fn visit_i64<E: de::Error>(self, v: i64) -> Result<Self::Value, E> { Ok(v != 0) }
            fn visit_u64<E: de::Error>(self, v: u64) -> Result<Self::Value, E> { Ok(v != 0) }
            fn visit_f64<E: de::Error>(self, v: f64) -> Result<Self::Value, E> {
                Ok(v != 0.0 && !v.is_nan())
            }
            fn visit_str<E: de::Error>(self, v: &str) -> Result<Self::Value, E> {
                Ok(!v.is_empty())
            }
            fn visit_seq<A: SeqAccess<'de>>(self, mut seq: A) -> Result<Self::Value, A::Error> {
                while seq.next_element::<IgnoredAny>()?.is_some() {}
                Ok(true)
            }
            fn visit_map<A: MapAccess<'de>>(self, mut map: A) -> Result<Self::Value, A::Error> {
                while map.next_entry::<IgnoredAny, IgnoredAny>()?.is_some() {}
                Ok(true)
            }
        }
        de.deserialize_any(V)
    }
}

struct OptF64Seed;
impl<'de> DeserializeSeed<'de> for OptF64Seed {
    type Value = Option<f64>;
    fn deserialize<D: Deserializer<'de>>(self, de: D) -> Result<Self::Value, D::Error> {
        struct V;
        impl<'de> Visitor<'de> for V {
            type Value = Option<f64>;
            fn expecting(&self, f: &mut fmt::Formatter) -> fmt::Result { f.write_str("f64") }
            fn visit_i64<E: de::Error>(self, v: i64) -> Result<Self::Value, E> { Ok(Some(v as f64)) }
            fn visit_u64<E: de::Error>(self, v: u64) -> Result<Self::Value, E> { Ok(Some(v as f64)) }
            fn visit_f64<E: de::Error>(self, v: f64) -> Result<Self::Value, E> { Ok(Some(v)) }
            fn visit_unit<E: de::Error>(self) -> Result<Self::Value, E> { Ok(None) }
            fn visit_bool<E: de::Error>(self, _: bool) -> Result<Self::Value, E> { Ok(None) }
            fn visit_str<E: de::Error>(self, _: &str) -> Result<Self::Value, E> { Ok(None) }
            fn visit_seq<A: SeqAccess<'de>>(self, mut seq: A) -> Result<Self::Value, A::Error> {
                while seq.next_element::<IgnoredAny>()?.is_some() {}
                Ok(None)
            }
            fn visit_map<A: MapAccess<'de>>(self, mut map: A) -> Result<Self::Value, A::Error> {
                while map.next_entry::<IgnoredAny, IgnoredAny>()?.is_some() {}
                Ok(None)
            }
        }
        de.deserialize_any(V)
    }
}

struct Hex64DecodeSeed;
impl<'de> DeserializeSeed<'de> for Hex64DecodeSeed {
    type Value = Option<[u8; 32]>;
    fn deserialize<D: Deserializer<'de>>(self, de: D) -> Result<Self::Value, D::Error> {
        struct V;
        impl<'de> Visitor<'de> for V {
            type Value = Option<[u8; 32]>;
            fn expecting(&self, f: &mut fmt::Formatter) -> fmt::Result { f.write_str("64-hex") }
            fn visit_str<E: de::Error>(self, v: &str) -> Result<Self::Value, E> {
                Ok(decode_hex64(v))
            }
            fn visit_unit<E: de::Error>(self) -> Result<Self::Value, E> { Ok(None) }
            fn visit_bool<E: de::Error>(self, _: bool) -> Result<Self::Value, E> { Ok(None) }
            fn visit_i64<E: de::Error>(self, _: i64) -> Result<Self::Value, E> { Ok(None) }
            fn visit_u64<E: de::Error>(self, _: u64) -> Result<Self::Value, E> { Ok(None) }
            fn visit_f64<E: de::Error>(self, _: f64) -> Result<Self::Value, E> { Ok(None) }
            fn visit_seq<A: SeqAccess<'de>>(self, mut seq: A) -> Result<Self::Value, A::Error> {
                while seq.next_element::<IgnoredAny>()?.is_some() {}
                Ok(None)
            }
            fn visit_map<A: MapAccess<'de>>(self, mut map: A) -> Result<Self::Value, A::Error> {
                while map.next_entry::<IgnoredAny, IgnoredAny>()?.is_some() {}
                Ok(None)
            }
        }
        de.deserialize_any(V)
    }
}

struct SchemaOneSeed;
impl<'de> DeserializeSeed<'de> for SchemaOneSeed {
    type Value = bool;
    fn deserialize<D: Deserializer<'de>>(self, de: D) -> Result<Self::Value, D::Error> {
        struct V;
        impl<'de> Visitor<'de> for V {
            type Value = bool;
            fn expecting(&self, f: &mut fmt::Formatter) -> fmt::Result { f.write_str("schema") }
            fn visit_i64<E: de::Error>(self, v: i64) -> Result<Self::Value, E> { Ok(v == 1) }
            fn visit_u64<E: de::Error>(self, v: u64) -> Result<Self::Value, E> { Ok(v == 1) }
            fn visit_f64<E: de::Error>(self, v: f64) -> Result<Self::Value, E> { Ok(v == 1.0) }
            fn visit_unit<E: de::Error>(self) -> Result<Self::Value, E> { Ok(false) }
            fn visit_bool<E: de::Error>(self, _: bool) -> Result<Self::Value, E> { Ok(false) }
            fn visit_str<E: de::Error>(self, _: &str) -> Result<Self::Value, E> { Ok(false) }
            fn visit_seq<A: SeqAccess<'de>>(self, mut seq: A) -> Result<Self::Value, A::Error> {
                while seq.next_element::<IgnoredAny>()?.is_some() {}
                Ok(false)
            }
            fn visit_map<A: MapAccess<'de>>(self, mut map: A) -> Result<Self::Value, A::Error> {
                while map.next_entry::<IgnoredAny, IgnoredAny>()?.is_some() {}
                Ok(false)
            }
        }
        de.deserialize_any(V)
    }
}

struct ModelStringSeed;
impl<'de> DeserializeSeed<'de> for ModelStringSeed {
    type Value = Option<String>;
    fn deserialize<D: Deserializer<'de>>(self, de: D) -> Result<Self::Value, D::Error> {
        struct V;
        impl<'de> Visitor<'de> for V {
            type Value = Option<String>;
            fn expecting(&self, f: &mut fmt::Formatter) -> fmt::Result {
                f.write_str("model <= 120 UTF-16 units")
            }
            fn visit_str<E: de::Error>(self, v: &str) -> Result<Self::Value, E> {
                if v.encode_utf16().count() <= 120 {
                    Ok(Some(v.to_string()))
                } else {
                    Ok(None)
                }
            }
            fn visit_unit<E: de::Error>(self) -> Result<Self::Value, E> { Ok(None) }
            fn visit_bool<E: de::Error>(self, _: bool) -> Result<Self::Value, E> { Ok(None) }
            fn visit_i64<E: de::Error>(self, _: i64) -> Result<Self::Value, E> { Ok(None) }
            fn visit_u64<E: de::Error>(self, _: u64) -> Result<Self::Value, E> { Ok(None) }
            fn visit_f64<E: de::Error>(self, _: f64) -> Result<Self::Value, E> { Ok(None) }
            fn visit_seq<A: SeqAccess<'de>>(self, mut seq: A) -> Result<Self::Value, A::Error> {
                while seq.next_element::<IgnoredAny>()?.is_some() {}
                Ok(None)
            }
            fn visit_map<A: MapAccess<'de>>(self, mut map: A) -> Result<Self::Value, A::Error> {
                while map.next_entry::<IgnoredAny, IgnoredAny>()?.is_some() {}
                Ok(None)
            }
        }
        de.deserialize_any(V)
    }
}

struct NullableSafeIntSeed;
impl<'de> DeserializeSeed<'de> for NullableSafeIntSeed {
    type Value = Result<Option<i64>, ()>;
    fn deserialize<D: Deserializer<'de>>(self, de: D) -> Result<Self::Value, D::Error> {
        struct V;
        impl<'de> Visitor<'de> for V {
            type Value = Result<Option<i64>, ()>;
            fn expecting(&self, f: &mut fmt::Formatter) -> fmt::Result {
                f.write_str("null or safe non-negative integer")
            }
            fn visit_unit<E: de::Error>(self) -> Result<Self::Value, E> { Ok(Ok(None)) }
            fn visit_i64<E: de::Error>(self, v: i64) -> Result<Self::Value, E> {
                if (0..=MAX_SAFE_INT).contains(&v) {
                    Ok(Ok(Some(v)))
                } else {
                    Ok(Err(()))
                }
            }
            fn visit_u64<E: de::Error>(self, v: u64) -> Result<Self::Value, E> {
                if v <= MAX_SAFE_INT as u64 {
                    Ok(Ok(Some(v as i64)))
                } else {
                    Ok(Err(()))
                }
            }
            fn visit_f64<E: de::Error>(self, v: f64) -> Result<Self::Value, E> {
                if v.is_finite() && v >= 0.0 && v <= MAX_SAFE_INT as f64 && v.fract() == 0.0 {
                    Ok(Ok(Some(v as i64)))
                } else {
                    Ok(Err(()))
                }
            }
            fn visit_bool<E: de::Error>(self, _: bool) -> Result<Self::Value, E> { Ok(Err(())) }
            fn visit_str<E: de::Error>(self, _: &str) -> Result<Self::Value, E> { Ok(Err(())) }
            fn visit_seq<A: SeqAccess<'de>>(self, mut seq: A) -> Result<Self::Value, A::Error> {
                while seq.next_element::<IgnoredAny>()?.is_some() {}
                Ok(Err(()))
            }
            fn visit_map<A: MapAccess<'de>>(self, mut map: A) -> Result<Self::Value, A::Error> {
                while map.next_entry::<IgnoredAny, IgnoredAny>()?.is_some() {}
                Ok(Err(()))
            }
        }
        de.deserialize_any(V)
    }
}

enum MetaKey {
    Source,
    ProjectName,
    Note,
    IsLegacy,
    Timestamp,
    Model,
    Tokens,
    Other,
}

impl<'de> Deserialize<'de> for MetaKey {
    fn deserialize<D: Deserializer<'de>>(de: D) -> Result<Self, D::Error> {
        struct V;
        impl<'de> Visitor<'de> for V {
            type Value = MetaKey;
            fn expecting(&self, f: &mut fmt::Formatter) -> fmt::Result { f.write_str("metadata key") }
            fn visit_str<E: de::Error>(self, v: &str) -> Result<Self::Value, E> {
                Ok(match v {
                    "source" => MetaKey::Source,
                    "projectName" => MetaKey::ProjectName,
                    "note" => MetaKey::Note,
                    "isLegacy" => MetaKey::IsLegacy,
                    "timestamp" => MetaKey::Timestamp,
                    "model" => MetaKey::Model,
                    "tokens" => MetaKey::Tokens,
                    _ => MetaKey::Other,
                })
            }
            fn visit_bytes<E: de::Error>(self, v: &[u8]) -> Result<Self::Value, E> {
                Ok(match v {
                    b"source" => MetaKey::Source,
                    b"projectName" => MetaKey::ProjectName,
                    b"note" => MetaKey::Note,
                    b"isLegacy" => MetaKey::IsLegacy,
                    b"timestamp" => MetaKey::Timestamp,
                    b"model" => MetaKey::Model,
                    b"tokens" => MetaKey::Tokens,
                    _ => MetaKey::Other,
                })
            }
        }
        de.deserialize_identifier(V)
    }
}

struct MetadataSeed {
    extract_manual_fields: bool,
}

impl<'de> DeserializeSeed<'de> for MetadataSeed {
    type Value = DocMetadata;
    fn deserialize<D: Deserializer<'de>>(self, de: D) -> Result<Self::Value, D::Error> {
        struct V {
            extract_manual_fields: bool,
        }
        impl<'de> Visitor<'de> for V {
            type Value = DocMetadata;
            fn expecting(&self, f: &mut fmt::Formatter) -> fmt::Result { f.write_str("metadata") }
            fn visit_map<A: MapAccess<'de>>(self, mut map: A) -> Result<Self::Value, A::Error> {
                let mut meta = DocMetadata::default();
                while let Some(key) = map.next_key::<MetaKey>()? {
                    match key {
                        MetaKey::Source => {
                            meta.source = map.next_value_seed(OptStringSeed)?.unwrap_or_default();
                        }
                        MetaKey::ProjectName => {
                            meta.project_name =
                                map.next_value_seed(OptStringSeed)?.unwrap_or_default();
                        }
                        MetaKey::Note => {
                            meta.note = map.next_value_seed(OptStringSeed)?.unwrap_or_default();
                        }
                        MetaKey::IsLegacy => {
                            meta.is_legacy = map.next_value_seed(OptBoolTrueSeed)?;
                        }
                        MetaKey::Timestamp if self.extract_manual_fields => {
                            meta.timestamp = map.next_value_seed(OptF64Seed)?;
                        }
                        MetaKey::Model if self.extract_manual_fields => {
                            meta.model = map.next_value_seed(OptStringSeed)?;
                        }
                        MetaKey::Tokens if self.extract_manual_fields => {
                            let val = map.next_value::<Value>()?;
                            if !val.is_null() {
                                if let Ok(s) = serde_json::to_string(&val) {
                                    meta.tokens_json = s;
                                }
                            }
                        }
                        _ => {
                            let _ = map.next_value::<IgnoredAny>()?;
                        }
                    }
                }
                Ok(meta)
            }
            fn visit_unit<E: de::Error>(self) -> Result<Self::Value, E> { Ok(DocMetadata::default()) }
            fn visit_bool<E: de::Error>(self, _: bool) -> Result<Self::Value, E> { Ok(DocMetadata::default()) }
            fn visit_i64<E: de::Error>(self, _: i64) -> Result<Self::Value, E> { Ok(DocMetadata::default()) }
            fn visit_u64<E: de::Error>(self, _: u64) -> Result<Self::Value, E> { Ok(DocMetadata::default()) }
            fn visit_f64<E: de::Error>(self, _: f64) -> Result<Self::Value, E> { Ok(DocMetadata::default()) }
            fn visit_str<E: de::Error>(self, _: &str) -> Result<Self::Value, E> { Ok(DocMetadata::default()) }
            fn visit_seq<A: SeqAccess<'de>>(self, mut seq: A) -> Result<Self::Value, A::Error> {
                while seq.next_element::<IgnoredAny>()?.is_some() {}
                Ok(DocMetadata::default())
            }
        }
        de.deserialize_any(V {
            extract_manual_fields: self.extract_manual_fields,
        })
    }
}

enum RecordKey {
    Id,
    Model,
    At,
    Uncached,
    CacheRead,
    CacheWrite,
    Output,
    Partial,
    IsLegacy,
    Other,
}

impl<'de> Deserialize<'de> for RecordKey {
    fn deserialize<D: Deserializer<'de>>(de: D) -> Result<Self, D::Error> {
        struct V;
        impl<'de> Visitor<'de> for V {
            type Value = RecordKey;
            fn expecting(&self, f: &mut fmt::Formatter) -> fmt::Result { f.write_str("record key") }
            fn visit_str<E: de::Error>(self, v: &str) -> Result<Self::Value, E> {
                Ok(match v {
                    "id" => RecordKey::Id,
                    "model" => RecordKey::Model,
                    "at" => RecordKey::At,
                    "uncached" => RecordKey::Uncached,
                    "cacheRead" => RecordKey::CacheRead,
                    "cacheWrite" => RecordKey::CacheWrite,
                    "output" => RecordKey::Output,
                    "partial" => RecordKey::Partial,
                    "isLegacy" => RecordKey::IsLegacy,
                    _ => RecordKey::Other,
                })
            }
            fn visit_bytes<E: de::Error>(self, v: &[u8]) -> Result<Self::Value, E> {
                Ok(match v {
                    b"id" => RecordKey::Id,
                    b"model" => RecordKey::Model,
                    b"at" => RecordKey::At,
                    b"uncached" => RecordKey::Uncached,
                    b"cacheRead" => RecordKey::CacheRead,
                    b"cacheWrite" => RecordKey::CacheWrite,
                    b"output" => RecordKey::Output,
                    b"partial" => RecordKey::Partial,
                    b"isLegacy" => RecordKey::IsLegacy,
                    _ => RecordKey::Other,
                })
            }
        }
        de.deserialize_identifier(V)
    }
}

struct RecordItemSeed<'a> {
    mode: LedgerParseMode,
    records: &'a mut Vec<StreamedRecord>,
    seen_idx: &'a mut Option<HashMap<[u8; 32], usize>>,
    min_at: &'a mut Option<i64>,
    all_rows_valid: &'a mut bool,
}

impl<'de, 'a> DeserializeSeed<'de> for RecordItemSeed<'a> {
    type Value = ();
    fn deserialize<D: Deserializer<'de>>(self, de: D) -> Result<Self::Value, D::Error> {
        struct V<'a> {
            mode: LedgerParseMode,
            records: &'a mut Vec<StreamedRecord>,
            seen_idx: &'a mut Option<HashMap<[u8; 32], usize>>,
            min_at: &'a mut Option<i64>,
            all_rows_valid: &'a mut bool,
        }
        impl<'de, 'a> Visitor<'de> for V<'a> {
            type Value = ();
            fn expecting(&self, f: &mut fmt::Formatter) -> fmt::Result {
                f.write_str("ledger record item")
            }
            fn visit_map<A: MapAccess<'de>>(self, mut map: A) -> Result<Self::Value, A::Error> {
                let mut id_bytes: Option<[u8; 32]> = None;
                let mut model_val: Option<String> = None;
                let mut at_val: Option<Result<Option<i64>, ()>> = None;
                let mut uncached_val: Option<Result<Option<i64>, ()>> = None;
                let mut cache_read_val: Option<Result<Option<i64>, ()>> = None;
                let mut cache_write_val: Option<Result<Option<i64>, ()>> = None;
                let mut output_val: Option<Result<Option<i64>, ()>> = None;
                let mut partial = false;
                let mut is_legacy = false;

                let read_flags = self.mode == LedgerParseMode::Summary;
                while let Some(key) = map.next_key::<RecordKey>()? {
                    match key {
                        RecordKey::Id => id_bytes = map.next_value_seed(Hex64DecodeSeed)?,
                        RecordKey::Model => model_val = map.next_value_seed(ModelStringSeed)?,
                        RecordKey::At => at_val = Some(map.next_value_seed(NullableSafeIntSeed)?),
                        RecordKey::Uncached => {
                            uncached_val = Some(map.next_value_seed(NullableSafeIntSeed)?);
                        }
                        RecordKey::CacheRead => {
                            cache_read_val = Some(map.next_value_seed(NullableSafeIntSeed)?);
                        }
                        RecordKey::CacheWrite => {
                            cache_write_val = Some(map.next_value_seed(NullableSafeIntSeed)?);
                        }
                        RecordKey::Output => {
                            output_val = Some(map.next_value_seed(NullableSafeIntSeed)?);
                        }
                        RecordKey::Partial if read_flags => {
                            partial = map.next_value_seed(JsTruthySeed)?;
                        }
                        RecordKey::IsLegacy if read_flags => {
                            is_legacy = map.next_value_seed(OptBoolTrueSeed)?;
                        }
                        _ => {
                            let _ = map.next_value::<IgnoredAny>()?;
                        }
                    }
                }

                let (
                    Some(id),
                    Some(model),
                    Some(Ok(at)),
                    Some(Ok(uncached)),
                    Some(Ok(cache_read)),
                    Some(Ok(cache_write)),
                    Some(Ok(output)),
                ) = (
                    id_bytes,
                    model_val,
                    at_val,
                    uncached_val,
                    cache_read_val,
                    cache_write_val,
                    output_val,
                )
                else {
                    *self.all_rows_valid = false;
                    return Ok(());
                };

                if let Some(at_ms) = at {
                    *self.min_at = Some(match *self.min_at {
                        Some(cur) => cur.min(at_ms),
                        None => at_ms,
                    });
                }

                let flags = (if partial { REC_FLAG_PARTIAL } else { 0 })
                    | (if is_legacy { REC_FLAG_LEGACY } else { 0 });
                let rec = StreamedRecord {
                    id,
                    model,
                    at: at.unwrap_or(-1),
                    uncached: uncached.unwrap_or(-1),
                    cache_read: cache_read.unwrap_or(-1),
                    cache_write: cache_write.unwrap_or(-1),
                    output: output.unwrap_or(-1),
                    flags,
                };

                if let Some(seen) = self.seen_idx.as_mut() {
                    if let Some(&idx) = seen.get(&id) {
                        if rec.sum() > self.records[idx].sum() {
                            self.records[idx] = rec;
                        }
                    } else {
                        let idx = self.records.len();
                        seen.insert(id, idx);
                        self.records.push(rec);
                    }
                } else {
                    self.records.push(rec);
                }
                Ok(())
            }
            fn visit_unit<E: de::Error>(self) -> Result<Self::Value, E> { *self.all_rows_valid = false; Ok(()) }
            fn visit_bool<E: de::Error>(self, _: bool) -> Result<Self::Value, E> { *self.all_rows_valid = false; Ok(()) }
            fn visit_i64<E: de::Error>(self, _: i64) -> Result<Self::Value, E> { *self.all_rows_valid = false; Ok(()) }
            fn visit_u64<E: de::Error>(self, _: u64) -> Result<Self::Value, E> { *self.all_rows_valid = false; Ok(()) }
            fn visit_f64<E: de::Error>(self, _: f64) -> Result<Self::Value, E> { *self.all_rows_valid = false; Ok(()) }
            fn visit_str<E: de::Error>(self, _: &str) -> Result<Self::Value, E> { *self.all_rows_valid = false; Ok(()) }
            fn visit_seq<A: SeqAccess<'de>>(self, mut seq: A) -> Result<Self::Value, A::Error> {
                *self.all_rows_valid = false;
                while seq.next_element::<IgnoredAny>()?.is_some() {}
                Ok(())
            }
        }
        de.deserialize_any(V {
            mode: self.mode,
            records: self.records,
            seen_idx: self.seen_idx,
            min_at: self.min_at,
            all_rows_valid: self.all_rows_valid,
        })
    }
}

struct RecordsSeed<'a> {
    mode: LedgerParseMode,
    records: &'a mut Vec<StreamedRecord>,
    min_at: &'a mut Option<i64>,
    all_rows_valid: &'a mut bool,
    has_records: &'a mut bool,
}

impl<'de, 'a> DeserializeSeed<'de> for RecordsSeed<'a> {
    type Value = ();
    fn deserialize<D: Deserializer<'de>>(self, de: D) -> Result<Self::Value, D::Error> {
        struct V<'a> {
            mode: LedgerParseMode,
            records: &'a mut Vec<StreamedRecord>,
            min_at: &'a mut Option<i64>,
            all_rows_valid: &'a mut bool,
            has_records: &'a mut bool,
        }
        impl<'de, 'a> Visitor<'de> for V<'a> {
            type Value = ();
            fn expecting(&self, f: &mut fmt::Formatter) -> fmt::Result { f.write_str("records array") }
            fn visit_seq<A: SeqAccess<'de>>(self, mut seq: A) -> Result<Self::Value, A::Error> {
                *self.has_records = true;
                self.records.clear();
                *self.min_at = None;
                *self.all_rows_valid = true;
                let mut seen_idx = (self.mode == LedgerParseMode::ProjectCache).then(HashMap::new);
                let strict_abort = self.mode != LedgerParseMode::ProjectCache;
                while seq
                    .next_element_seed(RecordItemSeed {
                        mode: self.mode,
                        records: self.records,
                        seen_idx: &mut seen_idx,
                        min_at: self.min_at,
                        all_rows_valid: self.all_rows_valid,
                    })?
                    .is_some()
                {
                    if strict_abort && !*self.all_rows_valid {
                        while seq.next_element::<IgnoredAny>()?.is_some() {}
                        break;
                    }
                }
                Ok(())
            }
            fn visit_unit<E: de::Error>(self) -> Result<Self::Value, E> { Ok(()) }
            fn visit_bool<E: de::Error>(self, _: bool) -> Result<Self::Value, E> { Ok(()) }
            fn visit_i64<E: de::Error>(self, _: i64) -> Result<Self::Value, E> { Ok(()) }
            fn visit_u64<E: de::Error>(self, _: u64) -> Result<Self::Value, E> { Ok(()) }
            fn visit_f64<E: de::Error>(self, _: f64) -> Result<Self::Value, E> { Ok(()) }
            fn visit_str<E: de::Error>(self, _: &str) -> Result<Self::Value, E> { Ok(()) }
            fn visit_map<A: MapAccess<'de>>(self, mut map: A) -> Result<Self::Value, A::Error> {
                while map.next_entry::<IgnoredAny, IgnoredAny>()?.is_some() {}
                Ok(())
            }
        }
        de.deserialize_any(V {
            mode: self.mode,
            records: self.records,
            min_at: self.min_at,
            all_rows_valid: self.all_rows_valid,
            has_records: self.has_records,
        })
    }
}

enum DocKey {
    Schema,
    Account,
    Id,
    IsLegacy,
    Metadata,
    Records,
    Other,
}

impl<'de> Deserialize<'de> for DocKey {
    fn deserialize<D: Deserializer<'de>>(de: D) -> Result<Self, D::Error> {
        struct V;
        impl<'de> Visitor<'de> for V {
            type Value = DocKey;
            fn expecting(&self, f: &mut fmt::Formatter) -> fmt::Result { f.write_str("doc key") }
            fn visit_str<E: de::Error>(self, v: &str) -> Result<Self::Value, E> {
                Ok(match v {
                    "schema" => DocKey::Schema,
                    "account" => DocKey::Account,
                    "id" => DocKey::Id,
                    "isLegacy" => DocKey::IsLegacy,
                    "metadata" => DocKey::Metadata,
                    "records" => DocKey::Records,
                    _ => DocKey::Other,
                })
            }
            fn visit_bytes<E: de::Error>(self, v: &[u8]) -> Result<Self::Value, E> {
                Ok(match v {
                    b"schema" => DocKey::Schema,
                    b"account" => DocKey::Account,
                    b"id" => DocKey::Id,
                    b"isLegacy" => DocKey::IsLegacy,
                    b"metadata" => DocKey::Metadata,
                    b"records" => DocKey::Records,
                    _ => DocKey::Other,
                })
            }
        }
        de.deserialize_identifier(V)
    }
}

/// Streams a `schema: 1` ledger JSON document directly from `bytes` without building a JSON DOM.
pub(crate) fn parse_ledger_doc_bytes(
    scope: &str,
    bytes: &[u8],
    mode: LedgerParseMode,
) -> Option<ParsedLedgerDoc> {
    struct Seed<'a> {
        scope: &'a str,
        mode: LedgerParseMode,
    }
    impl<'de, 'a> DeserializeSeed<'de> for Seed<'a> {
        type Value = ParsedLedgerDoc;
        fn deserialize<D: Deserializer<'de>>(self, de: D) -> Result<Self::Value, D::Error> {
            struct V<'a> {
                scope: &'a str,
                mode: LedgerParseMode,
            }
            impl<'de, 'a> Visitor<'de> for V<'a> {
                type Value = ParsedLedgerDoc;
                fn expecting(&self, f: &mut fmt::Formatter) -> fmt::Result {
                    f.write_str("ledger document object")
                }
                fn visit_map<A: MapAccess<'de>>(self, mut map: A) -> Result<Self::Value, A::Error> {
                    let mut out = ParsedLedgerDoc {
                        schema_ok: false,
                        account_ok: false,
                        has_records: false,
                        all_rows_valid: true,
                        doc_id: String::new(),
                        file_marked_legacy: false,
                        meta: DocMetadata::default(),
                        min_at: None,
                        records: Vec::new(),
                    };
                    let mut root_legacy = false;
                    let extract_manual_fields = self.mode == LedgerParseMode::Summary;
                    while let Some(key) = map.next_key::<DocKey>()? {
                        match key {
                            DocKey::Schema => out.schema_ok = map.next_value_seed(SchemaOneSeed)?,
                            DocKey::Account => {
                                out.account_ok =
                                    map.next_value_seed(OptStringSeed)?.as_deref() == Some(self.scope);
                            }
                            DocKey::Id => {
                                out.doc_id = map.next_value_seed(OptStringSeed)?.unwrap_or_default();
                            }
                            DocKey::IsLegacy => {
                                root_legacy = map.next_value_seed(OptBoolTrueSeed)?;
                            }
                            DocKey::Metadata => {
                                out.meta = map.next_value_seed(MetadataSeed {
                                    extract_manual_fields,
                                })?;
                            }
                            DocKey::Records => {
                                map.next_value_seed(RecordsSeed {
                                    mode: self.mode,
                                    records: &mut out.records,
                                    min_at: &mut out.min_at,
                                    all_rows_valid: &mut out.all_rows_valid,
                                    has_records: &mut out.has_records,
                                })?;
                            }
                            DocKey::Other => {
                                let _ = map.next_value::<IgnoredAny>()?;
                            }
                        }
                    }
                    out.file_marked_legacy = out.meta.is_legacy || root_legacy;
                    Ok(out)
                }
            }
            de.deserialize_map(V {
                scope: self.scope,
                mode: self.mode,
            })
        }
    }

    let mut de = serde_json::Deserializer::from_slice(bytes);
    let doc = Seed { scope, mode }.deserialize(&mut de).ok()?;
    if de.end().is_err() {
        return None;
    }
    Some(doc)
}
