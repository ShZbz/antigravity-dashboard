use std::panic::{catch_unwind, AssertUnwindSafe};
use std::ptr;
use std::sync::Arc;

use super::abi::{api, NapiApi, NapiCallback, NapiCallbackInfo, NapiEnv, NapiValue, NAPI_OK};

const MAX_NAPI_UTF8_BYTES: usize = 96 * 1024 * 1024;

pub(crate) unsafe fn js_null(napi: &NapiApi, env: NapiEnv) -> NapiValue {
    let mut out: NapiValue = ptr::null_mut();
    let _ = (napi.get_null)(env, &mut out);
    out
}

pub(crate) unsafe fn js_str_or_null(napi: &NapiApi, env: NapiEnv, val: Option<&str>) -> NapiValue {
    match val {
        Some(s) => {
            let mut out: NapiValue = ptr::null_mut();
            if (napi.create_string_utf8)(env, s.as_ptr(), s.len(), &mut out) == NAPI_OK
                && !out.is_null()
            {
                out
            } else {
                if let Some(clear_exc) = napi.get_and_clear_last_exception {
                    let mut ignored: NapiValue = ptr::null_mut();
                    let _ = clear_exc(env, &mut ignored);
                }
                js_null(napi, env)
            }
        }
        None => js_null(napi, env),
    }
}

pub(crate) unsafe fn js_string_or_null(
    napi: &NapiApi,
    env: NapiEnv,
    val: Option<String>,
) -> NapiValue {
    js_str_or_null(napi, env, val.as_deref())
}

pub(crate) unsafe fn extract_utf8_arg(
    napi: &NapiApi,
    env: NapiEnv,
    val: NapiValue,
) -> Option<String> {
    if val.is_null() {
        return None;
    }
    let mut len: usize = 0;
    if (napi.get_value_string_utf8)(env, val, ptr::null_mut(), 0, &mut len) != NAPI_OK {
        return None;
    }
    let buf_len = len.checked_add(1)?;
    if buf_len > MAX_NAPI_UTF8_BYTES {
        return None;
    }
    let mut buf = Vec::new();
    buf.try_reserve_exact(buf_len).ok()?;
    buf.resize(buf_len, 0);
    let mut written: usize = 0;
    if (napi.get_value_string_utf8)(env, val, buf.as_mut_ptr(), buf_len, &mut written) != NAPI_OK {
        return None;
    }
    buf.truncate(written);
    String::from_utf8(buf).ok()
}

pub(crate) unsafe fn extract_bool_arg(napi: &NapiApi, env: NapiEnv, val: NapiValue) -> bool {
    if val.is_null() {
        return false;
    }
    let mut res = false;
    if (napi.get_value_bool)(env, val, &mut res) == NAPI_OK {
        res
    } else {
        false
    }
}

pub(crate) unsafe fn extract_optional_usize_arg(
    napi: &NapiApi,
    env: NapiEnv,
    val: NapiValue,
) -> Option<usize> {
    if val.is_null() {
        return None;
    }
    let get_double = napi.get_value_double?;
    let mut res: f64 = 0.0;
    if get_double(env, val, &mut res) != NAPI_OK || !res.is_finite() || res <= 0.0 {
        return None;
    }
    let capped = res.min(usize::MAX as f64) as usize;
    if capped > 0 {
        Some(capped)
    } else {
        None
    }
}

pub(crate) unsafe fn extract_non_negative_u64_arg(
    napi: &NapiApi,
    env: NapiEnv,
    val: NapiValue,
) -> Option<u64> {
    if val.is_null() {
        return None;
    }
    let get_double = napi.get_value_double?;
    let mut res: f64 = 0.0;
    if get_double(env, val, &mut res) != NAPI_OK || !res.is_finite() || res < 0.0 {
        return None;
    }
    let floored = res.floor();
    if floored >= u64::MAX as f64 {
        Some(u64::MAX)
    } else {
        Some(floored as u64)
    }
}

pub(crate) unsafe fn run_single_json_arg_cb(
    env: NapiEnv,
    info: NapiCallbackInfo,
    handler: fn(&str) -> Option<String>,
) -> NapiValue {
    let Some(napi) = api() else {
        return ptr::null_mut();
    };
    let result = catch_unwind(AssertUnwindSafe(|| {
        let mut argc: usize = 1;
        let mut argv: [NapiValue; 1] = [ptr::null_mut(); 1];
        if (napi.get_cb_info)(
            env,
            info,
            &mut argc,
            argv.as_mut_ptr(),
            ptr::null_mut(),
            ptr::null_mut(),
        ) != NAPI_OK
            || argc < 1
        {
            return None;
        }
        let arg_json = extract_utf8_arg(napi, env, argv[0])?;
        handler(&arg_json)
    }));
    match result {
        Ok(opt) => js_string_or_null(napi, env, opt),
        Err(_) => js_null(napi, env),
    }
}

pub(crate) unsafe fn run_single_json_arg_arc_cb(
    env: NapiEnv,
    info: NapiCallbackInfo,
    handler: fn(&str) -> Option<Arc<str>>,
) -> NapiValue {
    let Some(napi) = api() else {
        return ptr::null_mut();
    };
    let result = catch_unwind(AssertUnwindSafe(|| {
        let mut argc: usize = 1;
        let mut argv: [NapiValue; 1] = [ptr::null_mut(); 1];
        if (napi.get_cb_info)(
            env,
            info,
            &mut argc,
            argv.as_mut_ptr(),
            ptr::null_mut(),
            ptr::null_mut(),
        ) != NAPI_OK
            || argc < 1
        {
            return None;
        }
        let arg_json = extract_utf8_arg(napi, env, argv[0])?;
        handler(&arg_json)
    }));
    match result {
        Ok(opt) => js_str_or_null(napi, env, opt.as_deref()),
        Err(_) => js_null(napi, env),
    }
}

pub(crate) unsafe fn export_fn(
    napi: &NapiApi,
    env: NapiEnv,
    exports: NapiValue,
    name_with_nul: &[u8],
    cb: NapiCallback,
) {
    let name_len = name_with_nul.len().saturating_sub(1);
    let mut fn_val: NapiValue = ptr::null_mut();
    if (napi.create_function)(
        env,
        name_with_nul.as_ptr(),
        name_len,
        cb,
        ptr::null_mut(),
        &mut fn_val,
    ) == NAPI_OK
        && !fn_val.is_null()
    {
        let _ = (napi.set_named_property)(env, exports, name_with_nul.as_ptr(), fn_val);
    }
}
