use std::io;

use rusqlite::Connection;
use serde::Serialize;

use crate::enums::{step_status_to_str, step_type_to_str};
use crate::sqlite::conn::{normalize_strict_guid, open_readonly_db, row_blob_opt};
use crate::sqlite::context_breakdown::DecodedContextBreakdown;
use crate::sqlite::proto_decode::{
    decode_step_metadata, decode_step_payload, read_gen_metadata_rows, read_single_gen_breakdown,
    read_trajectory_meta_row, DecodedModelUsage, DecodedStepMeta, DecodedStepPayload,
    DecodedSubagentSpec, DecodedTrajectoryMeta,
};
use crate::sqlite::usage_extract::synthesize_generators_from_step_metas;

const BUDGET_EXCEEDED_JSON: &str = "{\"__budgetExceeded\":true}";

/// Streaming `io::Write` adapter that aborts JSON serialization the instant output exceeds `limit`.
struct BudgetedWriter {
    buf: Vec<u8>,
    limit: usize,
    exceeded: bool,
}

impl BudgetedWriter {
    fn new(limit: usize) -> Self {
        Self {
            buf: Vec::with_capacity(limit.min(64 * 1024)),
            limit,
            exceeded: false,
        }
    }
}

impl io::Write for BudgetedWriter {
    fn write(&mut self, data: &[u8]) -> io::Result<usize> {
        if self.buf.len().saturating_add(data.len()) > self.limit {
            self.exceeded = true;
            return Err(io::Error::new(io::ErrorKind::WriteZero, "budget exceeded"));
        }
        self.buf.extend_from_slice(data);
        Ok(data.len())
    }

    fn flush(&mut self) -> io::Result<()> {
        Ok(())
    }
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct ProjectedModelUsageOut {
    #[serde(skip_serializing_if = "Option::is_none")]
    input_tokens: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    output_tokens: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    response_output_tokens: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    thinking_output_tokens: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    cache_read_tokens: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    cache_write_tokens: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    api_provider: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    response_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    message_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    model: Option<String>,
}

impl ProjectedModelUsageOut {
    fn from_decoded(u: &DecodedModelUsage) -> Self {
        Self {
            input_tokens: u.input_tokens,
            output_tokens: u.output_tokens,
            response_output_tokens: u.response_output_tokens,
            thinking_output_tokens: u.thinking_output_tokens,
            cache_read_tokens: u.cache_read_tokens,
            cache_write_tokens: u.cache_write_tokens,
            api_provider: u.api_provider.clone(),
            response_id: u.response_id.clone(),
            message_id: u.message_id.clone(),
            model: u.model.clone(),
        }
    }
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct ProjectedSubagentSpecOut {
    #[serde(skip_serializing_if = "Option::is_none")]
    conversation_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    role: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    type_name: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    inherit: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    model: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    model_tier: Option<String>,
}

impl ProjectedSubagentSpecOut {
    fn from_decoded(spec: &DecodedSubagentSpec, include_extended: bool) -> Option<Self> {
        let out = Self {
            conversation_id: spec
                .conversation_id
                .as_deref()
                .and_then(normalize_strict_guid),
            role: spec.role.clone(),
            type_name: spec.type_name.clone(),
            inherit: if include_extended { spec.inherit } else { None },
            model: if include_extended {
                spec.model.clone()
            } else {
                None
            },
            model_tier: if include_extended {
                spec.model_tier.clone()
            } else {
                None
            },
        };
        if out.conversation_id.is_none()
            && out.role.is_none()
            && out.type_name.is_none()
            && out.inherit.is_none()
            && out.model.is_none()
            && out.model_tier.is_none()
        {
            None
        } else {
            Some(out)
        }
    }
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct ProjectedTrajectoryMetaOut {
    #[serde(skip_serializing_if = "Option::is_none")]
    created_at: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    parent_conversation_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    root_conversation_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    nesting_depth: Option<i32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    subagent_spec: Option<ProjectedSubagentSpecOut>,
}

impl ProjectedTrajectoryMetaOut {
    fn from_decoded(meta: &DecodedTrajectoryMeta) -> Self {
        Self {
            created_at: meta.created_at.clone(),
            parent_conversation_id: meta
                .parent_conversation_id
                .as_deref()
                .and_then(normalize_strict_guid),
            root_conversation_id: meta
                .root_conversation_id
                .as_deref()
                .and_then(normalize_strict_guid),
            nesting_depth: meta.nesting_depth,
            subagent_spec: meta
                .subagent_spec
                .as_ref()
                .and_then(|s| ProjectedSubagentSpecOut::from_decoded(s, true)),
        }
    }
}

#[derive(Debug, Clone, Serialize)]
#[serde(untagged)]
enum ProjectedToolCallOut {
    Named { name: String },
    Empty {},
    Flag(bool),
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct ProjectedStepMetaOut {
    #[serde(skip_serializing_if = "Option::is_none")]
    created_at: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    started_at: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    completed_at: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    generator_model: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    tool_call: Option<ProjectedToolCallOut>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct ProjectedRequestedModelOut {
    model: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct ProjectedUserPlannerConfigOut {
    plan_model: String,
    requested_model: ProjectedRequestedModelOut,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct ProjectedUserConfigOut {
    planner_config: ProjectedUserPlannerConfigOut,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct ProjectedUserInputOut {
    user_config: ProjectedUserConfigOut,
}

#[derive(Debug, Clone, Serialize)]
struct ProjectedToolCallNameOut {
    #[serde(skip_serializing_if = "Option::is_none")]
    name: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct ProjectedPlannerResponseOut {
    response: &'static str,
    #[serde(skip_serializing_if = "Option::is_none")]
    tool_calls: Option<Vec<ProjectedToolCallNameOut>>,
}

#[derive(Debug, Clone, Serialize)]
struct ProjectedTaskBoundaryOut {
    mode: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct ProjectedSystemMessageOut {
    event_type: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct ProjectedSubagentFlatOut {
    #[serde(skip_serializing_if = "Option::is_none")]
    conversation_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    type_name: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    role: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct ProjectedResultCidOut {
    conversation_id: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct ProjectedInvokeSubagentOut {
    #[serde(skip_serializing_if = "Option::is_none")]
    conversation_id: Option<String>,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    subagents: Vec<ProjectedSubagentSpecOut>,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    results: Vec<ProjectedResultCidOut>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct ProjectedSendMessageOut {
    conversation_id: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct ProjectedStepOut {
    #[serde(skip_serializing_if = "Option::is_none")]
    i: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    status: Option<&'static str>,
    #[serde(rename = "type")]
    step_type: String,
    metadata: ProjectedStepMetaOut,
    #[serde(skip_serializing_if = "Option::is_none")]
    user_input: Option<ProjectedUserInputOut>,
    #[serde(skip_serializing_if = "Option::is_none")]
    planner_response: Option<ProjectedPlannerResponseOut>,
    #[serde(skip_serializing_if = "Option::is_none")]
    task_boundary: Option<ProjectedTaskBoundaryOut>,
    #[serde(skip_serializing_if = "Option::is_none")]
    system_message: Option<ProjectedSystemMessageOut>,
    #[serde(skip_serializing_if = "Option::is_none")]
    exit_plan_mode: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    enter_plan_mode: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    subagent: Option<ProjectedSubagentFlatOut>,
    #[serde(skip_serializing_if = "Option::is_none")]
    invoke_subagent: Option<ProjectedInvokeSubagentOut>,
    #[serde(skip_serializing_if = "Option::is_none")]
    send_message: Option<ProjectedSendMessageOut>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct ProjectedGenPlannerConfigOut {
    plan_model: String,
}

#[derive(Debug, Clone, Serialize)]
struct ProjectedRetryInfoOut {
    usage: ProjectedModelUsageOut,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct ProjectedContextWindowOut {
    #[serde(skip_serializing_if = "Option::is_none")]
    estimated_tokens_used: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    max_context_tokens: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    breakdown: Option<DecodedContextBreakdown>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct ProjectedChatStartMetaOut {
    #[serde(skip_serializing_if = "Option::is_none")]
    created_at: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    context_window_metadata: Option<ProjectedContextWindowOut>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct ProjectedChatModelOut {
    #[serde(skip_serializing_if = "Option::is_none")]
    usage: Option<ProjectedModelUsageOut>,
    #[serde(skip_serializing_if = "Option::is_none")]
    model: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    model_display_name: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    response_model: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    streaming_duration: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    time_to_first_token: Option<String>,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    retry_infos: Vec<ProjectedRetryInfoOut>,
    #[serde(skip_serializing_if = "Option::is_none")]
    chat_start_metadata: Option<ProjectedChatStartMetaOut>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct ProjectedGenMetaOut {
    #[serde(skip_serializing_if = "Vec::is_empty")]
    step_indices: Vec<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    planner_config: Option<ProjectedGenPlannerConfigOut>,
    #[serde(skip_serializing_if = "Option::is_none")]
    chat_model: Option<ProjectedChatModelOut>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct ProjectedTrajectoryBodyOut<'a> {
    trajectory_id: &'a str,
    cascade_id: &'a str,
    #[serde(skip_serializing_if = "Option::is_none")]
    plan_model: Option<String>,
    steps: Vec<ProjectedStepOut>,
    generator_metadata: Vec<ProjectedGenMetaOut>,
    metadata: ProjectedTrajectoryMetaOut,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct ProjectedTrajectoryRootOut<'a> {
    trajectory: ProjectedTrajectoryBodyOut<'a>,
    num_total_steps: usize,
    num_total_generator_metadata: usize,
    #[serde(skip_serializing_if = "Option::is_none")]
    max_step_idx: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    status: Option<&'static str>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ConversationMetaOut {
    pub conversation_id: String,
    pub step_count: i64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub max_step_idx: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub created_at: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub parent_conversation_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub root_conversation_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub nesting_depth: Option<i32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    subagent_spec: Option<ProjectedSubagentSpecOut>,
}

enum TrajectoryBuildResult<'a> {
    Ready(ProjectedTrajectoryRootOut<'a>),
    BudgetExceeded,
}

fn build_trajectory_projection<'a>(
    conn: &Connection,
    conversation_id: &'a str,
    model_timeline_enabled: bool,
    max_output_bytes: Option<usize>,
) -> Option<TrajectoryBuildResult<'a>> {
    let _tx = conn.unchecked_transaction().ok()?;
    let traj_meta = read_trajectory_meta_row(conn).ok()?;

    let sql = "SELECT idx, step_type, status, metadata,
      CASE
        WHEN step_type IN (14, 15, 81, 101, 127) THEN step_payload
        WHEN step_type = 132 AND (
          instr(CAST(metadata AS BLOB), CAST('invoke_subagent' AS BLOB)) > 0 OR
          instr(CAST(metadata AS BLOB), CAST('send_message' AS BLOB)) > 0 OR
          instr(CAST(metadata AS BLOB), CAST('task_boundary' AS BLOB)) > 0 OR
          instr(CAST(metadata AS BLOB), CAST('exit_plan_mode' AS BLOB)) > 0 OR
          instr(CAST(metadata AS BLOB), CAST('enter_plan_mode' AS BLOB)) > 0
        ) THEN step_payload
        ELSE NULL
      END AS payload
    FROM steps ORDER BY idx ASC";

    let mut stmt = conn.prepare(sql).ok()?;
    let mut rows = stmt.query([]).ok()?;
    let mut decoded_steps: Vec<(i64, i32, i32, DecodedStepMeta, Option<DecodedStepPayload>)> =
        Vec::new();
    while let Ok(Some(row)) = rows.next() {
        let idx: i64 = row.get(0).ok()?;
        let step_type: i32 = row.get(1).ok()?;
        let status: i32 = row.get(2).ok()?;
        let meta = row_blob_opt(row, 3)
            .ok()?
            .map(decode_step_metadata)
            .unwrap_or_default();
        let payload = row_blob_opt(row, 4)
            .ok()?
            .map(|b| decode_step_payload(step_type, meta.tool_call_name.as_deref(), b));
        decoded_steps.push((idx, step_type, status, meta, payload));
    }
    drop(rows);
    drop(stmt);

    let mut approx_bytes: usize = 256;
    let mut captured_plan_model: Option<String> = None;
    let mut projected_steps: Vec<ProjectedStepOut> = Vec::with_capacity(decoded_steps.len());
    let mut last_status_str: Option<&'static str> = None;
    let mut max_step_idx: Option<i64> = None;

    let norm_self = conversation_id.to_ascii_lowercase();
    let is_child_session = traj_meta.parent_conversation_id.is_some()
        || traj_meta.nesting_depth.unwrap_or(0) > 0
        || traj_meta
            .root_conversation_id
            .as_deref()
            .and_then(normalize_strict_guid)
            .map(|r| r != norm_self)
            .unwrap_or(false);

    for &(idx, step_type, status, ref meta, ref payload_opt) in &decoded_steps {
        max_step_idx = Some(max_step_idx.map_or(idx, |prev| prev.max(idx)));
        let status_str = step_status_to_str(status);
        last_status_str = Some(status_str);
        let type_str = step_type_to_str(step_type, meta.tool_call_name.as_deref());

        let tool_call = if model_timeline_enabled {
            if let Some(ref tc_name) = meta.tool_call_name {
                Some(ProjectedToolCallOut::Named {
                    name: tc_name.clone(),
                })
            } else if meta.has_tool_call {
                Some(ProjectedToolCallOut::Empty {})
            } else {
                None
            }
        } else if meta.has_tool_call || meta.tool_call_name.is_some() {
            Some(ProjectedToolCallOut::Flag(true))
        } else {
            None
        };

        let meta_out = ProjectedStepMetaOut {
            created_at: meta.created_at.clone(),
            started_at: meta.started_at.clone(),
            completed_at: meta.completed_at.clone(),
            generator_model: if model_timeline_enabled {
                meta.generator_model.clone()
            } else {
                None
            },
            tool_call,
        };

        let mut user_input = None;
        let mut planner_response = None;
        let mut task_boundary = None;
        let mut system_message = None;
        let mut exit_plan_mode = None;
        let mut enter_plan_mode = None;
        let mut subagent = None;
        let mut invoke_subagent = None;
        let mut send_message = None;

        if let Some(ref payload) = payload_opt {
            if let Some(ref pm) = payload.user_input_plan_model {
                let trimmed = pm.trim();
                if !trimmed.is_empty() {
                    let plan: String = trimmed.chars().take(256).collect();
                    if model_timeline_enabled {
                        user_input = Some(ProjectedUserInputOut {
                            user_config: ProjectedUserConfigOut {
                                planner_config: ProjectedUserPlannerConfigOut {
                                    plan_model: plan.clone(),
                                    requested_model: ProjectedRequestedModelOut {
                                        model: plan.clone(),
                                    },
                                },
                            },
                        });
                    }
                    captured_plan_model = Some(plan);
                }
            }
            if step_type == 15 || payload.planner_response_nonempty.is_some() {
                let resp_str = if payload.planner_response_nonempty == Some(true) {
                    "1"
                } else {
                    ""
                };
                let tool_calls = if !payload.planner_tool_call_names.is_empty() {
                    if model_timeline_enabled {
                        Some(
                            payload
                                .planner_tool_call_names
                                .iter()
                                .map(|n| ProjectedToolCallNameOut {
                                    name: Some(n.clone()),
                                })
                                .collect(),
                        )
                    } else {
                        Some(vec![ProjectedToolCallNameOut { name: None }])
                    }
                } else {
                    None
                };
                planner_response = Some(ProjectedPlannerResponseOut {
                    response: resp_str,
                    tool_calls,
                });
            }
            if model_timeline_enabled {
                if let Some(ref tb_mode) = payload.task_boundary_mode {
                    task_boundary = Some(ProjectedTaskBoundaryOut {
                        mode: tb_mode.clone(),
                    });
                }
                if let Some(ref ev_type) = payload.system_message_event_type {
                    system_message = Some(ProjectedSystemMessageOut {
                        event_type: ev_type.clone(),
                    });
                }
                if payload.exit_plan_mode {
                    exit_plan_mode = Some(true);
                }
                if payload.enter_plan_mode {
                    enter_plan_mode = Some(true);
                }
            }
            if let Some(ref inv) = payload.invoke_subagent {
                let norm_cid = inv
                    .conversation_id
                    .as_deref()
                    .and_then(normalize_strict_guid);
                let subs: Vec<ProjectedSubagentSpecOut> = inv
                    .subagents
                    .iter()
                    .filter_map(|s| ProjectedSubagentSpecOut::from_decoded(s, false))
                    .collect();
                let results: Vec<ProjectedResultCidOut> = inv
                    .result_conversation_ids
                    .iter()
                    .filter_map(|cid| {
                        normalize_strict_guid(cid)
                            .map(|conversation_id| ProjectedResultCidOut { conversation_id })
                    })
                    .collect();
                if norm_cid.is_some() || !subs.is_empty() || !results.is_empty() {
                    if step_type == 132 {
                        let first_sub = inv.subagents.first();
                        let type_name = first_sub.and_then(|s| s.type_name.clone());
                        let role = first_sub.and_then(|s| s.role.clone());
                        if norm_cid.is_some() || type_name.is_some() || role.is_some() {
                            subagent = Some(ProjectedSubagentFlatOut {
                                conversation_id: norm_cid.clone(),
                                type_name,
                                role,
                            });
                        }
                    }
                    invoke_subagent = Some(ProjectedInvokeSubagentOut {
                        conversation_id: norm_cid,
                        subagents: subs,
                        results,
                    });
                }
            }
            if let Some(ref recipient) = payload.send_message_recipient {
                if !is_child_session {
                    let norm =
                        normalize_strict_guid(recipient).unwrap_or_else(|| recipient.clone());
                    if norm != norm_self {
                        send_message = Some(ProjectedSendMessageOut {
                            conversation_id: norm,
                        });
                    }
                }
            }
        } else if step_type == 15 {
            planner_response = Some(ProjectedPlannerResponseOut {
                response: "",
                tool_calls: None,
            });
        }

        approx_bytes = approx_bytes.saturating_add(48 + type_str.len());
        if let Some(limit) = max_output_bytes {
            if limit > 0 && approx_bytes > limit.saturating_mul(2) {
                return Some(TrajectoryBuildResult::BudgetExceeded);
            }
        }

        projected_steps.push(ProjectedStepOut {
            i: model_timeline_enabled.then_some(idx),
            status: model_timeline_enabled.then_some(status_str),
            step_type: type_str,
            metadata: meta_out,
            user_input,
            planner_response,
            task_boundary,
            system_message,
            exit_plan_mode,
            enter_plan_mode,
            subagent,
            invoke_subagent,
            send_message,
        });
    }

    // Skip decoding unused context breakdowns on all N gen_metadata rows;
    // only decode the single last row that carries a valid breakdown.
    let raw_gens = read_gen_metadata_rows(conn, false).ok()?;
    let has_native_usage = raw_gens
        .iter()
        .any(|g| g.chat_model.as_ref().and_then(|c| c.usage.as_ref()).is_some());
    let effective_gens = if has_native_usage {
        raw_gens
    } else {
        synthesize_generators_from_step_metas(
            decoded_steps.iter().map(|(_, _, _, m, _)| m),
            &raw_gens,
        )
    };

    let mut last_breakdown: Option<(usize, DecodedContextBreakdown)> = None;
    if has_native_usage {
        for (gen_pos, g) in effective_gens.iter().enumerate().rev() {
            let has_field = g
                .chat_model
                .as_ref()
                .and_then(|c| c.chat_start_metadata.as_ref())
                .and_then(|csm| csm.context_window_metadata.as_ref())
                .is_some_and(|cw| cw.has_breakdown_field);
            if has_field {
                if let Some(bd) = read_single_gen_breakdown(conn, g.idx) {
                    last_breakdown = Some((gen_pos, bd));
                    break;
                }
            }
        }
    }

    let mut projected_gens: Vec<ProjectedGenMetaOut> = Vec::with_capacity(effective_gens.len());
    for (gen_pos, g) in effective_gens.iter().enumerate() {
        let mut planner_config = None;
        if let Some(ref pc) = g.planner_config {
            if let Some(pm_str) = pc.plan_model.as_ref().or(pc.model_name.as_ref()) {
                if captured_plan_model.is_none() {
                    captured_plan_model = Some(pm_str.clone());
                }
                if model_timeline_enabled {
                    planner_config = Some(ProjectedGenPlannerConfigOut {
                        plan_model: pm_str.clone(),
                    });
                }
            }
        }

        let chat_model = g.chat_model.as_ref().and_then(|chat| {
            let usage = chat.usage.as_ref().map(ProjectedModelUsageOut::from_decoded);
            let retry_infos: Vec<ProjectedRetryInfoOut> = chat
                .retry_usages
                .iter()
                .map(|ru| ProjectedRetryInfoOut {
                    usage: ProjectedModelUsageOut::from_decoded(ru),
                })
                .collect();
            let chat_start_metadata = chat.chat_start_metadata.as_ref().and_then(|csm| {
                let context_window_metadata =
                    csm.context_window_metadata.as_ref().and_then(|cw| {
                        let breakdown = if last_breakdown
                            .as_ref()
                            .is_some_and(|(pos, _)| *pos == gen_pos)
                        {
                            last_breakdown.take().map(|(_, bd)| bd)
                        } else {
                            None
                        };
                        if cw.estimated_tokens_used.is_none()
                            && cw.max_context_tokens.is_none()
                            && breakdown.is_none()
                        {
                            None
                        } else {
                            Some(ProjectedContextWindowOut {
                                estimated_tokens_used: cw.estimated_tokens_used,
                                max_context_tokens: cw.max_context_tokens,
                                breakdown,
                            })
                        }
                    });
                if csm.created_at.is_none() && context_window_metadata.is_none() {
                    None
                } else {
                    Some(ProjectedChatStartMetaOut {
                        created_at: csm.created_at.clone(),
                        context_window_metadata,
                    })
                }
            });

            if usage.is_none()
                && chat.model.is_none()
                && chat.model_display_name.is_none()
                && chat.response_model.is_none()
                && chat.streaming_duration.is_none()
                && chat.time_to_first_token.is_none()
                && retry_infos.is_empty()
                && chat_start_metadata.is_none()
            {
                None
            } else {
                Some(ProjectedChatModelOut {
                    usage,
                    model: chat.model.clone(),
                    model_display_name: chat.model_display_name.clone(),
                    response_model: chat.response_model.clone(),
                    streaming_duration: chat.streaming_duration.clone(),
                    time_to_first_token: chat.time_to_first_token.clone(),
                    retry_infos,
                    chat_start_metadata,
                })
            }
        });

        approx_bytes = approx_bytes.saturating_add(64);
        if let Some(limit) = max_output_bytes {
            if limit > 0 && approx_bytes > limit.saturating_mul(2) {
                return Some(TrajectoryBuildResult::BudgetExceeded);
            }
        }

        projected_gens.push(ProjectedGenMetaOut {
            step_indices: g.step_indices.clone(),
            planner_config,
            chat_model,
        });
    }

    let num_total_steps = projected_steps.len();
    let num_total_generator_metadata = projected_gens.len();
    Some(TrajectoryBuildResult::Ready(ProjectedTrajectoryRootOut {
        trajectory: ProjectedTrajectoryBodyOut {
            trajectory_id: conversation_id,
            cascade_id: conversation_id,
            plan_model: captured_plan_model,
            steps: projected_steps,
            generator_metadata: projected_gens,
            metadata: ProjectedTrajectoryMetaOut::from_decoded(&traj_meta),
        },
        num_total_steps,
        num_total_generator_metadata,
        max_step_idx,
        status: last_status_str,
    }))
}

pub fn read_sqlite_trajectory_from_conn(
    conn: &Connection,
    conversation_id: &str,
    model_timeline_enabled: bool,
) -> Option<String> {
    read_sqlite_trajectory_from_conn_budgeted(conn, conversation_id, model_timeline_enabled, None)
}

pub fn read_sqlite_trajectory_from_conn_budgeted(
    conn: &Connection,
    conversation_id: &str,
    model_timeline_enabled: bool,
    max_output_bytes: Option<usize>,
) -> Option<String> {
    let built = build_trajectory_projection(
        conn,
        conversation_id,
        model_timeline_enabled,
        max_output_bytes,
    )?;
    let root = match built {
        TrajectoryBuildResult::BudgetExceeded => return Some(BUDGET_EXCEEDED_JSON.to_string()),
        TrajectoryBuildResult::Ready(r) => r,
    };

    if let Some(limit) = max_output_bytes {
        if limit > 0 {
            let mut writer = BudgetedWriter::new(limit);
            match serde_json::to_writer(&mut writer, &root) {
                Ok(()) => return String::from_utf8(writer.buf).ok(),
                Err(_) if writer.exceeded => return Some(BUDGET_EXCEEDED_JSON.to_string()),
                Err(_) => return None,
            }
        }
    }
    serde_json::to_string(&root).ok()
}

pub fn read_sqlite_trajectory_json(
    db_path: &str,
    conversation_id: &str,
    model_timeline_enabled: bool,
) -> Option<String> {
    read_sqlite_trajectory_json_budgeted(db_path, conversation_id, model_timeline_enabled, None)
}

pub fn read_sqlite_trajectory_json_budgeted(
    db_path: &str,
    conversation_id: &str,
    model_timeline_enabled: bool,
    max_output_bytes: Option<usize>,
) -> Option<String> {
    let conn = open_readonly_db(db_path)?;
    read_sqlite_trajectory_from_conn_budgeted(
        &conn,
        conversation_id,
        model_timeline_enabled,
        max_output_bytes,
    )
}

pub fn read_sqlite_conversation_meta_from_conn(
    conn: &Connection,
    conversation_id: &str,
) -> Option<ConversationMetaOut> {
    let _tx = conn.unchecked_transaction().ok()?;
    let traj_meta = read_trajectory_meta_row(conn).ok()?;
    let (step_count, max_step_idx): (i64, Option<i64>) = conn
        .query_row("SELECT COUNT(*), MAX(idx) FROM steps", [], |r| {
            Ok((r.get(0)?, r.get(1)?))
        })
        .ok()?;
    let proj_meta = ProjectedTrajectoryMetaOut::from_decoded(&traj_meta);
    Some(ConversationMetaOut {
        conversation_id: conversation_id.to_string(),
        step_count,
        max_step_idx,
        created_at: proj_meta.created_at,
        parent_conversation_id: proj_meta.parent_conversation_id,
        root_conversation_id: proj_meta.root_conversation_id,
        nesting_depth: proj_meta.nesting_depth,
        subagent_spec: proj_meta.subagent_spec,
    })
}

pub fn read_sqlite_conversation_meta_json(
    db_path: &str,
    conversation_id: &str,
) -> Option<String> {
    let conn = open_readonly_db(db_path)?;
    let out = read_sqlite_conversation_meta_from_conn(&conn, conversation_id)?;
    serde_json::to_string(&out).ok()
}
