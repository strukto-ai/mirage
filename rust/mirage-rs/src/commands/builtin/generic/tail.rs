//! tail's typed values: `-n` and `-c` as head reads them, a leading `+`
//! counting from the start, which holds for every count typed after it;
//! `--follow`'s word, which the host hands over
//! only when one was typed; `-s`, a whole C `strtod` word of at least 0,
//! `null` when it is infinite; `--pid`, a process id; and
//! `--max-unchanged-stats`, a count that is only checked. Each typed
//! occurrence is checked in the order it was typed, and the last of each
//! is the value. A tape the host cut at a word its getopt refused ends
//! there.

use serde_json::{Value as Json, json};

use crate::commands::builtin::generic::head;
use crate::commands::builtin::utils::number::{EOVERFLOW, unsigned_decimal};
use crate::commands::builtin::utils::word::{self, Choice};
use crate::commands::spec::scan_grammar::{REFUSED, Typed, Values, unknown};
use crate::workspace::executor::builtins::printf::number::parse_float;
use crate::{StreamError, quoted};

/// Seconds between polls when `-s` is not typed.
const SLEEP_INTERVAL: f64 = 1.0;

/// `--follow`'s words, in the order GNU lists them back.
const FOLLOW: &[Choice] = &[&["descriptor"], &["name"]];

pub(crate) fn scan(options: &[Typed]) -> Result<Values, StreamError> {
    let mut lines = Json::Null;
    let mut bytes = Json::Null;
    let mut seconds = SLEEP_INTERVAL;
    let mut process = Json::Null;
    let mut how = Json::Null;
    let mut from_start = false;
    for (name, raw) in options {
        if matches!(name.as_str(), "lines" | "bytes") {
            from_start |= raw.first() == Some(&b'+');
        }
        match name.as_str() {
            "lines" => lines = count(head::lines("tail", raw)?, from_start),
            "bytes" => bytes = count(head::bytes("tail", raw)?, from_start),
            "sleep_interval" => seconds = interval(raw)?,
            "pid" => process = Json::from(pid(raw)?),
            "max_unchanged_stats" => stats(raw)?,
            "follow" => how = Json::from(follow(raw)?),
            // getopt refused the next word, where tail's option loop stops.
            REFUSED => break,
            _ => return Err(unknown("tail", name)),
        }
    }
    let mut values = Values::new();
    values.insert("lines".to_owned(), lines);
    values.insert("bytes".to_owned(), bytes);
    values.insert("follow".to_owned(), how);
    let seconds = if seconds.is_finite() {
        Json::from(seconds)
    } else {
        Json::Null
    };
    values.insert("sleep_interval".to_owned(), seconds);
    values.insert("pid".to_owned(), process);
    Ok(values)
}

/// A count's magnitude and the end it counts from.
fn count(value: i64, from_start: bool) -> Json {
    json!({"count": value.unsigned_abs(), "from_start": from_start})
}

fn follow(raw: &[u8]) -> Result<&'static str, StreamError> {
    word::choose("tail", "--follow", raw, FOLLOW, 1)
}

/// `-s` as `xstrtod` reads it: the whole word one C-locale `strtod`
/// number, then at least 0, so `inf` passes and NaN does not.
fn interval(raw: &[u8]) -> Result<f64, StreamError> {
    let (value, end, _) = parse_float(raw);
    if end == 0 || end != raw.len() || value.is_nan() || value < 0.0 {
        let refused = format!("tail: invalid number of seconds: '{}'", quoted(raw));
        return Err(StreamError::refusal(refused.as_bytes(), 1));
    }
    Ok(value)
}

/// `--pid`: a whole decimal word with no minus, blanks first, that fits
/// a `pid_t`.
fn pid(raw: &[u8]) -> Result<u32, StreamError> {
    let refused = format!("tail: invalid PID: '{}'", quoted(raw));
    match unsigned_decimal(raw).map(i32::try_from) {
        Some(Ok(value)) => Ok(value.unsigned_abs()),
        Some(Err(_)) => Err(StreamError::refusal(
            format!("{refused}: {EOVERFLOW}").as_bytes(),
            1,
        )),
        None => Err(StreamError::refusal(refused.as_bytes(), 1)),
    }
}

/// `--max-unchanged-stats`: a whole decimal word with no minus, a count
/// past any type taken as the most there is. Nothing reopens a file
/// here, so the count is checked and goes no further.
fn stats(raw: &[u8]) -> Result<(), StreamError> {
    if unsigned_decimal(raw).is_none() {
        let refused = format!(
            "tail: invalid maximum number of unchanged stats between opens: '{}'",
            quoted(raw)
        );
        return Err(StreamError::refusal(refused.as_bytes(), 1));
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    use crate::commands::spec::scan::tests::{refusal, scan};

    #[test]
    fn a_plus_counts_from_the_start_and_a_minus_from_the_end() {
        let typed: &[(&str, &[u8])] = &[("bytes", b"-1K"), ("lines", b"+2")];
        assert_eq!(
            scan("tail", typed).expect("read"),
            json!({
                "lines": {"count": 2, "from_start": true},
                "bytes": {"count": 1024, "from_start": false},
                "follow": null,
                "sleep_interval": 1.0,
                "pid": null,
            })
        );
    }

    #[test]
    fn counts_refuse_in_head_s_grammar_with_tail_s_name() {
        assert_eq!(
            refusal("tail", &[("lines", b"2K")]),
            ("tail: invalid number of lines: '2K'".to_owned(), 1)
        );
        let typed: &[(&str, &[u8])] = &[("bytes", b"y"), ("sleep_interval", b"x"), ("lines", b"x")];
        assert_eq!(
            refusal("tail", typed).0,
            "tail: invalid number of bytes: 'y'"
        );
        let typed: &[(&str, &[u8])] = &[("lines", b"x"), ("lines", b"1")];
        assert_eq!(
            refusal("tail", typed).0,
            "tail: invalid number of lines: 'x'"
        );
    }

    /// `printf '1\n2\n3\n4\n5\n' | tail -n +3 -c 4` prints from the fourth
    /// byte on with coreutils 9.7, and `-c 2 -n +4` from the fourth line.
    #[test]
    fn a_plus_holds_for_the_counts_typed_after_it() {
        for (first, second) in [("lines", "bytes"), ("bytes", "lines")] {
            let typed: &[(&str, &[u8])] = &[(first, b"+3"), (second, b"4")];
            assert_eq!(
                scan("tail", typed).expect("read")[second],
                json!({"count": 4, "from_start": true})
            );
        }
    }

    #[test]
    fn a_pid_is_a_plus_signed_decimal_that_fits_a_pid_t() {
        for (raw, pid) in [
            (" +5", 5),
            ("\t05", 5),
            ("2147483647", 2_147_483_647),
            ("0", 0),
        ] {
            let values = scan("tail", &[("pid", raw.as_bytes())]).expect(raw);
            assert_eq!(values["pid"], json!(pid), "{raw:?}");
        }
        for raw in ["abc", "-1", "-0", "", " ", "5 ", "+-5", "0x10", "5x"] {
            assert_eq!(
                refusal("tail", &[("pid", raw.as_bytes())]),
                (format!("tail: invalid PID: '{raw}'"), 1),
                "{raw:?}"
            );
        }
        let large = "tail: invalid PID: '2147483648': Value too large for defined data type";
        assert_eq!(refusal("tail", &[("pid", b"2147483648")]).0, large);
        let typed: &[(&str, &[u8])] = &[("pid", b"abc"), ("max_unchanged_stats", b"x")];
        assert_eq!(refusal("tail", typed).0, "tail: invalid PID: 'abc'");
    }

    #[test]
    fn unchanged_stats_are_a_count_that_may_be_huge() {
        for raw in ["5", " 3", "+3", "18446744073709551616"] {
            scan("tail", &[("max_unchanged_stats", raw.as_bytes())]).expect(raw);
        }
        for raw in ["x", "-1", "-0", "", "3 ", "3k", " -3"] {
            let shown =
                format!("tail: invalid maximum number of unchanged stats between opens: '{raw}'");
            assert_eq!(
                refusal("tail", &[("max_unchanged_stats", raw.as_bytes())]),
                (shown, 1),
                "{raw:?}"
            );
        }
    }

    #[test]
    fn follow_takes_a_word_or_a_prefix_of_one() {
        for (raw, word) in [("d", "descriptor"), ("na", "name"), ("name", "name")] {
            let values = scan("tail", &[("follow", raw.as_bytes())]).expect(raw);
            assert_eq!(values["follow"], json!(word), "{raw}");
        }
        let valid = "\nValid arguments are:\n  - 'descriptor'\n  - 'name'\n\
                     Try 'tail --help' for more information.";
        assert_eq!(
            refusal("tail", &[("follow", b"")]).0,
            format!("tail: ambiguous argument '' for '--follow'{valid}")
        );
        assert_eq!(
            refusal("tail", &[("follow", b"x\r")]).0,
            format!("tail: invalid argument 'x\\r' for '--follow'{valid}")
        );
    }

    // Lines from coreutils 9.7 (debian:stable-slim): `tail --follow=bogus
    // -n x` refuses the word, `tail -n x --follow=bogus` the count, and
    // `tail --follow=bogus --follow=name` the first word; a tape cut at a
    // refused word reads nothing after it.
    #[test]
    fn follow_is_checked_where_it_was_typed() {
        let bogus = "tail: invalid argument 'bogus' for '--follow'";
        for (typed, refused) in [
            (
                &[("follow", b"bogus".as_slice()), ("lines", b"x")][..],
                bogus,
            ),
            (
                &[("lines", b"x"), ("follow", b"bogus")],
                "tail: invalid number of lines: 'x'",
            ),
            (&[("follow", b"bogus"), ("follow", b"name")], bogus),
            (&[("follow", b"bogus"), ("?", b"")], bogus),
        ] {
            let (stderr, status) = refusal("tail", typed);
            assert!(stderr.starts_with(refused), "{stderr}");
            assert_eq!(status, 1);
        }
        let cut: &[(&str, &[u8])] = &[("follow", b"name"), ("?", b""), ("lines", b"x")];
        assert_eq!(scan("tail", cut).expect("read")["follow"], json!("name"));
    }

    #[test]
    fn seconds_are_a_whole_strtod_word_of_at_least_zero() {
        for (raw, seconds) in [
            (" 1", json!(1.0)),
            ("+1", json!(1.0)),
            (".5", json!(0.5)),
            ("1e3", json!(1000.0)),
            ("0x10", json!(16.0)),
            ("0x1p-2", json!(0.25)),
            ("-0", json!(-0.0)),
            ("inf", json!(null)),
            ("INFINITY", json!(null)),
            ("1e999", json!(null)),
        ] {
            let values = scan("tail", &[("sleep_interval", raw.as_bytes())]).expect(raw);
            assert_eq!(values["sleep_interval"], seconds, "{raw}");
        }
        for raw in [
            "nan", "NaN(1)", "-1", "-inf", "1 ", "", "1,5", "1e", "0x", "x", "1\x01",
        ] {
            let shown = format!(
                "tail: invalid number of seconds: '{}'",
                crate::quoted(raw.as_bytes())
            );
            assert_eq!(
                refusal("tail", &[("sleep_interval", raw.as_bytes())]),
                (shown, 1),
                "{raw:?}"
            );
        }
        assert_eq!(
            scan("tail", &[]).expect("read")["sleep_interval"],
            json!(1.0)
        );
    }
}
