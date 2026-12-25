use std::collections::VecDeque;

use serde::Deserialize;

use crate::commands::builtin::utils::integer;
use crate::utils::utf8::{Decoder, INVALID, ascii_run};
use crate::utils::width::{advance_column, is_space};
use crate::{Stream, StreamError, constants::OUTPUT, parse_config};

#[derive(Deserialize)]
#[serde(default, deny_unknown_fields)]
struct Config {
    report: Option<Vec<Row>>,
    width: Option<usize>,
    lines: bool,
    words: bool,
    bytes: bool,
    chars: bool,
    max_line_length: bool,
    /// The locale's characters are UTF-8; otherwise every byte is one.
    utf8: bool,
    /// `POSIXLY_CORRECT` is set, so only spaces end words.
    posix: bool,
}

impl Default for Config {
    fn default() -> Self {
        Self {
            report: None,
            width: None,
            lines: false,
            words: false,
            bytes: false,
            chars: false,
            max_line_length: false,
            utf8: true,
            posix: false,
        }
    }
}

pub(crate) fn open(config: &[u8]) -> Result<Box<dyn Stream>, StreamError> {
    let config: Config = parse_config(config)?;
    if let Some(rows) = config.report {
        let width = config.width.unwrap_or_else(|| {
            if rows.len() == 1 && rows[0].values.len() == 1 {
                1
            } else if rows.len() == 1 && rows[0].label.is_none() {
                7
            } else {
                rows.iter()
                    .flat_map(|row| &row.values)
                    .max()
                    .and_then(|n| n.checked_ilog10())
                    .map_or(1, |log| log as usize + 1)
            }
        });
        return Ok(Box::new(Report {
            rows: rows.into(),
            width,
            pending: Vec::new(),
            at: 0,
        }));
    }
    let byte_counts_only =
        (config.lines || config.bytes) && !(config.words || config.chars || config.max_line_length);
    Ok(Box::new(Wc {
        byte_counts_only,
        length: config.max_line_length
            || !(config.lines || config.words || config.bytes || config.chars),
        utf8: config.utf8,
        decoder: Decoder::new(),
        counts: Counts {
            nbspace_ends_word: !config.posix,
            ..Counts::default()
        },
    }))
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Row {
    values: Vec<u64>,
    #[serde(deserialize_with = "crate::latin1_opt")]
    label: Option<Vec<u8>>,
}

fn quoted_label(name: &[u8], out: &mut Vec<u8>) {
    if !name.contains(&b'\n') {
        out.extend_from_slice(name);
        return;
    }
    out.push(b'\'');
    let mut escaped = false;
    let mut at = 0;
    while at < name.len() {
        let tail = &name[at..];
        let width = if tail.starts_with(&[0xc2])
            && tail.get(1).is_some_and(|b| (0x80..=0x9f).contains(b))
        {
            2
        } else if tail.starts_with(&[0xe2, 0x80, 0xa8]) || tail.starts_with(&[0xe2, 0x80, 0xa9]) {
            3
        } else {
            1
        };
        let control = width > 1 || tail[0] < 0x20 || tail[0] == 0x7f;
        if control {
            if !escaped {
                out.extend_from_slice(b"'$'");
                escaped = true;
            }
            let named = match tail[0] {
                7 => Some(b'a'),
                8 => Some(b'b'),
                9 => Some(b't'),
                10 => Some(b'n'),
                11 => Some(b'v'),
                12 => Some(b'f'),
                13 => Some(b'r'),
                _ => None,
            };
            if let Some(named) = named {
                out.extend_from_slice(&[b'\\', named]);
            } else {
                for &byte in &tail[..width] {
                    out.push(b'\\');
                    integer::digits(byte.into(), 8, 3, out);
                }
            }
        } else if tail[0] == b'\'' {
            out.extend_from_slice(b"'\\''");
            escaped = false;
        } else {
            if escaped {
                out.extend_from_slice(b"''");
                escaped = false;
            }
            out.push(tail[0]);
        }
        at += width;
    }
    out.push(b'\'');
}

struct Report {
    rows: VecDeque<Row>,
    width: usize,
    pending: Vec<u8>,
    at: usize,
}
impl Report {
    fn render(&mut self, out: &mut Vec<u8>) {
        let start = out.len();
        while out.len() - start < OUTPUT {
            if self.at == self.pending.len() {
                self.pending.clear();
                self.at = 0;
                crate::release_capacity(&mut self.pending);
                let Some(row) = self.rows.pop_front() else {
                    break;
                };
                for (index, value) in row.values.iter().enumerate() {
                    if index != 0 {
                        self.pending.push(b' ');
                    }
                    integer::decimal(*value, false, self.width, &mut self.pending);
                }
                if let Some(label) = row.label {
                    self.pending.push(b' ');
                    quoted_label(&label, &mut self.pending);
                }
                self.pending.push(b'\n');
            }
            let len = (OUTPUT - (out.len() - start)).min(self.pending.len() - self.at);
            out.extend_from_slice(&self.pending[self.at..self.at + len]);
            self.at += len;
        }
    }
}
impl Stream for Report {
    fn feed(&mut self, _: &[u8], out: &mut Vec<u8>) -> Result<(), StreamError> {
        self.render(out);
        Ok(())
    }
    fn finish(&mut self, out: &mut Vec<u8>) -> Result<(), StreamError> {
        self.render(out);
        Ok(())
    }
    fn busy(&self) -> bool {
        self.at < self.pending.len() || !self.rows.is_empty()
    }
    fn drain(&mut self, out: &mut Vec<u8>) -> Result<(), StreamError> {
        self.render(out);
        Ok(())
    }
}

/// Words also end at the non-breaking spaces and the word joiner, as GNU
/// `wc` 9.7 splits them, though they are no space to `width::is_space`.
fn is_nbspace(cp: u32) -> bool {
    matches!(cp, 0x00A0 | 0x2007 | 0x202F | 0x2060)
}

#[derive(Default)]
struct Counts {
    lines: u64,
    words: u64,
    bytes: u64,
    chars: u64,
    max_line_length: u64,
    column: u64,
    in_word: bool,
    /// The non-breaking spaces end words, as GNU `wc` counts unless
    /// `POSIXLY_CORRECT` is set.
    nbspace_ends_word: bool,
}

impl Counts {
    fn char(&mut self, cp: u32, length: bool) {
        if cp == INVALID {
            self.in_word = true;
            return;
        }
        self.chars += 1;
        if is_space(cp) || self.nbspace_ends_word && is_nbspace(cp) {
            if self.in_word {
                self.words += 1;
                self.in_word = false;
            }
        } else {
            self.in_word = true;
        }
        if cp == 0x0A {
            self.lines += 1;
        }
        if !length {
            return;
        }
        if cp == 0x0A {
            self.max_line_length = self.max_line_length.max(self.column);
            self.column = 0;
            return;
        }
        self.column = advance_column(self.column, cp);
        self.max_line_length = self.max_line_length.max(self.column);
    }

    /// A run of ASCII, counted as `char` counts each of its bytes.
    fn ascii(&mut self, run: &[u8], length: bool) {
        self.chars += run.len() as u64;
        self.lines += memchr::memchr_iter(b'\n', run).count() as u64;
        for &byte in run {
            let space = byte == b' ' || (b'\t'..=b'\r').contains(&byte);
            self.words += u64::from(self.in_word && space);
            self.in_word = !space;
        }
        if !length {
            return;
        }
        let mut rest = run;
        while let Some(end) = memchr::memchr(b'\n', rest) {
            self.ascii_columns(&rest[..end]);
            self.column = 0;
            rest = &rest[end + 1..];
        }
        self.ascii_columns(rest);
    }

    /// The columns of ASCII `text` that holds no newline. Text that all
    /// prints is as wide as it is long; only a control byte makes it worth
    /// reading a byte at a time.
    fn ascii_columns(&mut self, text: &[u8]) {
        let prints = text
            .iter()
            .fold(true, |prints, byte| prints & (0x20..0x7F).contains(byte));
        if prints {
            self.column += text.len() as u64;
        } else {
            for &byte in text {
                if matches!(byte, b'\r' | b'\x0C') {
                    self.max_line_length = self.max_line_length.max(self.column);
                }
                self.column = advance_column(self.column, u32::from(byte));
            }
        }
        self.max_line_length = self.max_line_length.max(self.column);
    }

    /// One byte of a locale that is not UTF-8, as GNU `wc` 9.7 counts it
    /// in the C locale: ASCII as its character, and any other byte as a
    /// character of no column that is part of a word, except 0xA0, which
    /// ends one unless `POSIXLY_CORRECT` is set.
    fn byte(&mut self, byte: u8, length: bool) {
        if byte.is_ascii() {
            return self.char(u32::from(byte), length);
        }
        self.chars += 1;
        if byte == 0xA0 && self.nbspace_ends_word {
            if self.in_word {
                self.words += 1;
                self.in_word = false;
            }
        } else {
            self.in_word = true;
        }
    }
}

/// GNU `wc` 9.7's counts in C.UTF-8. With only `-l` and `-c` asked it never
/// decodes. A byte that decodes to no character is part of a word but no
/// character and no column. On finish it writes
/// `lines words bytes chars max_line_length`. In a locale that is not
/// UTF-8 it counts bytes as characters (`Counts::byte`).
struct Wc {
    byte_counts_only: bool,
    length: bool,
    utf8: bool,
    decoder: Decoder,
    counts: Counts,
}

impl Stream for Wc {
    fn feed(&mut self, input: &[u8], _out: &mut Vec<u8>) -> Result<(), StreamError> {
        self.counts.bytes += input.len() as u64;
        if self.byte_counts_only {
            self.counts.lines += memchr::memchr_iter(b'\n', input).count() as u64;
            return Ok(());
        }
        let counts = &mut self.counts;
        let mut at = 0;
        while at < input.len() {
            if !self.decoder.pending() {
                let len = ascii_run(&input[at..]);
                if len > 0 {
                    counts.ascii(&input[at..at + len], self.length);
                    at += len;
                    continue;
                }
            }
            if self.utf8 {
                self.decoder
                    .decode(&input[at..at + 1], |cp| counts.char(cp, self.length));
            } else {
                counts.byte(input[at], self.length);
            }
            at += 1;
        }
        Ok(())
    }

    fn finish(&mut self, out: &mut Vec<u8>) -> Result<(), StreamError> {
        let counts = &mut self.counts;
        self.decoder.finish(|cp| counts.char(cp, self.length));
        if counts.in_word {
            counts.words += 1;
            counts.in_word = false;
        }
        integer::decimal(counts.lines, false, 0, out);
        for value in [
            counts.words,
            counts.bytes,
            counts.chars,
            counts.max_line_length,
        ] {
            out.push(b' ');
            integer::decimal(value, false, 0, out);
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use crate::run;

    const ALL: &str =
        r#"{"lines":false,"words":false,"bytes":false,"chars":false,"max_line_length":false}"#;

    fn counts(chunks: &[&[u8]]) -> String {
        String::from_utf8(run("wc", ALL, chunks).0).unwrap()
    }

    #[test]
    fn counts_like_gnu() {
        assert_eq!(counts(&[b"hello world\nfoo\n"]), "2 3 16 16 11");
        assert_eq!(counts(&[b"a\tb"]), "0 2 3 3 9");
        assert_eq!(counts(&[b"a\rb"]), "0 2 3 3 1");
        assert_eq!(counts(&["数据 x\n".as_bytes()]), "1 2 9 5 6");
        assert_eq!(counts(&[b"\xff\xfeab"]), "0 1 4 2 2");
        assert_eq!(counts(&[b"a \xff b"]), "0 3 5 4 4");
        assert_eq!(counts(&[b"\xe2\x82x"]), "0 1 3 1 1");
        assert_eq!(counts(&[b"a\xef\xbf\xbdb"]), "0 1 5 3 3");
        assert_eq!(counts(&["a\u{2060}b".as_bytes()]), "0 2 5 3 2");
        assert_eq!(counts(&["a\u{200b}b\u{85}c".as_bytes()]), "0 1 8 5 3");
        assert_eq!(
            counts(&[b"\xc0\xaf \xe0\x80\xaf \xf4\x90\x80\x80\n"]),
            "1 3 12 4 2"
        );
        assert_eq!(counts(&["a\u{202b}b \u{2630}".as_bytes()]), "0 2 9 5 5");
        assert_eq!(counts(&[b""]), "0 0 0 0 0");
    }

    #[test]
    fn splits_do_not_change_counts() {
        let text = "héllo 数据\tz\u{2003}w\n end".as_bytes();
        let whole = counts(&[text]);
        for split in 0..=text.len() {
            assert_eq!(counts(&[&text[..split], &text[split..]]), whole);
        }
    }

    #[test]
    fn ascii_runs_count_as_their_bytes_do_one_at_a_time() {
        let units: [&[u8]; 14] = [
            b"a",
            b"words in a row",
            b" ",
            b"\t",
            b"\r",
            b"\x0c",
            b"\x0b",
            b"\x08",
            b"\x00",
            b"\x1b[1m",
            b"\x7f",
            b"\n",
            "\u{e9}\u{6570}e\u{301}".as_bytes(),
            b"\xff\xe2\x82",
        ];
        let mut seed = 7u64;
        for _ in 0..200 {
            let mut text = Vec::new();
            for _ in 0..24 {
                seed = seed
                    .wrapping_mul(6_364_136_223_846_793_005)
                    .wrapping_add(1_442_695_040_888_963_407);
                text.extend_from_slice(units[(seed >> 33) as usize % units.len()]);
            }
            let mut one = super::Counts {
                nbspace_ends_word: true,
                bytes: text.len() as u64,
                ..Default::default()
            };
            let mut decoder = super::Decoder::new();
            decoder.decode(&text, |cp| one.char(cp, true));
            decoder.finish(|cp| one.char(cp, true));
            let expected = format!(
                "{} {} {} {} {}",
                one.lines,
                one.words + u64::from(one.in_word),
                one.bytes,
                one.chars,
                one.max_line_length
            );
            for split in 0..=text.len() {
                assert_eq!(
                    counts(&[&text[..split], &text[split..]]),
                    expected,
                    "{:?} split at {split}",
                    text.escape_ascii().to_string()
                );
            }
        }
    }

    #[test]
    fn byte_counts_skip_decoding() {
        let lines =
            r#"{"lines":true,"words":false,"bytes":false,"chars":false,"max_line_length":false}"#;
        assert_eq!(run("wc", lines, &[b"a\nb\n", b"\xff\n"]).0, b"3 0 6 0 0");
    }

    #[test]
    fn the_c_locale_counts_bytes_as_characters_of_no_column() {
        let c = |input: &[u8]| {
            let config = r#"{"lines":false,"words":false,"bytes":false,"chars":false,"max_line_length":false,"utf8":false}"#;
            String::from_utf8(run("wc", config, &[input]).0).unwrap()
        };
        assert_eq!(c("h\u{e9}llo\n".as_bytes()), "1 1 7 7 4");
        assert_eq!(c(b"a\xc2\xa0b\n"), "1 2 5 5 2");
        assert_eq!(c(b"a\xffb\tc\n"), "1 2 6 6 9");
    }

    #[test]
    fn posixly_correct_ends_words_only_at_spaces() {
        let words = |utf8: bool, posix: bool, input: &[u8]| {
            let config = serde_json::json!({"words": true, "utf8": utf8, "posix": posix});
            let out = String::from_utf8(run("wc", &config.to_string(), &[input]).0).unwrap();
            out.split(' ').nth(1).unwrap().to_owned()
        };
        assert_eq!(words(false, false, b"a\xa0b\n"), "2");
        assert_eq!(words(false, true, b"a\xa0b\n"), "1");
        assert_eq!(words(true, false, b"a\xc2\xa0b\n"), "2");
        assert_eq!(words(true, true, b"a\xc2\xa0b\n"), "1");
    }
}
