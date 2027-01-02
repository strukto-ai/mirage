pub(crate) mod options;

use std::collections::VecDeque;

use serde::Deserialize;

use crate::commands::builtin::utils::integer::decimal_bytes;
use crate::commands::builtin::utils::records::{Records, Take};
use crate::utils::utf8::{Char, char_at};
use crate::{Stream, StreamError, constants::WORK, parse_config};

#[derive(Clone, Copy, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
enum Method {
    None,
    Prepend,
    Append,
    Separate,
    Both,
}

#[derive(Default, Deserialize)]
#[serde(default, deny_unknown_fields)]
struct Config {
    count: bool,
    repeated: bool,
    unique: bool,
    skip_fields: usize,
    skip_chars: usize,
    check_chars: Option<usize>,
    ignore_case: bool,
    all_repeated: Option<Method>,
    group: Option<Method>,
    zero_terminated: bool,
    /// Whether the locale is a UTF-8 one.
    utf8: bool,
}

pub(crate) fn open(config: &[u8]) -> Result<Box<dyn Stream>, StreamError> {
    let config: Config = parse_config(config)?;
    Ok(Box::new(Uniq {
        terminator: if config.zero_terminated { 0 } else { b'\n' },
        config,
        records: Records::default(),
        first: None,
        count: 0,
        groups: 0,
        repeated_groups: 0,
        phase: Phase::Read,
        current_key: (0, 0),
        first_key: (0, 0),
        output: VecDeque::new(),
        busy: false,
    }))
}

/// GNU uniq: -f skips runs of blanks and the non-blanks after each, -s
/// characters, -i folds ASCII only, and -w compares as many times the bytes of
/// the key's first character as it says (coreutils 9.7). Outside UTF-8 a
/// character is a byte.
struct Uniq {
    config: Config,
    terminator: u8,
    records: Records,
    first: Option<Vec<u8>>,
    count: u64,
    groups: u64,
    repeated_groups: u64,
    phase: Phase,
    current_key: (usize, usize),
    first_key: (usize, usize),
    output: VecDeque<(Source, usize)>,
    busy: bool,
}

#[derive(Clone, Copy)]
enum Phase {
    Read,
    Key {
        at: usize,
        field: usize,
        blanks: bool,
    },
    /// Skip as many characters from a place.
    Skip(usize, usize),
    Compare(usize),
    Close,
    Prepare,
    Copy(usize),
    Plan,
    /// Keep the current line in place of the one before it.
    Hold(usize),
    Advance,
    Done,
}

#[derive(Clone, Copy)]
enum Source {
    First,
    Current,
    Count(u64),
    Terminator,
}

fn equal_key(left: &[u8], right: &[u8], ignore_case: bool) -> bool {
    if ignore_case {
        left.eq_ignore_ascii_case(right)
    } else {
        left == right
    }
}

/// The character that opens `text`, which is not empty: how many bytes it
/// takes and whether it is blank. Any byte that opens none stands for itself.
fn character(text: &[u8], utf8: bool) -> (usize, bool) {
    if text[0].is_ascii() || !utf8 {
        return (1, matches!(text[0], b' ' | b'\t'));
    }
    match char_at(text) {
        // No space that forbids a break is blank.
        Char::Whole(len, cp) => (
            len,
            matches!(cp, 0x1680 | 0x2000..=0x2006 | 0x2008..=0x200A | 0x205F | 0x3000),
        ),
        _ => (1, false),
    }
}

impl Config {
    /// The key of a line that opens at `start`.
    fn key(&self, line: &[u8], start: usize) -> (usize, usize) {
        let start = start.min(line.len());
        let key = &line[start..];
        let end = match self.check_chars {
            Some(count) if !key.is_empty() => key
                .len()
                .min(count.saturating_mul(character(key, self.utf8).0)),
            _ => key.len(),
        };
        (start, start + end)
    }
}

impl Uniq {
    fn record(&mut self, source: Source, count: u64) {
        if self.config.count {
            self.output.push_back((Source::Count(count), 0));
        }
        self.output.push_back((source, 0));
        self.blank();
    }

    fn blank(&mut self) {
        self.output.push_back((Source::Terminator, 0));
    }

    fn close_group(&mut self) {
        if self.first.is_some()
            && self.config.all_repeated.is_none()
            && (self.config.count || self.config.unique)
            && !(self.config.repeated && self.count == 1)
            && !(self.config.unique && self.count > 1)
        {
            self.record(Source::First, self.count);
        }
    }

    fn plan(&mut self) {
        self.count += 1;
        if let Some(group) = self.config.group {
            if self.count == 1
                && (matches!(group, Method::Prepend | Method::Both) || self.groups > 1)
            {
                self.blank();
            }
            self.record(Source::Current, 1);
        } else if let Some(method) = self.config.all_repeated {
            if self.count == 2 {
                if method == Method::Prepend
                    || (method == Method::Separate && self.repeated_groups > 0)
                {
                    self.blank();
                }
                self.repeated_groups += 1;
            }
            if self.count >= 2 && self.config.unique {
                // -u leaves out each group's last line, so a line prints once
                // the next one repeats it.
                self.record(Source::First, 1);
                self.phase = Phase::Hold(0);
                return;
            }
            if self.count == 2 {
                self.record(Source::First, 1);
            }
            if self.count >= 2 {
                self.record(Source::Current, 1);
            }
        } else if !(self.config.count || self.config.unique)
            && self.count == if self.config.repeated { 2 } else { 1 }
        {
            self.record(Source::First, 1);
        }
        self.phase = Phase::Advance;
    }

    fn emit(&mut self, out: &mut Vec<u8>, available: usize) {
        let (source, at) = self.output.front_mut().unwrap();
        let mut prefix = [b' '; 22];
        let data = match source {
            Source::Terminator => std::slice::from_ref(&self.terminator),
            Source::Count(count) => {
                let digits = decimal_bytes(*count, false, prefix.first_chunk_mut().unwrap());
                let width = digits.len().max(7);
                &prefix[21 - width..]
            }
            Source::First => self.first.as_deref().unwrap(),
            Source::Current => {
                let Take::Record((data, _)) = self.records.peek_span(self.terminator) else {
                    unreachable!()
                };
                data
            }
        };
        let end = data.len().min(at.saturating_add(available));
        out.extend_from_slice(&data[*at..end]);
        *at = end;
        if end == data.len() {
            self.output.pop_front();
        }
    }

    fn pump(&mut self, out: &mut Vec<u8>) {
        let limit = out.len().saturating_add(WORK);
        let mut work = WORK;
        while work > 0 && out.len() < limit {
            work -= 1;
            if !self.output.is_empty() {
                self.emit(out, limit - out.len());
                continue;
            }
            match self.phase {
                Phase::Read => match self.records.peek_span(self.terminator) {
                    Take::Wait => {
                        self.busy = false;
                        return;
                    }
                    Take::End => {
                        self.close_group();
                        if self.first.is_some()
                            && matches!(self.config.group, Some(Method::Append | Method::Both))
                        {
                            self.blank();
                        }
                        self.phase = Phase::Done;
                    }
                    Take::Record((line, _))
                        if self.config.skip_fields == 0
                            && (self.config.skip_chars == 0 || !self.config.utf8) =>
                    {
                        let (start, end) = self.config.key(line, self.config.skip_chars);
                        self.current_key = (start, end);
                        let key = &line[start..end];
                        let before = self
                            .first
                            .as_deref()
                            .map(|first| &first[self.first_key.0..self.first_key.1]);
                        if let Some(before) = before.filter(|before| before.len() == key.len()) {
                            if key.len() > work {
                                self.phase = Phase::Compare(0);
                            } else {
                                work -= key.len();
                                if equal_key(key, before, self.config.ignore_case) {
                                    self.plan();
                                    if self.output.is_empty() {
                                        self.records.advance();
                                        self.phase = Phase::Read;
                                    }
                                } else {
                                    self.phase = Phase::Close;
                                }
                            }
                        } else {
                            self.phase = Phase::Close;
                        }
                    }
                    Take::Record(_) => {
                        self.phase = Phase::Key {
                            at: 0,
                            field: 0,
                            blanks: true,
                        };
                    }
                },
                Phase::Key {
                    mut at,
                    mut field,
                    mut blanks,
                } => {
                    let Take::Record((line, _)) = self.records.peek_span(self.terminator) else {
                        unreachable!()
                    };
                    while at < line.len() && field < self.config.skip_fields && work > 0 {
                        let (len, blank) = character(&line[at..], self.config.utf8);
                        if !blanks && blank {
                            field += 1;
                            blanks = true;
                            continue;
                        }
                        if !blank {
                            blanks = false;
                        }
                        at += len;
                        work -= 1;
                    }
                    self.phase = if at == line.len() || field == self.config.skip_fields {
                        Phase::Skip(at, self.config.skip_chars)
                    } else {
                        Phase::Key { at, field, blanks }
                    };
                }
                Phase::Skip(mut at, mut left) => {
                    let Take::Record((line, _)) = self.records.peek_span(self.terminator) else {
                        unreachable!()
                    };
                    if !self.config.utf8 {
                        (at, left) = (at.saturating_add(left), 0);
                    }
                    while left > 0 && at < line.len() && work > 0 {
                        at += character(&line[at..], true).0;
                        left -= 1;
                        work -= 1;
                    }
                    self.phase = if left > 0 && at < line.len() {
                        Phase::Skip(at, left)
                    } else {
                        let (start, end) = self.config.key(line, at);
                        self.current_key = (start, end);
                        if self.first.is_some()
                            && end - start == self.first_key.1 - self.first_key.0
                        {
                            Phase::Compare(0)
                        } else {
                            Phase::Close
                        }
                    };
                }
                Phase::Compare(at) => {
                    let Take::Record((line, _)) = self.records.peek_span(self.terminator) else {
                        unreachable!()
                    };
                    let key = &line[self.current_key.0..self.current_key.1];
                    let before =
                        &self.first.as_deref().unwrap()[self.first_key.0..self.first_key.1];
                    let end = key.len().min(at.saturating_add(work));
                    let same = equal_key(&key[at..end], &before[at..end], self.config.ignore_case);
                    work -= end - at;
                    self.phase = if !same {
                        Phase::Close
                    } else if end == key.len() {
                        Phase::Plan
                    } else {
                        Phase::Compare(end)
                    };
                }
                Phase::Close => {
                    self.close_group();
                    self.phase = Phase::Prepare;
                }
                Phase::Prepare => {
                    let Take::Record((line, _)) = self.records.peek_span(self.terminator) else {
                        unreachable!()
                    };
                    let first = self.first.get_or_insert_with(Vec::new);
                    if first.capacity() < line.len()
                        || first.capacity() > line.len().max(WORK).saturating_mul(2)
                    {
                        *first = Vec::with_capacity(line.len());
                    } else {
                        first.clear();
                    }
                    self.first_key = self.current_key;
                    self.count = 0;
                    self.groups += 1;
                    self.phase = Phase::Copy(0);
                }
                Phase::Copy(at) => {
                    let Take::Record((line, _)) = self.records.peek_span(self.terminator) else {
                        unreachable!()
                    };
                    let end = line.len().min(at.saturating_add(work));
                    self.first
                        .as_mut()
                        .unwrap()
                        .extend_from_slice(&line[at..end]);
                    work -= end - at;
                    self.phase = if end == line.len() {
                        Phase::Plan
                    } else {
                        Phase::Copy(end)
                    };
                }
                Phase::Plan => self.plan(),
                Phase::Hold(at) => {
                    let Take::Record((line, _)) = self.records.peek_span(self.terminator) else {
                        unreachable!()
                    };
                    let end = line.len().min(at.saturating_add(work));
                    let first = self.first.get_or_insert_with(Vec::new);
                    if at == 0 {
                        first.clear();
                    }
                    first.extend_from_slice(&line[at..end]);
                    work -= end - at;
                    self.phase = if end < line.len() {
                        Phase::Hold(end)
                    } else {
                        self.first_key = self.current_key;
                        Phase::Advance
                    };
                }
                Phase::Advance => {
                    self.records.advance();
                    self.phase = Phase::Read;
                }
                Phase::Done => {
                    self.first = None;
                    self.busy = false;
                    return;
                }
            }
        }
        self.busy = true;
    }
}

impl Stream for Uniq {
    fn feed(&mut self, input: &[u8], out: &mut Vec<u8>) -> Result<(), StreamError> {
        self.records
            .push(input)
            .map_err(|_| StreamError::refusal(b"uniq: memory exhausted", 1))?;
        self.pump(out);
        Ok(())
    }
    fn finish(&mut self, out: &mut Vec<u8>) -> Result<(), StreamError> {
        self.records.end();
        self.pump(out);
        Ok(())
    }
    fn busy(&self) -> bool {
        self.busy
    }
    fn drain(&mut self, out: &mut Vec<u8>) -> Result<(), StreamError> {
        self.pump(out);
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::run;

    #[test]
    fn giant_keys_copies_and_group_output_resume_in_bounded_steps() {
        let cases = [
            (
                r#"{"count":true,"skip_fields":1}"#,
                [
                    vec![b' '; WORK * 4],
                    b"x KEY\n".to_vec(),
                    vec![b' '; WORK * 4],
                    b"y KEY\n".to_vec(),
                ]
                .concat(),
                [
                    b"      2 ".to_vec(),
                    vec![b' '; WORK * 4],
                    b"x KEY\n".to_vec(),
                ]
                .concat(),
            ),
            (
                r#"{"ignore_case":true}"#,
                [
                    vec![b'a'; WORK * 8],
                    b"\n".to_vec(),
                    vec![b'A'; WORK * 8],
                    b"\n".to_vec(),
                ]
                .concat(),
                [vec![b'a'; WORK * 8], b"\n".to_vec()].concat(),
            ),
            (
                r#"{"count":true}"#,
                b"a\nb\n".repeat(WORK),
                b"      1 a\n      1 b\n".repeat(WORK),
            ),
        ];
        for (options, input, expected) in cases {
            let mut stream = open(options.as_bytes()).unwrap();
            let mut piece = Vec::new();
            stream.feed(&input, &mut piece).unwrap();
            assert!(piece.len() <= WORK);
            let mut out = piece.clone();
            piece.clear();
            stream.finish(&mut piece).unwrap();
            assert!(piece.len() <= WORK);
            out.extend_from_slice(&piece);
            let mut turns = 0;
            while stream.busy() {
                piece.clear();
                stream.drain(&mut piece).unwrap();
                assert!(piece.len() <= WORK);
                out.extend_from_slice(&piece);
                turns += 1;
                assert!(turns < 1000);
            }
            assert!(turns > 1);
            assert_eq!(out, expected);
        }
    }

    fn uniq(options: &str, input: &[u8]) -> Vec<u8> {
        let whole = run("uniq", options, &[input]);
        for width in [1, 3] {
            let chunks: Vec<&[u8]> = input.chunks(width).collect();
            assert_eq!(run("uniq", options, &chunks), whole, "width {width}");
        }
        assert!(whole.1.is_none());
        whole.0
    }

    // Each from coreutils 9.7 under C.UTF-8.
    #[test]
    fn utf8_keys_skip_characters_and_compare_as_many_of_the_firsts_bytes() {
        for (options, input, want) in [
            (r#""skip_chars":1"#, "élan\nÉlan\nelan\n", "élan\n"),
            (r#""check_chars":1"#, "éa\nÉa\n", "éa\nÉa\n"),
            (r#""check_chars":2"#, "éa\néb\n", "éa\néb\n"),
            (r#""check_chars":2"#, "éabc\néabd\n", "éabc\n"),
            (r#""check_chars":3"#, "abé\nabè\n", "abé\n"),
            (r#""check_chars":4"#, "abé\nabè\n", "abé\nabè\n"),
            (
                r#""skip_chars":1,"check_chars":2"#,
                "xéèa\nxéèb\n",
                "xéèa\n",
            ),
            (
                r#""skip_chars":1,"check_chars":2"#,
                "xéè\nxéé\n",
                "xéè\nxéé\n",
            ),
            (
                r#""skip_fields":1"#,
                "x\u{3000}a\ny\u{3000}b\n",
                "x\u{3000}a\ny\u{3000}b\n",
            ),
            (r#""skip_fields":1"#, "x\u{a0}a\ny\u{a0}b\n", "x\u{a0}a\n"),
            (
                r#""skip_fields":1,"skip_chars":1"#,
                "x éa\ny éa\n",
                "x éa\n",
            ),
        ] {
            let options = format!(r#"{{"utf8":true,{options}}}"#);
            assert_eq!(
                uniq(&options, input.as_bytes()),
                want.as_bytes(),
                "{options} {input}"
            );
        }
        // A byte that opens no character is one of its own.
        let (one, two) = (b"ab\xe2\x80x\n".as_slice(), b"ab\xe2\x81x\n".as_slice());
        let both = [one, two].concat();
        assert_eq!(uniq(r#"{"utf8":true,"skip_chars":3}"#, &both), both);
        assert_eq!(uniq(r#"{"utf8":true,"skip_chars":4}"#, &both), one);
        let giant = [vec![b'x'; WORK * 3], b"a\n".to_vec()].concat();
        let input = [giant.clone(), giant.clone()].concat();
        let options = format!(r#"{{"utf8":true,"skip_chars":{}}}"#, WORK * 2);
        assert_eq!(run("uniq", &options, &[&input]).0, giant);
    }

    #[test]
    fn keys_count_bytes_and_fold_ascii_only_outside_utf8() {
        let folded = uniq(r#"{"ignore_case":true}"#, "é\nÉ\nA\na".as_bytes());
        assert_eq!(folded, "é\nÉ\nA\n".as_bytes());
        let skipped = uniq(r#"{"skip_chars":1}"#, "éa\nèa\n".as_bytes());
        assert_eq!(skipped, "éa\nèa\n".as_bytes());
        let fields = uniq(
            r#"{"skip_fields":1,"skip_chars":2,"check_chars":2}"#,
            b"x  abc\ny  abd\n",
        );
        assert_eq!(fields, b"x  abc\n");
        let blanks = uniq(r#"{"skip_fields":1,"check_chars":2}"#, b"x  abc\ny\tabd\n");
        assert_eq!(blanks, b"x  abc\ny\tabd\n");
    }

    #[test]
    fn counts_groups_and_repeats_follow_gnu_layout() {
        let input = b"a\na\nb\nc\nc\nc";
        assert_eq!(
            uniq(r#"{"count":true}"#, input),
            b"      2 a\n      1 b\n      3 c\n"
        );
        assert_eq!(uniq(r#"{"repeated":true}"#, input), b"a\nc\n");
        assert_eq!(uniq(r#"{"unique":true}"#, input), b"b\n");
        assert_eq!(uniq(r#"{"repeated":true,"unique":true}"#, input), b"");
        assert_eq!(
            uniq(r#"{"all_repeated":"separate"}"#, input),
            b"a\na\n\nc\nc\nc\n"
        );
        assert_eq!(
            uniq(r#"{"all_repeated":"none","unique":true}"#, input),
            b"a\nc\nc\n"
        );
        assert_eq!(
            uniq(
                r#"{"all_repeated":"separate","unique":true,"repeated":true,"ignore_case":true}"#,
                b"a\nA\nb\nC\nc\nc"
            ),
            b"a\n\nC\nc\n"
        );
        assert_eq!(uniq(r#"{"group":"both"}"#, b"a\na\nb"), b"\na\na\n\nb\n\n");
        assert_eq!(uniq(r#"{"group":"both"}"#, b""), b"");
        assert_eq!(uniq(r#"{"zero_terminated":true}"#, b"a\0a\0b"), b"a\0b\0");
    }
}
