//! head's typed counts: `-n` a whole signed decimal, `-c` the same with a
//! size letter after it, refused in head's words. Each is checked where it
//! was typed, as GNU's option loop checks it, and the last of each is the
//! value. A tape the host cut at a word its getopt refused ends there.

use serde_json::Value as Json;

use crate::commands::builtin::utils::number;
use crate::commands::spec::scan_grammar::{REFUSED, Typed, Values, unknown};
use crate::{StreamError, quoted};

/// The size letters head and tail take after a byte count.
const BYTE_LETTERS: &[u8] = b"bkKMGTPEZYRQ";

pub(crate) fn scan(options: &[Typed]) -> Result<Values, StreamError> {
    let (mut line_count, mut byte_count) = (Json::Null, Json::Null);
    for (name, raw) in options {
        match name.as_str() {
            "lines" => line_count = Json::from(lines("head", raw)?),
            "bytes" => byte_count = Json::from(bytes("head", raw)?),
            // getopt refused the next word, where head's option loop stops.
            REFUSED => break,
            _ => return Err(unknown("head", name)),
        }
    }
    let mut values = Values::new();
    values.insert("lines".to_owned(), line_count);
    values.insert("bytes".to_owned(), byte_count);
    Ok(values)
}

/// A line count: a sign, then decimal digits and nothing else, a magnitude
/// past `i64` saturating.
pub(crate) fn lines(command: &str, raw: &[u8]) -> Result<i64, StreamError> {
    signed(raw, b"").ok_or_else(|| refused(command, "lines", raw))
}

/// A byte count: a sign, decimal digits, then a size letter from head's
/// set, the product saturating past `i64`.
pub(crate) fn bytes(command: &str, raw: &[u8]) -> Result<i64, StreamError> {
    signed(raw, BYTE_LETTERS).ok_or_else(|| refused(command, "bytes", raw))
}

/// `raw` as `[+-]?[0-9]+` and a suffix `number::unit` reads from
/// `letters`, with no blank before it.
fn signed(raw: &[u8], letters: &[u8]) -> Option<i64> {
    let unsigned = raw.strip_prefix(b"+").or_else(|| raw.strip_prefix(b"-"));
    let body = unsigned.unwrap_or(raw);
    let digits = body.iter().take_while(|b| b.is_ascii_digit()).count();
    if digits == 0 {
        return None;
    }
    let multiplier = match &body[digits..] {
        [] => 1,
        suffix => number::unit(suffix, letters)?,
    };
    let parts = number::parts(&body[..digits], false);
    let magnitude = parts.saturating().saturating_mul(multiplier);
    let magnitude = i64::try_from(magnitude).unwrap_or(i64::MAX);
    Some(if raw.first() == Some(&b'-') {
        -magnitude
    } else {
        magnitude
    })
}

fn refused(command: &str, unit: &str, raw: &[u8]) -> StreamError {
    let shown = format!("{command}: invalid number of {unit}: '{}'", quoted(raw));
    StreamError::refusal(shown.as_bytes(), 1)
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    use crate::commands::spec::scan::tests::{refusal, scan};

    #[test]
    fn counts_take_a_sign_and_bytes_a_size_letter() {
        let values = scan("head", &[("lines", b"-3"), ("bytes", b"+2K")]).expect("read");
        assert_eq!(values, json!({"lines": -3, "bytes": 2048}));
        for (raw, value) in [
            ("1kB", 1000),
            ("1KiB", 1024),
            ("2b", 1024),
            ("1E", 1i64 << 60),
        ] {
            let values = scan("head", &[("bytes", raw.as_bytes())]).expect(raw);
            assert_eq!(values["bytes"], json!(value), "{raw}");
        }
    }

    #[test]
    fn a_count_past_i64_saturates() {
        let values = scan("head", &[("lines", &[b'9'; 5000]), ("bytes", b"-1Q")]).expect("read");
        assert_eq!(values, json!({"lines": i64::MAX, "bytes": -i64::MAX}));
    }

    #[test]
    fn lines_take_no_suffix_blank_or_newline() {
        for raw in [
            "2K", " 2", "2\n", "2 ", "", "+", "--3", "0x10", "1.5", "\u{e9}",
        ] {
            let shown = format!(
                "head: invalid number of lines: '{}'",
                crate::quoted(raw.as_bytes())
            );
            assert_eq!(
                refusal("head", &[("lines", raw.as_bytes())]),
                (shown, 1),
                "{raw:?}"
            );
        }
    }

    #[test]
    fn bytes_refuse_a_letter_outside_the_set() {
        for raw in ["1m", "1bB", "1Ki", "K", "1kb", "1 "] {
            let shown = format!("head: invalid number of bytes: '{raw}'");
            assert_eq!(
                refusal("head", &[("bytes", raw.as_bytes())]),
                (shown, 1),
                "{raw}"
            );
        }
    }

    // Lines from coreutils 9.7 (debian:stable-slim): `head -n x -n 2`,
    // `head -c y -n x` and `head -n 1 -n x` each refuse the first bad count
    // typed, and `head -n x --nope` the count before the refused word.
    #[test]
    fn each_count_is_checked_where_it_was_typed() {
        let typed: &[(&str, &[u8])] = &[("lines", b"2"), ("lines", b"3")];
        assert_eq!(scan("head", typed).expect("read")["lines"], json!(3));
        for (typed, refused) in [
            (
                &[("lines", b"x".as_slice()), ("lines", b"2")][..],
                "head: invalid number of lines: 'x'",
            ),
            (
                &[("bytes", b"y"), ("lines", b"x")],
                "head: invalid number of bytes: 'y'",
            ),
            (
                &[("lines", b"1"), ("lines", b"x")],
                "head: invalid number of lines: 'x'",
            ),
            (
                &[("lines", b"x"), ("?", b"")],
                "head: invalid number of lines: 'x'",
            ),
        ] {
            assert_eq!(refusal("head", typed), (refused.to_owned(), 1));
        }
        let cut: &[(&str, &[u8])] = &[("lines", b"1"), ("?", b""), ("bytes", b"y")];
        assert_eq!(scan("head", cut).expect("read")["lines"], json!(1));
    }
}
