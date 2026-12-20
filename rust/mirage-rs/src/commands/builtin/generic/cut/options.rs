//! cut's options as typed: which list, which delimiters, and the
//! whitespace extensions, each refused in cut's words with status 1.

use serde::Deserialize;

use crate::{StreamError, quoted};

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum Mode {
    Bytes,
    Characters,
    Fields,
}

#[derive(Clone, Copy, PartialEq, Eq)]
pub(super) enum Whitespace {
    Default,
    Trimmed,
}

/// The options cut reads, by the name each host's spec gives it.
const NAMES: [&str; 13] = [
    "bytes",
    "characters",
    "fields",
    "F",
    "delimiter",
    "no_partial",
    "complement",
    "only_delimited",
    "args_O",
    "output_delimiter",
    "w",
    "whitespace_delimited",
    "zero_terminated",
];

/// One option as typed: its name and its text, one character per byte.
/// A switch is the empty text; only `--whitespace-delimited` typed
/// without `=` is null, since `--whitespace-delimited=` reads as a prefix
/// of `trimmed`.
#[derive(Deserialize)]
pub(super) struct Typed(
    String,
    #[serde(deserialize_with = "crate::latin1_opt")] Option<Vec<u8>>,
);

/// What cut's options select, its list still as typed.
pub(super) struct Selection {
    pub(super) list: Vec<u8>,
    pub(super) mode: Mode,
    /// The delimiter's bytes: one character of the locale, a lone byte
    /// that starts no UTF-8 character included.
    pub(super) delimiter: Vec<u8>,
    pub(super) complement: bool,
    pub(super) only_delimited: bool,
    pub(super) whitespace: Option<Whitespace>,
    pub(super) no_partial: bool,
    pub(super) output_delimiter: Option<Vec<u8>>,
    pub(super) zero_terminated: bool,
}

/// cut refuses a line in its words, with its pointer to `--help`.
fn refusal(message: impl AsRef<str>) -> StreamError {
    StreamError::refusal(
        format!(
            "cut: {}\nTry 'cut --help' for more information.",
            message.as_ref()
        )
        .as_bytes(),
        1,
    )
}

/// Whether `raw` is one character of the locale: one byte in the C locale;
/// under UTF-8 one whole character or a lone byte that starts none.
fn one_character(raw: &[u8], utf8: bool) -> bool {
    if !utf8 {
        return raw.len() == 1;
    }
    utf8_character(raw).is_some()
}

/// The one character `raw` spells: `Some(None)` for a single byte that is
/// no UTF-8, `None` for anything longer.
fn utf8_character(raw: &[u8]) -> Option<Option<char>> {
    let mut chunks = raw.utf8_chunks();
    let chunk = chunks.next()?;
    if chunks.next().is_some() {
        return None;
    }
    let mut chars = chunk.valid().chars();
    match (chars.next(), chars.next(), chunk.invalid()) {
        (Some(ch), None, []) => Some(Some(ch)),
        (None, _, [_]) => Some(None),
        _ => None,
    }
}

/// cut's options. Each is read in the order typed, and the first that
/// fails refuses the line: a second list, a delimiter of more than one
/// character, a `--whitespace-delimited` word other than `trimmed` or a
/// prefix of it. Then come a line with no list, an input delimiter (`-d`,
/// `-w`) or `-s` outside field mode, and `-d` with `-w`. The last `-d` and
/// the last `-w` or `--whitespace-delimited` count. `-F` is `-f` with an
/// output delimiter of a space that reads apart at whitespace unless `-d`
/// or the whitespace option says otherwise; `-O` outranks
/// `--output-delimiter` wherever each was typed, and an empty delimiter is
/// NUL. `-w` and `-F` are newer than debian:stable-slim's cut, so a line
/// with `-w` is worded as debian:testing-slim words it (`an input
/// delimiter makes sense`), and `-d` alone outside field mode as stable.
/// A delimiter is one character of the locale (`utf8` or C).
pub(super) fn read(options: &[Typed], utf8: bool) -> Result<Selection, StreamError> {
    if let Some(Typed(name, _)) = options.iter().find(|Typed(name, text)| {
        !NAMES.contains(&name.as_str()) || (text.is_none() && name != "whitespace_delimited")
    }) {
        return Err(crate::commands::spec::scan_grammar::unknown("cut", name));
    }
    let mut list = None;
    let mut delimiter = None;
    let mut whitespace = None;
    for Typed(name, text) in options {
        let text = text.as_deref();
        let mode = match name.as_str() {
            "bytes" => Some(Mode::Bytes),
            "characters" => Some(Mode::Characters),
            "fields" | "F" => Some(Mode::Fields),
            _ => None,
        };
        match (name.as_str(), mode, text) {
            (_, Some(_), _) if list.is_some() => {
                return Err(refusal("only one list may be specified"));
            }
            (_, Some(mode), text) => list = Some((mode, text.unwrap_or_default())),
            ("delimiter", _, Some([])) => delimiter = Some(vec![0]),
            ("delimiter", _, Some(raw)) => {
                if !one_character(raw, utf8) {
                    return Err(refusal("the delimiter must be a single character"));
                }
                delimiter = Some(raw.to_vec());
            }
            ("w", ..) | ("whitespace_delimited", _, None) => whitespace = Some(Whitespace::Default),
            ("whitespace_delimited", _, Some(word)) if b"trimmed".starts_with(word) => {
                whitespace = Some(Whitespace::Trimmed);
            }
            ("whitespace_delimited", _, Some(word)) => {
                return Err(refusal(format!(
                    "invalid argument '{}' for '--whitespace-delimited'\n\
                     Valid arguments are:\n  - 'trimmed'",
                    quoted(word)
                )));
            }
            _ => {}
        }
    }
    let typed = |name: &str| options.iter().any(|Typed(typed, _)| typed == name);
    let Some((mode, list)) = list else {
        return Err(refusal(
            "you must specify a list of bytes, characters, or fields",
        ));
    };
    if mode != Mode::Fields {
        if whitespace.is_some() {
            return Err(refusal(
                "an input delimiter makes sense\n\tonly when operating on fields",
            ));
        }
        if delimiter.is_some() {
            return Err(refusal(
                "an input delimiter may be specified only when operating on fields",
            ));
        }
        if typed("only_delimited") {
            return Err(refusal(
                "suppressing non-delimited lines makes sense\n\tonly when operating on fields",
            ));
        }
    }
    if delimiter.is_some() && whitespace.is_some() {
        return Err(refusal("-d and -w are mutually exclusive"));
    }
    let last = |name: &str| {
        options
            .iter()
            .rev()
            .find(|Typed(typed, _)| typed == name)
            .and_then(|Typed(_, text)| text.as_deref())
    };
    let output_delimiter = match last("args_O").or_else(|| last("output_delimiter")) {
        Some([]) => Some(vec![0]),
        Some(raw) => Some(raw.to_vec()),
        None => typed("F").then(|| b" ".to_vec()),
    };
    let whitespace =
        whitespace.or((typed("F") && delimiter.is_none()).then_some(Whitespace::Default));
    Ok(Selection {
        list: list.to_vec(),
        mode,
        delimiter: delimiter.unwrap_or_else(|| b"\t".to_vec()),
        complement: typed("complement"),
        only_delimited: typed("only_delimited"),
        whitespace,
        no_partial: typed("no_partial"),
        output_delimiter,
        zero_terminated: typed("zero_terminated"),
    })
}

#[cfg(test)]
mod tests {
    use super::{Mode, Selection, Typed, Whitespace, read};

    type Line<'a> = &'a [(&'a str, Option<&'a [u8]>)];

    fn select(options: Line) -> Result<Selection, String> {
        let options: Vec<Typed> = options
            .iter()
            .map(|&(name, text)| Typed(name.to_owned(), text.map(<[u8]>::to_vec)))
            .collect();
        read(&options, true).map_err(|refusal| {
            assert_eq!(refusal.status, 1);
            refusal.message
        })
    }

    fn refusal(options: Line) -> String {
        match select(options) {
            Ok(_) => panic!("cut read {options:?}"),
            Err(message) => message,
        }
    }

    const F1: (&str, Option<&[u8]>) = ("fields", Some(b"1"));

    #[test]
    fn refuses_in_cut_words_and_order() {
        let w = ("w", Some(b"".as_slice()));
        let cases: [(Line, &str); 21] = [
            (
                &[],
                "you must specify a list of bytes, characters, or fields",
            ),
            (
                &[("complement", Some(b""))],
                "you must specify a list of bytes, characters, or fields",
            ),
            (
                &[w, ("delimiter", Some(b","))],
                "you must specify a list of bytes, characters, or fields",
            ),
            (
                &[F1, ("bytes", Some(b"2"))],
                "only one list may be specified",
            ),
            (
                &[F1, ("fields", Some(b"2"))],
                "only one list may be specified",
            ),
            (
                &[("F", Some(b"1")), ("characters", Some(b"2"))],
                "only one list may be specified",
            ),
            (
                &[F1, ("bytes", Some(b"0")), ("delimiter", Some(b"ab"))],
                "only one list may be specified",
            ),
            (
                &[("delimiter", Some(b"ab")), F1, ("bytes", Some(b"2"))],
                "the delimiter must be a single character",
            ),
            (
                &[("delimiter", Some(b"ab"))],
                "the delimiter must be a single character",
            ),
            (
                &[
                    ("bytes", Some(b"1")),
                    ("only_delimited", Some(b"")),
                    ("delimiter", Some(b"ab")),
                ],
                "the delimiter must be a single character",
            ),
            (
                &[F1, ("whitespace_delimited", Some(b"tt"))],
                "invalid argument 'tt' for '--whitespace-delimited'\nValid arguments are:\n  - 'trimmed'",
            ),
            (
                &[F1, ("whitespace_delimited", Some(b"x\xc3\xa9"))],
                "invalid argument 'x\\303\\251' for '--whitespace-delimited'\nValid arguments are:\n  - 'trimmed'",
            ),
            (
                &[F1, w, ("whitespace_delimited", Some(b"x"))],
                "invalid argument 'x' for '--whitespace-delimited'\nValid arguments are:\n  - 'trimmed'",
            ),
            (
                &[
                    ("bytes", Some(b"1")),
                    ("only_delimited", Some(b"")),
                    ("delimiter", Some(b",")),
                ],
                "an input delimiter may be specified only when operating on fields",
            ),
            (
                &[("bytes", Some(b"0")), ("delimiter", Some(b""))],
                "an input delimiter may be specified only when operating on fields",
            ),
            (
                &[("bytes", Some(b"1")), w],
                "an input delimiter makes sense\n\tonly when operating on fields",
            ),
            (
                &[("bytes", Some(b"1")), ("delimiter", Some(b",")), w],
                "an input delimiter makes sense\n\tonly when operating on fields",
            ),
            (
                &[
                    ("characters", Some(b"1")),
                    ("whitespace_delimited", Some(b"t")),
                    ("only_delimited", Some(b"")),
                ],
                "an input delimiter makes sense\n\tonly when operating on fields",
            ),
            (
                &[("characters", Some(b"1")), ("only_delimited", Some(b""))],
                "suppressing non-delimited lines makes sense\n\tonly when operating on fields",
            ),
            (
                &[
                    F1,
                    ("delimiter", Some(b",")),
                    ("whitespace_delimited", None),
                ],
                "-d and -w are mutually exclusive",
            ),
            (
                &[w, ("F", Some(b"1")), ("delimiter", Some(b","))],
                "-d and -w are mutually exclusive",
            ),
        ];
        for (options, expected) in cases {
            assert_eq!(
                refusal(options),
                format!("cut: {expected}\nTry 'cut --help' for more information."),
                "{options:?}"
            );
        }
        for delimiter in [
            b",,".as_slice(),
            b"\xff\xfe",
            b"\xe4\xb8",
            b"a\xff",
            "é,".as_bytes(),
        ] {
            assert_eq!(
                refusal(&[F1, ("delimiter", Some(delimiter))]),
                "cut: the delimiter must be a single character\nTry 'cut --help' for more information."
            );
        }
        assert_eq!(
            refusal(&[F1, ("width", Some(b"1"))]),
            "scan: cut reads no option width"
        );
    }

    #[test]
    fn f_upper_reads_apart_at_whitespace_unless_told_otherwise() {
        let selection = select(&[("F", Some(b"3"))]).unwrap();
        assert_eq!(
            (selection.mode, selection.list.as_slice()),
            (Mode::Fields, b"3".as_slice())
        );
        assert!(selection.whitespace == Some(Whitespace::Default));
        assert_eq!(selection.output_delimiter.as_deref(), Some(b" ".as_slice()));
        for options in [
            [("F", Some(b"1".as_slice())), ("delimiter", Some(b","))],
            [("delimiter", Some(b",")), ("F", Some(b"1"))],
        ] {
            let selection = select(&options).unwrap();
            assert!(selection.whitespace.is_none(), "{options:?}");
            assert_eq!(selection.delimiter, b",");
            assert_eq!(selection.output_delimiter.as_deref(), Some(b" ".as_slice()));
        }
        for options in [
            [
                ("F", Some(b"1".as_slice())),
                ("whitespace_delimited", Some(b"t")),
            ],
            [("whitespace_delimited", Some(b"t")), ("F", Some(b"1"))],
        ] {
            let selection = select(&options).unwrap();
            assert!(
                selection.whitespace == Some(Whitespace::Trimmed),
                "{options:?}"
            );
        }
        let selection = select(&[("characters", Some(b"1-"))]).unwrap();
        assert!(selection.mode == Mode::Characters && selection.whitespace.is_none());
    }

    #[test]
    fn reads_the_whitespace_extensions() {
        for word in [b"trimmed".as_slice(), b"trim", b"t", b""] {
            let selection = select(&[F1, ("whitespace_delimited", Some(word))]).unwrap();
            assert!(
                selection.whitespace == Some(Whitespace::Trimmed),
                "{word:?}"
            );
        }
        let cases: [Line; 4] = [
            &[F1, ("whitespace_delimited", None)],
            &[F1, ("w", Some(b""))],
            &[F1, ("whitespace_delimited", Some(b"t")), ("w", Some(b""))],
            &[
                F1,
                ("whitespace_delimited", Some(b"t")),
                ("whitespace_delimited", None),
            ],
        ];
        for options in cases {
            let selection = select(options).unwrap();
            assert!(
                selection.whitespace == Some(Whitespace::Default),
                "{options:?}"
            );
        }
        let selection =
            select(&[F1, ("w", Some(b"")), ("whitespace_delimited", Some(b"t"))]).unwrap();
        assert!(selection.whitespace == Some(Whitespace::Trimmed));
        assert_eq!(
            refusal(&[
                F1,
                ("whitespace_delimited", None),
                ("whitespace_delimited", Some(b"x"))
            ]),
            "cut: invalid argument 'x' for '--whitespace-delimited'\nValid arguments are:\n  - 'trimmed'\nTry 'cut --help' for more information."
        );
    }

    #[test]
    fn reads_both_delimiters() {
        let delimiter = |text: &[u8]| select(&[F1, ("delimiter", Some(text))]).map(|s| s.delimiter);
        assert_eq!(select(&[F1]).unwrap().delimiter, b"\t");
        assert_eq!(delimiter(b","), Ok(b",".to_vec()));
        assert_eq!(delimiter(b""), Ok(vec![0]));
        assert_eq!(delimiter("é".as_bytes()), Ok("é".as_bytes().to_vec()));
        assert_eq!(delimiter("😀".as_bytes()), Ok("😀".as_bytes().to_vec()));
        assert_eq!(delimiter(b"\xff"), Ok(vec![0xff]));
        assert_eq!(
            select(&[F1, ("delimiter", Some(b",")), ("delimiter", Some(b":"))])
                .map(|s| s.delimiter),
            Ok(b":".to_vec())
        );
        let in_c = |text: &[u8]| {
            let typed = [
                Typed("fields".to_owned(), Some(b"1".to_vec())),
                Typed("delimiter".to_owned(), Some(text.to_vec())),
            ];
            read(&typed, false)
                .map(|s| s.delimiter)
                .map_err(|r| r.message)
        };
        assert_eq!(in_c(b"\xc3"), Ok(vec![0xc3]));
        assert_eq!(
            in_c("é".as_bytes()),
            Err("cut: the delimiter must be a single character\nTry 'cut --help' for more information.".to_owned())
        );
        let output = |options: Line| {
            let mut typed = vec![F1];
            typed.extend_from_slice(options);
            select(&typed).unwrap().output_delimiter
        };
        assert_eq!(output(&[]), None);
        assert_eq!(output(&[("output_delimiter", Some(b""))]), Some(vec![0]));
        assert_eq!(
            output(&[("output_delimiter", Some(b"\xff"))]),
            Some(vec![0xff])
        );
        assert_eq!(
            output(&[("args_O", Some(b"+")), ("output_delimiter", Some(b"-"))]),
            Some(b"+".to_vec())
        );
        assert_eq!(
            output(&[("output_delimiter", Some(b"-")), ("args_O", Some(b"+"))]),
            Some(b"+".to_vec())
        );
        assert_eq!(
            select(&[("F", Some(b"1")), ("output_delimiter", Some(b"-"))])
                .unwrap()
                .output_delimiter,
            Some(b"-".to_vec())
        );
    }

    #[test]
    fn a_null_value_is_only_a_bare_whitespace_delimited() {
        assert!(select(&[F1, ("whitespace_delimited", None)]).is_ok());
        assert_eq!(
            refusal(&[F1, ("complement", None)]),
            "scan: cut reads no option complement"
        );
    }

    #[test]
    fn reads_the_switches() {
        let selection = select(&[F1]).unwrap();
        assert!(
            !(selection.complement
                || selection.only_delimited
                || selection.no_partial
                || selection.zero_terminated)
        );
        let selection = select(&[
            F1,
            ("complement", Some(b"")),
            ("only_delimited", Some(b"")),
            ("no_partial", Some(b"")),
            ("zero_terminated", Some(b"")),
        ])
        .unwrap();
        assert!(
            selection.complement
                && selection.only_delimited
                && selection.no_partial
                && selection.zero_terminated
        );
    }
}
