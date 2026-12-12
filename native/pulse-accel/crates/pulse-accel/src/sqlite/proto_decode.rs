use std::collections::HashMap;

use rusqlite::Connection;

use crate::enums::{agent_mode_to_str, api_provider_to_str, model_enum_to_str, model_tier_to_str};
use crate::proto_wire::{
    parse_duration_string, parse_timestamp_iso, read_len_delimited, read_packed_u32,
    read_string_lossy, read_tag, read_varint, read_varint_i32, read_varint_i64, skip_field,
    MAX_PROTO_DEPTH, WIRE_LEN, WIRE_VARINT,
};
use crate::sqlite::conn::row_blob_opt;
use crate::sqlite::context_breakdown::{decode_context_breakdown, DecodedContextBreakdown};

#[derive(Debug, Clone, Default)]
pub struct DecodedModelUsage {
    pub model: Option<String>,
    pub input_tokens: Option<u64>,
    pub output_tokens: Option<u64>,
    pub cache_write_tokens: Option<u64>,
    pub cache_read_tokens: Option<u64>,
    pub api_provider: Option<String>,
    pub message_id: Option<String>,
    pub thinking_output_tokens: Option<u64>,
    pub response_output_tokens: Option<u64>,
    pub response_id: Option<String>,
}

#[derive(Debug, Clone, Default)]
pub struct DecodedSubagentSpec {
    pub conversation_id: Option<String>,
    pub type_name: Option<String>,
    pub role: Option<String>,
    pub inherit: Option<bool>,
    pub model: Option<String>,
    pub model_tier: Option<String>,
}

#[derive(Debug, Clone, Default)]
pub struct DecodedTrajectoryMeta {
    pub created_at: Option<String>,
    pub parent_conversation_id: Option<String>,
    pub root_conversation_id: Option<String>,
    pub subagent_spec: Option<DecodedSubagentSpec>,
    pub nesting_depth: Option<i32>,
}

#[derive(Debug, Clone, Default)]
pub struct DecodedContextWindow {
    pub estimated_tokens_used: Option<i64>,
    pub max_context_tokens: Option<i64>,
    pub breakdown: Option<DecodedContextBreakdown>,
    pub has_breakdown_field: bool,
}

#[derive(Debug, Clone, Default)]
pub struct DecodedChatStartMeta {
    pub created_at: Option<String>,
    pub context_window_metadata: Option<DecodedContextWindow>,
}

#[derive(Debug, Clone, Default)]
pub struct DecodedChatModel {
    pub model: Option<String>,
    pub usage: Option<DecodedModelUsage>,
    pub chat_start_metadata: Option<DecodedChatStartMeta>,
    pub time_to_first_token: Option<String>,
    pub streaming_duration: Option<String>,
    pub retry_usages: Vec<DecodedModelUsage>,
    pub response_model: Option<String>,
    pub custom_model_enum: Option<String>,
    pub model_display_name: Option<String>,
}

#[derive(Debug, Clone, Default)]
pub struct DecodedPlannerConfig {
    pub plan_model: Option<String>,
    pub model_name: Option<String>,
}

#[derive(Debug, Clone, Default)]
pub struct DecodedGeneratorMeta {
    pub idx: i64,
    pub chat_model: Option<DecodedChatModel>,
    pub step_indices: Vec<u32>,
    pub planner_config: Option<DecodedPlannerConfig>,
    pub execution_id: Option<String>,
}

#[derive(Debug, Clone, Default)]
pub struct DecodedModelInfo {
    pub max_tokens: Option<i32>,
    pub model_name: Option<String>,
    pub display_name: Option<String>,
}

#[derive(Debug, Clone, Default)]
pub struct DecodedStepMeta {
    pub created_at: Option<String>,
    pub tool_call_id: Option<String>,
    pub tool_call_name: Option<String>,
    pub has_tool_call: bool,
    pub viewable_at: Option<String>,
    pub finished_generating_at: Option<String>,
    pub completed_at: Option<String>,
    pub model_usage: Option<DecodedModelUsage>,
    pub generator_model: Option<String>,
    pub execution_id: Option<String>,
    pub requested_model: Option<String>,
    pub source_step_index: Option<u32>,
    pub tool_call_output_tokens: Option<i32>,
    pub model_info: Option<DecodedModelInfo>,
    pub started_at: Option<String>,
    pub model_api_content_id: Option<String>,
}

#[derive(Debug, Clone, Default)]
pub struct DecodedInvokeSubagent {
    pub conversation_id: Option<String>,
    pub subagents: Vec<DecodedSubagentSpec>,
    pub result_conversation_ids: Vec<String>,
}

#[derive(Debug, Clone, Default)]
pub struct DecodedStepPayload {
    pub user_input_plan_model: Option<String>,
    pub planner_response_nonempty: Option<bool>,
    pub planner_tool_call_names: Vec<String>,
    pub task_boundary_mode: Option<String>,
    pub system_message_event_type: Option<String>,
    pub invoke_subagent: Option<DecodedInvokeSubagent>,
    pub send_message_recipient: Option<String>,
    pub exit_plan_mode: bool,
    pub enter_plan_mode: bool,
}

fn read_model_field(buf: &[u8], pos: &mut usize, wire_type: u8) -> Option<String> {
    match wire_type {
        WIRE_VARINT => {
            let v = read_varint_i32(buf, pos)?;
            model_enum_to_str(v)
        }
        WIRE_LEN => {
            let s = read_string_lossy(buf, pos)?;
            if s.trim().is_empty() {
                None
            } else {
                Some(s)
            }
        }
        _ => {
            skip_field(buf, pos, wire_type);
            None
        }
    }
}

pub fn decode_model_usage(buf: &[u8]) -> DecodedModelUsage {
    let mut out = DecodedModelUsage::default();
    let mut pos = 0;
    while let Some((field_num, wire_type)) = read_tag(buf, &mut pos) {
        match (field_num, wire_type) {
            (1, wt) => {
                if let Some(m) = read_model_field(buf, &mut pos, wt) {
                    out.model = Some(m);
                }
            }
            (2, WIRE_VARINT) => out.input_tokens = read_varint(buf, &mut pos),
            (3, WIRE_VARINT) => out.output_tokens = read_varint(buf, &mut pos),
            (4, WIRE_VARINT) => out.cache_write_tokens = read_varint(buf, &mut pos),
            (5, WIRE_VARINT) => out.cache_read_tokens = read_varint(buf, &mut pos),
            (6, WIRE_VARINT) => {
                if let Some(v) = read_varint_i32(buf, &mut pos) {
                    if v != 0 {
                        out.api_provider = Some(api_provider_to_str(v));
                    }
                }
            }
            (6, WIRE_LEN) => {
                if let Some(s) = read_string_lossy(buf, &mut pos) {
                    if !s.is_empty() {
                        out.api_provider = Some(s);
                    }
                }
            }
            (7, WIRE_LEN) => {
                if let Some(s) = read_string_lossy(buf, &mut pos) {
                    if !s.is_empty() {
                        out.message_id = Some(s);
                    }
                }
            }
            (9, WIRE_VARINT) => out.thinking_output_tokens = read_varint(buf, &mut pos),
            (10, WIRE_VARINT) => out.response_output_tokens = read_varint(buf, &mut pos),
            (11, WIRE_LEN) => {
                if let Some(s) = read_string_lossy(buf, &mut pos) {
                    if !s.is_empty() {
                        out.response_id = Some(s);
                    }
                }
            }
            _ => {
                if !skip_field(buf, &mut pos, wire_type) {
                    break;
                }
            }
        }
    }
    out
}

pub fn decode_subagent_spec(buf: &[u8]) -> DecodedSubagentSpec {
    let mut out = DecodedSubagentSpec::default();
    let mut pos = 0;
    while let Some((field_num, wire_type)) = read_tag(buf, &mut pos) {
        match (field_num, wire_type) {
            (1, WIRE_LEN) => {
                if let Some(s) = read_string_lossy(buf, &mut pos) {
                    if !s.is_empty() {
                        out.type_name = Some(s);
                    }
                }
            }
            (2, WIRE_LEN) => {
                if let Some(s) = read_string_lossy(buf, &mut pos) {
                    if !s.is_empty() {
                        out.role = Some(s);
                    }
                }
            }
            (4, WIRE_VARINT) => {
                if let Some(v) = read_varint(buf, &mut pos) {
                    out.inherit = Some(v != 0);
                }
            }
            (7, wt) => {
                if let Some(m) = read_model_field(buf, &mut pos, wt) {
                    out.model = Some(m);
                }
            }
            (8, WIRE_VARINT) => {
                if let Some(v) = read_varint_i32(buf, &mut pos) {
                    if let Some(t) = model_tier_to_str(v) {
                        out.model_tier = Some(t.to_string());
                    }
                }
            }
            (8, WIRE_LEN) => {
                if let Some(s) = read_string_lossy(buf, &mut pos) {
                    if !s.is_empty() {
                        out.model_tier = Some(s);
                    }
                }
            }
            _ => {
                if !skip_field(buf, &mut pos, wire_type) {
                    break;
                }
            }
        }
    }
    out
}

pub fn decode_trajectory_metadata(buf: &[u8]) -> DecodedTrajectoryMeta {
    let mut out = DecodedTrajectoryMeta::default();
    let mut pos = 0;
    while let Some((field_num, wire_type)) = read_tag(buf, &mut pos) {
        match (field_num, wire_type) {
            (2, WIRE_LEN) => {
                if let Some(sub) = read_len_delimited(buf, &mut pos) {
                    out.created_at = parse_timestamp_iso(sub);
                }
            }
            (5, WIRE_LEN) => {
                if let Some(s) = read_string_lossy(buf, &mut pos) {
                    if !s.is_empty() {
                        out.parent_conversation_id = Some(s);
                    }
                }
            }
            (6, WIRE_LEN) => {
                if let Some(s) = read_string_lossy(buf, &mut pos) {
                    if !s.is_empty() {
                        out.root_conversation_id = Some(s);
                    }
                }
            }
            (8, WIRE_LEN) => {
                if let Some(sub) = read_len_delimited(buf, &mut pos) {
                    let spec = decode_subagent_spec(sub);
                    if spec.type_name.is_some()
                        || spec.role.is_some()
                        || spec.inherit.is_some()
                        || spec.model.is_some()
                        || spec.model_tier.is_some()
                    {
                        out.subagent_spec = Some(spec);
                    }
                }
            }
            (17, WIRE_VARINT) => {
                out.nesting_depth = read_varint_i32(buf, &mut pos);
            }
            _ => {
                if !skip_field(buf, &mut pos, wire_type) {
                    break;
                }
            }
        }
    }
    out
}

fn decode_context_window_opts(buf: &[u8], decode_breakdown: bool) -> DecodedContextWindow {
    let mut out = DecodedContextWindow::default();
    let mut pos = 0;
    while let Some((field_num, wire_type)) = read_tag(buf, &mut pos) {
        match (field_num, wire_type) {
            (1, WIRE_VARINT) => out.estimated_tokens_used = read_varint_i64(buf, &mut pos),
            (3, WIRE_LEN) => {
                if let Some(sub) = read_len_delimited(buf, &mut pos) {
                    if !sub.is_empty() {
                        out.has_breakdown_field = true;
                        if decode_breakdown {
                            out.breakdown = decode_context_breakdown(sub);
                        }
                    }
                }
            }
            (4, WIRE_VARINT) => out.max_context_tokens = read_varint_i64(buf, &mut pos),
            _ => {
                if !skip_field(buf, &mut pos, wire_type) {
                    break;
                }
            }
        }
    }
    out
}

fn decode_chat_start_metadata_opts(buf: &[u8], decode_breakdown: bool) -> DecodedChatStartMeta {
    let mut out = DecodedChatStartMeta::default();
    let mut pos = 0;
    while let Some((field_num, wire_type)) = read_tag(buf, &mut pos) {
        match (field_num, wire_type) {
            (4, WIRE_LEN) => {
                if let Some(sub) = read_len_delimited(buf, &mut pos) {
                    out.created_at = parse_timestamp_iso(sub);
                }
            }
            (10, WIRE_LEN) => {
                if let Some(sub) = read_len_delimited(buf, &mut pos) {
                    let cw = decode_context_window_opts(sub, decode_breakdown);
                    if cw.estimated_tokens_used.is_some() || cw.max_context_tokens.is_some() {
                        out.context_window_metadata = Some(cw);
                    }
                }
            }
            _ => {
                if !skip_field(buf, &mut pos, wire_type) {
                    break;
                }
            }
        }
    }
    out
}

fn decode_retry_info_usage(buf: &[u8]) -> Option<DecodedModelUsage> {
    let mut pos = 0;
    let mut usage = None;
    while let Some((field_num, wire_type)) = read_tag(buf, &mut pos) {
        match (field_num, wire_type) {
            (2, WIRE_LEN) => {
                if let Some(sub) = read_len_delimited(buf, &mut pos) {
                    usage = Some(decode_model_usage(sub));
                }
            }
            _ => {
                if !skip_field(buf, &mut pos, wire_type) {
                    break;
                }
            }
        }
    }
    usage
}

fn decode_string_map_entry(buf: &[u8]) -> (Option<String>, Option<String>) {
    let mut pos = 0;
    let mut key = None;
    let mut val = None;
    while let Some((field_num, wire_type)) = read_tag(buf, &mut pos) {
        match (field_num, wire_type) {
            (1, WIRE_LEN) => key = read_string_lossy(buf, &mut pos),
            (2, WIRE_LEN) => val = read_string_lossy(buf, &mut pos),
            _ => {
                if !skip_field(buf, &mut pos, wire_type) {
                    break;
                }
            }
        }
    }
    (key, val)
}

pub(crate) fn decode_chat_model_opts(buf: &[u8], decode_breakdown: bool) -> DecodedChatModel {
    let mut out = DecodedChatModel::default();
    let mut pos = 0;
    while let Some((field_num, wire_type)) = read_tag(buf, &mut pos) {
        match (field_num, wire_type) {
            (3, wt) => {
                if let Some(m) = read_model_field(buf, &mut pos, wt) {
                    out.model = Some(m);
                }
            }
            (4, WIRE_LEN) => {
                if let Some(sub) = read_len_delimited(buf, &mut pos) {
                    out.usage = Some(decode_model_usage(sub));
                }
            }
            (9, WIRE_LEN) => {
                if let Some(sub) = read_len_delimited(buf, &mut pos) {
                    out.chat_start_metadata =
                        Some(decode_chat_start_metadata_opts(sub, decode_breakdown));
                }
            }
            (11, WIRE_LEN) => {
                if let Some(sub) = read_len_delimited(buf, &mut pos) {
                    out.time_to_first_token = parse_duration_string(sub);
                }
            }
            (12, WIRE_LEN) => {
                if let Some(sub) = read_len_delimited(buf, &mut pos) {
                    out.streaming_duration = parse_duration_string(sub);
                }
            }
            (17, WIRE_LEN) => {
                if let Some(sub) = read_len_delimited(buf, &mut pos) {
                    if let Some(u) = decode_retry_info_usage(sub) {
                        out.retry_usages.push(u);
                    }
                }
            }
            (19, WIRE_LEN) => {
                if let Some(s) = read_string_lossy(buf, &mut pos) {
                    if !s.is_empty() {
                        out.response_model = Some(s);
                    }
                }
            }
            (20, WIRE_LEN) => {
                if let Some(sub) = read_len_delimited(buf, &mut pos) {
                    let (k, v) = decode_string_map_entry(sub);
                    if k.as_deref() == Some("model_enum") {
                        if let Some(val) = v {
                            if !val.is_empty() {
                                out.custom_model_enum = Some(val);
                            }
                        }
                    }
                }
            }
            (21, WIRE_LEN) => {
                if let Some(s) = read_string_lossy(buf, &mut pos) {
                    if !s.is_empty() {
                        out.model_display_name = Some(s);
                    }
                }
            }
            _ => {
                if !skip_field(buf, &mut pos, wire_type) {
                    break;
                }
            }
        }
    }

    if let Some(ref custom_enum) = out.custom_model_enum {
        let model_unresolved = out
            .model
            .as_deref()
            .map(|m| m.is_empty() || m.starts_with("MODEL_ENUM_"))
            .unwrap_or(true);
        if model_unresolved {
            out.model = Some(custom_enum.clone());
        }
        if let Some(ref mut u) = out.usage {
            let usage_unresolved = u
                .model
                .as_deref()
                .map(|m| m.is_empty() || m.starts_with("MODEL_ENUM_"))
                .unwrap_or(true);
            if usage_unresolved {
                u.model = Some(custom_enum.clone());
            }
        }
    }
    out
}

pub fn decode_chat_model(buf: &[u8]) -> DecodedChatModel {
    decode_chat_model_opts(buf, true)
}

pub fn decode_planner_config(buf: &[u8]) -> DecodedPlannerConfig {
    let mut out = DecodedPlannerConfig::default();
    let mut pos = 0;
    while let Some((field_num, wire_type)) = read_tag(buf, &mut pos) {
        match (field_num, wire_type) {
            (1, wt) => {
                if let Some(m) = read_model_field(buf, &mut pos, wt) {
                    out.plan_model = Some(m);
                }
            }
            (28, WIRE_LEN) => {
                if let Some(s) = read_string_lossy(buf, &mut pos) {
                    if !s.is_empty() {
                        out.model_name = Some(s);
                    }
                }
            }
            _ => {
                if !skip_field(buf, &mut pos, wire_type) {
                    break;
                }
            }
        }
    }
    out
}

pub(crate) fn decode_generator_metadata_opts(
    idx: i64,
    buf: &[u8],
    decode_breakdown: bool,
) -> DecodedGeneratorMeta {
    let mut out = DecodedGeneratorMeta {
        idx,
        ..Default::default()
    };
    let mut pos = 0;
    while let Some((field_num, wire_type)) = read_tag(buf, &mut pos) {
        match (field_num, wire_type) {
            (1, WIRE_LEN) => {
                if let Some(sub) = read_len_delimited(buf, &mut pos) {
                    out.chat_model = Some(decode_chat_model_opts(sub, decode_breakdown));
                }
            }
            (2, WIRE_LEN) => {
                if let Some(sub) = read_len_delimited(buf, &mut pos) {
                    read_packed_u32(sub, &mut out.step_indices);
                }
            }
            (2, WIRE_VARINT) => {
                if let Some(v) = read_varint(buf, &mut pos) {
                    out.step_indices.push(v as u32);
                }
            }
            (3, WIRE_LEN) => {
                if let Some(sub) = read_len_delimited(buf, &mut pos) {
                    out.planner_config = Some(decode_planner_config(sub));
                }
            }
            (4, WIRE_LEN) => {
                if let Some(s) = read_string_lossy(buf, &mut pos) {
                    if !s.is_empty() {
                        out.execution_id = Some(s);
                    }
                }
            }
            _ => {
                if !skip_field(buf, &mut pos, wire_type) {
                    break;
                }
            }
        }
    }
    out
}

pub fn decode_generator_metadata(idx: i64, buf: &[u8]) -> DecodedGeneratorMeta {
    decode_generator_metadata_opts(idx, buf, true)
}

fn decode_chat_tool_call(buf: &[u8]) -> (Option<String>, Option<String>) {
    let mut pos = 0;
    let mut id = None;
    let mut name = None;
    while let Some((field_num, wire_type)) = read_tag(buf, &mut pos) {
        match (field_num, wire_type) {
            (1, WIRE_LEN) => {
                if let Some(s) = read_string_lossy(buf, &mut pos) {
                    if !s.is_empty() {
                        id = Some(s);
                    }
                }
            }
            (2, WIRE_LEN) => {
                if let Some(s) = read_string_lossy(buf, &mut pos) {
                    if !s.is_empty() {
                        name = Some(s);
                    }
                }
            }
            _ => {
                if !skip_field(buf, &mut pos, wire_type) {
                    break;
                }
            }
        }
    }
    (id, name)
}

fn decode_model_info(buf: &[u8]) -> DecodedModelInfo {
    let mut out = DecodedModelInfo::default();
    let mut pos = 0;
    while let Some((field_num, wire_type)) = read_tag(buf, &mut pos) {
        match (field_num, wire_type) {
            (4, WIRE_VARINT) => out.max_tokens = read_varint_i32(buf, &mut pos),
            (8, WIRE_LEN) => {
                if let Some(s) = read_string_lossy(buf, &mut pos) {
                    if !s.is_empty() {
                        out.model_name = Some(s);
                    }
                }
            }
            (20, WIRE_LEN) => {
                if let Some(s) = read_string_lossy(buf, &mut pos) {
                    if !s.is_empty() {
                        out.display_name = Some(s);
                    }
                }
            }
            _ => {
                if !skip_field(buf, &mut pos, wire_type) {
                    break;
                }
            }
        }
    }
    out
}

pub fn decode_step_metadata(buf: &[u8]) -> DecodedStepMeta {
    let mut out = DecodedStepMeta::default();
    let mut pos = 0;
    while let Some((field_num, wire_type)) = read_tag(buf, &mut pos) {
        match (field_num, wire_type) {
            (1, WIRE_LEN) => {
                if let Some(sub) = read_len_delimited(buf, &mut pos) {
                    out.created_at = parse_timestamp_iso(sub);
                }
            }
            (4, WIRE_LEN) => {
                if let Some(sub) = read_len_delimited(buf, &mut pos) {
                    out.has_tool_call = true;
                    let (id, name) = decode_chat_tool_call(sub);
                    if id.is_some() {
                        out.tool_call_id = id;
                    }
                    if name.is_some() {
                        out.tool_call_name = name;
                    }
                }
            }
            (6, WIRE_LEN) => {
                if let Some(sub) = read_len_delimited(buf, &mut pos) {
                    out.viewable_at = parse_timestamp_iso(sub);
                }
            }
            (7, WIRE_LEN) => {
                if let Some(sub) = read_len_delimited(buf, &mut pos) {
                    out.finished_generating_at = parse_timestamp_iso(sub);
                }
            }
            (8, WIRE_LEN) => {
                if let Some(sub) = read_len_delimited(buf, &mut pos) {
                    out.completed_at = parse_timestamp_iso(sub);
                }
            }
            (9, WIRE_LEN) => {
                if let Some(sub) = read_len_delimited(buf, &mut pos) {
                    out.model_usage = Some(decode_model_usage(sub));
                }
            }
            (11, wt) => {
                if let Some(m) = read_model_field(buf, &mut pos, wt) {
                    out.generator_model = Some(m);
                }
            }
            (12, WIRE_LEN) => {
                if let Some(s) = read_string_lossy(buf, &mut pos) {
                    if !s.is_empty() {
                        out.execution_id = Some(s);
                    }
                }
            }
            (13, WIRE_LEN) => {
                if let Some(sub) = read_len_delimited(buf, &mut pos) {
                    let mut sp = 0;
                    while let Some((f, wt)) = read_tag(sub, &mut sp) {
                        if f == 1 {
                            if let Some(m) = read_model_field(sub, &mut sp, wt) {
                                out.requested_model = Some(m);
                            }
                        } else if !skip_field(sub, &mut sp, wt) {
                            break;
                        }
                    }
                }
            }
            (20, WIRE_LEN) => {
                if let Some(sub) = read_len_delimited(buf, &mut pos) {
                    let mut sp = 0;
                    while let Some((f, wt)) = read_tag(sub, &mut sp) {
                        if f == 2 && wt == WIRE_VARINT {
                            if let Some(v) = read_varint(sub, &mut sp) {
                                out.source_step_index = Some(v as u32);
                            }
                        } else if !skip_field(sub, &mut sp, wt) {
                            break;
                        }
                    }
                }
            }
            (23, WIRE_VARINT) => out.tool_call_output_tokens = read_varint_i32(buf, &mut pos),
            (24, WIRE_LEN) => {
                if let Some(sub) = read_len_delimited(buf, &mut pos) {
                    out.model_info = Some(decode_model_info(sub));
                }
            }
            (32, WIRE_LEN) => {
                if let Some(sub) = read_len_delimited(buf, &mut pos) {
                    out.started_at = parse_timestamp_iso(sub);
                }
            }
            (35, WIRE_LEN) => {
                if let Some(s) = read_string_lossy(buf, &mut pos) {
                    if !s.is_empty() {
                        out.model_api_content_id = Some(s);
                    }
                }
            }
            _ => {
                if !skip_field(buf, &mut pos, wire_type) {
                    break;
                }
            }
        }
    }
    out
}

fn decode_user_input_inner(buf: &[u8], depth: usize) -> Option<String> {
    if depth >= MAX_PROTO_DEPTH {
        return None;
    }
    let mut pos = 0;
    let mut found = None;
    while let Some((field_num, wire_type)) = read_tag(buf, &mut pos) {
        match (field_num, wire_type) {
            (19, WIRE_LEN) => {
                if let Some(sub) = read_len_delimited(buf, &mut pos) {
                    if let Some(pm) = decode_user_input_inner(sub, depth + 1) {
                        found = Some(pm);
                    }
                }
            }
            (12, WIRE_LEN) => {
                if let Some(user_cfg) = read_len_delimited(buf, &mut pos) {
                    let mut upos = 0;
                    while let Some((uf, uwt)) = read_tag(user_cfg, &mut upos) {
                        if uf == 1 && uwt == WIRE_LEN {
                            if let Some(pc_buf) = read_len_delimited(user_cfg, &mut upos) {
                                let pc = decode_planner_config(pc_buf);
                                if let Some(m) = pc.plan_model.or(pc.model_name) {
                                    found = Some(m);
                                }
                            }
                        } else if !skip_field(user_cfg, &mut upos, uwt) {
                            break;
                        }
                    }
                }
            }
            _ => {
                if !skip_field(buf, &mut pos, wire_type) {
                    break;
                }
            }
        }
    }
    found
}

fn decode_planner_response_inner(buf: &[u8], out: &mut DecodedStepPayload, depth: usize) {
    if depth >= MAX_PROTO_DEPTH {
        return;
    }
    let mut pos = 0;
    while let Some((field_num, wire_type)) = read_tag(buf, &mut pos) {
        match (field_num, wire_type) {
            (20, WIRE_LEN) => {
                if let Some(sub) = read_len_delimited(buf, &mut pos) {
                    decode_planner_response_inner(sub, out, depth + 1);
                }
            }
            (1, WIRE_LEN) => {
                if let Some(bytes) = read_len_delimited(buf, &mut pos) {
                    let has_non_ws = bytes.iter().any(|b| !b.is_ascii_whitespace());
                    out.planner_response_nonempty =
                        Some(out.planner_response_nonempty.unwrap_or(false) || has_non_ws);
                }
            }
            (7, WIRE_LEN) => {
                if let Some(sub) = read_len_delimited(buf, &mut pos) {
                    let (_id, name) = decode_chat_tool_call(sub);
                    if let Some(n) = name {
                        out.planner_tool_call_names.push(n);
                    }
                }
            }
            _ => {
                if !skip_field(buf, &mut pos, wire_type) {
                    break;
                }
            }
        }
    }
}

fn decode_task_boundary_inner(buf: &[u8], depth: usize) -> Option<String> {
    if depth >= MAX_PROTO_DEPTH {
        return None;
    }
    let mut pos = 0;
    let mut mode = None;
    while let Some((field_num, wire_type)) = read_tag(buf, &mut pos) {
        match (field_num, wire_type) {
            (93, WIRE_LEN) => {
                if let Some(sub) = read_len_delimited(buf, &mut pos) {
                    if let Some(m) = decode_task_boundary_inner(sub, depth + 1) {
                        mode = Some(m);
                    }
                }
            }
            (5, WIRE_VARINT) => {
                if let Some(v) = read_varint_i32(buf, &mut pos) {
                    if let Some(m) = agent_mode_to_str(v) {
                        mode = Some(m.to_string());
                    }
                }
            }
            (5, WIRE_LEN) => {
                if let Some(s) = read_string_lossy(buf, &mut pos) {
                    if !s.trim().is_empty() {
                        mode = Some(s);
                    }
                }
            }
            _ => {
                if !skip_field(buf, &mut pos, wire_type) {
                    break;
                }
            }
        }
    }
    mode
}

fn decode_system_message_inner(buf: &[u8], depth: usize) -> Option<String> {
    if depth >= MAX_PROTO_DEPTH {
        return None;
    }
    let mut pos = 0;
    let mut event_type = None;
    while let Some((field_num, wire_type)) = read_tag(buf, &mut pos) {
        match (field_num, wire_type) {
            (114, WIRE_LEN) => {
                if let Some(sub) = read_len_delimited(buf, &mut pos) {
                    if let Some(e) = decode_system_message_inner(sub, depth + 1) {
                        event_type = Some(e);
                    }
                }
            }
            (3, WIRE_LEN) => {
                if let Some(s) = read_string_lossy(buf, &mut pos) {
                    if !s.trim().is_empty() {
                        event_type = Some(s);
                    }
                }
            }
            _ => {
                if !skip_field(buf, &mut pos, wire_type) {
                    break;
                }
            }
        }
    }
    event_type
}

fn decode_subagent_result_cid(buf: &[u8]) -> Option<String> {
    let mut pos = 0;
    let mut cid = None;
    while let Some((field_num, wire_type)) = read_tag(buf, &mut pos) {
        match (field_num, wire_type) {
            (1, WIRE_LEN) => {
                if let Some(s) = read_string_lossy(buf, &mut pos) {
                    if !s.is_empty() {
                        cid = Some(s);
                    }
                }
            }
            _ => {
                if !skip_field(buf, &mut pos, wire_type) {
                    break;
                }
            }
        }
    }
    cid
}

fn decode_invoke_subagent_inner(buf: &[u8], inv: &mut DecodedInvokeSubagent, depth: usize) {
    if depth >= MAX_PROTO_DEPTH {
        return;
    }
    let mut pos = 0;
    while let Some((field_num, wire_type)) = read_tag(buf, &mut pos) {
        match (field_num, wire_type) {
            (143, WIRE_LEN) => {
                if let Some(sub) = read_len_delimited(buf, &mut pos) {
                    decode_invoke_subagent_inner(sub, inv, depth + 1);
                }
            }
            (5, WIRE_LEN) => {
                if let Some(s) = read_string_lossy(buf, &mut pos) {
                    if !s.is_empty() {
                        inv.conversation_id = Some(s);
                    }
                }
            }
            (1, WIRE_LEN) | (9, WIRE_LEN) => {
                if let Some(sub) = read_len_delimited(buf, &mut pos) {
                    let spec = decode_subagent_spec(sub);
                    if spec.type_name.is_some()
                        || spec.role.is_some()
                        || spec.inherit.is_some()
                        || spec.model.is_some()
                        || spec.model_tier.is_some()
                    {
                        inv.subagents.push(spec);
                    }
                }
            }
            (2, WIRE_LEN) | (10, WIRE_LEN) => {
                if let Some(sub) = read_len_delimited(buf, &mut pos) {
                    if let Some(cid) = decode_subagent_result_cid(sub) {
                        inv.result_conversation_ids.push(cid);
                    }
                }
            }
            _ => {
                if !skip_field(buf, &mut pos, wire_type) {
                    break;
                }
            }
        }
    }
}

fn decode_generic_step_inner(
    buf: &[u8],
    args: &mut HashMap<String, String>,
    any_values: &mut Vec<Vec<u8>>,
    collect_any: bool,
    depth: usize,
) {
    if depth >= MAX_PROTO_DEPTH {
        return;
    }
    let mut pos = 0;
    while let Some((field_num, wire_type)) = read_tag(buf, &mut pos) {
        match (field_num, wire_type) {
            (140, WIRE_LEN) => {
                if let Some(sub) = read_len_delimited(buf, &mut pos) {
                    decode_generic_step_inner(sub, args, any_values, collect_any, depth + 1);
                }
            }
            (1, WIRE_LEN) => {
                if let Some(sub) = read_len_delimited(buf, &mut pos) {
                    let (k, v) = decode_string_map_entry(sub);
                    if let (Some(key), Some(val)) = (k, v) {
                        args.insert(key, val);
                    }
                }
            }
            (2, WIRE_LEN) if collect_any => {
                if let Some(res_buf) = read_len_delimited(buf, &mut pos) {
                    let mut rpos = 0;
                    while let Some((rf, rwt)) = read_tag(res_buf, &mut rpos) {
                        if rf == 6 && rwt == WIRE_LEN {
                            if let Some(any_buf) = read_len_delimited(res_buf, &mut rpos) {
                                let mut apos = 0;
                                while let Some((af, awt)) = read_tag(any_buf, &mut apos) {
                                    if af == 2 && awt == WIRE_LEN {
                                        if let Some(val_bytes) =
                                            read_len_delimited(any_buf, &mut apos)
                                        {
                                            any_values.push(val_bytes.to_vec());
                                        }
                                    } else if !skip_field(any_buf, &mut apos, awt) {
                                        break;
                                    }
                                }
                            }
                        } else if !skip_field(res_buf, &mut rpos, rwt) {
                            break;
                        }
                    }
                }
            }
            _ => {
                if !skip_field(buf, &mut pos, wire_type) {
                    break;
                }
            }
        }
    }
}

pub fn decode_step_payload(
    step_type: i32,
    tool_call_name: Option<&str>,
    buf: &[u8],
) -> DecodedStepPayload {
    let mut out = DecodedStepPayload::default();
    match step_type {
        14 => {
            out.user_input_plan_model = decode_user_input_inner(buf, 0);
        }
        15 => {
            out.planner_response_nonempty = Some(false);
            decode_planner_response_inner(buf, &mut out, 0);
        }
        81 => {
            out.task_boundary_mode = decode_task_boundary_inner(buf, 0);
        }
        101 => {
            out.system_message_event_type = decode_system_message_inner(buf, 0);
        }
        127 => {
            let mut inv = DecodedInvokeSubagent::default();
            decode_invoke_subagent_inner(buf, &mut inv, 0);
            if inv.conversation_id.is_none() && inv.result_conversation_ids.len() == 1 {
                inv.conversation_id = Some(inv.result_conversation_ids[0].clone());
            }
            out.invoke_subagent = Some(inv);
        }
        132 => {
            let mut args = HashMap::new();
            let mut any_values = Vec::new();
            let collect_any =
                matches!(tool_call_name, Some("invoke_subagent") | Some("send_message"));
            decode_generic_step_inner(buf, &mut args, &mut any_values, collect_any, 0);
            match tool_call_name {
                Some("invoke_subagent") => {
                    let mut inv = DecodedInvokeSubagent::default();
                    for av in &any_values {
                        decode_invoke_subagent_inner(av, &mut inv, 0);
                    }
                    let arg_cid = args
                        .get("ConversationId")
                        .or_else(|| args.get("conversationId"))
                        .or_else(|| args.get("conversation_id"))
                        .cloned();
                    let arg_role = args.get("Role").or_else(|| args.get("role")).cloned();
                    let arg_type = args
                        .get("TypeName")
                        .or_else(|| args.get("typeName"))
                        .or_else(|| args.get("type_name"))
                        .cloned();
                    if inv.conversation_id.is_none() {
                        inv.conversation_id = arg_cid.clone();
                    }
                    if inv.conversation_id.is_none() && inv.result_conversation_ids.len() == 1 {
                        inv.conversation_id = Some(inv.result_conversation_ids[0].clone());
                    }
                    if inv.subagents.is_empty()
                        && (arg_role.is_some() || arg_type.is_some() || arg_cid.is_some())
                    {
                        inv.subagents.push(DecodedSubagentSpec {
                            conversation_id: arg_cid,
                            type_name: arg_type,
                            role: arg_role,
                            ..Default::default()
                        });
                    } else if inv.subagents.len() == 1
                        && inv.result_conversation_ids.len() == 1
                        && inv.subagents[0].conversation_id.is_none()
                    {
                        inv.subagents[0].conversation_id =
                            Some(inv.result_conversation_ids[0].clone());
                    }
                    out.invoke_subagent = Some(inv);
                }
                Some("send_message") => {
                    let mut recipient = args
                        .get("Recipient")
                        .or_else(|| args.get("recipient"))
                        .or_else(|| args.get("conversationId"))
                        .or_else(|| args.get("ConversationId"))
                        .cloned();
                    if recipient.is_none() {
                        for av in &any_values {
                            if let Some(cid) = decode_subagent_result_cid(av) {
                                recipient = Some(cid);
                                break;
                            }
                        }
                    }
                    out.send_message_recipient = recipient;
                }
                Some("task_boundary") => {
                    out.task_boundary_mode = args
                        .get("Mode")
                        .or_else(|| args.get("mode"))
                        .cloned()
                        .filter(|s| !s.trim().is_empty());
                }
                Some("exit_plan_mode") => out.exit_plan_mode = true,
                Some("enter_plan_mode") => out.enter_plan_mode = true,
                _ => {}
            }
        }
        _ => {}
    }
    out
}

pub(crate) fn read_trajectory_meta_row(conn: &Connection) -> rusqlite::Result<DecodedTrajectoryMeta> {
    let mut stmt =
        conn.prepare("SELECT data FROM trajectory_metadata_blob WHERE id = 'main' LIMIT 1")?;
    match stmt.query_row([], |row| {
        Ok(row_blob_opt(row, 0)?
            .map(decode_trajectory_metadata)
            .unwrap_or_default())
    }) {
        Ok(meta) => Ok(meta),
        Err(rusqlite::Error::QueryReturnedNoRows) => Ok(DecodedTrajectoryMeta::default()),
        Err(e) => Err(e),
    }
}

pub(crate) fn read_gen_metadata_rows(
    conn: &Connection,
    decode_breakdown: bool,
) -> rusqlite::Result<Vec<DecodedGeneratorMeta>> {
    let mut stmt = conn.prepare("SELECT idx, data FROM gen_metadata ORDER BY idx ASC")?;
    let rows = stmt.query_map([], |row| {
        let idx: i64 = row.get(0)?;
        let decoded = match row_blob_opt(row, 1)? {
            Some(blob) => decode_generator_metadata_opts(idx, blob, decode_breakdown),
            None => DecodedGeneratorMeta {
                idx,
                ..Default::default()
            },
        };
        Ok(decoded)
    })?;
    rows.collect()
}

pub(crate) fn read_single_gen_breakdown(
    conn: &Connection,
    idx: i64,
) -> Option<DecodedContextBreakdown> {
    let mut stmt = conn
        .prepare("SELECT data FROM gen_metadata WHERE idx = ?1 LIMIT 1")
        .ok()?;
    stmt.query_row([idx], |row| {
        Ok(row_blob_opt(row, 0)?
            .map(|blob| decode_generator_metadata_opts(idx, blob, true))
            .and_then(|g| g.chat_model)
            .and_then(|c| c.chat_start_metadata)
            .and_then(|csm| csm.context_window_metadata)
            .and_then(|cw| cw.breakdown))
    })
    .ok()
    .flatten()
}
