use std::panic::{catch_unwind, AssertUnwindSafe};
use std::ptr;

use pulse_core::shared_cache::release_shared_cache_conn;

use crate::ledger::{
    query_usage_ledger_summary_json, read_ledger_shared_project_summaries_arc,
    release_ledger_mem_cache, release_project_mem_cache,
};
use crate::log_rotator::rotate_log_tail_json;
#[cfg(feature = "dev-sanitizer")]
use crate::sanitizer_accel::{audit_open_source_privacy_json, sync_and_audit_open_source_json};
use crate::snapshot_diff::diff_session_snapshots_json;
use crate::sqlite::{
    extract_sqlite_usage_records_json, read_sqlite_context_breakdown_json,
    read_sqlite_conversation_meta_json, read_sqlite_conversation_summaries_json,
    read_sqlite_trajectory_json_budgeted,
};
use crate::svg_compiler::coalesce_swimlanes_json;
use crate::transcript_scan::scan_transcript_file_json;
use crate::win32_discovery::discover_win32_processes_json;

use super::abi::{api, NapiCallback, NapiCallbackInfo, NapiEnv, NapiValue, NAPI_OK};
use super::args::{
    export_fn, extract_bool_arg, extract_non_negative_u64_arg, extract_optional_usize_arg,
    extract_utf8_arg, js_null, js_string_or_null, run_single_json_arg_arc_cb,
    run_single_json_arg_cb,
};

unsafe extern "C" fn cb_extract_sqlite_usage_records_json(
    env: NapiEnv,
    info: NapiCallbackInfo,
) -> NapiValue {
    let Some(napi) = api() else {
        return ptr::null_mut();
    };
    let result = catch_unwind(AssertUnwindSafe(|| {
        let mut argc: usize = 2;
        let mut argv: [NapiValue; 2] = [ptr::null_mut(); 2];
        if (napi.get_cb_info)(
            env,
            info,
            &mut argc,
            argv.as_mut_ptr(),
            ptr::null_mut(),
            ptr::null_mut(),
        ) != NAPI_OK
            || argc < 2
        {
            return None;
        }
        let db_path = extract_utf8_arg(napi, env, argv[0])?;
        let conversation_id = extract_utf8_arg(napi, env, argv[1])?;
        extract_sqlite_usage_records_json(&db_path, &conversation_id)
    }));
    match result {
        Ok(opt) => js_string_or_null(napi, env, opt),
        Err(_) => js_null(napi, env),
    }
}

unsafe extern "C" fn cb_read_sqlite_trajectory_json(
    env: NapiEnv,
    info: NapiCallbackInfo,
) -> NapiValue {
    let Some(napi) = api() else {
        return ptr::null_mut();
    };
    let result = catch_unwind(AssertUnwindSafe(|| {
        let mut argc: usize = 4;
        let mut argv: [NapiValue; 4] = [ptr::null_mut(); 4];
        if (napi.get_cb_info)(
            env,
            info,
            &mut argc,
            argv.as_mut_ptr(),
            ptr::null_mut(),
            ptr::null_mut(),
        ) != NAPI_OK
            || argc < 2
        {
            return None;
        }
        let db_path = extract_utf8_arg(napi, env, argv[0])?;
        let conversation_id = extract_utf8_arg(napi, env, argv[1])?;
        let timeline_enabled = if argc >= 3 {
            extract_bool_arg(napi, env, argv[2])
        } else {
            false
        };
        let max_output_bytes = if argc >= 4 {
            extract_optional_usize_arg(napi, env, argv[3])
        } else {
            None
        };
        read_sqlite_trajectory_json_budgeted(
            &db_path,
            &conversation_id,
            timeline_enabled,
            max_output_bytes,
        )
    }));
    match result {
        Ok(opt) => js_string_or_null(napi, env, opt),
        Err(_) => js_null(napi, env),
    }
}

unsafe extern "C" fn cb_read_sqlite_conversation_meta_json(
    env: NapiEnv,
    info: NapiCallbackInfo,
) -> NapiValue {
    let Some(napi) = api() else {
        return ptr::null_mut();
    };
    let result = catch_unwind(AssertUnwindSafe(|| {
        let mut argc: usize = 2;
        let mut argv: [NapiValue; 2] = [ptr::null_mut(); 2];
        if (napi.get_cb_info)(
            env,
            info,
            &mut argc,
            argv.as_mut_ptr(),
            ptr::null_mut(),
            ptr::null_mut(),
        ) != NAPI_OK
            || argc < 2
        {
            return None;
        }
        let db_path = extract_utf8_arg(napi, env, argv[0])?;
        let conversation_id = extract_utf8_arg(napi, env, argv[1])?;
        read_sqlite_conversation_meta_json(&db_path, &conversation_id)
    }));
    match result {
        Ok(opt) => js_string_or_null(napi, env, opt),
        Err(_) => js_null(napi, env),
    }
}

unsafe extern "C" fn cb_read_sqlite_conversation_summaries_json(
    env: NapiEnv,
    info: NapiCallbackInfo,
) -> NapiValue {
    run_single_json_arg_cb(env, info, read_sqlite_conversation_summaries_json)
}

unsafe extern "C" fn cb_read_sqlite_context_breakdown_json(
    env: NapiEnv,
    info: NapiCallbackInfo,
) -> NapiValue {
    run_single_json_arg_cb(env, info, read_sqlite_context_breakdown_json)
}

unsafe extern "C" fn cb_diff_session_snapshots_json(
    env: NapiEnv,
    info: NapiCallbackInfo,
) -> NapiValue {
    run_single_json_arg_cb(env, info, diff_session_snapshots_json)
}

unsafe extern "C" fn cb_query_usage_ledger_summary_json(
    env: NapiEnv,
    info: NapiCallbackInfo,
) -> NapiValue {
    run_single_json_arg_cb(env, info, query_usage_ledger_summary_json)
}

unsafe extern "C" fn cb_read_ledger_shared_project_summaries_json(
    env: NapiEnv,
    info: NapiCallbackInfo,
) -> NapiValue {
    run_single_json_arg_arc_cb(env, info, read_ledger_shared_project_summaries_arc)
}

/// Releases native in-memory ledger, project, and pooled SQLite shared-cache handles
/// (`soft` keeps ledger snapshot + stamps; `full` clears all).
pub fn release_native_caches_json(mode: &str) -> Option<String> {
    let mode = mode.trim();
    if mode != "soft" && mode != "full" {
        return None;
    }
    let ledger_cleared = release_ledger_mem_cache(mode);
    let project_cleared = release_project_mem_cache();
    let shared_cache_closed = release_shared_cache_conn();
    Some(format!(
        r#"{{"released":true,"mode":"{mode}","ledgerCleared":{ledger_cleared},"projectCleared":{project_cleared},"sharedCacheClosed":{shared_cache_closed}}}"#
    ))
}

unsafe extern "C" fn cb_release_native_caches_json(
    env: NapiEnv,
    info: NapiCallbackInfo,
) -> NapiValue {
    run_single_json_arg_cb(env, info, release_native_caches_json)
}

#[cfg(feature = "dev-sanitizer")]
unsafe extern "C" fn cb_audit_open_source_privacy_json(
    env: NapiEnv,
    info: NapiCallbackInfo,
) -> NapiValue {
    run_single_json_arg_cb(env, info, audit_open_source_privacy_json)
}

#[cfg(feature = "dev-sanitizer")]
unsafe extern "C" fn cb_sync_and_audit_open_source_json(
    env: NapiEnv,
    info: NapiCallbackInfo,
) -> NapiValue {
    run_single_json_arg_cb(env, info, sync_and_audit_open_source_json)
}

unsafe extern "C" fn cb_coalesce_swimlanes_json(
    env: NapiEnv,
    info: NapiCallbackInfo,
) -> NapiValue {
    run_single_json_arg_cb(env, info, |arg| coalesce_swimlanes_json(arg).ok())
}

unsafe extern "C" fn cb_scan_transcript_file_json(
    env: NapiEnv,
    info: NapiCallbackInfo,
) -> NapiValue {
    run_single_json_arg_cb(env, info, |arg| scan_transcript_file_json(arg).ok())
}

unsafe extern "C" fn cb_discover_win32_processes_json(
    env: NapiEnv,
    _info: NapiCallbackInfo,
) -> NapiValue {
    let Some(napi) = api() else {
        return ptr::null_mut();
    };
    let result = catch_unwind(AssertUnwindSafe(|| discover_win32_processes_json().ok()));
    match result {
        Ok(opt) => js_string_or_null(napi, env, opt),
        Err(_) => js_null(napi, env),
    }
}

unsafe extern "C" fn cb_rotate_log_tail_json(env: NapiEnv, info: NapiCallbackInfo) -> NapiValue {
    let Some(napi) = api() else {
        return ptr::null_mut();
    };
    let result = catch_unwind(AssertUnwindSafe(|| {
        let mut argc: usize = 3;
        let mut argv: [NapiValue; 3] = [ptr::null_mut(); 3];
        if (napi.get_cb_info)(
            env,
            info,
            &mut argc,
            argv.as_mut_ptr(),
            ptr::null_mut(),
            ptr::null_mut(),
        ) != NAPI_OK
            || argc < 3
        {
            return None;
        }
        let log_path = extract_utf8_arg(napi, env, argv[0])?;
        let max_bytes = extract_non_negative_u64_arg(napi, env, argv[1])?;
        let keep_lines_u64 = extract_non_negative_u64_arg(napi, env, argv[2])?;
        let keep_lines = usize::try_from(keep_lines_u64).unwrap_or(usize::MAX);
        rotate_log_tail_json(&log_path, max_bytes, keep_lines)
    }));
    match result {
        Ok(opt) => js_string_or_null(napi, env, opt),
        Err(_) => js_null(napi, env),
    }
}

const LIVE_EXPORTS: &[(&[u8], NapiCallback)] = &[
    (b"extractSqliteUsageRecordsJson\0", cb_extract_sqlite_usage_records_json),
    (b"readSqliteTrajectoryJson\0", cb_read_sqlite_trajectory_json),
    (b"readSqliteConversationMetaJson\0", cb_read_sqlite_conversation_meta_json),
    (b"readSqliteConversationSummariesJson\0", cb_read_sqlite_conversation_summaries_json),
    (b"readSqliteContextBreakdownJson\0", cb_read_sqlite_context_breakdown_json),
    (b"diffSessionSnapshotsJson\0", cb_diff_session_snapshots_json),
    (b"queryUsageLedgerSummaryJson\0", cb_query_usage_ledger_summary_json),
    (b"readLedgerSharedProjectSummariesJson\0", cb_read_ledger_shared_project_summaries_json),
    (b"releaseNativeCachesJson\0", cb_release_native_caches_json),
    (b"rotateLogTailJson\0", cb_rotate_log_tail_json),
    (b"coalesceSwimlanesJson\0", cb_coalesce_swimlanes_json),
    (b"discoverWin32ProcessesJson\0", cb_discover_win32_processes_json),
    (b"scanTranscriptFileJson\0", cb_scan_transcript_file_json),
    #[cfg(feature = "dev-sanitizer")]
    (b"auditOpenSourcePrivacyJson\0", cb_audit_open_source_privacy_json),
    #[cfg(feature = "dev-sanitizer")]
    (b"syncAndAuditOpenSourceJson\0", cb_sync_and_audit_open_source_json),
];

#[no_mangle]
pub unsafe extern "C" fn napi_register_module_v1(env: NapiEnv, exports: NapiValue) -> NapiValue {
    let _ = catch_unwind(AssertUnwindSafe(|| {
        if let Some(napi) = api() {
            for &(name, cb) in LIVE_EXPORTS {
                export_fn(napi, env, exports, name, cb);
            }
        }
    }));
    exports
}

#[cfg(test)]
mod tests {
    use super::release_native_caches_json;
    use crate::ledger::types::CACHE_TEST_LOCK;
    use serde_json::Value;

    #[test]
    fn test_release_native_caches_json_contract() {
        let _lock = CACHE_TEST_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        assert!(release_native_caches_json("invalid").is_none());

        let soft: Value =
            serde_json::from_str(&release_native_caches_json("soft").unwrap()).unwrap();
        assert_eq!(soft["released"], true);
        assert_eq!(soft["mode"], "soft");
        assert!(soft["ledgerCleared"].is_boolean());
        assert!(soft["projectCleared"].is_boolean());
        assert!(soft["sharedCacheClosed"].is_boolean());

        let full: Value =
            serde_json::from_str(&release_native_caches_json("full").unwrap()).unwrap();
        assert_eq!(full["released"], true);
        assert_eq!(full["mode"], "full");
        assert!(full["ledgerCleared"].is_boolean());
        assert!(full["projectCleared"].is_boolean());
        assert!(full["sharedCacheClosed"].is_boolean());
    }
}
