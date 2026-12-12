use pulse_core::common::time::parse_iso_to_epoch_ns;
use rusqlite::types::ValueRef;
use serde::Serialize;

use crate::sqlite::conn::open_readonly_db;

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct ConversationSummaryRow {
    conversation_id: String,
    title: String,
    preview: String,
    last_modified_time: i64,
    workspace_uris: String,
    project_id: String,
    parent_conversation_id: String,
    source: String,
    agent_name: String,
}

fn parse_sqlite_modified_ms(val: ValueRef<'_>) -> i64 {
    match val {
        ValueRef::Integer(n) => n.max(0),
        ValueRef::Real(f) => {
            if f.is_finite() && f > 0.0 {
                f as i64
            } else {
                0
            }
        }
        ValueRef::Text(bytes) => {
            let Ok(raw) = std::str::from_utf8(bytes) else {
                return 0;
            };
            let s = raw.trim();
            if s.is_empty() {
                return 0;
            }
            if let Ok(n) = s.parse::<i64>() {
                return n.max(0);
            }
            let b = s.as_bytes();
            let normalized = if b.len() >= 19 && (b[10] == b'T' || b[10] == b' ') {
                let mut tmp = String::with_capacity(s.len() + 1);
                tmp.push_str(&s[..10]);
                tmp.push('T');
                tmp.push_str(&s[11..]);
                if b.len() == 19 {
                    tmp.push('Z');
                }
                tmp
            } else {
                s.to_string()
            };
            parse_iso_to_epoch_ns(&normalized)
                .and_then(|ns| i64::try_from(ns / 1_000_000).ok())
                .filter(|&ms| ms > 0)
                .unwrap_or(0)
        }
        _ => 0,
    }
}

pub fn read_sqlite_conversation_summaries_json(db_path: &str) -> Option<String> {
    let conn = open_readonly_db(db_path)?;
    let mut stmt = conn
        .prepare(
            "SELECT conversation_id, COALESCE(title, ''), COALESCE(preview, ''), \
             COALESCE(last_modified_time, 0), COALESCE(workspace_uris, ''), \
             COALESCE(project_id, ''), COALESCE(parent_conversation_id, ''), \
             COALESCE(source, ''), COALESCE(agent_name, '') \
             FROM conversation_summaries",
        )
        .ok()?;
    let rows = stmt
        .query_map([], |row| {
            Ok(ConversationSummaryRow {
                conversation_id: row.get(0)?,
                title: row.get(1)?,
                preview: row.get(2)?,
                last_modified_time: row.get_ref(3).map(parse_sqlite_modified_ms).unwrap_or(0),
                workspace_uris: row.get(4)?,
                project_id: row.get(5)?,
                parent_conversation_id: row.get(6)?,
                source: row.get(7)?,
                agent_name: row.get(8)?,
            })
        })
        .ok()?;
    let mut out = Vec::new();
    for item in rows {
        if let Ok(val) = item {
            out.push(val);
        }
    }
    serde_json::to_string(&out).ok()
}
