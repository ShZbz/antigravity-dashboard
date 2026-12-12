use std::collections::HashMap;

use pulse_core::common::time::MAX_SAFE_INT_I64;
use rusqlite::Connection;
use serde::Serialize;

use crate::proto_wire::{
    read_len_delimited, read_string_lossy, read_tag, read_varint, read_varint_i32,
    read_varint_i64, skip_field, WIRE_LEN, WIRE_VARINT,
};
use crate::sqlite::conn::{open_readonly_db, row_blob_opt};
use crate::sqlite::proto_decode::decode_generator_metadata_opts;

#[inline]
fn is_zero_i64(v: &i64) -> bool {
    *v <= 0
}

#[derive(Debug, Clone, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DecodedContextSection {
    pub key: &'static str,
    pub tokens: i64,
    #[serde(skip_serializing_if = "is_zero_i64")]
    pub item_count: i64,
}

#[derive(Debug, Clone, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DecodedConversationBreakdown {
    pub user_tokens: i64,
    pub assistant_tokens: i64,
    pub tool_tokens: i64,
    pub system_tokens: i64,
    pub checkpoint_tokens: i64,
    pub error_tokens: i64,
    pub message_count: i64,
    pub checkpoint_count: i64,
}

#[derive(Debug, Clone, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DecodedContextBreakdown {
    pub instructions_and_tools_tokens: i64,
    pub conversation_tokens: i64,
    pub total_tokens: i64,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub overhead_sections: Vec<DecodedContextSection>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub conversation: Option<DecodedConversationBreakdown>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ContextBreakdownResponseOut {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub estimated_tokens_used: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub max_context_tokens: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub created_at: Option<String>,
    pub breakdown: DecodedContextBreakdown,
}

fn clamp_non_negative_tokens(v: Option<i64>) -> i64 {
    match v {
        Some(n) if n > 0 => n.min(MAX_SAFE_INT_I64),
        _ => 0,
    }
}

fn classify_context_section_key(category: Option<i32>, name: Option<&str>) -> &'static str {
    if let Some(cat) = category {
        match cat {
            1 => return "system_prompt",
            2 => return "tools",
            3 => return "rules",
            4 => return "mcp_tools",
            5 => return "skills",
            6 => return "subagents",
            7 => return "chat_messages",
            9 => return "plugins",
            _ => {}
        }
    }
    if let Some(raw) = name {
        let lower = raw.trim().to_ascii_lowercase();
        match lower.as_str() {
            "system prompt" | "system_prompt" => return "system_prompt",
            "tools" => return "tools",
            "rules" => return "rules",
            "mcp tools" | "mcp_tools" => return "mcp_tools",
            "skills" => return "skills",
            "subagents" => return "subagents",
            "plugins" => return "plugins",
            "chat messages" | "chat_messages" | "conversation" => return "chat_messages",
            _ => {}
        }
    }
    "other"
}

fn classify_chat_item_into_conv(
    label: Option<&str>,
    tokens: i64,
    conv: &mut DecodedConversationBreakdown,
) {
    conv.message_count = conv.message_count.saturating_add(1);
    let kind = label
        .map(|raw| {
            let trimmed = raw.trim();
            match trimmed.rsplit_once(':') {
                Some((_, suffix)) => suffix.trim(),
                None => trimmed,
            }
        })
        .unwrap_or("");
    if kind.eq_ignore_ascii_case("USER_INPUT") {
        conv.user_tokens = conv.user_tokens.saturating_add(tokens);
    } else if kind.eq_ignore_ascii_case("PLANNER_RESPONSE") {
        conv.assistant_tokens = conv.assistant_tokens.saturating_add(tokens);
    } else if kind.eq_ignore_ascii_case("CHECKPOINT") {
        conv.checkpoint_tokens = conv.checkpoint_tokens.saturating_add(tokens);
        conv.checkpoint_count = conv.checkpoint_count.saturating_add(1);
    } else if kind.eq_ignore_ascii_case("SYSTEM_MESSAGE")
        || kind.eq_ignore_ascii_case("EPHEMERAL_MESSAGE")
    {
        conv.system_tokens = conv.system_tokens.saturating_add(tokens);
    } else if kind.eq_ignore_ascii_case("ERROR_MESSAGE") {
        conv.error_tokens = conv.error_tokens.saturating_add(tokens);
    } else {
        conv.tool_tokens = conv.tool_tokens.saturating_add(tokens);
    }
}

fn decode_context_breakdown_item(buf: &[u8]) -> (Option<String>, i64) {
    let mut pos = 0;
    let mut label: Option<String> = None;
    let mut tokens: i64 = 0;
    while let Some((field_num, wire_type)) = read_tag(buf, &mut pos) {
        match (field_num, wire_type) {
            (1, WIRE_LEN) => {
                label = read_string_lossy(buf, &mut pos);
            }
            (3, WIRE_VARINT) => {
                tokens = clamp_non_negative_tokens(read_varint_i64(buf, &mut pos));
            }
            _ => {
                if !skip_field(buf, &mut pos, wire_type) {
                    break;
                }
            }
        }
    }
    (label, tokens)
}

pub(crate) fn decode_context_breakdown(buf: &[u8]) -> Option<DecodedContextBreakdown> {
    let mut pos = 0;
    let mut total_tokens: i64 = 0;
    let mut instructions_and_tools_tokens: i64 = 0;
    let mut conversation_tokens: i64 = 0;
    let mut overhead_map: HashMap<&'static str, (i64, i64)> = HashMap::new();
    let mut conv = DecodedConversationBreakdown::default();

    while let Some((field_num, wire_type)) = read_tag(buf, &mut pos) {
        match (field_num, wire_type) {
            (1, WIRE_LEN) => {
                if let Some(sec_buf) = read_len_delimited(buf, &mut pos) {
                    let mut spos = 0;
                    let mut name: Option<String> = None;
                    let mut category: Option<i32> = None;
                    let mut is_fixed: Option<bool> = None;
                    let mut sec_tokens: i64 = 0;
                    let mut raw_items: Vec<(Option<String>, i64)> = Vec::new();
                    while let Some((sf, swt)) = read_tag(sec_buf, &mut spos) {
                        match (sf, swt) {
                            (1, WIRE_LEN) => {
                                name = read_string_lossy(sec_buf, &mut spos);
                            }
                            (2, WIRE_VARINT) => {
                                category = read_varint_i32(sec_buf, &mut spos);
                            }
                            (3, WIRE_VARINT) => {
                                if let Some(v) = read_varint(sec_buf, &mut spos) {
                                    is_fixed = Some(v != 0);
                                }
                            }
                            (4, WIRE_VARINT) => {
                                sec_tokens =
                                    clamp_non_negative_tokens(read_varint_i64(sec_buf, &mut spos));
                            }
                            (5, WIRE_LEN) => {
                                if let Some(item_buf) = read_len_delimited(sec_buf, &mut spos) {
                                    raw_items.push(decode_context_breakdown_item(item_buf));
                                }
                            }
                            _ => {
                                if !skip_field(sec_buf, &mut spos, swt) {
                                    break;
                                }
                            }
                        }
                    }
                    let key = classify_context_section_key(category, name.as_deref());
                    let is_conversation = key == "chat_messages"
                        || (is_fixed == Some(false)
                            && !matches!(
                                category,
                                Some(1)
                                    | Some(2)
                                    | Some(3)
                                    | Some(4)
                                    | Some(5)
                                    | Some(6)
                                    | Some(9)
                            ));
                    if is_conversation {
                        conversation_tokens = conversation_tokens.saturating_add(sec_tokens);
                        for (item_label, item_tokens) in &raw_items {
                            classify_chat_item_into_conv(
                                item_label.as_deref(),
                                *item_tokens,
                                &mut conv,
                            );
                        }
                    } else if sec_tokens > 0 || !raw_items.is_empty() {
                        instructions_and_tools_tokens =
                            instructions_and_tools_tokens.saturating_add(sec_tokens);
                        let entry = overhead_map.entry(key).or_insert((0, 0));
                        entry.0 = entry.0.saturating_add(sec_tokens);
                        entry.1 = entry.1.saturating_add(raw_items.len() as i64);
                    }
                }
            }
            (2, WIRE_VARINT) => {
                total_tokens = clamp_non_negative_tokens(read_varint_i64(buf, &mut pos));
            }
            _ => {
                if !skip_field(buf, &mut pos, wire_type) {
                    break;
                }
            }
        }
    }

    if total_tokens <= 0 {
        total_tokens = instructions_and_tools_tokens.saturating_add(conversation_tokens);
    }
    if total_tokens <= 0 && instructions_and_tools_tokens <= 0 && conversation_tokens <= 0 {
        return None;
    }

    let mut overhead_sections: Vec<DecodedContextSection> = overhead_map
        .into_iter()
        .filter(|(_, (tokens, _))| *tokens > 0)
        .map(|(key, (tokens, item_count))| DecodedContextSection {
            key,
            tokens,
            item_count,
        })
        .collect();
    overhead_sections.sort_by(|a, b| b.tokens.cmp(&a.tokens).then_with(|| a.key.cmp(b.key)));

    let conversation = if conv.message_count > 0 {
        Some(conv)
    } else {
        None
    };

    Some(DecodedContextBreakdown {
        instructions_and_tools_tokens,
        conversation_tokens,
        total_tokens,
        overhead_sections,
        conversation,
    })
}

pub fn read_sqlite_context_breakdown_from_conn(
    conn: &Connection,
) -> Option<ContextBreakdownResponseOut> {
    let mut stmt = conn
        .prepare("SELECT idx, data FROM gen_metadata ORDER BY idx DESC LIMIT 8")
        .ok()?;
    let mut rows = stmt.query([]).ok()?;
    while let Ok(Some(row)) = rows.next() {
        let Ok(idx) = row.get::<_, i64>(0) else {
            continue;
        };
        let Ok(Some(data)) = row_blob_opt(row, 1) else {
            continue;
        };
        let decoded = decode_generator_metadata_opts(idx, data, true);
        let Some(csm) = decoded.chat_model.and_then(|c| c.chat_start_metadata) else {
            continue;
        };
        let Some(cw) = csm.context_window_metadata else {
            continue;
        };
        let Some(breakdown) = cw.breakdown else {
            continue;
        };
        return Some(ContextBreakdownResponseOut {
            estimated_tokens_used: cw.estimated_tokens_used,
            max_context_tokens: cw.max_context_tokens,
            created_at: csm.created_at,
            breakdown,
        });
    }
    None
}

pub fn read_sqlite_context_breakdown_json(db_path: &str) -> Option<String> {
    let conn = open_readonly_db(db_path)?;
    let out = read_sqlite_context_breakdown_from_conn(&conn)?;
    serde_json::to_string(&out).ok()
}
