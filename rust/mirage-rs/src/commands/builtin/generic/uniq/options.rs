use crate::commands::builtin::utils::word::{self, Choice};
use crate::commands::spec::scan_grammar::{OPERAND, REFUSED, Typed, Values, unknown};
use crate::{StreamError, commands::builtin::utils::number, quoted};
use serde_json::Value as Json;

/// `--all-repeated`'s words, in the order uniq lists them back.
const ALL_REPEATED: &[Choice] = &[&["none"], &["prepend"], &["separate"]];
/// `--group`'s words, in the order uniq lists them back.
const GROUP: &[Choice] = &[&["prepend"], &["append"], &["separate"], &["both"]];

/// Resolve counts, method prefixes and operands in GNU uniq 9.7 option
/// order. A getopt refusal stops the scan before whole-line conflicts.
/// Only the resolved options cross back into the record stream.
pub(crate) fn scan(options: &[Typed]) -> Result<Values, StreamError> {
    let mut values = Values::new();
    let mut operands = 0;
    for (name, raw) in options {
        let value = match name.as_str() {
            OPERAND => {
                operands += 1;
                if operands > 2 {
                    let refused = format!(
                        "uniq: extra operand '{}'\nTry 'uniq --help' for more information.",
                        quoted(raw)
                    );
                    return Err(StreamError::refusal(refused.as_bytes(), 1));
                }
                continue;
            }
            REFUSED => return Ok(values),
            "all_repeated" => Json::from(word::choose(
                "uniq",
                "--all-repeated",
                raw,
                ALL_REPEATED,
                1,
            )?),
            "group" => Json::from(word::choose("uniq", "--group", raw, GROUP, 1)?),
            "skip_fields" => count(raw, "fields to skip")?,
            "skip_chars" => count(raw, "bytes to skip")?,
            "check_chars" => count(raw, "bytes to compare")?,
            "count" | "repeated" | "unique" | "ignore_case" | "zero_terminated" => Json::Bool(true),
            _ => return Err(unknown("uniq", name)),
        };
        values.insert(name.clone(), value);
    }
    if values.contains_key("group")
        && ["count", "repeated", "unique", "all_repeated"]
            .iter()
            .any(|name| values.contains_key(*name))
    {
        return Err(conflict("--group is mutually exclusive with -c/-d/-D/-u"));
    }
    if values.contains_key("count") && values.contains_key("all_repeated") {
        return Err(conflict(
            "printing all duplicated lines and repeat counts is meaningless",
        ));
    }
    Ok(values)
}

/// Two options uniq refuses together.
fn conflict(what: &str) -> StreamError {
    let refused = format!("uniq: {what}\nTry 'uniq --help' for more information.");
    StreamError::refusal(refused.as_bytes(), 1)
}

/// A whole decimal past blanks with at most one sign. Counts above
/// usize::MAX saturate, and a negative count is refused as typed.
fn count(raw: &[u8], what: &str) -> Result<Json, StreamError> {
    let Some(count) = number::signed_decimal(raw).filter(|&count| count >= 0) else {
        let refused = [
            b"uniq: ".as_slice(),
            raw,
            b": invalid number of ",
            what.as_bytes(),
        ]
        .concat();
        return Err(StreamError::refusal(&refused, 1));
    };
    Ok(Json::from(usize::try_from(count).unwrap_or(usize::MAX)))
}

#[cfg(test)]
mod tests {
    use crate::commands::spec::scan::tests::scan;
    use serde_json::json;

    #[test]
    fn the_stream_gets_resolved_counts_and_methods() {
        let values = scan(
            "uniq",
            &[
                ("skip_fields", b"3"),
                ("skip_fields", b" +2"),
                ("skip_chars", b"-0"),
                ("check_chars", b"99999999999999999999999"),
                ("group", b"p"),
                ("ignore_case", b""),
            ],
        )
        .unwrap();
        assert_eq!(
            values,
            json!({"skip_fields":2, "skip_chars":0, "check_chars":usize::MAX, "group":"prepend", "ignore_case":true})
        );
        assert_eq!(
            scan("uniq", &[("all_repeated", b"s")]).unwrap(),
            json!({"all_repeated":"separate"})
        );
    }

    fn refused(typed: &[(&str, &str)]) -> Option<(String, i32)> {
        let typed: Vec<(&str, &[u8])> = typed
            .iter()
            .map(|&(name, text)| (name, text.as_bytes()))
            .collect();
        scan("uniq", &typed)
            .err()
            .map(|(message, status)| (String::from_utf8(message).unwrap(), status))
    }

    #[test]
    fn each_word_typed_is_refused_in_its_turn() {
        let extra = |word: &str| {
            Some((
                format!("uniq: extra operand '{word}'\nTry 'uniq --help' for more information."),
                1,
            ))
        };
        let fields = Some(("uniq: x: invalid number of fields to skip".to_owned(), 1));
        assert_eq!(
            refused(&[("skip_fields", "x"), ("", "a"), ("", "b"), ("", "c")]),
            fields
        );
        assert_eq!(
            refused(&[("", "a"), ("", "b"), ("", "c"), ("skip_fields", "x")]),
            extra("c")
        );
        assert_eq!(
            refused(&[("", "a"), ("", "b"), ("skip_fields", "x"), ("", "c")]),
            fields
        );
        assert_eq!(
            refused(&[("", "a"), ("", "b"), ("", "c'd"), ("", "e")]),
            extra("c\\'d")
        );
        assert_eq!(
            refused(&[("", "a"), ("", "b"), ("", "x\u{1}y")]),
            extra("x\\001y")
        );
        assert_eq!(refused(&[("", "a"), ("", "-"), ("skip_chars", "2")]), None);
        assert_eq!(
            refused(&[("skip_chars", "y"), ("skip_fields", "x")]),
            Some(("uniq: y: invalid number of bytes to skip".to_owned(), 1))
        );
        assert_eq!(
            refused(&[("skip_fields", "3"), ("skip_fields", "5 ")]),
            Some(("uniq: 5 : invalid number of fields to skip".to_owned(), 1))
        );
        assert_eq!(
            refused(&[("check_chars", "-1")]),
            Some(("uniq: -1: invalid number of bytes to compare".to_owned(), 1))
        );
        assert_eq!(
            refused(&[
                ("skip_fields", "99999999999999999999999"),
                ("skip_chars", "-0")
            ]),
            None
        );
    }

    // Lines from coreutils 9.7 (debian:stable-slim): `uniq -f x
    // --group=bogus` refuses the count, the reversed line the word, `uniq
    // --group=bogus --group=both` the first word, and a tape cut at a
    // refused word reads nothing after it.
    #[test]
    fn a_method_word_is_checked_where_it_was_typed() {
        let fields = Some(("uniq: x: invalid number of fields to skip".to_owned(), 1));
        assert_eq!(refused(&[("skip_fields", "x"), ("group", "bogus")]), fields);
        let group = refused(&[("group", "bogus"), ("skip_fields", "x")]).expect("refused");
        assert_eq!(
            group,
            (
                "uniq: invalid argument 'bogus' for '--group'\nValid arguments are:\n  \
                 - 'prepend'\n  - 'append'\n  - 'separate'\n  - 'both'\n\
                 Try 'uniq --help' for more information."
                    .to_owned(),
                1
            )
        );
        assert_eq!(
            refused(&[("group", "bogus"), ("group", "both")]),
            Some(group)
        );
        let all = refused(&[("all_repeated", ""), ("?", "")]).expect("refused");
        assert!(
            all.0
                .starts_with("uniq: ambiguous argument '' for '--all-repeated'\n")
        );
        assert_eq!(
            refused(&[("group", "a"), ("all_repeated", "p")]),
            Some((
                "uniq: --group is mutually exclusive with -c/-d/-D/-u\n\
                 Try 'uniq --help' for more information."
                    .to_owned(),
                1
            ))
        );
        assert_eq!(
            refused(&[("group", "a"), ("all_repeated", "p"), ("?", "")]),
            None
        );
        assert_eq!(
            refused(&[("count", ""), ("all_repeated", "p")]),
            Some((
                "uniq: printing all duplicated lines and repeat counts is meaningless\n\
                 Try 'uniq --help' for more information."
                    .to_owned(),
                1
            ))
        );
        assert_eq!(
            refused(&[("group", "both"), ("?", ""), ("skip_fields", "x")]),
            None
        );
    }
}
