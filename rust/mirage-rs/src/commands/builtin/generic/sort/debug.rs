//! `sort --debug` as GNU sort 9.7 answers it: what it warns of before it
//! reads any input, and each record it writes with the part every key
//! reads marked on a line beneath.

use serde_json::{Value as Json, json};

use super::key::{Compare, Key, month};
use super::modifiers::Mods;
use super::number::{human_unit, number_length, strtod_prefix};
use crate::commands::builtin::utils::number::is_blank;
use crate::commands::builtin::utils::records::{Records, Take};
use crate::constants::OUTPUT;
use crate::utils::generated::unicode_classes::PRINT;
use crate::utils::utf8::{Char, char_at, names_utf8};
use crate::utils::width::{char_width, in_ranges};
use crate::{Stream, StreamError, byte_text};

/// The categories setlocale sets, each from the variable of its name.
const CATEGORIES: [&str; 12] = [
    "LC_CTYPE",
    "LC_NUMERIC",
    "LC_TIME",
    "LC_COLLATE",
    "LC_MONETARY",
    "LC_MESSAGES",
    "LC_PAPER",
    "LC_NAME",
    "LC_ADDRESS",
    "LC_TELEPHONE",
    "LC_MEASUREMENT",
    "LC_IDENTIFICATION",
];

/// What stands beneath a record where a key reads nothing.
const NO_MATCH: &[u8] = b"^ no match for key";

/// The locale variables of the environment, as the host passes them.
#[derive(Default)]
pub(super) struct Locale<'a> {
    named: Vec<(&'a str, &'a [u8])>,
}

/// What setlocale makes of the environment.
struct Settled<'a> {
    /// A category names a locale that is not installed, which leaves
    /// every category in the C locale.
    failed: bool,
    /// The collation's name, unless it is the C locale's.
    collate: Option<&'a [u8]>,
    /// Whether a character is UTF-8, which also sets how a message quotes.
    utf8: bool,
}

/// Whether a locale is installed: the C locale under its two names, and
/// any that names UTF-8, as every host reads a locale.
fn installed(name: &[u8]) -> bool {
    plain(name) || names_utf8(name)
}

fn plain(name: &[u8]) -> bool {
    matches!(name, b"C" | b"POSIX")
}

impl<'a> Locale<'a> {
    /// Take one variable, answering whether its name is a locale's. An
    /// empty value is no value, as setlocale reads one.
    pub(super) fn take(&mut self, name: &'a str, value: &'a [u8]) -> bool {
        if name != "LANG" && !name.starts_with("LC_") {
            return false;
        }
        if !value.is_empty() {
            self.named.push((name, value));
        }
        true
    }

    /// The locale a category takes: `LC_ALL`'s, its own variable's,
    /// `LANG`'s, then the C locale.
    fn category(&self, name: &str) -> &'a [u8] {
        ["LC_ALL", name, "LANG"]
            .iter()
            .find_map(|wanted| {
                self.named
                    .iter()
                    .rev()
                    .find(|(held, _)| held == wanted)
                    .map(|&(_, value)| value)
            })
            .unwrap_or(b"C")
    }

    fn settle(&self) -> Settled<'a> {
        if CATEGORIES
            .iter()
            .any(|name| !installed(self.category(name)))
        {
            return Settled {
                failed: true,
                collate: None,
                utf8: false,
            };
        }
        let collate = self.category("LC_COLLATE");
        Settled {
            failed: false,
            collate: (!plain(collate)).then_some(collate),
            utf8: names_utf8(self.category("LC_CTYPE")),
        }
    }
}

/// What `--debug` is told of the line's options.
pub(super) struct Line<'a> {
    pub keys: &'a [Key],
    /// Per key, whether it carries ordering letters of its own and so
    /// takes none of the global ones.
    pub own: &'a [bool],
    /// Whether any `-k` was typed.
    pub typed: bool,
    pub globals: Mods,
    /// The global `-b`.
    pub skip: bool,
    pub tab: Option<u8>,
    /// Whether records the keys call equal are compared whole, which
    /// `-s` and `-u` turn off.
    pub last_resort: bool,
}

/// Whether a key is read as a number, whose leading blanks never count.
fn numeric(mods: &Mods) -> bool {
    mods.numeric || mods.general_numeric || mods.human
}

/// What `-d` or `-i` leaves of a key, `-d` outranking `-i`.
fn filter(mods: &Mods) -> u8 {
    if mods.dictionary {
        b'd'
    } else if mods.ignore_nonprinting {
        b'i'
    } else {
        0
    }
}

/// What `--debug` answers before any input is read: the lines it warns
/// with, in GNU's order, then whether a record has keys to mark and
/// whether its characters are UTF-8.
///
/// The collation is named first. Each typed key is then checked in turn:
/// one that ends in a field before its start has zero width; one whose
/// start or end counts characters from a field's leading blanks is told
/// of them, unless `-t` splits the fields or the key ends at an offset
/// into the first field; and a number that does not end in its own field
/// spans several. A separator such a number can hold is named next, then
/// the decimal point, the global options no key carries, and a global
/// `-r` that only the last resort still reads.
pub(super) fn report(locale: &Locale, line: &Line) -> Json {
    let settled = locale.settle();
    let quote = |text: &[u8]| {
        if settled.utf8 {
            ["\u{2018}".as_bytes(), text, "\u{2019}".as_bytes()].concat()
        } else {
            [b"'", text, b"'"].concat()
        }
    };
    let mut said: Vec<Vec<u8>> = Vec::new();
    if settled.failed {
        said.push(b"failed to set locale".to_vec());
    }
    said.push(match settled.collate {
        None => b"text ordering performed using simple byte comparison".to_vec(),
        Some(name) => [
            b"text ordering performed using ",
            quote(name).as_slice(),
            b" sorting rules",
        ]
        .concat(),
    });
    let (mut spans, mut general_spans) = (false, false);
    for (index, key) in line.keys.iter().enumerate().filter(|_| line.typed) {
        let number = index + 1;
        if key.end_field.is_some_and(|end| end < key.start_field) {
            said.push(format!("key {number} has zero width and will be ignored").into_bytes());
            continue;
        }
        let counted = key.end_char.is_some_and(|chars| chars > 0);
        let start_blanks =
            !key.start_skip && (key.start_char > 1 || !(numeric(&key.mods) || key.mods.month));
        let end_blanks = !key.end_skip && counted;
        let line_offsets = key.end_field == Some(1) && counted;
        if line.tab.is_none() && !line_offsets && (start_blanks || end_blanks) {
            said.push(
                format!(
                    "leading blanks are significant in key {number}; \
                     consider also specifying 'b'"
                )
                .into_bytes(),
            );
        }
        if numeric(&key.mods) && key.end_field.is_none_or(|end| end > key.start_field) {
            said.push(format!("key {number} is numeric and spans multiple fields").into_bytes());
            spans = true;
            general_spans |= key.mods.general_numeric;
        }
    }
    let sign = match line.tab {
        Some(b'-') if spans => Some("minus"),
        Some(b'+') if general_spans => Some("plus"),
        _ => None,
    };
    if let (Some(sign), Some(tab)) = (sign, line.tab) {
        said.push(
            [
                b"field separator ",
                quote(&[tab]).as_slice(),
                format!(" is treated as a {sign} sign in numbers").as_bytes(),
            ]
            .concat(),
        );
    }
    if spans && line.tab == Some(b'.') {
        said.push(
            [
                b"field separator ",
                quote(b".").as_slice(),
                b" is treated as a decimal point in numbers",
            ]
            .concat(),
        );
    } else if line.keys.iter().any(|key| numeric(&key.mods)) {
        said.push(
            [
                b"numbers use ",
                quote(b".").as_slice(),
                b" as a decimal point in this locale",
            ]
            .concat(),
        );
    }
    let globals = &line.globals;
    if line.typed && line.own.iter().all(|&own| own) {
        let unused =
            |on: fn(&Mods) -> bool| on(globals) && !line.keys.iter().any(|key| on(&key.mods));
        let reverse = unused(|mods| mods.reverse);
        let ignored: String = [
            // -b stands for a skip at each end of a key, and a key that
            // skips at one end uses only that half of it.
            (
                'b',
                line.skip
                    && !(line.keys.iter().any(|key| key.start_skip)
                        && line.keys.iter().any(|key| key.end_skip)),
            ),
            ('d', unused(|mods| filter(mods) == b'd')),
            ('f', unused(|mods| mods.fold)),
            ('g', unused(|mods| mods.general_numeric)),
            ('h', unused(|mods| mods.human)),
            ('i', unused(|mods| filter(mods) == b'i')),
            ('M', unused(|mods| mods.month)),
            ('n', unused(|mods| mods.numeric)),
            ('R', unused(|mods| mods.random)),
            ('r', reverse && !line.last_resort),
            ('V', unused(|mods| mods.version)),
        ]
        .iter()
        .filter(|(_, on)| *on)
        .map(|(letter, _)| *letter)
        .collect();
        match ignored.len() {
            0 => {}
            1 => said.push(format!("option '-{ignored}' is ignored").into_bytes()),
            _ => said.push(format!("options '-{ignored}' are ignored").into_bytes()),
        }
        if reverse && line.last_resort {
            said.push(b"option '-r' only applies to last-resort comparison".to_vec());
        }
    }
    let ordered = Mods {
        reverse: false,
        ..*globals
    } != Mods::default();
    json!({
        "warnings": said
            .iter()
            .map(|told| byte_text(&[b"sort: ", told.as_slice()].concat()))
            .collect::<Vec<_>>(),
        "keyed": line.typed || line.skip || ordered,
        "utf8": settled.utf8,
    })
}

/// The part of a key its ordering reads, as offsets into the key: a
/// number or a month's three letters after the blanks, where a key that
/// holds none reads nothing, and all of any other key.
fn read(key: &[u8], mods: &Mods) -> (usize, usize) {
    if !(numeric(mods) || mods.month) {
        return (0, key.len());
    }
    let start = key
        .iter()
        .position(|&byte| !is_blank(byte))
        .unwrap_or(key.len());
    let text = &key[start..];
    let length = if mods.month {
        if month(text) > 0 { 3 } else { 0 }
    } else if mods.general_numeric {
        strtod_prefix(text).map_or(0, |(_, end)| end)
    } else {
        let digits = number_length(text);
        let unit = mods.human && digits > 0 && human_unit(text.get(digits)) != 0;
        digits + usize::from(unit)
    };
    (start, start + length)
}

/// The columns one character takes beneath its record: a tab is shown as
/// one `>`, a control character takes none, and one that does not print
/// (an unassigned code point, a form past U+10FFFF) takes one.
fn character_columns(cp: u32) -> usize {
    match cp {
        0x09 => 1,
        0..=0x1F | 0x7F..=0x9F | 0x2028 | 0x2029 => 0,
        _ if !in_ranges(cp, PRINT) => 1,
        _ => usize::try_from(char_width(cp)).unwrap_or(1),
    }
}

/// The columns `text` takes: a byte each in the C locale, a character
/// each in UTF-8, where a byte that starts no character takes one.
fn columns(text: &[u8], utf8: bool) -> usize {
    if !utf8 {
        return text
            .iter()
            .filter(|&&byte| byte == b'\t' || !byte.is_ascii_control())
            .count();
    }
    let (mut at, mut total) = (0, 0);
    while at < text.len() {
        let (length, wide) = match char_at(&text[at..]) {
            Char::Whole(length, cp) => (length, character_columns(cp)),
            Char::Partial | Char::Invalid => (1, 1),
        };
        at += length;
        total += wide;
    }
    total
}

/// Writes each record it reads with a line beneath for every key, and
/// one for the whole record where the last resort compares it: blanks up
/// to where the key's reading starts, then an underscore for each column
/// it reads, or `NO_MATCH` where it reads none. A call writes at most
/// `OUTPUT` bytes, a long record's lines a piece at a time, and the rest
/// waits for `drain`.
pub(super) struct Marker {
    pub compare: Compare,
    pub separator: u8,
    /// Whether the line has keys to mark; without one only the whole
    /// record is.
    pub keyed: bool,
    pub utf8: bool,
    pub records: Records,
    /// How far the record at the front is written, while a call stopped
    /// inside it.
    pub writing: Option<Writing>,
}

/// One of a record's lines being written: which, what it holds, and how
/// many of its bytes are out.
pub(super) struct Writing {
    line: usize,
    shape: Shape,
    done: usize,
}

/// What a line of the listing holds.
enum Shape {
    /// The record, a tab shown as `>`.
    Text,
    /// Blanks, then an underscore for each column read, or `NO_MATCH`
    /// where none is.
    Mark { blanks: usize, wide: usize },
}

impl Shape {
    /// The line's length, its newline included.
    fn length(&self, record: &[u8]) -> usize {
        match *self {
            Shape::Text => record.len() + 1,
            Shape::Mark { blanks, wide: 0 } => blanks + NO_MATCH.len() + 1,
            Shape::Mark { blanks, wide } => blanks + wide + 1,
        }
    }

    /// The line's bytes from `from` to `to`.
    fn write(&self, record: &[u8], from: usize, to: usize, out: &mut Vec<u8>) {
        for at in from..to {
            let byte = match *self {
                Shape::Text => match record.get(at) {
                    Some(b'\t') => b'>',
                    Some(&byte) => byte,
                    None => b'\n',
                },
                Shape::Mark { blanks, wide } => {
                    let body = if wide == 0 { NO_MATCH.len() } else { wide };
                    if at < blanks {
                        b' '
                    } else if at >= blanks + body {
                        b'\n'
                    } else if wide == 0 {
                        NO_MATCH[at - blanks]
                    } else {
                        b'_'
                    }
                }
            };
            out.push(byte);
        }
    }
}

/// The `line`th line of a record's listing, none past its last: the
/// record, a mark for each key when the line has keys, then one for the
/// whole record unless `-s` or `-u` leaves the last resort out.
fn shape(compare: &Compare, keyed: bool, utf8: bool, record: &[u8], line: usize) -> Option<Shape> {
    if line == 0 {
        return Some(Shape::Text);
    }
    let keys = if keyed { compare.keys.len() } else { 0 };
    let mark = |start: usize, end: usize| Shape::Mark {
        blanks: columns(&record[..start], utf8),
        wide: columns(&record[start..end], utf8),
    };
    if let Some(key) = compare.keys.get(line - 1).filter(|_| line <= keys) {
        let (start, end) = compare.key_range(record, key);
        let (from, to) = read(&record[start..end], &key.mods);
        return Some(mark(start + from, start + to));
    }
    let whole = !(keyed && (compare.stable || compare.unique));
    (whole && line == keys + 1).then(|| mark(0, record.len()))
}

impl Marker {
    /// Write the records read so far until `OUTPUT` bytes are out.
    fn pump(&mut self, out: &mut Vec<u8>) {
        let room = out.len() + OUTPUT;
        while out.len() < room {
            let Take::Record((record, _)) = self.records.peek_span(self.separator) else {
                return;
            };
            let mut writing = self.writing.take().unwrap_or(Writing {
                line: 0,
                shape: Shape::Text,
                done: 0,
            });
            loop {
                let length = writing.shape.length(record);
                let to = length.min(writing.done + room.saturating_sub(out.len()));
                writing.shape.write(record, writing.done, to, out);
                writing.done = to;
                if to < length {
                    self.writing = Some(writing);
                    return;
                }
                writing.line += 1;
                writing.done = 0;
                match shape(&self.compare, self.keyed, self.utf8, record, writing.line) {
                    Some(next) => writing.shape = next,
                    None => break,
                }
                if out.len() >= room {
                    self.writing = Some(writing);
                    return;
                }
            }
            self.records.advance();
        }
    }

    fn idle(&self) -> Result<(), StreamError> {
        if self.writing.is_some() {
            Err(StreamError::new("sort: a listing is still being written"))
        } else {
            Ok(())
        }
    }
}

impl Stream for Marker {
    fn feed(&mut self, input: &[u8], out: &mut Vec<u8>) -> Result<(), StreamError> {
        self.idle()?;
        self.records
            .push(input)
            .map_err(|_| StreamError::refusal(b"sort: memory exhausted", 2))?;
        self.pump(out);
        Ok(())
    }

    fn finish(&mut self, out: &mut Vec<u8>) -> Result<(), StreamError> {
        self.idle()?;
        self.records.end();
        self.pump(out);
        Ok(())
    }

    fn busy(&self) -> bool {
        self.writing.is_some()
    }

    fn drain(&mut self, out: &mut Vec<u8>) -> Result<(), StreamError> {
        self.pump(out);
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use serde_json::{Value as Json, json};

    use super::{character_columns, columns, read};
    use crate::commands::builtin::generic::sort::modifiers::Mods;
    use crate::commands::spec::scan::tests::scan;
    use crate::constants::OUTPUT;
    use crate::open;

    type Options<'a> = [(&'a str, &'a str)];

    /// The warnings `--debug` and `options` give, without their `sort: `,
    /// and the marker they open.
    fn opened(options: &Options) -> (Vec<String>, Box<dyn crate::Stream>) {
        let mut typed: Vec<(&str, &[u8])> = vec![("debug", b"")];
        typed.extend(options.iter().map(|(name, text)| (*name, text.as_bytes())));
        let values = scan("sort", &typed).expect("read");
        let warnings = values["debug"]["warnings"]
            .as_array()
            .expect("warnings")
            .iter()
            .map(|line| {
                let bytes = crate::latin1_bytes(line.as_str().expect("text")).expect("bytes");
                String::from_utf8(bytes)
                    .expect("utf8")
                    .trim_start_matches("sort: ")
                    .to_owned()
            })
            .collect();
        let mut config = values["config"].clone();
        config["mode"] = json!("debug");
        config["keyed"] = values["debug"]["keyed"].clone();
        config["utf8"] = values["debug"]["utf8"].clone();
        (
            warnings,
            open("sort", config.to_string().as_bytes()).expect("open"),
        )
    }

    /// What `--debug` and `options` answer: the warnings, and the records
    /// as the marker writes them.
    fn debug(options: &Options, input: &[u8]) -> (Vec<String>, String) {
        let (warnings, mut stream) = opened(options);
        let mut out = Vec::new();
        for piece in input.chunks(3) {
            stream.feed(piece, &mut out).expect("feed");
        }
        stream.finish(&mut out).expect("finish");
        (warnings, String::from_utf8_lossy(&out).into_owned())
    }

    fn warned(options: &Options) -> Vec<String> {
        debug(options, b"").0
    }

    fn marked(options: &Options, input: &[u8]) -> String {
        debug(options, input).1
    }

    const BYTES: &str = "text ordering performed using simple byte comparison";
    const POINT: &str = "numbers use '.' as a decimal point in this locale";

    fn blanks(key: usize) -> String {
        format!("leading blanks are significant in key {key}; consider also specifying 'b'")
    }

    fn spans(key: usize) -> String {
        format!("key {key} is numeric and spans multiple fields")
    }

    #[test]
    fn a_record_is_marked_whole_and_once_more_for_each_key() {
        let lines = b"a 10\nb 2\n";
        for (options, expected) in [
            (&[][..], "a 10\n____\nb 2\n___\n"),
            (&[("reverse", "")], "a 10\n____\nb 2\n___\n"),
            (&[("stable", "")], "a 10\n____\nb 2\n___\n"),
            (&[("unique", "")], "a 10\n____\nb 2\n___\n"),
            (
                &[("ignore_leading_blanks", "")],
                "a 10\n____\n____\nb 2\n___\n___\n",
            ),
            (&[("ignore_case", "")], "a 10\n____\n____\nb 2\n___\n___\n"),
            (&[("key", "2")], "a 10\n ___\n____\nb 2\n __\n___\n"),
            (&[("key", "2b")], "a 10\n  __\n____\nb 2\n  _\n___\n"),
            (
                &[("key", "2,2n"), ("key", "1,1")],
                "a 10\n  __\n_\n____\nb 2\n  _\n_\n___\n",
            ),
            (&[("key", "2,2n"), ("stable", "")], "a 10\n  __\nb 2\n  _\n"),
            (&[("key", "2,2n"), ("unique", "")], "a 10\n  __\nb 2\n  _\n"),
            (
                &[("numeric_sort", ""), ("stable", "")],
                "a 10\n^ no match for key\nb 2\n^ no match for key\n",
            ),
            (
                &[("key", "3")],
                "a 10\n    ^ no match for key\n____\nb 2\n   ^ no match for key\n___\n",
            ),
            (
                &[("key", "2,1")],
                "a 10\n ^ no match for key\n____\nb 2\n ^ no match for key\n___\n",
            ),
            (&[("key", "2,1.5")], "a 10\n ___\n____\nb 2\n __\n___\n"),
            (
                &[("key", "2.3,2.1")],
                "a 10\n   ^ no match for key\n____\nb 2\n   ^ no match for key\n___\n",
            ),
            (
                &[("field_separator", ":"), ("key", "2")],
                "a 10\n    ^ no match for key\n____\nb 2\n   ^ no match for key\n___\n",
            ),
        ] {
            assert_eq!(marked(options, lines), expected, "{options:?}");
        }
    }

    #[test]
    fn a_long_record_is_listed_a_bounded_piece_at_a_time() {
        let width = 100_000;
        let record = [&b"x".repeat(width)[..], b"\ty\n"].concat();
        let mut options = vec![("key", "1"); 8];
        options.push(("key", "3"));
        let (_, mut stream) = opened(&options);
        let mut out = Vec::new();
        let mut calls = 0;
        let mut step = |out: &mut Vec<u8>, last: usize| {
            assert!(out.len() - last <= OUTPUT);
            calls += 1;
        };
        for piece in record.chunks(OUTPUT * 2) {
            let last = out.len();
            stream.feed(piece, &mut out).expect("feed");
            step(&mut out, last);
            while stream.busy() {
                let last = out.len();
                stream.drain(&mut out).expect("drain");
                step(&mut out, last);
            }
        }
        stream.finish(&mut out).expect("finish");
        assert!(!stream.busy());
        let mut expected = [&b"x".repeat(width)[..], b">y\n"].concat();
        for _ in 0..8 {
            expected.extend(b"_".repeat(width + 2));
            expected.push(b'\n');
        }
        expected.extend(b" ".repeat(width + 2));
        expected.extend_from_slice(b"^ no match for key\n");
        expected.extend(b"_".repeat(width + 2));
        expected.push(b'\n');
        assert_eq!(out.len(), expected.len());
        assert!(out == expected);
        assert!(calls > expected.len() / OUTPUT);
    }

    #[test]
    fn a_tab_shows_as_a_mark_and_a_record_ends_in_a_newline() {
        assert_eq!(
            marked(&[("key", "2n")], b"b\t2\na\t10"),
            "b>2\n  _\n___\na>10\n  __\n____\n"
        );
        assert_eq!(
            marked(&[("zero_terminated", "")], b"b 2\na 10\n\0"),
            "b 2\na 10\n\n_______\n"
        );
        assert_eq!(
            marked(&[("zero_terminated", ""), ("key", "2n")], b"b 2\0a 10\0"),
            "b 2\n  _\n___\na 10\n  __\n____\n"
        );
        assert_eq!(marked(&[], b"\n"), "\n^ no match for key\n");
        assert_eq!(
            marked(&[("key", "1")], b"\n"),
            "\n^ no match for key\n^ no match for key\n"
        );
        assert_eq!(marked(&[], b""), "");
    }

    /// The columns of what a key reads at the front of `text`.
    fn reads(text: &str, mods: Mods) -> String {
        let (start, end) = read(text.as_bytes(), &mods);
        format!("{}{}", " ".repeat(start), "_".repeat(end - start))
    }

    #[test]
    fn a_number_is_marked_as_far_as_it_reads() {
        let numeric = Mods {
            numeric: true,
            ..Mods::default()
        };
        for (text, expected) in [
            ("1.5", "___"),
            ("-2", "__"),
            ("+3", ""),
            (" 1e3", " _"),
            ("0x10", "_"),
            ("abc", ""),
            ("", ""),
            ("1,000", "_"),
            (" -12abc", " ___"),
            ("- 3", ""),
            ("--4", ""),
            (".5", "__"),
            ("-.5", "___"),
            ("1.", "__"),
            ("1..2", "__"),
            (".", ""),
            ("-", ""),
            ("-.", ""),
            ("1.e", "__"),
            ("00.50x", "_____"),
            ("-0", "__"),
            ("  12  ", "  __"),
            ("\t1", " _"),
        ] {
            assert_eq!(reads(text, numeric), expected, "-n {text:?}");
        }
        let human = Mods {
            human: true,
            ..Mods::default()
        };
        for (text, expected) in [
            ("1K", "__"),
            ("1Ki", "__"),
            ("1k", "__"),
            ("1E", "__"),
            ("1.5K", "____"),
            ("-1K", "___"),
            ("K", ""),
            ("1 K", "_"),
            ("1Kx", "__"),
            ("1.5.5K", "___"),
            ("1b", "_"),
            ("1g", "_"),
            ("1m", "_"),
            ("1M", "__"),
            ("1Q", "__"),
            ("1.K", "___"),
            (".K", ""),
            ("-K", ""),
            ("-.5K", "____"),
            ("1KK", "__"),
            ("0K", "__"),
            ("1-", "_"),
        ] {
            assert_eq!(reads(text, human), expected, "-h {text:?}");
        }
        let general = Mods {
            general_numeric: true,
            ..Mods::default()
        };
        for (text, expected) in [
            ("1.5", "___"),
            ("+3", "__"),
            (" 1e3", " ___"),
            ("0x10", "____"),
            ("abc", ""),
            ("1,000", "_"),
            ("inf", "___"),
            ("-inf", "____"),
            ("nan", "___"),
            ("nanx", "___"),
            ("1e", "_"),
            ("1e+", "_"),
            ("0x1p3", "_____"),
            (" INFINITY", " ________"),
            ("nan(abc)x", "________"),
            ("infinit", "___"),
            ("0x", "_"),
            ("0x.8p", "____"),
            ("1e5x", "___"),
            (".e5", ""),
            ("1_000", "_"),
            ("0X1P-2z", "______"),
            ("InFx", "___"),
            ("+.", ""),
            ("-", ""),
            ("1e-5", "____"),
            ("1E+5x", "____"),
            ("0x1p", "___"),
            ("0xp1", "_"),
            ("0x.p1", "_"),
            ("0x1.8p1", "_______"),
            (".5e1", "____"),
            ("5.e1", "____"),
            ("in", ""),
            ("nan(", "___"),
            ("nan()", "_____"),
            ("nan(a_1)", "________"),
            ("nan(a b)", "___"),
            ("-nan", "____"),
            ("+nan(1)x", "_______"),
            ("-0x1", "____"),
            ("+0X.Ap2", "_______"),
            ("00x1", "__"),
            ("1e0x1", "___"),
            ("1.5.5", "___"),
        ] {
            assert_eq!(reads(text, general), expected, "-g {text:?}");
        }
        let months = Mods {
            month: true,
            ..Mods::default()
        };
        for (text, expected) in [
            ("jan", "___"),
            (" mar", " ___"),
            ("xyz", ""),
            ("December", "___"),
            ("ma", ""),
            ("MAY5", "___"),
            ("fe b", ""),
            ("  12  ", "  "),
        ] {
            assert_eq!(reads(text, months), expected, "-M {text:?}");
        }
        assert_eq!(reads(" ab ", Mods::default()), "____");
    }

    #[test]
    fn a_number_is_read_no_further_than_its_key() {
        for (options, record, expected) in [
            (&[("key", "1.1,1.1n")][..], "  5", " ^ no match for key"),
            (&[("key", "1.1,1.2n")], "  5", "  ^ no match for key"),
            (&[("key", "1.1,1.3n")], "  5", "  _"),
            (&[("key", "1.1,1.3n")], " 12345", " __"),
            (&[("key", "1.1,1.3g")], " 12345", " __"),
            (&[("key", "1.1,1.3h")], " 12K45", " __"),
            (&[("key", "1.1,1.4h")], " 12K45", " ___"),
            (&[("key", "1.1,1.3M")], " jan", " ^ no match for key"),
            (&[("key", "1.1,1.4M")], " jan", " ___"),
            (&[("key", "1.1,1.5g")], " 1.5e3", " ___"),
            (&[("key", "1.1,1.3g")], " 0x1F", " _"),
            (&[("key", "1.1,1.6g")], " infinity", " ___"),
            (
                &[("field_separator", ":"), ("key", "1,1n")],
                " :5",
                " ^ no match for key",
            ),
        ] {
            let all = marked(options, record.as_bytes());
            let line = all.lines().nth(1).expect("a key's line");
            assert_eq!(line, expected, "{options:?} {record:?}");
        }
    }

    #[test]
    fn a_column_is_a_byte_in_the_c_locale_and_a_character_in_utf8() {
        for (text, bytes, characters) in [
            ("a\tb", 3, 3),
            ("a\u{1}b\u{7f}", 2, 2),
            ("\u{e9}a", 3, 2),
            ("\u{3042}", 3, 2),
            ("\u{301}x", 3, 1),
            ("\u{1f600}", 4, 2),
            ("\u{85}", 2, 0),
            ("\u{a0}", 2, 1),
            ("\u{200b}", 3, 0),
            ("\u{ff21}", 3, 2),
            ("\u{ad}", 2, 1),
            ("\u{115f}", 3, 2),
            ("\u{1f44d}\u{1f3fd}", 8, 4),
            ("\u{fe0f}", 3, 0),
            ("\u{200d}", 3, 0),
            ("\u{d7ff}", 3, 1),
            ("\u{fffd}", 3, 1),
            ("\u{3000}", 3, 2),
            ("\u{2028}", 3, 0),
            ("\u{80}", 2, 0),
            ("\u{378}", 2, 1),
            ("\u{ffff}", 3, 1),
            ("\u{e000}", 3, 1),
            ("\u{e0001}", 4, 0),
            ("\u{1f1e6}", 4, 1),
            ("\u{2065}", 3, 1),
            ("\u{1160}", 3, 0),
            ("\u{3164}", 3, 0),
            ("\u{600}", 2, 1),
        ] {
            assert_eq!(columns(text.as_bytes(), false), bytes, "{text:?} in C");
            assert_eq!(columns(text.as_bytes(), true), characters, "{text:?}");
        }
        for (raw, characters) in [
            (&b"\xff"[..], 1),
            (b"\xed\xa0\x80", 3),
            (b"\xc3c", 2),
            (b"\xf4\x90\x80\x80", 1),
            (b"\xe0\x80\x80", 3),
            (b"\xf8\x88\x80\x80\x80", 1),
            (b"\xf0\x9f\x98y", 4),
            (b"5\xc3", 2),
        ] {
            assert_eq!(columns(raw, true), characters, "{raw:?}");
            assert_eq!(columns(raw, false), raw.len(), "{raw:?} in C");
        }
        assert_eq!(character_columns(0x11_0000), 1);
        assert_eq!(
            marked(
                &[("LC_ALL", "C.UTF-8"), ("key", "2")],
                "\u{e9}\tb\n\u{3042} c\n".as_bytes()
            ),
            "\u{e9}>b\n __\n___\n\u{3042} c\n  __\n____\n"
        );
        assert_eq!(
            marked(&[("key", "2")], "\u{3042} c\n".as_bytes()),
            "\u{3042} c\n   __\n_____\n"
        );
        assert_eq!(
            marked(&[("key", "2b")], b"a \x01\x02\n"),
            "a \u{1}\u{2}\n  ^ no match for key\n__\n"
        );
    }

    #[test]
    fn a_key_is_told_of_its_blanks_and_a_number_of_its_fields() {
        for (options, expected) in [
            (&[][..], vec![BYTES.to_owned()]),
            (&[("key", "2")], vec![BYTES.to_owned(), blanks(1)]),
            (&[("key", "2b")], vec![BYTES.to_owned()]),
            (
                &[("ignore_leading_blanks", ""), ("key", "2")],
                vec![BYTES.to_owned()],
            ),
            (
                &[("field_separator", " "), ("key", "2")],
                vec![BYTES.to_owned()],
            ),
            (
                &[("key", "2n")],
                vec![BYTES.to_owned(), spans(1), POINT.to_owned()],
            ),
            (&[("key", "2,2n")], vec![BYTES.to_owned(), POINT.to_owned()]),
            (
                &[("numeric_sort", "")],
                vec![BYTES.to_owned(), POINT.to_owned()],
            ),
            (
                &[("key", "2,2n"), ("key", "1,1")],
                vec![BYTES.to_owned(), blanks(2), POINT.to_owned()],
            ),
            (
                &[("key", "2n"), ("key", "1")],
                vec![BYTES.to_owned(), spans(1), blanks(2), POINT.to_owned()],
            ),
            (
                &[("key", "2,1")],
                vec![
                    BYTES.to_owned(),
                    "key 1 has zero width and will be ignored".to_owned(),
                ],
            ),
            (
                &[("key", "2,1n")],
                vec![
                    BYTES.to_owned(),
                    "key 1 has zero width and will be ignored".to_owned(),
                    POINT.to_owned(),
                ],
            ),
            (&[("key", "1.2,1.1")], vec![BYTES.to_owned()]),
            (&[("key", "1.2,1.3")], vec![BYTES.to_owned()]),
            (&[("key", "1,1.1")], vec![BYTES.to_owned()]),
            (&[("key", "1,1.0")], vec![BYTES.to_owned(), blanks(1)]),
            (&[("key", "1.3,2.1")], vec![BYTES.to_owned(), blanks(1)]),
            (&[("key", "2,2b")], vec![BYTES.to_owned(), blanks(1)]),
            (&[("key", "2b,2")], vec![BYTES.to_owned()]),
            (&[("key", "2b,2.2")], vec![BYTES.to_owned(), blanks(1)]),
            (&[("key", "2b,2.2b")], vec![BYTES.to_owned()]),
            (&[("key", "2M")], vec![BYTES.to_owned()]),
            (&[("key", "2.2M")], vec![BYTES.to_owned(), blanks(1)]),
            (&[("key", "2V")], vec![BYTES.to_owned(), blanks(1)]),
            (
                &[("key", "2.2n")],
                vec![BYTES.to_owned(), blanks(1), spans(1), POINT.to_owned()],
            ),
            (
                &[("key", "2.1n")],
                vec![BYTES.to_owned(), spans(1), POINT.to_owned()],
            ),
            (
                &[("key", "2,2.2n")],
                vec![BYTES.to_owned(), blanks(1), POINT.to_owned()],
            ),
            (
                &[("key", "2,2.2bn")],
                vec![BYTES.to_owned(), POINT.to_owned()],
            ),
            (
                &[("key", "2b,2.2n")],
                vec![BYTES.to_owned(), blanks(1), POINT.to_owned()],
            ),
            (
                &[("key", "1,2n")],
                vec![BYTES.to_owned(), spans(1), POINT.to_owned()],
            ),
            (
                &[("key", "1,1.0n")],
                vec![BYTES.to_owned(), POINT.to_owned()],
            ),
        ] {
            assert_eq!(warned(options), expected, "{options:?}");
        }
    }

    #[test]
    fn a_separator_a_number_can_hold_is_named() {
        let separator = |sign: &str, what: &str| {
            format!("field separator '{sign}' is treated as a {what} in numbers")
        };
        for (options, expected) in [
            (
                &[("field_separator", "-"), ("key", "2n")][..],
                vec![spans(1), separator("-", "minus sign"), POINT.to_owned()],
            ),
            (
                &[("field_separator", "-"), ("key", "2,2n")],
                vec![POINT.to_owned()],
            ),
            (
                &[("field_separator", "-"), ("numeric_sort", "")],
                vec![POINT.to_owned()],
            ),
            (
                &[("field_separator", "-"), ("key", "2h")],
                vec![spans(1), separator("-", "minus sign"), POINT.to_owned()],
            ),
            (
                &[("field_separator", "+"), ("key", "2g")],
                vec![spans(1), separator("+", "plus sign"), POINT.to_owned()],
            ),
            (
                &[("field_separator", "+"), ("key", "2n")],
                vec![spans(1), POINT.to_owned()],
            ),
            (
                &[("field_separator", "+"), ("key", "2n"), ("key", "3,3g")],
                vec![spans(1), POINT.to_owned()],
            ),
            (
                &[("field_separator", "+"), ("key", "2,2n"), ("key", "3g")],
                vec![spans(2), separator("+", "plus sign"), POINT.to_owned()],
            ),
            (
                &[("field_separator", "."), ("key", "2n")],
                vec![spans(1), separator(".", "decimal point")],
            ),
            (
                &[("field_separator", "."), ("key", "2,2n")],
                vec![POINT.to_owned()],
            ),
            (
                &[("field_separator", "."), ("key", "2"), ("numeric_sort", "")],
                vec![spans(1), separator(".", "decimal point")],
            ),
            (
                &[("field_separator", "."), ("key", "2M"), ("key", "1,1g")],
                vec![POINT.to_owned()],
            ),
            (
                &[("field_separator", ","), ("key", "2n")],
                vec![spans(1), POINT.to_owned()],
            ),
            (
                &[("field_separator", "-"), ("key", "2,1n")],
                vec![
                    "key 1 has zero width and will be ignored".to_owned(),
                    POINT.to_owned(),
                ],
            ),
        ] {
            assert_eq!(warned(options)[1..], expected, "{options:?}");
        }
    }

    #[test]
    fn a_global_option_no_key_carries_is_named() {
        let ignored = |letters: &str| {
            if letters.len() == 1 {
                format!("option '-{letters}' is ignored")
            } else {
                format!("options '-{letters}' are ignored")
            }
        };
        let last_resort = "option '-r' only applies to last-resort comparison".to_owned();
        for (options, expected) in [
            (
                &[("key", "1b,1"), ("numeric_sort", "")][..],
                vec![ignored("n")],
            ),
            (
                &[("key", "1b,1"), ("numeric_sort", ""), ("key", "2b")],
                vec![ignored("n")],
            ),
            (
                &[("key", "1b,1"), ("numeric_sort", ""), ("key", "2")],
                vec![spans(2), POINT.to_owned()],
            ),
            (
                &[("key", "1b,1"), ("ignore_case", ""), ("key", "2")],
                vec![blanks(2)],
            ),
            (
                &[("key", "1b,1r"), ("ignore_leading_blanks", "")],
                vec![ignored("b")],
            ),
            (&[("key", "1b,1f"), ("ignore_case", "")], vec![]),
            (&[("key", "1b,1d"), ("ignore_case", "")], vec![ignored("f")]),
            (
                &[("key", "1b,1i"), ("dictionary_order", "")],
                vec![ignored("d")],
            ),
            (
                &[("key", "1b,1d"), ("ignore_nonprinting", "")],
                vec![ignored("i")],
            ),
            (
                &[("key", "1b,1di"), ("ignore_nonprinting", "")],
                vec![ignored("i")],
            ),
            (
                &[
                    ("key", "1b,1i"),
                    ("dictionary_order", ""),
                    ("ignore_nonprinting", ""),
                ],
                vec![ignored("d")],
            ),
            (&[("key", "1b,1di"), ("dictionary_order", "")], vec![]),
            (
                &[
                    ("key", "1b,1r"),
                    ("ignore_leading_blanks", ""),
                    ("dictionary_order", ""),
                    ("ignore_case", ""),
                    ("general_numeric_sort", ""),
                    ("ignore_nonprinting", ""),
                    ("month_sort", ""),
                    ("numeric_sort", ""),
                    ("random_sort", ""),
                    ("version_sort", ""),
                    ("human_numeric_sort", ""),
                ],
                vec![ignored("bdfghMnRV")],
            ),
            (
                &[("key", "1b,1n"), ("reverse", "")],
                vec![POINT.to_owned(), last_resort.clone()],
            ),
            (
                &[("key", "1b,1n"), ("reverse", ""), ("stable", "")],
                vec![POINT.to_owned(), ignored("r")],
            ),
            (
                &[
                    ("key", "1b,1n"),
                    ("reverse", ""),
                    ("unique", ""),
                    ("ignore_leading_blanks", ""),
                ],
                vec![POINT.to_owned(), ignored("br")],
            ),
            (
                &[
                    ("key", "1b,1n"),
                    ("reverse", ""),
                    ("stable", ""),
                    ("random_sort", ""),
                ],
                vec![POINT.to_owned(), ignored("Rr")],
            ),
            (
                &[
                    ("key", "1b,1n"),
                    ("reverse", ""),
                    ("stable", ""),
                    ("version_sort", ""),
                ],
                vec![POINT.to_owned(), ignored("rV")],
            ),
            (&[("key", "1b,1r"), ("reverse", ""), ("stable", "")], vec![]),
            (
                &[("key", "1b,1"), ("key", "2b,2r"), ("reverse", "")],
                vec![],
            ),
            (
                &[("key", "1,1b"), ("numeric_sort", "")],
                vec![blanks(1), ignored("n")],
            ),
            (&[("reverse", "")], vec![]),
            (
                &[("numeric_sort", ""), ("reverse", ""), ("stable", "")],
                vec![POINT.to_owned()],
            ),
            (
                &[("key", "2,1r"), ("numeric_sort", "")],
                vec![
                    "key 1 has zero width and will be ignored".to_owned(),
                    ignored("n"),
                ],
            ),
        ] {
            assert_eq!(warned(options)[1..], expected, "{options:?}");
        }
    }

    #[test]
    fn the_collation_is_named_as_the_environment_sets_it() {
        let rules = |name: &str| format!("text ordering performed using {name} sorting rules");
        let failed = "failed to set locale".to_owned();
        for (options, expected) in [
            (&[("LC_ALL", "C")][..], vec![BYTES.to_owned()]),
            (&[("LC_ALL", "POSIX")], vec![BYTES.to_owned()]),
            (&[("LANG", "POSIX")], vec![BYTES.to_owned()]),
            (
                &[("LC_ALL", "C.UTF-8")],
                vec![rules("\u{2018}C.UTF-8\u{2019}")],
            ),
            (&[("LANG", "C.utf8")], vec![rules("\u{2018}C.utf8\u{2019}")]),
            (
                &[("LC_ALL", "C.UTF-8@x")],
                vec![rules("\u{2018}C.UTF-8@x\u{2019}")],
            ),
            (
                &[("LANG", "C"), ("LC_COLLATE", "C.UTF-8")],
                vec![rules("'C.UTF-8'")],
            ),
            (
                &[("LANG", "C.UTF-8"), ("LC_COLLATE", "C")],
                vec![BYTES.to_owned()],
            ),
            (
                &[("LANG", "C.UTF-8"), ("LC_ALL", "C")],
                vec![BYTES.to_owned()],
            ),
            (
                &[("LANG", "C.UTF-8"), ("LC_ALL", "")],
                vec![rules("\u{2018}C.UTF-8\u{2019}")],
            ),
            (
                &[("LC_ALL", "C.UTF-8"), ("LANG", "bogus")],
                vec![rules("\u{2018}C.UTF-8\u{2019}")],
            ),
            (&[("LC_MESSAGES", "C.UTF-8")], vec![BYTES.to_owned()]),
            (&[("LANG", "bogus")], vec![failed.clone(), BYTES.to_owned()]),
            (
                &[("LC_ALL", "posix")],
                vec![failed.clone(), BYTES.to_owned()],
            ),
            (&[("LC_ALL", "c")], vec![failed.clone(), BYTES.to_owned()]),
            (
                &[("LC_ALL", "C.ISO-8859-1")],
                vec![failed.clone(), BYTES.to_owned()],
            ),
            (&[("LC_ALL", "C@x")], vec![failed.clone(), BYTES.to_owned()]),
            (
                &[("LC_TIME", "bogus"), ("LANG", "C.UTF-8")],
                vec![failed.clone(), BYTES.to_owned()],
            ),
            (
                &[("LANG", "bogus"), ("LC_COLLATE", "C"), ("LC_CTYPE", "C")],
                vec![failed.clone(), BYTES.to_owned()],
            ),
        ] {
            assert_eq!(warned(options), expected, "{options:?}");
        }
        assert_eq!(
            warned(&[
                ("LC_ALL", "C.UTF-8"),
                ("field_separator", "-"),
                ("key", "1n"),
                ("reverse", ""),
                ("ignore_leading_blanks", "")
            ]),
            [
                rules("\u{2018}C.UTF-8\u{2019}"),
                spans(1),
                "field separator \u{2018}-\u{2019} is treated as a minus sign in numbers"
                    .to_owned(),
                "numbers use \u{2018}.\u{2019} as a decimal point in this locale".to_owned(),
                "option '-b' is ignored".to_owned(),
                "option '-r' only applies to last-resort comparison".to_owned(),
            ]
        );
        // Lines from coreutils 9.7 (debian:stable-slim): -b is used only
        // once the keys skip blanks at both their starts and their ends.
        let ignored = "option '-b' is ignored".to_owned();
        let significant = |key: usize| blanks(key);
        for (keys, expected) in [
            (&["1b,1b"][..], vec![BYTES.to_owned()]),
            (&["1b,1", "2,2b"], vec![BYTES.to_owned(), significant(2)]),
            (&["1b,1b", "2,2"], vec![BYTES.to_owned()]),
            (&["1b,1"], vec![BYTES.to_owned(), ignored.clone()]),
            (
                &["1,1b"],
                vec![BYTES.to_owned(), significant(1), ignored.clone()],
            ),
        ] {
            let mut options = vec![("ignore_leading_blanks", "")];
            options.extend(keys.iter().map(|key| ("key", *key)));
            assert_eq!(warned(&options), expected, "{keys:?}");
        }
        assert_eq!(
            warned(&[("LANG", "C"), ("LC_CTYPE", "C.UTF-8"), ("key", "2n")]),
            [
                BYTES.to_owned(),
                spans(1),
                "numbers use \u{2018}.\u{2019} as a decimal point in this locale".to_owned(),
            ]
        );
    }

    #[test]
    fn debug_refuses_a_check_and_an_output_after_the_keys_are_read() {
        let refused = |options: &Options| {
            let mut typed: Vec<(&str, &[u8])> = vec![("debug", b"")];
            typed.extend(options.iter().map(|(name, text)| (*name, text.as_bytes())));
            let (stderr, status) = scan("sort", &typed).expect_err("refused");
            (String::from_utf8_lossy(&stderr).into_owned(), status)
        };
        for (options, expected) in [
            (
                &[("c", "")][..],
                "sort: options '-c --debug' are incompatible",
            ),
            (&[("C", "")], "sort: options '-C --debug' are incompatible"),
            (
                &[("check", "quiet")],
                "sort: options '-C --debug' are incompatible",
            ),
            (
                &[("c", ""), ("", "f"), ("", "g")],
                "sort: options '-c --debug' are incompatible",
            ),
            (
                &[("output", "out"), ("c", "")],
                "sort: options '-c --debug' are incompatible",
            ),
            (
                &[("output", "out")],
                "sort: options '-o --debug' are incompatible",
            ),
            (
                &[
                    ("c", ""),
                    ("key", "1,1"),
                    ("numeric_sort", ""),
                    ("general_numeric_sort", ""),
                ],
                "sort: options '-gn' are incompatible",
            ),
            (
                &[("C", ""), ("c", "")],
                "sort: options '-cC' are incompatible",
            ),
        ] {
            assert_eq!(refused(options), (expected.to_owned(), 2), "{options:?}");
        }
        let plain: Json = scan("sort", &[("LC_ALL", b"C.UTF-8")]).expect("read");
        assert_eq!(plain["debug"], Json::Null);
    }
}
