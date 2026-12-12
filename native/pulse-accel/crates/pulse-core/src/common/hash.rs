use sha2::{Digest, Sha256};

const HEX_LOWER: &[u8; 16] = b"0123456789abcdef";

#[inline]
pub fn format_hex32(bytes: &[u8; 32]) -> [u8; 64] {
    let mut out = [0u8; 64];
    for (i, &b) in bytes.iter().enumerate() {
        out[i * 2] = HEX_LOWER[(b >> 4) as usize];
        out[i * 2 + 1] = HEX_LOWER[(b & 0x0f) as usize];
    }
    out
}

pub fn sha256_bytes_hex(bytes: &[u8]) -> String {
    let digest: [u8; 32] = Sha256::digest(bytes).into();
    let hex = format_hex32(&digest);
    // SAFETY: `format_hex32` writes only ASCII lowercase hex bytes.
    String::from_utf8(hex.to_vec()).expect("valid ascii hex")
}

#[inline]
pub fn sha256_hex(input: &str) -> String {
    sha256_bytes_hex(input.as_bytes())
}

#[inline]
pub fn is_hex64(s: &str) -> bool {
    s.len() == 64 && s.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))
}

#[inline]
pub fn hex_nibble(b: u8) -> Option<u8> {
    match b {
        b'0'..=b'9' => Some(b - b'0'),
        b'a'..=b'f' => Some(b - b'a' + 10),
        _ => None,
    }
}

pub fn decode_hex64(s: &str) -> Option<[u8; 32]> {
    let bytes = s.as_bytes();
    if bytes.len() != 64 {
        return None;
    }
    let mut out = [0u8; 32];
    for (i, slot) in out.iter_mut().enumerate() {
        let hi = hex_nibble(bytes[i * 2])?;
        let lo = hex_nibble(bytes[i * 2 + 1])?;
        *slot = (hi << 4) | lo;
    }
    Some(out)
}

#[inline]
pub fn hash_opt_str(h: &mut Sha256, v: Option<&str>) {
    match v {
        Some(s) => {
            h.update([1u8]);
            h.update((s.len() as u32).to_le_bytes());
            h.update(s.as_bytes());
        }
        None => h.update([0u8]),
    }
}

#[inline]
pub fn hash_opt_bool(h: &mut Sha256, v: Option<bool>) {
    match v {
        Some(true) => h.update([2u8]),
        Some(false) => h.update([1u8]),
        None => h.update([0u8]),
    }
}

#[inline]
pub fn hash_opt_f64(h: &mut Sha256, v: Option<f64>) {
    match v {
        Some(n) => {
            h.update([1u8]);
            h.update(n.to_bits().to_le_bytes());
        }
        None => h.update([0u8]),
    }
}

#[inline]
pub fn hash_opt_i64(h: &mut Sha256, v: Option<i64>) {
    match v {
        Some(n) => {
            h.update([1u8]);
            h.update(n.to_le_bytes());
        }
        None => h.update([0u8]),
    }
}

#[inline]
pub fn hash_opt_i32(h: &mut Sha256, v: Option<i32>) {
    match v {
        Some(n) => {
            h.update([1u8]);
            h.update(n.to_le_bytes());
        }
        None => h.update([0u8]),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn sha256_roundtrip_hex() {
        let hex = sha256_hex("antigravity");
        assert!(is_hex64(&hex));
        let decoded = decode_hex64(&hex).expect("valid hex64");
        let reencoded = format_hex32(&decoded);
        assert_eq!(std::str::from_utf8(&reencoded).unwrap(), hex);
        assert!(decode_hex64("short").is_none());
        assert!(!is_hex64(&hex.to_ascii_uppercase()));
    }
}
