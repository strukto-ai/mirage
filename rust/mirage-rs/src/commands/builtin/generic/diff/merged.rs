//! A merged output: both files as one, each group of lines written by its
//! group format and each line by its line format, as the diffutils 3.10
//! manual describes them ("Line Group Formats", "Line Formats") and the
//! pinned `diff` writes them. A `%` that opens no conversion is itself.

use std::ops::Range;

/// The bytes a row copies into its text; anything longer is queued as its
/// own piece, so a long line or a wide field is never held twice.
const SHORT: usize = 4096;
/// The longest run of blanks a spaced-out tab copies; a longer one is
/// held as its count, so a line of tabs costs no more than its tabs.
const BLANKS: usize = 32;
/// The conditionals one format nests; one opened deeper is written as it
/// is typed.
const DEPTH: usize = 128;
const GROUP_LETTERS: &[u8] = b"eflmnEFLMN";

/// One part of what a format writes, for the engine to queue.
pub(super) enum Part {
    Text(Vec<u8>),
    /// One byte, `count` times over.
    Fill {
        byte: u8,
        count: usize,
    },
    /// Bytes of an input, by their place in it.
    Range {
        input: usize,
        bytes: Range<usize>,
    },
    /// The same as `-t` writes them.
    Expand {
        input: usize,
        bytes: Range<usize>,
    },
    /// Lines of an input, each to be written by the line format at
    /// `format`: the old lines' at 0, the new lines' at 1, the unchanged
    /// lines' at 2.
    Lines {
        input: usize,
        lines: Range<usize>,
        format: usize,
    },
}

/// Output in the making: text gathered into one part until something too
/// long to copy comes between.
#[derive(Default)]
pub(super) struct Row {
    parts: Vec<Part>,
    text: Vec<u8>,
}

impl Row {
    pub(super) fn text(&mut self, bytes: &[u8]) {
        self.text.extend_from_slice(bytes);
    }

    fn fill(&mut self, byte: u8, count: usize) {
        if count <= SHORT {
            self.text.resize(self.text.len() + count, byte);
        } else {
            self.part(Part::Fill { byte, count });
        }
    }

    /// The blanks a tab is spaced out to.
    pub(super) fn blanks(&mut self, count: usize) {
        if count <= BLANKS {
            self.text.resize(self.text.len() + count, b' ');
        } else {
            self.part(Part::Fill { byte: b' ', count });
        }
    }

    /// Part of an input, copied when it is short.
    pub(super) fn range(&mut self, input: usize, bytes: Range<usize>, source: &[u8]) {
        if bytes.len() <= SHORT {
            self.text.extend_from_slice(&source[bytes]);
        } else {
            self.part(Part::Range { input, bytes });
        }
    }

    /// Part of an input as `-t` writes it.
    pub(super) fn expand(&mut self, input: usize, bytes: Range<usize>) {
        self.part(Part::Expand { input, bytes });
    }

    fn part(&mut self, part: Part) {
        self.flush();
        self.parts.push(part);
    }

    fn flush(&mut self) {
        if !self.text.is_empty() {
            let text = std::mem::take(&mut self.text);
            self.parts.push(Part::Text(text));
        }
    }

    pub(super) fn done(mut self) -> Vec<Part> {
        self.flush();
        self.parts
    }
}

#[derive(Clone, Copy, Debug, PartialEq)]
enum Radix {
    Decimal,
    Octal,
    Hex,
    UpperHex,
}

/// A printf conversion of a line number: `-` and `0` flags (`'` groups
/// nothing in the C locale), a width, a precision, and `d`, `o`, `x` or
/// `X`.
#[derive(Debug, PartialEq)]
pub(super) struct Number {
    left: bool,
    zero: bool,
    width: usize,
    precision: Option<usize>,
    radix: Radix,
}

impl Number {
    /// The value as printf writes it: no digit for a zero under a zero
    /// precision, zeros up to the precision, then the width made up with
    /// blanks before, zeros before (`0`, when no precision is given) or
    /// blanks after (`-`). A width or precision past `int` is nothing at
    /// all: printf refuses it before it writes, and diff goes on with the
    /// rest of the line.
    pub(super) fn write(&self, value: usize, row: &mut Row) {
        let widest = i32::MAX as usize;
        if self.width > widest || self.precision.is_some_and(|precision| precision > widest) {
            return;
        }
        let digits = if value == 0 && self.precision == Some(0) {
            String::new()
        } else {
            match self.radix {
                Radix::Decimal => format!("{value}"),
                Radix::Octal => format!("{value:o}"),
                Radix::Hex => format!("{value:x}"),
                Radix::UpperHex => format!("{value:X}"),
            }
        };
        let mut zeros = self.precision.unwrap_or(0).saturating_sub(digits.len());
        let pad = self
            .width
            .saturating_sub(zeros.saturating_add(digits.len()));
        let (before, after) = if self.left {
            (0, pad)
        } else if self.zero && self.precision.is_none() {
            zeros += pad;
            (0, 0)
        } else {
            (pad, 0)
        };
        row.fill(b' ', before);
        row.fill(b'0', zeros);
        row.text(digits.as_bytes());
        row.fill(b' ', after);
    }
}

fn count(format: &[u8]) -> (usize, &[u8]) {
    let digits = format.iter().take_while(|b| b.is_ascii_digit()).count();
    let value = format[..digits].iter().fold(0usize, |value, digit| {
        value
            .saturating_mul(10)
            .saturating_add(usize::from(digit - b'0'))
    });
    (value, &format[digits..])
}

/// A printf conversion past its `%`, and what follows it.
fn number(format: &[u8]) -> Option<(Number, &[u8])> {
    let flags = format
        .iter()
        .take_while(|b| matches!(b, b'-' | b'\'' | b'0'))
        .count();
    let (width, rest) = count(&format[flags..]);
    let (precision, rest) = match rest.split_first() {
        Some((b'.', rest)) => {
            let (precision, rest) = count(rest);
            (Some(precision), rest)
        }
        _ => (None, rest),
    };
    let (conversion, rest) = rest.split_first()?;
    let radix = match conversion {
        b'd' => Radix::Decimal,
        b'o' => Radix::Octal,
        b'x' => Radix::Hex,
        b'X' => Radix::UpperHex,
        _ => return None,
    };
    let spec = Number {
        left: format[..flags].contains(&b'-'),
        zero: format[..flags].contains(&b'0'),
        width,
        precision,
        radix,
    };
    Some((spec, rest))
}

/// `c'C'` or `c'\O'` past its `%`: the one byte it stands for, C any byte
/// but a quote or a backslash and O one to three octal digits, and what
/// follows it.
fn quoted(format: &[u8]) -> Option<(u8, &[u8])> {
    let rest = format.strip_prefix(b"c'")?;
    let (byte, rest) = match rest.split_first()? {
        (b'\'', _) => return None,
        (b'\\', rest) => {
            let digits = rest
                .iter()
                .take(3)
                .take_while(|b| (b'0'..=b'7').contains(b))
                .count();
            if digits == 0 {
                return None;
            }
            let value = rest[..digits]
                .iter()
                .fold(0u32, |value, digit| value * 8 + u32::from(digit - b'0'));
            (value as u8, &rest[digits..])
        }
        (byte, rest) => (*byte, rest),
    };
    Some((byte, rest.strip_prefix(b"'")?))
}

#[derive(Debug, PartialEq)]
pub(super) enum LineItem {
    Text(Vec<u8>),
    /// `%l`, the line without its newline, or `%L`, with the newline it
    /// has.
    Line {
        whole: bool,
    },
    /// The line's number.
    Number(Number),
}

fn flush<T>(text: &mut Vec<u8>, items: &mut Vec<T>, wrap: fn(Vec<u8>) -> T) {
    if !text.is_empty() {
        items.push(wrap(std::mem::take(text)));
    }
}

pub(super) fn line_format(format: &[u8]) -> Vec<LineItem> {
    let mut items = Vec::new();
    let mut text = Vec::new();
    let mut rest = format;
    while let Some((&byte, after)) = rest.split_first() {
        rest = after;
        if byte != b'%' {
            text.push(byte);
            continue;
        }
        match after.first() {
            Some(b'%') => {
                text.push(b'%');
                rest = &after[1..];
            }
            Some(letter @ (b'l' | b'L')) => {
                flush(&mut text, &mut items, LineItem::Text);
                items.push(LineItem::Line {
                    whole: *letter == b'L',
                });
                rest = &after[1..];
            }
            Some(b'c') => match quoted(after) {
                Some((byte, more)) => {
                    text.push(byte);
                    rest = more;
                }
                None => text.push(b'%'),
            },
            _ => match number(after) {
                Some((spec, [b'n', more @ ..])) => {
                    flush(&mut text, &mut items, LineItem::Text);
                    items.push(LineItem::Number(spec));
                    rest = more;
                }
                _ => text.push(b'%'),
            },
        }
    }
    flush(&mut text, &mut items, LineItem::Text);
    items
}

/// One side of a conditional: a decimal constant or a group's number by
/// its letter.
#[derive(Clone, Copy, Debug, PartialEq)]
pub(super) enum Term {
    Constant(i64),
    Letter(u8),
}

#[derive(Debug, PartialEq)]
pub(super) enum GroupItem {
    Text(Vec<u8>),
    /// `%<`, `%>` or `%=`: the old lines by the old line format, the new
    /// by the new, or the old by the unchanged one; the index is the line
    /// format's.
    Lines(usize),
    /// A number of the group, by its letter.
    Number(Number, u8),
    /// `%(A=B?T:E)`: T where the two are equal, else E.
    Either {
        left: Term,
        right: Term,
        then: Vec<GroupItem>,
        other: Vec<GroupItem>,
    },
}

fn term(format: &[u8]) -> Option<(Term, &[u8])> {
    let (first, rest) = format.split_first()?;
    if GROUP_LETTERS.contains(first) {
        return Some((Term::Letter(*first), rest));
    }
    let digits = format.iter().take_while(|b| b.is_ascii_digit()).count();
    if digits == 0 {
        return None;
    }
    let value = format[..digits].iter().try_fold(0i64, |value, digit| {
        value.checked_mul(10)?.checked_add(i64::from(digit - b'0'))
    })?;
    Some((Term::Constant(value), &format[digits..]))
}

/// `(A=B?` past its `%`: the two terms, and what follows the `?`.
fn condition(format: &[u8]) -> Option<(Term, Term, &[u8])> {
    let (left, rest) = term(format.strip_prefix(b"(")?)?;
    let (right, rest) = term(rest.strip_prefix(b"=")?)?;
    Some((left, right, rest.strip_prefix(b"?")?))
}

/// What follows a conditional past its `?`: past its `)`, or the format's
/// end, found as `group_items` reads it but with no recursion and nothing
/// built, so a conditional nested inside keeps its own `:` and `)`.
fn conditional_end(format: &[u8]) -> &[u8] {
    let mut ends = vec![b':'];
    let mut rest = format;
    while let Some((&byte, after)) = rest.split_first() {
        rest = after;
        if ends.last() == Some(&byte) {
            ends.pop();
            if byte == b':' {
                ends.push(b')');
            }
            if ends.is_empty() {
                break;
            }
            continue;
        }
        if byte != b'%' {
            continue;
        }
        match after.first() {
            Some(b'%' | b'<' | b'>' | b'=') => rest = &after[1..],
            Some(b'c') => {
                if let Some((_, more)) = quoted(after) {
                    rest = more;
                }
            }
            Some(b'(') => {
                if let Some((_, _, more)) = condition(after) {
                    rest = more;
                    ends.push(b':');
                }
            }
            _ => {
                if let Some((_, [letter, more @ ..])) = number(after) {
                    if GROUP_LETTERS.contains(letter) {
                        rest = more;
                    }
                }
            }
        }
    }
    rest
}

/// The items up to an unnested `end` or the format's end, what follows,
/// and whether `end` closed them. A conditional's first part runs to its
/// `:` and its second to its `)`; either may run to the format's end
/// instead.
fn group_items(format: &[u8], end: Option<u8>, depth: usize) -> (Vec<GroupItem>, &[u8], bool) {
    let mut items = Vec::new();
    let mut text = Vec::new();
    let mut rest = format;
    let mut closed = false;
    while let Some((&byte, after)) = rest.split_first() {
        rest = after;
        if Some(byte) == end {
            closed = true;
            break;
        }
        if byte != b'%' {
            text.push(byte);
            continue;
        }
        match after.first() {
            Some(b'%') => {
                text.push(b'%');
                rest = &after[1..];
            }
            Some(side @ (b'<' | b'>' | b'=')) => {
                flush(&mut text, &mut items, GroupItem::Text);
                items.push(GroupItem::Lines(match side {
                    b'<' => 0,
                    b'>' => 1,
                    _ => 2,
                }));
                rest = &after[1..];
            }
            Some(b'c') => match quoted(after) {
                Some((byte, more)) => {
                    text.push(byte);
                    rest = more;
                }
                None => text.push(b'%'),
            },
            Some(b'(') => match condition(after) {
                Some((left, right, more)) if depth < DEPTH => {
                    let (then, more, colon) = group_items(more, Some(b':'), depth + 1);
                    let (other, more) = if colon {
                        let (other, more, _) = group_items(more, Some(b')'), depth + 1);
                        (other, more)
                    } else {
                        (Vec::new(), more)
                    };
                    flush(&mut text, &mut items, GroupItem::Text);
                    items.push(GroupItem::Either {
                        left,
                        right,
                        then,
                        other,
                    });
                    rest = more;
                }
                Some((_, _, more)) => {
                    // Too deep to read, it is written as typed, whole, so
                    // its own `:` and `)` end none of its parent's parts.
                    let end = conditional_end(more);
                    text.push(b'%');
                    text.extend_from_slice(&after[..after.len() - end.len()]);
                    rest = end;
                }
                None => text.push(b'%'),
            },
            _ => match number(after) {
                Some((spec, [letter, more @ ..])) if GROUP_LETTERS.contains(letter) => {
                    flush(&mut text, &mut items, GroupItem::Text);
                    items.push(GroupItem::Number(spec, *letter));
                    rest = more;
                }
                _ => text.push(b'%'),
            },
        }
    }
    flush(&mut text, &mut items, GroupItem::Text);
    (items, rest, closed)
}

pub(super) fn group_format(format: &[u8]) -> Vec<GroupItem> {
    group_items(format, None, 0).0
}

/// A group's number by its letter, lower case for the old file and upper
/// for the new: `e` the line before the group, `f` its first line, `l`
/// its last, `m` the line after it, and `n` how many lines it holds.
fn group_number(letter: u8, old: &Range<usize>, new: &Range<usize>) -> usize {
    let lines = if letter.is_ascii_lowercase() {
        old
    } else {
        new
    };
    match letter.to_ascii_lowercase() {
        b'e' => lines.start,
        b'f' => lines.start + 1,
        b'l' => lines.end,
        b'm' => lines.end + 1,
        _ => lines.len(),
    }
}

/// Queue one group as its format writes it, the group the old lines `old`
/// and the new lines `new`, both counted from 0.
pub(super) fn group(items: &[GroupItem], old: &Range<usize>, new: &Range<usize>, row: &mut Row) {
    for item in items {
        match item {
            GroupItem::Text(text) => row.text(text),
            GroupItem::Lines(format) => {
                let (input, lines) = if *format == 1 {
                    (1, new.clone())
                } else {
                    (0, old.clone())
                };
                if !lines.is_empty() {
                    row.part(Part::Lines {
                        input,
                        lines,
                        format: *format,
                    });
                }
            }
            GroupItem::Number(spec, letter) => spec.write(group_number(*letter, old, new), row),
            GroupItem::Either {
                left,
                right,
                then,
                other,
            } => {
                let value = |term: &Term| match term {
                    Term::Constant(value) => Some(*value),
                    Term::Letter(letter) => i64::try_from(group_number(*letter, old, new)).ok(),
                };
                let chosen = if value(left) == value(right) {
                    then
                } else {
                    other
                };
                group(chosen, old, new, row);
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn written(spec: &str, value: usize) -> String {
        let (number, rest) = number(spec.as_bytes()).expect("a conversion");
        assert!(rest.is_empty(), "{spec}");
        let mut row = Row::default();
        number.write(value, &mut row);
        row.done()
            .iter()
            .map(|part| match part {
                Part::Text(text) => String::from_utf8_lossy(text).into_owned(),
                Part::Fill { byte, count } => format!("<{count} of {}>", *byte as char),
                _ => unreachable!("a number is text and fill"),
            })
            .collect()
    }

    #[test]
    fn a_number_is_written_as_printf_writes_it() {
        for (spec, value, expected) in [
            ("d", 12, "12"),
            ("5d", 1, "    1"),
            ("-5d", 1, "1    "),
            ("05d", 1, "00001"),
            ("0-5d", 1, "1    "),
            ("-05d", 1, "1    "),
            ("--5d", 1, "1    "),
            ("00d", 1, "1"),
            ("'d", 1, "1"),
            ("-'5d", 1, "1    "),
            ("5.3d", 1, "  001"),
            ("05.2d", 1, "   01"),
            ("5.d", 1, "    1"),
            (".d", 1, "1"),
            (".0d", 0, ""),
            ("0d", 0, "0"),
            ("3.0d", 0, "   "),
            (".0x", 0, ""),
            ("x", 301, "12d"),
            ("X", 301, "12D"),
            ("o", 301, "455"),
            ("10.5X", 1, "     00001"),
            ("5.3x", 1, "  001"),
        ] {
            assert_eq!(written(spec, value), expected, "%{spec}");
        }
    }

    #[test]
    fn a_wide_field_is_queued_and_never_built() {
        assert_eq!(written("1234567d", 1), "<1234566 of  >1");
        assert_eq!(written("-1234567d", 1), "1<1234566 of  >");
        assert_eq!(written(".1234567d", 1), "<1234566 of 0>1");
        // Past int, printf writes nothing (diffutils 3.10, glibc).
        assert_eq!(written("2147483647d", 1), "<2147483646 of  >1");
        for spec in ["99999999999999999999999999d", "2147483648d", ".2147483648d"] {
            assert_eq!(written(spec, 1), "", "%{spec}");
        }
    }

    #[test]
    fn what_is_no_conversion_is_no_number() {
        for spec in ["+d", " d", "#x", "5", "i", "u", "", "5.", "c"] {
            assert!(number(spec.as_bytes()).is_none(), "%{spec}");
        }
    }

    fn line_text(format: &str) -> Vec<LineItem> {
        line_format(format.as_bytes())
    }

    fn text(bytes: &[u8]) -> LineItem {
        LineItem::Text(bytes.to_vec())
    }

    #[test]
    fn a_line_format_reads_its_conversions_and_keeps_the_rest() {
        assert_eq!(
            line_text("[%l]%%%L"),
            [
                text(b"["),
                LineItem::Line { whole: false },
                text(b"]%"),
                LineItem::Line { whole: true },
            ]
        );
        let numbered = line_text("%3dn|");
        assert!(matches!(numbered[0], LineItem::Number(_)));
        assert_eq!(numbered[1], text(b"|"));
        for literal in [
            "%q",
            "%",
            "%<%>%=",
            "%(n=1?y:n)",
            "%dN",
            "%d",
            "%dq",
            "%5n",
            "%in",
        ] {
            assert_eq!(line_text(literal), [text(literal.as_bytes())], "{literal}");
        }
    }

    #[test]
    fn a_quoted_character_is_one_byte_or_nothing() {
        for (format, expected) in [
            ("%c'x'", b"x".as_slice()),
            ("%c':'%c'?'%c')'", b":?)"),
            ("%c'\\101'", b"A"),
            ("%c'\\12'", b"\n"),
            ("%c'\\7'", b"\x07"),
            ("%c'\\0'", b"\0"),
            ("%c'\\377'", b"\xff"),
            ("%c'\\400'", b"\0"),
        ] {
            assert_eq!(line_text(format), [text(expected)], "{format}");
        }
        for literal in [
            "%c'ab'",
            "%c''",
            "%c'\\'",
            "%c'''",
            "%c'\\8'",
            "%c'\\1234'",
            "%c'x",
            "%c",
            "%cx",
        ] {
            assert_eq!(line_text(literal), [text(literal.as_bytes())], "{literal}");
        }
    }

    /// A group format run over the old lines 1..2 and the new lines 1..2
    /// (a change of the second line), its line conversions shown by name.
    fn grouped(format: &str) -> String {
        let mut row = Row::default();
        group(&group_format(format.as_bytes()), &(1..2), &(1..2), &mut row);
        row.done()
            .iter()
            .map(|part| match part {
                Part::Text(text) => String::from_utf8_lossy(text).into_owned(),
                Part::Lines { format, .. } => ["<OLD>", "<NEW>", "<SAME>"][*format].to_owned(),
                _ => unreachable!("a short group is text and lines"),
            })
            .collect()
    }

    #[test]
    fn a_group_format_writes_lines_numbers_and_literals() {
        for (format, expected) in [
            ("%<|%>|%=", "<OLD>|<NEW>|<SAME>"),
            (
                "%de %df %dl %dm %dn | %dE %dF %dL %dM %dN",
                "1 2 2 3 1 | 1 2 2 3 1",
            ),
            (
                "%5dn|%-5dN|%05de|%.3df|%xl|%om|%XM",
                "    1|1    |00001|002|2|3|3",
            ),
            ("%l|%L|%dn|%%|%q|%d|%dq|%5", "%l|%L|1|%|%q|%d|%dq|%5"),
            ("%c'x'%c'\\101'%c'ab'%%%", "xA%c'ab'%%"),
        ] {
            assert_eq!(grouped(format), expected, "{format}");
        }
    }

    #[test]
    fn a_conditional_takes_its_first_part_to_the_colon_and_its_second_to_the_bracket() {
        for (format, expected) in [
            ("%(n=1?one:many)", "one"),
            ("%(n=2?one:many)", "many"),
            (
                "%(e=1?first:)%(1=1?y:n)%(1=2?y:n)%(N=n?same:diff)",
                "firstynsame",
            ),
            (
                "%(e=1?%(n=1?in:out):no)|%(e=2?a:%(n=1?nested:b))",
                "in|nested",
            ),
            ("%(e=1?%<:%>)|%(e=2?%<:%>)", "<OLD>|<NEW>"),
            ("%(n=01?a:b)", "a"),
            ("%(9223372036854775807=n?a:b)", "b"),
            ("%(n=1?a:b:c)|%(n=2?a?b:c)", "a|c"),
            ("%(n=1?(x):[y])|%(n=2?(x):(y))", "(x)|(y)"),
            (
                "%(n=1?a%(n=2?p:q):z)|%(n=2?a:%(n=1?p:q)z)|%(n=2?%q:%z)",
                "aq|pz|%z",
            ),
            ("%(n=1?a)|%(n=2?b:c)", "a)|c"),
            (
                "%(n=1?T|%(n=1?T:E|%(n=1)|%(n?a:b)|%(=1?a:b)",
                "T|T|%(n?a|%(=1?a:b)",
            ),
        ] {
            assert_eq!(grouped(format), expected, "{format}");
        }
        for literal in [
            "%(a=b?x:y)",
            "%(n=1 ?a:b)",
            "%( n=1?a:b)",
            "%(n =1?a:b)",
            "%(n=+1?a:b)",
            "%(9223372036854775808=n?a:b)",
            "%(n=1)",
        ] {
            assert_eq!(grouped(literal), literal, "{literal}");
        }
    }

    #[test]
    fn a_conditional_nested_too_deep_is_written_as_typed() {
        let deep = "%(1=1?".repeat(DEPTH + 1);
        assert_eq!(grouped(&deep), "%(1=1?");
        let closed = format!(
            "{}%(1=1?A%(2=2?a:b)%%:B)T{}",
            "%(1=1?".repeat(DEPTH),
            ":E)".repeat(DEPTH)
        );
        assert_eq!(grouped(&closed), "%(1=1?A%(2=2?a:b)%%:B)T");
    }
}
