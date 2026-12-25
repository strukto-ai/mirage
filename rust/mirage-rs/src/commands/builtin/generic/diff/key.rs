//! A line as the options compare it: its case, its blanks and its tabs set
//! aside as they ask. A line is read a part at a time, so that a long one
//! never holds the host.

use super::config::Config;
use super::search::Pace;
use super::typed::Mode;

/// The bytes of a line one step reads.
#[cfg(not(test))]
pub(super) const PART: usize = 1 << 14;
#[cfg(test)]
pub(super) const PART: usize = 16;

/// The longest run of blanks a key spells out under `-E`; a longer one is
/// its length between two tabs, which no such key holds otherwise, so a tab
/// stop however wide costs a key a few bytes.
const BLANK_RUN: u128 = 64;

fn is_white(byte: u8) -> bool {
    matches!(byte, b' ' | b'\t' | b'\r' | 0x0b | 0x0c)
}

/// Whether nothing of a line, its newline off, is left to compare.
pub(super) async fn blank(text: &[u8], config: &Config, pace: &mut Pace) -> bool {
    if !config.drops_end() {
        return text.is_empty();
    }
    for part in text.chunks(PART) {
        if !part.iter().all(|byte| is_white(*byte)) {
            return false;
        }
        pace.spend(part.len()).await;
    }
    true
}

/// What is found of a line before any of it is written.
struct Measure {
    /// Where what is compared of it ends, once `trimmed` of the blanks that
    /// are set aside.
    end: usize,
    trimmed: bool,
    /// How far it was searched for a Σ to lower, and whether it holds one.
    searched: usize,
    sigma: bool,
}

/// The keys of lines read one after another, and how far into the next line
/// the last call came.
#[derive(Default)]
pub(super) struct Keys {
    pub(super) bytes: Vec<u8>,
    at: usize,
    measure: Option<Measure>,
    /// Under `-b`, whether blanks came since the last other byte.
    spaced: bool,
    /// Under `-E`, how far past a tab stop the line is, and the blanks since
    /// the last other byte.
    column: usize,
    blanks: u128,
}

impl Keys {
    /// Add the key of the next part of `line`; whether that was its last,
    /// the call after which starts another line.
    pub(super) fn read(&mut self, line: &[u8], config: &Config) -> bool {
        let text = line.strip_suffix(b"\n").unwrap_or(line);
        let Some((end, sigma)) = self.measured(text, config) else {
            return false;
        };
        let to = part_end(&text[..end], self.at, sigma);
        self.add(&text[self.at..to], config);
        self.at = to;
        if to < end {
            return false;
        }
        self.spell_blanks();
        if text.len() < line.len() && !config.drops_end() && config.mode != Mode::Ed {
            self.bytes.push(b'\n');
        }
        *self = Keys {
            bytes: std::mem::take(&mut self.bytes),
            ..Keys::default()
        };
        true
    }

    /// Where what is compared of a line ends, and whether it holds a Σ to
    /// lower; None while a long line is still looked through, a part a call.
    fn measured(&mut self, text: &[u8], config: &Config) -> Option<(usize, bool)> {
        let lowered = config.ignore_case && text.len() > PART;
        let found = self.measure.get_or_insert(Measure {
            end: text.len(),
            trimmed: !config.drops_end(),
            searched: if lowered { 0 } else { text.len() },
            sigma: false,
        });
        if !found.trimmed {
            let from = found.end.saturating_sub(PART);
            let last = text[from..found.end]
                .iter()
                .rposition(|byte| !is_white(*byte));
            found.end = last.map_or(from, |last| from + last + 1);
            found.trimmed = last.is_some() || from == 0;
            if !found.trimmed {
                return None;
            }
        }
        if !found.sigma && found.searched < found.end {
            // A Σ is two bytes, so one may lie across two parts.
            let from = found.searched.saturating_sub(1);
            found.searched = found.end.min(found.searched + PART);
            let part = &text[from..found.searched];
            found.sigma = memchr::memmem::find(part, "Σ".as_bytes()).is_some();
            if !found.sigma && found.searched < found.end {
                return None;
            }
        }
        Some((found.end, found.sigma))
    }

    fn add(&mut self, part: &[u8], config: &Config) {
        let from = self.bytes.len();
        let lowered;
        let part = if config.ignore_case && !part.is_ascii() {
            lowered = lowercase(part);
            &lowered
        } else {
            part
        };
        if config.ignore_all_space {
            let kept = part.iter().filter(|byte| !is_white(**byte));
            self.bytes.extend(kept);
        } else if config.ignore_space_change {
            for &byte in part {
                if is_white(byte) {
                    self.spaced = true;
                    continue;
                }
                if std::mem::take(&mut self.spaced) {
                    self.bytes.push(b' ');
                }
                self.bytes.push(byte);
            }
        } else if config.ignore_tab_expansion {
            self.space_out(part, config.tab_size);
        } else {
            self.bytes.extend_from_slice(part);
        }
        if config.ignore_case {
            self.bytes[from..].make_ascii_lowercase();
        }
    }

    /// Add `part` with each tab as the blanks to the next stop, one every
    /// `tab` columns.
    fn space_out(&mut self, part: &[u8], tab: usize) {
        let mut rest = part;
        while let Some(&first) = rest.first() {
            let left = tab - self.column;
            let (read, columns) = match first {
                b'\t' => (1, left),
                b' ' => (1, 1),
                _ => {
                    let word = memchr::memchr2(b' ', b'\t', rest).unwrap_or(rest.len());
                    (word, word)
                }
            };
            if matches!(first, b'\t' | b' ') {
                self.blanks += columns as u128;
            } else {
                self.spell_blanks();
                self.bytes.extend_from_slice(&rest[..read]);
            }
            self.column = if columns < left {
                self.column + columns
            } else {
                (columns - left) % tab
            };
            rest = &rest[read..];
        }
    }

    /// Add the blanks held under `-E`: themselves, or past `BLANK_RUN` their
    /// count between two tabs.
    fn spell_blanks(&mut self) {
        let blanks = std::mem::take(&mut self.blanks);
        if blanks > BLANK_RUN {
            self.bytes.extend(format!("\t{blanks}\t").into_bytes());
        } else if blanks > 0 {
            self.bytes.resize(self.bytes.len() + blanks as usize, b' ');
        }
    }
}

/// Text in lowercase, any byte that is no text as it is.
fn lowercase(text: &[u8]) -> Vec<u8> {
    let mut out = Vec::with_capacity(text.len());
    for chunk in text.utf8_chunks() {
        out.extend_from_slice(chunk.valid().to_lowercase().as_bytes());
        out.extend_from_slice(chunk.invalid());
    }
    out
}

/// Where the part of `line` from `at` ends: between two characters. How a Σ
/// is lowered depends on the letters around it, found past marks such as `'`;
/// in a line that holds one a part ends between two ASCII bytes that are no
/// such mark, which none looks past.
fn part_end(line: &[u8], at: usize, sigma: bool) -> usize {
    let to = at.saturating_add(PART);
    if to >= line.len() {
        return line.len();
    }
    if sigma {
        let stops = |byte: u8| byte.is_ascii() && !b"'.:^`".contains(&byte);
        return (to..line.len())
            .find(|&end| stops(line[end - 1]) && stops(line[end]))
            .unwrap_or(line.len());
    }
    // A character is four bytes at most.
    let back = (0..4).find(|back| line[to - back] & 0xc0 != 0x80);
    to - back.unwrap_or(0)
}

#[cfg(test)]
mod tests {
    use super::*;

    /// The key of a line taken whole, one option after another.
    fn whole(line: &[u8], config: &Config) -> Vec<u8> {
        let mut text = line.strip_suffix(b"\n").unwrap_or(line).to_vec();
        if config.ignore_case {
            text = lowercase(&text);
        }
        while config.drops_end() && text.last().is_some_and(|byte| is_white(*byte)) {
            text.pop();
        }
        let mut key = Vec::new();
        let (mut column, mut blanks) = (0, 0);
        for (at, &byte) in text.iter().enumerate() {
            let white = is_white(byte);
            if config.ignore_all_space {
                key.extend((!white).then_some(byte));
            } else if config.ignore_space_change {
                let more = white && is_white(text[at + 1]);
                key.extend((!more).then_some(if white { b' ' } else { byte }));
            } else if config.ignore_tab_expansion && matches!(byte, b' ' | b'\t') {
                let stop = config.tab_size - column % config.tab_size;
                let wide = if byte == b'\t' { stop } else { 1 };
                (column, blanks) = (column + wide, blanks + wide);
            } else {
                spell(&mut key, std::mem::take(&mut blanks));
                key.push(byte);
                column += 1;
            }
        }
        spell(&mut key, blanks);
        if line.ends_with(b"\n") && !config.drops_end() && config.mode != Mode::Ed {
            key.push(b'\n');
        }
        key
    }

    fn spell(key: &mut Vec<u8>, blanks: usize) {
        if blanks > 64 {
            key.extend(format!("\t{blanks}\t").into_bytes());
        } else {
            key.resize(key.len() + blanks, b' ');
        }
    }

    #[test]
    fn a_line_read_in_parts_has_the_key_it_has_whole() {
        let pieces: Vec<&[u8]> = [
            "a",
            "B",
            "Σ",
            "ς",
            "Σ'",
            ".Σ",
            "Σ\u{301}",
            "É",
            "İ",
            "ß",
            "你",
            " ",
            "  ",
            "\t",
            "\r",
            "\u{b}",
            ",",
            ":",
            "7",
        ]
        .map(str::as_bytes)
        .into_iter()
        .chain([b"\xff".as_slice(), b"\xce", b"\xa3", &[b' '; 63]])
        .collect();
        let mut seed = 11u32;
        let mut next = |bound: usize| {
            seed = seed.wrapping_mul(1_664_525).wrapping_add(1_013_904_223);
            (seed >> 8) as usize % bound
        };
        let mut read_in_parts = 0;
        for case in 0..20_000 {
            let mut line = Vec::new();
            for _ in 0..next(60) {
                line.extend_from_slice(pieces[next(pieces.len())]);
            }
            if case % 3 > 0 {
                line.push(b'\n');
            }
            let set = next(32);
            let config = Config {
                ignore_case: set & 1 > 0,
                ignore_all_space: set & 2 > 0,
                ignore_space_change: set & 4 > 0,
                ignore_tab_expansion: set & 8 > 0,
                ignore_trailing_space: set & 16 > 0,
                tab_size: [1, 3, 8, 100][next(4)],
                mode: [Mode::Normal, Mode::Ed][next(2)],
                ..Config::default()
            };
            let mut keys = Keys::default();
            keys.bytes.push(b'|');
            while !keys.read(&line, &config) {
                read_in_parts += 1;
            }
            let key = [b"|", whole(&line, &config).as_slice()].concat();
            let line = String::from_utf8_lossy(&line);
            assert_eq!(
                keys.bytes, key,
                "set {set}, tab {}, {line:?}",
                config.tab_size
            );
        }
        assert!(read_in_parts > 20_000, "{read_in_parts}");
    }

    #[test]
    fn a_long_line_is_read_a_part_at_a_time() {
        let lines = ["Μια Λέξη, ", "ΣΑΣ, ", "你好世界", "\u{80}"]
            .map(|text| text.repeat(1000).into_bytes());
        let broken = vec![0x80; 5000];
        for (line, ignore_case) in lines
            .iter()
            .chain([&broken])
            .flat_map(|line| [(line, false), (line, true)])
        {
            let config = Config {
                ignore_case,
                ignore_trailing_space: true,
                ..Config::default()
            };
            let mut keys = Keys::default();
            let (mut calls, mut longest, mut before) = (1, 0, 0);
            while !keys.read(line, &config) {
                longest = longest.max(keys.at - before);
                before = keys.at;
                calls += 1;
            }
            assert!(calls >= line.len() / (2 * PART), "{calls} calls");
            assert!(longest <= 2 * PART, "{longest} bytes in one call");
        }
    }

    #[test]
    fn the_blanks_that_end_a_long_line_are_found_a_part_at_a_time() {
        let config = Config {
            ignore_trailing_space: true,
            ..Config::default()
        };
        let line = [b"x".as_slice(), &[b' '; 100 * PART], b"\n"].concat();
        let mut keys = Keys::default();
        let mut calls = 1;
        while !keys.read(&line, &config) {
            calls += 1;
        }
        assert_eq!((keys.bytes.as_slice(), calls), (b"x".as_slice(), 101));
    }

    #[test]
    fn a_sigma_looks_past_the_marks_a_part_never_ends_beside() {
        for byte in 0u8..128 {
            // A Σ that ends a word is lowered to ς, unless a letter follows
            // the marks after it.
            let text = format!("AΣ{}A", char::from(byte)).to_lowercase();
            let passed = !byte.is_ascii_alphabetic() && text.contains('σ');
            let line = [&[b'x'; PART - 1], [byte, b'x', b'x'].as_slice()].concat();
            let beside = part_end(&line, 0, true) == PART;
            assert_eq!(beside, !passed, "{byte:#x}");
        }
    }
}
