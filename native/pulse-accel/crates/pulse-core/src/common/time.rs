use std::time::{SystemTime, UNIX_EPOCH};

/// JavaScript `Number.MAX_SAFE_INTEGER` (`2^53 - 1`).
pub const MAX_SAFE_INT_U64: u64 = 9_007_199_254_740_991;
pub const MAX_SAFE_INT_I64: i64 = 9_007_199_254_740_991;

/// Current wall-clock epoch time in milliseconds.
pub fn now_epoch_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .ok()
        .and_then(|d| i64::try_from(d.as_millis()).ok())
        .unwrap_or(0)
}

/// Howard Hinnant's civil-from-days algorithm (`days` since 1970-01-01 -> `(year, month, day)`).
#[inline]
pub fn civil_from_days(z: i64) -> (i64, u32, u32) {
    let z = z + 719_468;
    let era = if z >= 0 { z } else { z - 146_096 } / 146_097;
    let doe = (z - era * 146_097) as u64;
    let yoe = (doe - doe / 1_460 + doe / 36_524 - doe / 146_096) / 365;
    let y = (yoe as i64) + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    let y = y + if m <= 2 { 1 } else { 0 };
    (y, m as u32, d as u32)
}

/// Howard Hinnant's days-from-civil algorithm (`(year, month, day)` -> days since 1970-01-01).
#[inline]
pub fn days_from_civil(y: i64, m: u32, d: u32) -> i64 {
    let y = y - if m <= 2 { 1 } else { 0 };
    let era = if y >= 0 { y } else { y - 399 } / 400;
    let yoe = (y - era * 400) as u64;
    let m = m as u64;
    let d = d as u64;
    let doy = (153 * (if m > 2 { m - 3 } else { m + 9 }) + 2) / 5 + d - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    era * 146_097 + (doe as i64) - 719_468
}

/// Packs `(year, month, day)` into a sortable `u32` key (`0..=9999` fits in 14 bits).
#[inline]
pub fn pack_ymd(y: i64, m: u32, d: u32) -> u32 {
    ((y as u32) << 9) | (m << 5) | d
}

/// Unpacks a `u32` key created by [`pack_ymd`].
#[inline]
pub fn unpack_ymd(packed: u32) -> (i64, u32, u32) {
    let y = (packed >> 9) as i64;
    let m = (packed >> 5) & 0x0F;
    let d = packed & 0x1F;
    (y, m, d)
}

/// Stack-formatted ASCII `YYYY-MM-DD` date buffer (zero heap allocation).
#[inline]
pub fn format_date_buf(y: i64, m: u32, d: u32) -> [u8; 10] {
    let y = y as u32;
    [
        b'0' + ((y / 1000) % 10) as u8,
        b'0' + ((y / 100) % 10) as u8,
        b'0' + ((y / 10) % 10) as u8,
        b'0' + (y % 10) as u8,
        b'-',
        b'0' + ((m / 10) % 10) as u8,
        b'0' + (m % 10) as u8,
        b'-',
        b'0' + ((d / 10) % 10) as u8,
        b'0' + (d % 10) as u8,
    ]
}

/// Formats `(year, month, day)` as `"YYYY-MM-DD"`.
#[inline]
pub fn format_date_ymd(y: i64, m: u32, d: u32) -> String {
    let buf = format_date_buf(y, m, d);
    // SAFETY: `format_date_buf` only writes ASCII digits and `-`.
    unsafe { String::from_utf8_unchecked(buf.to_vec()) }
}

/// Parses `"YYYY-MM-DD"` into `(year, month, day)`.
pub fn parse_yyyy_mm_dd(s: &str) -> Option<(i64, u32, u32)> {
    let b = s.as_bytes();
    if b.len() != 10 || b[4] != b'-' || b[7] != b'-' {
        return None;
    }
    let y: i64 = s[0..4].parse().ok()?;
    let m: u32 = s[5..7].parse().ok()?;
    let d: u32 = s[8..10].parse().ok()?;
    if !(1..=12).contains(&m) || !(1..=31).contains(&d) {
        return None;
    }
    Some((y, m, d))
}

/// Returns ISO Monday (`YYYY-MM-DD`) of the week containing `today`.
pub fn week_start(today: &str) -> Option<String> {
    let (y, m, d) = parse_yyyy_mm_dd(today)?;
    let days = days_from_civil(y, m, d);
    let offset = (days + 3).rem_euclid(7);
    let (wy, wm, wd) = civil_from_days(days - offset);
    Some(format_date_ymd(wy, wm, wd))
}

/// Formats epoch milliseconds as `"YYYY-MM-DDTHH:MM:SS.mmmZ"`.
pub fn format_iso_utc(now_ms: i64) -> Option<String> {
    let secs = now_ms.div_euclid(1000);
    let millis = now_ms.rem_euclid(1000);
    let days = secs.div_euclid(86_400);
    let rem = secs.rem_euclid(86_400);
    let hour = rem / 3_600;
    let min = (rem % 3_600) / 60;
    let sec = rem % 60;
    let (y, m, d) = civil_from_days(days);
    if !(0..=9999).contains(&y) {
        return None;
    }
    Some(format!(
        "{y:04}-{m:02}-{d:02}T{hour:02}:{min:02}:{sec:02}.{millis:03}Z"
    ))
}

/// Parses UTC ISO-8601 (`20YY-MM-DDTHH:MM:SS[.frac]Z`) into epoch nanoseconds.
pub fn parse_iso_to_epoch_ns(iso: &str) -> Option<i128> {
    let bytes = iso.as_bytes();
    if bytes.len() < 20
        || &bytes[0..2] != b"20"
        || bytes[4] != b'-'
        || bytes[7] != b'-'
        || bytes[10] != b'T'
        || bytes[13] != b':'
        || bytes[16] != b':'
    {
        return None;
    }
    let year: i64 = iso.get(0..4)?.parse().ok()?;
    let month: u32 = iso.get(5..7)?.parse().ok()?;
    let day: u32 = iso.get(8..10)?.parse().ok()?;
    let hour: u32 = iso.get(11..13)?.parse().ok()?;
    let minute: u32 = iso.get(14..16)?.parse().ok()?;
    let second: u32 = iso.get(17..19)?.parse().ok()?;
    if !(1..=12).contains(&month)
        || !(1..=31).contains(&day)
        || hour > 23
        || minute > 59
        || second > 60
    {
        return None;
    }

    let mut nanos_sub: i128 = 0;
    if bytes[19] == b'.' {
        let rest = &bytes[20..];
        let mut digits = 0u32;
        for &b in rest {
            if b.is_ascii_digit() {
                if digits < 9 {
                    nanos_sub = nanos_sub * 10 + (b - b'0') as i128;
                    digits += 1;
                }
            } else {
                break;
            }
        }
        while digits > 0 && digits < 9 {
            nanos_sub *= 10;
            digits += 1;
        }
    }

    let days = days_from_civil(year, month, day);
    let total_secs = days * 86_400 + (hour * 3_600 + minute * 60 + second) as i64;
    let epoch_ns = (total_secs as i128) * 1_000_000_000 + nanos_sub;
    if epoch_ns >= 0 {
        Some(epoch_ns)
    } else {
        None
    }
}

/// Parses UTC ISO-8601 into epoch milliseconds.
pub fn parse_iso_to_epoch_ms(iso: &str) -> Option<i64> {
    parse_iso_to_epoch_ns(iso).map(|ns| (ns / 1_000_000) as i64)
}

/// Parses flexible ISO-8601 timestamps (allowing space separator and `Z`/`+HH:MM`/`-HHMM` offsets)
/// into epoch milliseconds.
pub fn parse_iso_flexible_ms(s: &str) -> Option<i64> {
    let s = s.trim();
    let b = s.as_bytes();
    if b.len() < 19
        || b[4] != b'-'
        || b[7] != b'-'
        || (b[10] != b'T' && b[10] != b' ')
        || b[13] != b':'
        || b[16] != b':'
    {
        return None;
    }
    let year: i64 = s.get(0..4)?.parse().ok()?;
    let month: u32 = s.get(5..7)?.parse().ok()?;
    let day: u32 = s.get(8..10)?.parse().ok()?;
    let hour: i64 = s.get(11..13)?.parse().ok()?;
    let min: i64 = s.get(14..16)?.parse().ok()?;
    let sec: i64 = s.get(17..19)?.parse().ok()?;
    if !(1..=12).contains(&month) || !(1..=31).contains(&day) || hour > 23 || min > 59 || sec > 59 {
        return None;
    }
    let mut idx = 19;
    let mut millis: i64 = 0;
    if idx < b.len() && b[idx] == b'.' {
        idx += 1;
        let frac_start = idx;
        while idx < b.len() && b[idx].is_ascii_digit() {
            idx += 1;
        }
        let frac = &s[frac_start..idx];
        if frac.is_empty() {
            return None;
        }
        let mut mul = 100i64;
        for d in frac.bytes().take(3) {
            millis += ((d - b'0') as i64) * mul;
            mul /= 10;
        }
    }
    let mut tz_offset_ms: i64 = 0;
    if idx < b.len() {
        if b[idx] == b'Z' || b[idx] == b'z' {
            idx += 1;
        } else if b[idx] == b'+' || b[idx] == b'-' {
            let sign = if b[idx] == b'+' { 1i64 } else { -1i64 };
            idx += 1;
            let tz_h: i64 = s.get(idx..idx + 2)?.parse().ok()?;
            idx += 2;
            if idx < b.len() && b[idx] == b':' {
                idx += 1;
            }
            let tz_m: i64 = if idx + 2 <= b.len() {
                let v = s.get(idx..idx + 2)?.parse().ok()?;
                idx += 2;
                v
            } else {
                0
            };
            if tz_h > 23 || tz_m > 59 {
                return None;
            }
            tz_offset_ms = sign * ((tz_h * 60 + tz_m) * 60_000);
        }
    }
    if idx != b.len() {
        return None;
    }
    let days = days_from_civil(year, month, day);
    let secs = days * 86_400 + hour * 3_600 + min * 60 + sec;
    Some(secs * 1_000 + millis - tz_offset_ms)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn civil_week_and_iso_helpers_match_expected() {
        assert_eq!(civil_from_days(0), (1970, 1, 1));
        assert_eq!(days_from_civil(1970, 1, 1), 0);
        assert_eq!(civil_from_days(days_from_civil(2024, 2, 29)), (2024, 2, 29));
        assert_eq!(week_start("2026-10-11").as_deref(), Some("2026-10-05"));
        assert_eq!(week_start("2026-01-01").as_deref(), Some("2025-12-29"));
        assert_eq!(
            format_iso_utc(1_791_684_000_000).as_deref(),
            Some("2026-10-11T02:00:00.000Z")
        );
        assert_eq!(
            parse_iso_to_epoch_ms("2026-04-17T12:34:56.789Z"),
            Some(1_776_429_296_789)
        );
        assert_eq!(
            parse_iso_flexible_ms("2026-04-17T20:34:56.789+08:00"),
            Some(1_776_429_296_789)
        );
        let packed = pack_ymd(2026, 12, 31);
        assert_eq!(unpack_ymd(packed), (2026, 12, 31));
    }
}
