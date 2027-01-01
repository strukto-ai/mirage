//! grep -P's and rg -P's matcher: a PCRE2 pattern translated for
//! fancy-regex, matched over bytes (PCRE2 without UTF) or over the UTF-8
//! characters of a record, an invalid byte matching nothing.

mod charset;
mod translate;

use std::sync::OnceLock;

use fancy_regex::{BytesMode, Regex, RegexBuilder, RegexInput, RuntimeError};
use regex_syntax::hir::{Hir, Look};

use translate::Tries;
pub(crate) use translate::{Mode, PcreError};

use super::regex::counted::Reading;

/// The backtracking limits a search climbs: one that outgrows a limit runs
/// again under the next, so its caller can charge the work to within a
/// factor of sixteen. The last is PCRE2's default match limit, where a
/// search gives up.
const LIMITS: [usize; 5] = [1 << 8, 1 << 12, 1 << 16, 1 << 20, 10_000_000];

/// A search gave up: the backtracking limit, or the engine's stack.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) struct Exceeded;

pub(crate) struct Pcre {
    source: String,
    /// The pattern built under each of `LIMITS`, the higher ones on first
    /// use.
    tiers: [OnceLock<Regex>; LIMITS.len()],
    /// A regular pattern every match of this one also matches, for the
    /// literals each match holds.
    pub(crate) regular: String,
    /// The pattern without what only a backtracker reads: every match of
    /// this one lies in one of it, which starts no later.
    pub(crate) hir: Hir,
    /// `hir` is all of the pattern, so what searches it needs no backtracker.
    pub(crate) exact: bool,
    /// The pattern says where a search began, so it cannot begin at a match
    /// of `hir`.
    tied: bool,
    /// A match could start inside a CRLF, which a search that moves on steps
    /// over whole.
    pub(crate) whole_crlf: bool,
    /// Where the pattern is tried past a byte that is not UTF-8.
    tries: Tries,
    crlf: bool,
    /// A match can start past where its attempt began. Under `whole_crlf` the
    /// pattern itself then steps over a CRLF.
    pub(crate) keeps: bool,
    /// The most bytes before a place that decide whether the pattern matches
    /// there.
    behind: usize,
    groups: usize,
    names: Vec<(String, usize)>,
    bytes: bool,
    unicode: bool,
}

/// The bytes backtracking reads before a search begins to skip to where a
/// match could start: what finds that takes time to build.
const LONG: usize = 1 << 12;

/// The most bytes an automaton takes for a part of the pattern that
/// fancy-regex hands to one: room for a few hundred of a Unicode class.
const DELEGATED: usize = 32 << 20;

/// How near a byte that is not UTF-8 keeps a search from reading the whole
/// record first.
const NEAR: usize = 1 << 8;

/// The bytes `text` starts with that only go on a character.
fn continued(text: &[u8]) -> usize {
    text.iter().take_while(|&&b| b & 0xC0 == 0x80).count()
}

fn is_word(c: char) -> bool {
    c == '_' || c.is_ascii_alphanumeric() || charset::pcre_word().contains(u32::from(c))
}

fn build(source: &str, bytes: bool, limit: usize) -> Result<Regex, fancy_regex::Error> {
    RegexBuilder::new(source)
        .bytes_mode(if bytes {
            BytesMode::Ascii
        } else {
            BytesMode::UnicodeBytes
        })
        .backtrack_limit(limit)
        .delegate_size_limit(DELEGATED)
        .build()
}

/// The characters PCRE2 reads `pattern` as: one per byte without UTF, else
/// its UTF-8 characters, refused in PCRE2's words when it is not UTF-8.
pub(crate) fn pattern_chars(pattern: &[u8], bytes: bool) -> Result<Vec<char>, PcreError> {
    if bytes {
        return Ok(pattern.iter().map(|&b| char::from(b)).collect());
    }
    if let Some(message) = translate::utf8_error(pattern) {
        return Err(PcreError { message, offset: 0 });
    }
    Ok(String::from_utf8_lossy(pattern).chars().collect())
}

impl Pcre {
    pub(crate) fn new(pattern: &[char], mode: Mode) -> Result<Self, PcreError> {
        let translated = translate::translate(pattern, mode)?;
        let source = translate::source(&translated, mode.whole_line);
        let hir = if mode.whole_line {
            let (start, end) = (Hir::look(Look::Start), Hir::look(Look::End));
            Hir::concat(vec![start, translated.hir, end])
        } else {
            translated.hir
        };
        let compiled = Self {
            source,
            tiers: [const { OnceLock::new() }; LIMITS.len()],
            regular: translated.regular,
            hir,
            exact: translated.exact,
            tied: translated.tied,
            whole_crlf: translated.whole_crlf,
            tries: if mode.bytes {
                Tries::Everywhere
            } else {
                translated.tries
            },
            crlf: mode.crlf,
            keeps: translated.keeps,
            behind: translated.behind.saturating_mul(4),
            groups: translated.groups + 1,
            names: translated.names,
            bytes: mode.bytes,
            unicode: mode.unicode,
        };
        if !compiled.exact {
            compiled.backtracks()?;
        }
        Ok(compiled)
    }

    /// Build the backtracker, which `find` and `captures` run: refused where
    /// it does not take the pattern.
    pub(crate) fn backtracks(&self) -> Result<(), PcreError> {
        let first = build(&self.source, self.bytes, LIMITS[0]).map_err(|err| PcreError {
            message: format!("{err} is not supported in mirage"),
            offset: 0,
        })?;
        self.tiers[0].get_or_init(|| first);
        Ok(())
    }

    /// How a search for `hir` reads its subject.
    pub(crate) fn reading(&self) -> Reading {
        Reading {
            terminator: b'\n',
            text: !self.bytes,
            word: self.unicode.then_some(is_word),
            preferred: true,
        }
    }

    /// Whether a search is to begin where `hir` first matches, once `read`
    /// bytes were handed to `find` and `captures`, this search's among them.
    pub(crate) fn skips(&self, read: usize) -> bool {
        read > LONG && !self.tied
    }

    /// Where a search of `record` begun before `at` next tries the pattern,
    /// from `at` on: there, at the next line's start, or nowhere.
    pub(crate) fn tried(&self, record: &[u8], at: usize) -> Option<usize> {
        match self.tries {
            Tries::Everywhere => return Some(at),
            Tries::Nowhere => return None,
            Tries::LineStarts => {}
        }
        let ends = |&b: &u8| b == b'\n' || self.crlf && b == b'\r';
        let end = at.checked_sub(1)?;
        let next = end + record[end..].iter().position(ends)? + 1;
        // A CRLF ends one line.
        let split = self.crlf && record[next - 1..].starts_with(b"\r\n");
        Some(next + usize::from(split))
    }

    fn tier(&self, tier: usize) -> &Regex {
        self.tiers[tier].get_or_init(|| {
            build(&self.source, self.bytes, LIMITS[tier]).expect("the pattern built once")
        })
    }

    /// Run `search` under each limit until one answers: its answer, and
    /// the most backtracking steps it can have taken.
    fn climb<T>(
        &self,
        mut search: impl FnMut(&Regex) -> Result<T, fancy_regex::Error>,
    ) -> (Result<T, Exceeded>, usize) {
        let last = LIMITS.len() - 1;
        for (tier, &limit) in LIMITS.iter().enumerate() {
            match search(self.tier(tier)) {
                Ok(found) => return (Ok(found), limit),
                Err(fancy_regex::Error::RuntimeError(RuntimeError::BacktrackLimitExceeded))
                    if tier < last => {}
                Err(err) => {
                    log_exceeded(&err);
                    return (Err(Exceeded), limit);
                }
            }
        }
        unreachable!("the last limit answers")
    }

    /// The leftmost match in `record` that starts at or after `at`, its
    /// start past any `\K`, and the most backtracking steps it took.
    pub(crate) fn find(
        &self,
        record: &[u8],
        at: usize,
    ) -> (Result<Option<(usize, usize)>, Exceeded>, usize) {
        self.climb(|regex| {
            self.search(record, at, |input, from| {
                let found = regex.find_input(input)?;
                Ok(found.map(|m| (from + m.start(), from + m.end())))
            })
        })
    }

    /// Run `search` on `record` from `at` on, given its input and where in the
    /// record that starts. PCRE2 matches between two bytes that are not UTF-8,
    /// while fancy-regex steps over what follows one and looks back across it.
    /// Where the search read such a byte, each valid stretch is searched by
    /// itself, with the bytes at its ends in view: no line starts or ends there.
    /// With one `NEAR` they are searched at once, since a search that misses
    /// what stands beside it can read to the record's end, and would each time.
    fn search(
        &self,
        record: &[u8],
        at: usize,
        mut search: impl FnMut(
            RegexInput<'_, [u8]>,
            usize,
        ) -> Result<Option<(usize, usize)>, fancy_regex::Error>,
    ) -> Result<Option<(usize, usize)>, fancy_regex::Error> {
        // What the pattern looks back on, which can begin inside a character.
        let mut from = at.saturating_sub(self.behind);
        from += continued(&record[from..at.min(from + 3)]);
        let near = record.len().min(at + NEAR);
        let text = match std::str::from_utf8(&record[from..near]) {
            Ok(_) => true,
            // Cut inside a character, which the record goes on with.
            Err(err) => err.error_len().is_none() && near < record.len(),
        };
        if self.bytes || text {
            let found = search(RegexInput::new(record).from_pos(at), 0)?;
            let read = found.map_or(record.len(), |(_, end)| end.max(at));
            if self.bytes || std::str::from_utf8(&record[from..read]).is_ok() {
                return Ok(found);
            }
        }
        let mut before = 0;
        for chunk in record[from..at].utf8_chunks() {
            from += chunk.valid().len() + chunk.invalid().len();
            if !chunk.invalid().is_empty() {
                before = from - 1;
            }
        }
        loop {
            let valid = record[from..].utf8_chunks().next();
            let end = from + valid.map_or(0, |chunk| chunk.valid().len());
            let text = &record[before..record.len().min(end + 1)];
            let input = RegexInput::new(text)
                .from_pos(from - before)
                .range(0..end - before);
            let found = search(input, before)?;
            if found.is_some() || self.tied || end == record.len() {
                return Ok(found);
            }
            from = end + 1 + continued(&record[end + 1..]);
            let Some(next) = self.tried(record, from) else {
                return Ok(None);
            };
            from = next;
            before = from - 1;
        }
    }

    /// Like `find`, with every group's span written to `groups` (group 0
    /// the whole match); false when nothing matches.
    pub(crate) fn captures(
        &self,
        record: &[u8],
        at: usize,
        groups: &mut Vec<Option<(usize, usize)>>,
    ) -> (Result<bool, Exceeded>, usize) {
        let count = self.group_count();
        self.climb(|regex| {
            let found = self.search(record, at, |input, from| {
                groups.clear();
                let Some(found) = regex.captures_input(input)? else {
                    return Ok(None);
                };
                let span = |i| found.get(i).map(|m| (from + m.start(), from + m.end()));
                groups.extend((0..count).map(span));
                Ok(groups[0])
            });
            found.map(|found| found.is_some())
        })
    }

    /// The groups the pattern numbers, group 0 included.
    pub(crate) fn group_count(&self) -> usize {
        self.groups
    }

    /// Each named group and its number.
    pub(crate) fn capture_names(&self) -> impl Iterator<Item = (&str, usize)> {
        self.names
            .iter()
            .map(|(name, number)| (name.as_str(), *number))
    }

    /// The length of the character at `pos`, for stepping past an empty
    /// match.
    pub(crate) fn unit_len(&self, record: &[u8], pos: usize) -> usize {
        if self.bytes {
            return 1;
        }
        match record.get(pos) {
            Some(&b) if b >= 0xC0 => {
                let len = if b >= 0xF0 {
                    4
                } else if b >= 0xE0 {
                    3
                } else {
                    2
                };
                let end = (pos + len).min(record.len());
                if std::str::from_utf8(&record[pos..end]).is_ok() {
                    len
                } else {
                    1
                }
            }
            _ => 1,
        }
    }
}

fn log_exceeded(err: &fancy_regex::Error) {
    debug_assert!(matches!(err, fancy_regex::Error::RuntimeError(_)), "{err}");
}

#[cfg(test)]
mod tests;
