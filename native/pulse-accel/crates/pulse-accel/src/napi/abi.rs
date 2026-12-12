use std::ffi::c_void;
use std::ptr;
use std::sync::OnceLock;

pub type NapiEnv = *mut c_void;
pub type NapiValue = *mut c_void;
pub type NapiCallbackInfo = *mut c_void;
pub type NapiStatus = i32;
pub type NapiCallback = unsafe extern "C" fn(env: NapiEnv, info: NapiCallbackInfo) -> NapiValue;

pub(crate) const NAPI_OK: NapiStatus = 0;

pub(crate) type FnGetCbInfo = unsafe extern "C" fn(
    env: NapiEnv,
    cbinfo: NapiCallbackInfo,
    argc: *mut usize,
    argv: *mut NapiValue,
    this_arg: *mut NapiValue,
    data: *mut *mut c_void,
) -> NapiStatus;

pub(crate) type FnGetValueStringUtf8 = unsafe extern "C" fn(
    env: NapiEnv,
    value: NapiValue,
    buf: *mut u8,
    bufsize: usize,
    result: *mut usize,
) -> NapiStatus;

pub(crate) type FnGetValueBool =
    unsafe extern "C" fn(env: NapiEnv, value: NapiValue, result: *mut bool) -> NapiStatus;

pub(crate) type FnGetValueDouble =
    unsafe extern "C" fn(env: NapiEnv, value: NapiValue, result: *mut f64) -> NapiStatus;

pub(crate) type FnCreateStringUtf8 = unsafe extern "C" fn(
    env: NapiEnv,
    str_ptr: *const u8,
    length: usize,
    result: *mut NapiValue,
) -> NapiStatus;

pub(crate) type FnGetNull =
    unsafe extern "C" fn(env: NapiEnv, result: *mut NapiValue) -> NapiStatus;

pub(crate) type FnGetAndClearLastException =
    unsafe extern "C" fn(env: NapiEnv, result: *mut NapiValue) -> NapiStatus;

pub(crate) type FnSetNamedProperty = unsafe extern "C" fn(
    env: NapiEnv,
    object: NapiValue,
    utf8name: *const u8,
    value: NapiValue,
) -> NapiStatus;

pub(crate) type FnCreateFunction = unsafe extern "C" fn(
    env: NapiEnv,
    utf8name: *const u8,
    length: usize,
    cb: NapiCallback,
    data: *mut c_void,
    result: *mut NapiValue,
) -> NapiStatus;

#[derive(Clone, Copy)]
pub(crate) struct NapiApi {
    pub get_cb_info: FnGetCbInfo,
    pub get_value_string_utf8: FnGetValueStringUtf8,
    pub get_value_bool: FnGetValueBool,
    pub get_value_double: Option<FnGetValueDouble>,
    pub create_string_utf8: FnCreateStringUtf8,
    pub get_null: FnGetNull,
    pub get_and_clear_last_exception: Option<FnGetAndClearLastException>,
    pub set_named_property: FnSetNamedProperty,
    pub create_function: FnCreateFunction,
}

static NAPI_API: OnceLock<Option<NapiApi>> = OnceLock::new();

#[cfg(windows)]
#[link(name = "kernel32")]
extern "system" {
    fn GetModuleHandleW(lp_module_name: *const u16) -> *mut c_void;
    fn GetProcAddress(h_module: *mut c_void, lp_proc_name: *const u8) -> *mut c_void;
}

#[cfg(windows)]
unsafe fn resolve_symbol(name: &[u8]) -> *mut c_void {
    let main_mod = GetModuleHandleW(ptr::null());
    if !main_mod.is_null() {
        let addr = GetProcAddress(main_mod, name.as_ptr());
        if !addr.is_null() {
            return addr;
        }
    }
    const NODE_DLL: [u16; 9] = [
        b'n' as u16, b'o' as u16, b'd' as u16, b'e' as u16, b'.' as u16,
        b'd' as u16, b'l' as u16, b'l' as u16, 0,
    ];
    const LIBNODE_DLL: [u16; 12] = [
        b'l' as u16, b'i' as u16, b'b' as u16, b'n' as u16, b'o' as u16, b'd' as u16,
        b'e' as u16, b'.' as u16, b'd' as u16, b'l' as u16, b'l' as u16, 0,
    ];
    const ELECTRON_DLL: [u16; 13] = [
        b'e' as u16, b'l' as u16, b'e' as u16, b'c' as u16, b't' as u16, b'r' as u16,
        b'o' as u16, b'n' as u16, b'.' as u16, b'd' as u16, b'l' as u16, b'l' as u16, 0,
    ];
    for dll in [NODE_DLL.as_ptr(), LIBNODE_DLL.as_ptr(), ELECTRON_DLL.as_ptr()] {
        let dll_mod = GetModuleHandleW(dll);
        if !dll_mod.is_null() {
            let addr = GetProcAddress(dll_mod, name.as_ptr());
            if !addr.is_null() {
                return addr;
            }
        }
    }
    ptr::null_mut()
}

#[cfg(unix)]
extern "C" {
    fn dlsym(handle: *mut c_void, symbol: *const u8) -> *mut c_void;
}

#[cfg(unix)]
unsafe fn resolve_symbol(name: &[u8]) -> *mut c_void {
    #[cfg(target_os = "macos")]
    const RTLD_DEFAULT: *mut c_void = -2isize as *mut c_void;
    #[cfg(not(target_os = "macos"))]
    const RTLD_DEFAULT: *mut c_void = ptr::null_mut();

    dlsym(RTLD_DEFAULT, name.as_ptr())
}

pub(crate) fn api() -> Option<&'static NapiApi> {
    NAPI_API
        .get_or_init(|| unsafe {
            let p_get_cb_info = resolve_symbol(b"napi_get_cb_info\0");
            let p_get_str = resolve_symbol(b"napi_get_value_string_utf8\0");
            let p_get_bool = resolve_symbol(b"napi_get_value_bool\0");
            let p_get_double = resolve_symbol(b"napi_get_value_double\0");
            let p_create_str = resolve_symbol(b"napi_create_string_utf8\0");
            let p_get_null = resolve_symbol(b"napi_get_null\0");
            let p_clear_exc = resolve_symbol(b"napi_get_and_clear_last_exception\0");
            let p_set_prop = resolve_symbol(b"napi_set_named_property\0");
            let p_create_fn = resolve_symbol(b"napi_create_function\0");

            if p_get_cb_info.is_null()
                || p_get_str.is_null()
                || p_get_bool.is_null()
                || p_create_str.is_null()
                || p_get_null.is_null()
                || p_set_prop.is_null()
                || p_create_fn.is_null()
            {
                return None;
            }

            Some(NapiApi {
                get_cb_info: std::mem::transmute::<*mut c_void, FnGetCbInfo>(p_get_cb_info),
                get_value_string_utf8: std::mem::transmute::<*mut c_void, FnGetValueStringUtf8>(
                    p_get_str,
                ),
                get_value_bool: std::mem::transmute::<*mut c_void, FnGetValueBool>(p_get_bool),
                get_value_double: if p_get_double.is_null() {
                    None
                } else {
                    Some(std::mem::transmute::<*mut c_void, FnGetValueDouble>(
                        p_get_double,
                    ))
                },
                create_string_utf8: std::mem::transmute::<*mut c_void, FnCreateStringUtf8>(
                    p_create_str,
                ),
                get_null: std::mem::transmute::<*mut c_void, FnGetNull>(p_get_null),
                get_and_clear_last_exception: if p_clear_exc.is_null() {
                    None
                } else {
                    Some(std::mem::transmute::<
                        *mut c_void,
                        FnGetAndClearLastException,
                    >(p_clear_exc))
                },
                set_named_property: std::mem::transmute::<*mut c_void, FnSetNamedProperty>(
                    p_set_prop,
                ),
                create_function: std::mem::transmute::<*mut c_void, FnCreateFunction>(p_create_fn),
            })
        })
        .as_ref()
}
