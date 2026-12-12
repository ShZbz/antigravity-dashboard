use sha2::{Digest, Sha256};

/// Little-endian binary reader cursor with zero-copy string slice decoding.
pub struct BinCursor<'a> {
    data: &'a [u8],
    pub pos: usize,
}

impl<'a> BinCursor<'a> {
    #[inline]
    pub fn new(data: &'a [u8]) -> Self {
        Self { data, pos: 0 }
    }

    #[inline]
    pub fn remaining(&self) -> usize {
        self.data.len().saturating_sub(self.pos)
    }

    #[inline]
    pub fn read_bytes(&mut self, len: usize) -> Option<&'a [u8]> {
        let end = self.pos.checked_add(len)?;
        if end > self.data.len() {
            return None;
        }
        let slice = &self.data[self.pos..end];
        self.pos = end;
        Some(slice)
    }

    #[inline]
    pub fn read_u8(&mut self) -> Option<u8> {
        let b = self.read_bytes(1)?;
        Some(b[0])
    }

    #[inline]
    pub fn read_u32(&mut self) -> Option<u32> {
        let b = self.read_bytes(4)?;
        Some(u32::from_le_bytes(b.try_into().ok()?))
    }

    #[inline]
    pub fn read_u64(&mut self) -> Option<u64> {
        let b = self.read_bytes(8)?;
        Some(u64::from_le_bytes(b.try_into().ok()?))
    }

    #[inline]
    pub fn read_i64(&mut self) -> Option<i64> {
        let b = self.read_bytes(8)?;
        Some(i64::from_le_bytes(b.try_into().ok()?))
    }

    #[inline]
    pub fn read_i128(&mut self) -> Option<i128> {
        let b = self.read_bytes(16)?;
        Some(i128::from_le_bytes(b.try_into().ok()?))
    }

    #[inline]
    pub fn read_f64(&mut self) -> Option<f64> {
        let b = self.read_bytes(8)?;
        Some(f64::from_le_bytes(b.try_into().ok()?))
    }

    /// Zero-copy UTF-8 string slice reader for `u32 LE` length-prefixed strings.
    #[inline]
    pub fn read_str_ref(&mut self) -> Option<&'a str> {
        let len = self.read_u32()? as usize;
        let bytes = self.read_bytes(len)?;
        std::str::from_utf8(bytes).ok()
    }

    #[inline]
    pub fn read_str(&mut self) -> Option<String> {
        self.read_str_ref().map(|s| s.to_string())
    }
}

#[inline]
pub fn write_str(out: &mut Vec<u8>, s: &str) {
    let bytes = s.as_bytes();
    out.extend_from_slice(&(bytes.len() as u32).to_le_bytes());
    out.extend_from_slice(bytes);
}

/// Verifies an 8-byte truncated SHA-256 checksum trailer and returns the payload slice.
pub fn verify_checksum_tail(bytes: &[u8], min_len: usize) -> Option<&[u8]> {
    if bytes.len() < min_len || bytes.len() < 8 {
        return None;
    }
    let payload_end = bytes.len() - 8;
    let payload = &bytes[..payload_end];
    let checksum = &bytes[payload_end..];
    let digest = Sha256::digest(payload);
    if &digest[..8] == checksum {
        Some(payload)
    } else {
        None
    }
}

/// Appends an 8-byte truncated SHA-256 checksum of `buf` onto `buf`.
pub fn append_checksum_tail(buf: &mut Vec<u8>) {
    let digest = Sha256::digest(&*buf);
    buf.extend_from_slice(&digest[..8]);
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn cursor_and_checksum_roundtrip() {
        let mut buf = Vec::new();
        buf.extend_from_slice(b"AGP00001");
        write_str(&mut buf, "hello-world");
        buf.extend_from_slice(&42i64.to_le_bytes());
        append_checksum_tail(&mut buf);

        let payload = verify_checksum_tail(&buf, 16).expect("valid checksum");
        let mut cur = BinCursor::new(payload);
        assert_eq!(cur.read_bytes(8), Some(&b"AGP00001"[..]));
        assert_eq!(cur.read_str_ref(), Some("hello-world"));
        assert_eq!(cur.read_i64(), Some(42));
        assert_eq!(cur.remaining(), 0);

        buf[0] ^= 0xff;
        assert!(verify_checksum_tail(&buf, 16).is_none());
    }
}
