/// Validates an Antigravity conversation GUID (with optional slash-delimited namespace prefix).
pub fn is_valid_guid(s: &str) -> bool {
    let mut parts = s.split('/').peekable();
    while let Some(part) = parts.next() {
        if parts.peek().is_some() {
            if part.is_empty()
                || !part
                    .bytes()
                    .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'.' | b'-'))
            {
                return false;
            }
        } else {
            return part.len() == 36
                && part
                    .bytes()
                    .all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f' | b'A'..=b'F' | b'-'));
        }
    }
    false
}

/// Normalizes a GUID candidate by trimming surrounding whitespace and returning
/// the lowercase string if valid.
pub fn normalize_guid(raw: &str) -> Option<String> {
    let trimmed = raw.trim();
    if is_valid_guid(trimmed) {
        Some(trimmed.to_ascii_lowercase())
    } else {
        None
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn validates_plain_and_prefixed_guids() {
        assert!(is_valid_guid("12345678-1234-1234-1234-1234567890ab"));
        assert!(is_valid_guid("ws_1.a/12345678-1234-1234-1234-1234567890AB"));
        assert!(!is_valid_guid(""));
        assert!(!is_valid_guid("/12345678-1234-1234-1234-1234567890ab"));
        assert!(!is_valid_guid("bad-guid"));
        assert_eq!(
            normalize_guid("  12345678-1234-1234-1234-1234567890AB "),
            Some("12345678-1234-1234-1234-1234567890ab".to_string())
        );
    }
}
