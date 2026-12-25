use rusqlite::Connection;
use serde_json::Value;

use crate::proto_wire::{parse_timestamp_iso, WIRE_LEN, WIRE_VARINT};
use crate::sqlite::context_breakdown::read_sqlite_context_breakdown_json;
use crate::sqlite::proto_decode::decode_step_payload;
use crate::sqlite::trajectory_project::{
    read_sqlite_conversation_meta_json, read_sqlite_trajectory_json,
    read_sqlite_trajectory_json_budgeted,
};
use crate::sqlite::usage_extract::{
    extract_sqlite_usage_records_from_conn, extract_sqlite_usage_records_json,
    is_valid_cache_provider,
};
use crate::sqlite::parse_iso_to_epoch_ms;

fn encode_varint(mut v: u64, out: &mut Vec<u8>) {
    loop {
        let mut byte = (v & 0x7F) as u8;
        v >>= 7;
        if v != 0 {
            byte |= 0x80;
        }
        out.push(byte);
        if v == 0 {
            break;
        }
    }
}

fn encode_tag(field_num: u32, wire_type: u8, out: &mut Vec<u8>) {
    encode_varint(((field_num as u64) << 3) | (wire_type as u64), out);
}

fn encode_bytes(field_num: u32, bytes: &[u8], out: &mut Vec<u8>) {
    encode_tag(field_num, WIRE_LEN, out);
    encode_varint(bytes.len() as u64, out);
    out.extend_from_slice(bytes);
}

fn encode_str(field_num: u32, s: &str, out: &mut Vec<u8>) {
    encode_bytes(field_num, s.as_bytes(), out);
}

fn encode_u64(field_num: u32, val: u64, out: &mut Vec<u8>) {
    encode_tag(field_num, WIRE_VARINT, out);
    encode_varint(val, out);
}

fn encode_timestamp(seconds: i64, nanos: i32) -> Vec<u8> {
    let mut b = Vec::new();
    encode_u64(1, seconds as u64, &mut b);
    if nanos != 0 {
        encode_u64(2, nanos as u64, &mut b);
    }
    b
}

#[test]
fn test_iso_to_epoch_ms_roundtrip() {
    let ts_bytes = encode_timestamp(1776429296, 789_000_000);
    let iso = parse_timestamp_iso(&ts_bytes).expect("valid iso");
    assert_eq!(iso, "2026-04-17T12:34:56.789Z");
    assert_eq!(parse_iso_to_epoch_ms(&iso), Some(1776429296789));
}

#[test]
fn test_sqlite_trajectory_and_usage_extraction() {
    let tmp_path = std::env::temp_dir().join(format!(
        "pulse_accel_test_{}.db",
        std::process::id()
    ));
    let _ = std::fs::remove_file(&tmp_path);
    let db_path_str = tmp_path.to_str().unwrap();

    assert_eq!(
        extract_sqlite_usage_records_json(db_path_str, "11111111-2222-3333-4444-555555555555"),
        None
    );
    assert!(!tmp_path.exists());

    let conn = Connection::open(&tmp_path).expect("open temp db");
    conn.execute_batch(
        "CREATE TABLE trajectory_metadata_blob (id TEXT PRIMARY KEY, data BLOB);
         CREATE TABLE steps (idx INTEGER PRIMARY KEY, step_type INTEGER, status INTEGER, metadata BLOB, step_payload BLOB);
         CREATE TABLE gen_metadata (idx INTEGER PRIMARY KEY, data BLOB);",
    )
    .expect("create tables");

    let mut spec_bytes = Vec::new();
    encode_str(1, "research", &mut spec_bytes);
    encode_str(2, "Codebase Researcher", &mut spec_bytes);
    encode_u64(4, 0, &mut spec_bytes);
    encode_u64(8, 3, &mut spec_bytes);

    let mut traj_meta_bytes = Vec::new();
    let created_ts = encode_timestamp(1776429000, 0);
    encode_bytes(2, &created_ts, &mut traj_meta_bytes);
    encode_str(
        5,
        "AAAAAAAA-BBBB-CCCC-DDDD-EEEEEEEEEEEE",
        &mut traj_meta_bytes,
    );
    encode_str(
        6,
        "00000000-1111-2222-3333-444444444444",
        &mut traj_meta_bytes,
    );
    encode_bytes(8, &spec_bytes, &mut traj_meta_bytes);
    encode_u64(17, 2, &mut traj_meta_bytes);

    conn.execute(
        "INSERT INTO trajectory_metadata_blob (id, data) VALUES ('main', ?1)",
        [&traj_meta_bytes],
    )
    .unwrap();

    let mut pc_bytes = Vec::new();
    encode_u64(1, 1668, &mut pc_bytes);
    let mut user_cfg = Vec::new();
    encode_bytes(1, &pc_bytes, &mut user_cfg);
    let mut user_input = Vec::new();
    encode_bytes(12, &user_cfg, &mut user_input);
    let mut step0_payload = Vec::new();
    encode_bytes(19, &user_input, &mut step0_payload);
    let mut step0_meta = Vec::new();
    encode_bytes(1, &encode_timestamp(1776429001, 0), &mut step0_meta);
    conn.execute(
        "INSERT INTO steps (idx, step_type, status, metadata, step_payload) VALUES (0, 14, 3, ?1, ?2)",
        (&step0_meta, &step0_payload),
    )
    .unwrap();

    let mut tc_bytes = Vec::new();
    encode_str(1, "call_1", &mut tc_bytes);
    encode_str(2, "view_file", &mut tc_bytes);
    let mut pr_inner = Vec::new();
    encode_str(1, "Thinking and calling tool", &mut pr_inner);
    encode_bytes(7, &tc_bytes, &mut pr_inner);
    let mut step1_payload = Vec::new();
    encode_bytes(20, &pr_inner, &mut step1_payload);
    let mut step1_meta = Vec::new();
    encode_bytes(1, &encode_timestamp(1776429005, 500_000_000), &mut step1_meta);
    encode_u64(11, 1668, &mut step1_meta);
    conn.execute(
        "INSERT INTO steps (idx, step_type, status, metadata, step_payload) VALUES (1, 15, 3, ?1, ?2)",
        (&step1_meta, &step1_payload),
    )
    .unwrap();

    let mut step2_tc = Vec::new();
    encode_str(2, "invoke_subagent", &mut step2_tc);
    let mut step2_meta = Vec::new();
    encode_bytes(4, &step2_tc, &mut step2_meta);
    let mut arg_cid = Vec::new();
    encode_str(1, "ConversationId", &mut arg_cid);
    encode_str(2, "99999999-8888-7777-6666-555555555555", &mut arg_cid);
    let mut arg_role = Vec::new();
    encode_str(1, "Role", &mut arg_role);
    encode_str(2, "Worker Subagent", &mut arg_role);
    let mut generic_inner = Vec::new();
    encode_bytes(1, &arg_cid, &mut generic_inner);
    encode_bytes(1, &arg_role, &mut generic_inner);
    let mut step2_payload = Vec::new();
    encode_bytes(140, &generic_inner, &mut step2_payload);
    conn.execute(
        "INSERT INTO steps (idx, step_type, status, metadata, step_payload) VALUES (2, 132, 3, ?1, ?2)",
        (&step2_meta, &step2_payload),
    )
    .unwrap();

    let mut usage_bytes = Vec::new();
    encode_u64(1, 1668, &mut usage_bytes);
    encode_u64(2, 1200, &mut usage_bytes);
    encode_u64(3, 350, &mut usage_bytes);
    encode_u64(4, 100, &mut usage_bytes);
    encode_u64(5, 800, &mut usage_bytes);
    encode_u64(6, 24, &mut usage_bytes);
    encode_str(11, "resp_xyz_001", &mut usage_bytes);

    let mut csm_bytes = Vec::new();
    encode_bytes(4, &encode_timestamp(1776429002, 0), &mut csm_bytes);
    let mut cw_bytes = Vec::new();
    encode_u64(1, 45000, &mut cw_bytes);
    encode_u64(4, 1048576, &mut cw_bytes);
    encode_bytes(10, &cw_bytes, &mut csm_bytes);

    let mut chat_model_bytes = Vec::new();
    encode_u64(3, 1668, &mut chat_model_bytes);
    encode_bytes(4, &usage_bytes, &mut chat_model_bytes);
    encode_bytes(9, &csm_bytes, &mut chat_model_bytes);
    encode_bytes(11, &encode_timestamp(1, 200_000_000), &mut chat_model_bytes);
    encode_bytes(12, &encode_timestamp(3, 500_000_000), &mut chat_model_bytes);

    let mut gen_bytes = Vec::new();
    encode_bytes(1, &chat_model_bytes, &mut gen_bytes);
    encode_u64(2, 1, &mut gen_bytes);

    conn.execute(
        "INSERT INTO gen_metadata (idx, data) VALUES (0, ?1)",
        [&gen_bytes],
    )
    .unwrap();
    drop(conn);

    let cid = "11111111-2222-3333-4444-555555555555";
    let usage_json = extract_sqlite_usage_records_json(db_path_str, cid).expect("usage json");
    let parsed_usage: Value = serde_json::from_str(&usage_json).unwrap();
    let arr = parsed_usage.as_array().unwrap();
    assert_eq!(arr.len(), 1);
    assert_eq!(arr[0]["uncached"], 1200);
    assert_eq!(arr[0]["cacheRead"], 800);
    assert_eq!(arr[0]["cacheWrite"], 100);
    assert_eq!(arr[0]["output"], 350);
    assert_eq!(arr[0]["partial"], false);
    assert_eq!(arr[0]["timeBasis"], "request-start");
    assert_eq!(arr[0]["id"].as_str().unwrap().len(), 64);

    let traj_json = read_sqlite_trajectory_json(db_path_str, cid, true).expect("traj json");
    let parsed_traj: Value = serde_json::from_str(&traj_json).unwrap();
    assert_eq!(parsed_traj["maxStepIdx"], 2);
    assert_eq!(
        parsed_traj["trajectory"]["planModel"],
        "MODEL_PLACEHOLDER_M668"
    );
    assert_eq!(
        parsed_traj["trajectory"]["steps"][2]["type"],
        "CORTEX_STEP_TYPE_INVOKE_SUBAGENT"
    );
    assert_eq!(
        parsed_traj["trajectory"]["steps"][2]["invokeSubagent"]["conversationId"],
        "99999999-8888-7777-6666-555555555555"
    );

    let meta_json = read_sqlite_conversation_meta_json(db_path_str, cid).expect("meta json");
    let parsed_meta: Value = serde_json::from_str(&meta_json).unwrap();
    assert_eq!(parsed_meta["stepCount"], 3);
    assert_eq!(parsed_meta["maxStepIdx"], 2);
    assert_eq!(parsed_meta["nestingDepth"], 2);
    assert_eq!(
        parsed_meta["parentConversationId"],
        "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee"
    );

    let over_budget = read_sqlite_trajectory_json_budgeted(db_path_str, cid, true, Some(64))
        .expect("budget sentinel");
    assert_eq!(over_budget, "{\"__budgetExceeded\":true}");

    let corrupt_path = std::env::temp_dir().join(format!(
        "pulse_accel_corrupt_{}.db",
        std::process::id()
    ));
    std::fs::write(&corrupt_path, b"not-a-sqlite-file-at-all").unwrap();
    assert_eq!(
        extract_sqlite_usage_records_json(corrupt_path.to_str().unwrap(), cid),
        None
    );
    let _ = std::fs::remove_file(&corrupt_path);

    let mut deep_buf = vec![0x0B; 512];
    let mut p = 0;
    assert!(!crate::proto_wire::skip_field(
        &deep_buf,
        &mut p,
        crate::proto_wire::WIRE_START_GROUP
    ));
    deep_buf.clear();
    for _ in 0..128 {
        let inner = deep_buf;
        deep_buf = Vec::new();
        encode_bytes(20, &inner, &mut deep_buf);
    }
    let _ = decode_step_payload(15, None, &deep_buf);

    let _ = std::fs::remove_file(&tmp_path);
}

#[test]
fn test_vertex_and_evergreen_cache_providers() {
    for valid in [
        "API_PROVIDER_GOOGLE_GEMINI",
        "API_PROVIDER_GOOGLE_VERTEX",
        "API_PROVIDER_GOOGLE_EVERGREEN",
        "API_PROVIDER_ANTHROPIC_VERTEX",
        "API_PROVIDER_OPENAI_VERTEX",
        "API_PROVIDER_INTERNAL",
        "INTERNAL",
    ] {
        assert!(
            is_valid_cache_provider(Some(valid)),
            "expected {valid} to be valid"
        );
    }
    for invalid in [
        "API_PROVIDER_UNSPECIFIED",
        "UNKNOWN",
        "CUSTOM_PROXY",
        "PRIVATE_OPENAI_TOKEN",
        "MY_GOOGLE_VERTEX",
        "",
    ] {
        assert!(
            !is_valid_cache_provider(Some(invalid)),
            "expected {invalid} to be invalid"
        );
    }
    assert!(!is_valid_cache_provider(None));
}

#[test]
fn test_usage_partial_on_zero_uncached_with_cache_tokens_unsupported_provider() {
    let conn = Connection::open_in_memory().expect("open memory db");
    conn.execute_batch(
        "CREATE TABLE steps (idx INTEGER PRIMARY KEY, step_type INTEGER, status INTEGER, metadata BLOB, step_payload BLOB);
         CREATE TABLE gen_metadata (idx INTEGER PRIMARY KEY, data BLOB);",
    )
    .expect("create tables");

    let make_gen = |resp_id: &str, read: u64, write: u64, provider: Option<u64>| {
        let mut usage_bytes = Vec::new();
        encode_u64(2, 0, &mut usage_bytes);
        encode_u64(3, 50, &mut usage_bytes);
        if write > 0 {
            encode_u64(4, write, &mut usage_bytes);
        }
        if read > 0 {
            encode_u64(5, read, &mut usage_bytes);
        }
        if let Some(p) = provider {
            encode_u64(6, p, &mut usage_bytes);
        }
        encode_str(11, resp_id, &mut usage_bytes);
        let mut chat_bytes = Vec::new();
        encode_bytes(4, &usage_bytes, &mut chat_bytes);
        let mut gen_bytes = Vec::new();
        encode_bytes(1, &chat_bytes, &mut gen_bytes);
        gen_bytes
    };

    for (idx, blob) in [
        make_gen("resp-read-unsupported", 500, 0, None),
        make_gen("resp-write-unsupported", 0, 200, Some(0)),
        make_gen("resp-read-supported", 500, 0, Some(24)),
    ]
    .into_iter()
    .enumerate()
    {
        conn.execute(
            "INSERT INTO gen_metadata (idx, data) VALUES (?1, ?2)",
            (idx as i64, &blob),
        )
        .unwrap();
    }

    let records = extract_sqlite_usage_records_from_conn(
        &conn,
        "11111111-2222-3333-4444-555555555555",
    )
    .expect("records");
    assert_eq!(records.len(), 3);
    assert_eq!(records[0].uncached, Some(0));
    assert_eq!(records[0].cache_read, Some(500));
    assert!(records[0].partial);
    assert_eq!(records[1].cache_write, Some(200));
    assert!(records[1].partial);
    assert_eq!(records[2].cache_read, Some(500));
    assert!(!records[2].partial);
}

#[test]
fn test_native_usage_fast_path_skips_steps_table_when_dated() {
    // Only create gen_metadata (no steps table) — proves native dated usage extraction
    // does not touch the steps table at all.
    let conn = Connection::open_in_memory().expect("open memory db");
    conn.execute_batch("CREATE TABLE gen_metadata (idx INTEGER PRIMARY KEY, data BLOB);")
        .expect("create gen_metadata");

    let mut usage_bytes = Vec::new();
    encode_u64(2, 420, &mut usage_bytes);
    encode_u64(3, 80, &mut usage_bytes);
    encode_u64(6, 24, &mut usage_bytes);
    encode_str(11, "resp-fast-path", &mut usage_bytes);

    let mut csm_bytes = Vec::new();
    encode_bytes(4, &encode_timestamp(1776429002, 0), &mut csm_bytes);

    let mut chat_bytes = Vec::new();
    encode_bytes(4, &usage_bytes, &mut chat_bytes);
    encode_bytes(9, &csm_bytes, &mut chat_bytes);

    let mut gen_bytes = Vec::new();
    encode_bytes(1, &chat_bytes, &mut gen_bytes);
    encode_u64(2, 1, &mut gen_bytes);

    conn.execute("INSERT INTO gen_metadata (idx, data) VALUES (0, ?1)", [&gen_bytes])
        .unwrap();

    let records = extract_sqlite_usage_records_from_conn(
        &conn,
        "11111111-2222-3333-4444-555555555555",
    )
    .expect("must succeed without querying steps");
    assert_eq!(records.len(), 1);
    assert_eq!(records[0].uncached, Some(420));
    assert_eq!(records[0].output, Some(80));
    assert_eq!(records[0].time_basis, "request-start");
}

#[test]
fn test_context_window_breakdown_decoding() {
    let tmp_path = std::env::temp_dir().join(format!(
        "pulse_accel_ctx_breakdown_{}.db",
        std::process::id()
    ));
    let _ = std::fs::remove_file(&tmp_path);
    let db_path_str = tmp_path.to_str().unwrap();

    let conn = Connection::open(&tmp_path).expect("open temp db");
    conn.execute_batch(
        "CREATE TABLE trajectory_metadata_blob (id TEXT PRIMARY KEY, data BLOB);
         CREATE TABLE steps (idx INTEGER PRIMARY KEY, step_type INTEGER, status INTEGER, metadata BLOB, step_payload BLOB);
         CREATE TABLE gen_metadata (idx INTEGER PRIMARY KEY, data BLOB);",
    )
    .expect("create tables");

    let mut bd_bytes = Vec::new();
    let mut tool_item1 = Vec::new();
    encode_str(1, "secret_tool_name_do_not_leak", &mut tool_item1);
    encode_u64(3, 9000, &mut tool_item1);
    let mut tool_item2 = Vec::new();
    encode_str(1, "another_tool", &mut tool_item2);
    encode_u64(3, 9200, &mut tool_item2);
    let mut sec_tools = Vec::new();
    encode_str(1, "Tools", &mut sec_tools);
    encode_u64(2, 2, &mut sec_tools);
    encode_u64(3, 1, &mut sec_tools);
    encode_u64(4, 18200, &mut sec_tools);
    encode_bytes(5, &tool_item1, &mut sec_tools);
    encode_bytes(5, &tool_item2, &mut sec_tools);
    encode_bytes(1, &sec_tools, &mut bd_bytes);

    let mut sec_sys = Vec::new();
    encode_str(1, "System Prompt", &mut sec_sys);
    encode_u64(2, 1, &mut sec_sys);
    encode_u64(3, 1, &mut sec_sys);
    encode_u64(4, 12800, &mut sec_sys);
    encode_bytes(1, &sec_sys, &mut bd_bytes);

    let mut sec_chat = Vec::new();
    encode_str(1, "Chat Messages", &mut sec_chat);
    encode_u64(2, 7, &mut sec_chat);
    encode_u64(4, 215567, &mut sec_chat);
    for (lbl, tok) in [
        ("266: CHECKPOINT", 6767u64),
        ("0: USER_INPUT", 12400),
        ("267: PLANNER_RESPONSE", 45200),
        ("268: GENERIC", 148000),
        ("269: SYSTEM_MESSAGE", 2200),
        ("270: ERROR_MESSAGE", 1000),
    ] {
        let mut item = Vec::new();
        encode_str(1, lbl, &mut item);
        encode_u64(3, tok, &mut item);
        encode_bytes(5, &item, &mut sec_chat);
    }
    encode_bytes(1, &sec_chat, &mut bd_bytes);
    encode_u64(2, 246567, &mut bd_bytes);

    let mut cw_bytes = Vec::new();
    encode_u64(1, 246567, &mut cw_bytes);
    encode_bytes(3, &bd_bytes, &mut cw_bytes);
    encode_u64(4, 512000, &mut cw_bytes);

    let mut csm_bytes = Vec::new();
    encode_bytes(4, &encode_timestamp(1776429002, 0), &mut csm_bytes);
    encode_bytes(10, &cw_bytes, &mut csm_bytes);

    let mut usage_bytes = Vec::new();
    encode_u64(2, 1000, &mut usage_bytes);
    encode_u64(3, 250, &mut usage_bytes);
    let mut chat_model_bytes = Vec::new();
    encode_bytes(4, &usage_bytes, &mut chat_model_bytes);
    encode_bytes(9, &csm_bytes, &mut chat_model_bytes);
    let mut gen_bytes = Vec::new();
    encode_bytes(1, &chat_model_bytes, &mut gen_bytes);

    conn.execute("INSERT INTO gen_metadata (idx, data) VALUES (0, ?1)", [&gen_bytes])
        .unwrap();
    conn.execute("INSERT INTO gen_metadata (idx, data) VALUES (1, ?1)", [&gen_bytes])
        .unwrap();
    drop(conn);

    let side_json = read_sqlite_context_breakdown_json(db_path_str).expect("breakdown json");
    assert!(!side_json.contains("secret_tool_name_do_not_leak"));
    let side: Value = serde_json::from_str(&side_json).unwrap();
    assert_eq!(side["estimatedTokensUsed"], 246567);
    assert_eq!(side["maxContextTokens"], 512000);
    let bd = &side["breakdown"];
    assert_eq!(bd["instructionsAndToolsTokens"], 31000);
    assert_eq!(bd["conversationTokens"], 215567);
    assert_eq!(bd["totalTokens"], 246567);
    let sections = bd["overheadSections"].as_array().unwrap();
    assert_eq!(sections.len(), 2);
    assert_eq!(sections[0]["key"], "tools");
    assert_eq!(sections[0]["tokens"], 18200);
    assert_eq!(sections[0]["itemCount"], 2);
    assert_eq!(sections[1]["key"], "system_prompt");
    assert_eq!(sections[1]["tokens"], 12800);
    let conv = &bd["conversation"];
    assert_eq!(conv["userTokens"], 12400);
    assert_eq!(conv["assistantTokens"], 45200);
    assert_eq!(conv["toolTokens"], 148000);
    assert_eq!(conv["systemTokens"], 2200);
    assert_eq!(conv["checkpointTokens"], 6767);
    assert_eq!(conv["errorTokens"], 1000);
    assert_eq!(conv["messageCount"], 6);
    assert_eq!(conv["checkpointCount"], 1);

    let traj_json = read_sqlite_trajectory_json(
        db_path_str,
        "11111111-2222-3333-4444-555555555555",
        false,
    )
    .expect("traj json");
    let traj: Value = serde_json::from_str(&traj_json).unwrap();
    let gens = traj["trajectory"]["generatorMetadata"].as_array().unwrap();
    assert_eq!(gens.len(), 2);
    assert!(
        gens[0]["chatModel"]["chatStartMetadata"]["contextWindowMetadata"]["breakdown"].is_null()
    );
    assert_eq!(
        gens[1]["chatModel"]["chatStartMetadata"]["contextWindowMetadata"]["breakdown"]
            ["totalTokens"],
        246567
    );

    let _ = std::fs::remove_file(&tmp_path);
}

#[test]
fn test_sqlite_trajectory_max_step_idx_gaps_and_empty() {
    let cid = "11111111-2222-3333-4444-555555555555";
    let conn = Connection::open_in_memory().expect("open memory db");
    conn.execute_batch(
        "CREATE TABLE trajectory_metadata_blob (id TEXT PRIMARY KEY, data BLOB);
         CREATE TABLE steps (idx INTEGER PRIMARY KEY, step_type INTEGER, status INTEGER, metadata BLOB, step_payload BLOB);
         CREATE TABLE gen_metadata (idx INTEGER PRIMARY KEY, data BLOB);",
    )
    .expect("create tables");

    let empty_json = crate::sqlite::trajectory_project::read_sqlite_trajectory_from_conn(&conn, cid, false)
        .expect("empty traj json");
    let empty_val: Value = serde_json::from_str(&empty_json).unwrap();
    assert_eq!(empty_val["numTotalSteps"], 0);
    assert!(empty_val.get("maxStepIdx").is_none());

    for idx in [0i64, 5, 42] {
        conn.execute(
            "INSERT INTO steps (idx, step_type, status, metadata, step_payload) VALUES (?1, 14, 3, NULL, NULL)",
            [idx],
        )
        .unwrap();
    }
    let gap_json = crate::sqlite::trajectory_project::read_sqlite_trajectory_from_conn(&conn, cid, false)
        .expect("gap traj json");
    let gap_val: Value = serde_json::from_str(&gap_json).unwrap();
    assert_eq!(gap_val["numTotalSteps"], 3);
    assert_eq!(gap_val["maxStepIdx"], 42);
}
