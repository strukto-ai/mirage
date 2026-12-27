use memchr::{memchr, memchr_iter, memmem, memrchr};
use serde::Deserialize;
use serde_json::Value as Json;

use crate::commands::builtin::utils::{number, records};
use crate::commands::spec::scan_grammar::{self, Typed, Values};
use crate::constants::{MAX_HELD, OUTPUT};
use crate::utils::regex::hints::{SearchHints, SearchMetadata};
use crate::utils::regex::{Lookup, Options, Regex, STEPS, Step, Syntax};
use crate::{PIECE, Stream, StreamError, parse_config, quoted};

#[derive(Deserialize, Clone, Copy, PartialEq, Eq, Default)]
#[serde(rename_all = "kebab-case")]
enum BinaryFiles {
    #[default]
    Binary,
    Text,
    WithoutMatch,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Config {
    /// The pattern list, one entry per pattern; empty matches nothing.
    #[serde(deserialize_with = "crate::latin1_list")]
    patterns: Vec<Vec<u8>>,
    /// Where each pattern was read, `FILE:LINE`, which names one that is
    /// refused; empty for one on the command line.
    #[serde(default, deserialize_with = "crate::latin1_list")]
    origins: Vec<Vec<u8>>,
    syntax: Syntax,
    #[serde(default)]
    lookup: Lookup,
    #[serde(default)]
    ignore_case: bool,
    #[serde(default)]
    word: bool,
    #[serde(default)]
    line: bool,
    /// Lines are text under a UTF-8 locale.
    #[serde(default)]
    utf8: bool,
    #[serde(default)]
    invert: bool,
    #[serde(default)]
    line_numbers: bool,
    #[serde(default)]
    byte_offsets: bool,
    #[serde(default)]
    count: bool,
    #[serde(default)]
    files_with_matches: bool,
    #[serde(default)]
    files_without_match: bool,
    #[serde(default)]
    quiet: bool,
    #[serde(default)]
    only_matching: bool,
    #[serde(default, deserialize_with = "crate::saturating_u64_opt")]
    max_count: Option<u64>,
    #[serde(default, deserialize_with = "crate::saturating_u64")]
    after: u64,
    /// Lines held for leading context, at most this many at once.
    #[serde(default, deserialize_with = "crate::saturating_usize")]
    before: usize,
    #[serde(default)]
    binary: BinaryFiles,
    #[serde(default)]
    null_data: bool,
    /// -Z: a NUL follows each file name.
    #[serde(default)]
    null: bool,
    #[serde(default)]
    initial_tab: bool,
    /// The line between context groups, its newline included; none when
    /// no group is separated.
    #[serde(default, deserialize_with = "crate::latin1_opt")]
    separator: Option<Vec<u8>>,
}

impl Config {
    // files_containing receives grep's -w request even in the C
    // locale. A grouped index can use Unicode tokens, which would miss
    // NEEDLE in NEEDLEſ. Use substrings there, including on a decline.
    fn can_use_word_index(&self) -> bool {
        self.utf8 || self.line || self.lookup == Lookup::Containing
    }

    fn summary(&self) -> bool {
        self.count || self.quiet || self.files_with_matches || self.files_without_match
    }

    fn context(&self) -> usize {
        if self.only_matching || self.summary() {
            0
        } else {
            self.before
        }
    }

    /// Whether a selected line can be left out and still have trailing
    /// context to print, which the input's head is kept for.
    fn keeps_head(&self) -> bool {
        self.after > 0
            && self.utf8
            && self.binary != BinaryFiles::Text
            && !self.only_matching
            && !self.summary()
    }
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Begin {
    /// The name output lines and the binary-file notice carry.
    #[serde(deserialize_with = "crate::latin1")]
    label: Vec<u8>,
    #[serde(default, deserialize_with = "crate::latin1_opt")]
    list_label: Option<Vec<u8>>,
    #[serde(default)]
    show_filename: bool,
    /// The input's size, which -T sizes its fields to; none for a pipe.
    #[serde(default, deserialize_with = "crate::saturating_u64_opt")]
    size: Option<u64>,
}

/// The digits of the largest signed 64-bit count, the width -T pads to when
/// the input's size is unknown.
const UNKNOWN_SIZE_WIDTH: usize = 19;

/// Real grep gives a selected line that it leaves out trailing context too:
/// the lines after the last one it printed, as far as its read buffer holds
/// them. That is all of them for an input of up to this size. For a longer
/// one, or a pipe past 64 KiB, it depends on where the buffer starts, and
/// none of those lines is printed here.
const FIRST_READ: u64 = 96 << 10;

#[derive(Clone, Copy, PartialEq, Eq)]
enum Stop {
    Reading,
    /// No more lines, but the input's summary (-c, -L) still prints.
    Break,
    /// Nothing more for this input.
    Return,
}

/// The unprinted suffix preceding a hit, including its terminators.
/// Line numbers and offsets follow from the hit and the remaining suffix.
#[derive(Default)]
struct Before {
    data: Vec<u8>,
    start: usize,
    lines: usize,
}

impl Before {
    fn hold(&mut self, block: &[u8], count: usize, limit: usize, term: u8) {
        let keep = count.min(limit);
        let room = limit - keep;
        if self.lines > room {
            if room == 0 {
                self.start = self.data.len();
            } else {
                let old = &self.data[self.start..];
                self.start += memchr_iter(term, old).nth(self.lines - room - 1).unwrap() + 1;
            }
            if self.start >= self.data.len() / 2 {
                self.data.drain(..self.start);
                self.start = 0;
            }
            self.lines = room;
        }
        let skip = if count > keep {
            memchr_iter(term, block).nth_back(keep).unwrap() + 1
        } else {
            0
        };
        self.data.extend_from_slice(&block[skip..]);
        crate::release_capacity(&mut self.data);
        self.lines += keep;
    }
}

/// A line `open_line` began: its number and byte offset, whether it was
/// selected, whether it was printed, and how many output pieces it produced.
#[derive(Clone, Copy)]
struct Opened {
    number: u64,
    offset: u64,
    hit: bool,
    printed: bool,
    written: usize,
}

/// A selected line whose leading context or -o matches are being printed.
struct Matches {
    start: usize,
    end: usize,
    at: usize,
    opened: Opened,
}

/// How far settling the whole lines of `pending` has got.
struct Scan {
    /// The first line not yet settled.
    pos: usize,
    /// The terminator of the last whole line.
    to: usize,
    /// The line being tested, when lines are tested one at a time.
    test: usize,
    /// Where the gate's match starts in the line `test`, while its test
    /// is paused.
    gated: Option<usize>,
    /// A known match past a gap still being printed, or the end of the scan.
    next: Option<(usize, usize)>,
    matches: Option<Matches>,
}

impl Scan {
    fn new(to: usize) -> Self {
        Self {
            pos: 0,
            to,
            test: 0,
            gated: None,
            next: None,
            matches: None,
        }
    }
}

struct Input {
    label: Vec<u8>,
    list_label: Vec<u8>,
    show: bool,
    width: usize,
    /// Bytes after the last terminator fed.
    pending: Vec<u8>,
    /// Bytes already charged to the offset for a partial counted line.
    skipped: usize,
    /// A NUL was seen: the input is binary.
    nul: bool,
    // Counts and positions over the whole input are 64-bit, which a wasm
    // build's `usize` is not.
    count: u64,
    number: u64,
    offset: u64,
    /// Where the output got to: the line after the last one printed. A group
    /// that starts there opens without a separator. None before any is.
    reached: Option<u64>,
    /// The byte offset of that line, the input's start before any is printed.
    reached_at: u64,
    /// The input so far, up to `FIRST_READ`, for `print_trailing`.
    head: Vec<u8>,
    /// The lines of trailing context still to print where the last group
    /// ended in a line that was left out.
    trailing: u64,
    /// The line after the last one selected: with -v it is in the same group.
    follows: u64,
    after_until: u64,
    /// Where -m's last selected line ends: GNU leaves standard input read
    /// from a file there, whatever trailing context it went on to print.
    positioned: Option<u64>,
    before: Before,
    notified: bool,
    /// A -P search gave up at the backtracking limit: the input ends
    /// there and exits 2.
    failed: bool,
    stop: Stop,
    /// A scan that ran out of steps, which `drain` goes on with.
    scan: Option<Scan>,
    /// `finish` was called: the summary prints once the scan ends.
    finishing: bool,
}

impl Input {
    /// A line was printed: the output got to `line`, the next one, `offset`
    /// bytes into the input.
    fn reach(&mut self, line: u64, offset: u64) {
        self.reached = Some(line);
        self.reached_at = offset;
    }
}

/// grep over one input after another: the host walks the operands, reads
/// each one and starts it with `begin`; this stream selects its lines and
/// writes what GNU grep 3.11 prints for them. Each fed chunk is one block
/// of the binary-file probe, so the host cuts a large chunk into pieces of
/// at most 96 KiB.
struct Grep {
    config: Config,
    regex: Regex,
    search: SearchMetadata,
    terminator: u8,
    input: Option<Input>,
    /// A line was selected in this input or an earlier one, so the next
    /// group of lines opens with the separator.
    grouped: bool,
    /// The first group of lines would have opened with one, had any been
    /// before it: a match in a binary input opens none.
    opened: bool,
    stderr: Vec<u8>,
    /// Steps left in this call.
    budget: u64,
}

/// What `--directories` takes, an unambiguous prefix naming one too.
const DIRECTORIES: [&str; 3] = ["read", "recurse", "skip"];
/// What `--devices` takes, only as spelled.
const DEVICES: [&str; 2] = ["read", "skip"];
/// What `--binary-files` takes, only as spelled.
const BINARY_FILES: [&str; 3] = ["binary", "text", "without-match"];
/// The help hint and synopsis grep 3.11 ends a refused `-d` word with.
const USAGE: &str =
    "Usage: grep [OPTION]... PATTERNS [FILE]...\nTry 'grep --help' for more information.";

/// grep's and zgrep's option values, checked in a fixed order: the
/// binary-files mode, each context length, each `-d` and `-D` word, then
/// the max count, which the hosts send alone after their matcher check. A scalar option typed twice is read at its
/// last occurrence, except that every `-d` and `-D` word is checked.
pub(crate) fn scan(options: &[Typed]) -> Result<Values, StreamError> {
    let latest = scan_grammar::latest(options);
    let mut binary = "binary";
    let mut contexts: [Option<u64>; 3] = [None; 3];
    let mut directories = "read";
    let mut devices = None;
    let mut max_count = None;
    for (name, raw) in &latest {
        match name.as_str() {
            "text" => binary = "text",
            "args_I" => binary = "without-match",
            "binary_files" => {
                binary = BINARY_FILES
                    .into_iter()
                    .find(|word| word.as_bytes() == raw.as_slice())
                    .ok_or_else(|| usage(b"grep: unknown binary-files type".to_vec(), 2))?;
            }
            "after_context"
            | "before_context"
            | "context"
            | "recursive"
            | "dereference_recursive"
            | "directories"
            | "devices"
            | "max_count" => {}
            _ => return Err(scan_grammar::unknown("grep", name)),
        }
    }
    for (name, raw) in &latest {
        let slot = match name.as_str() {
            "after_context" => 0,
            "before_context" => 1,
            "context" => 2,
            _ => continue,
        };
        contexts[slot] = Some(context_length(raw)?);
    }
    for (name, raw) in options {
        if name == "devices" {
            if !DEVICES.iter().any(|word| word.as_bytes() == raw.as_slice()) {
                return Err(usage(b"grep: unknown devices method".to_vec(), 2));
            }
        } else if name == "directories" {
            directory(raw)?;
        }
    }
    for (name, raw) in &latest {
        match name.as_str() {
            "recursive" | "dereference_recursive" => directories = "recurse",
            "directories" => directories = directory(raw)?,
            "devices" => devices = Some(raw.as_slice()),
            "max_count" => max_count = self::max_count(raw)?,
            _ => {}
        }
    }
    let [after, before, both] = contexts;
    Ok(Values::from_iter([
        ("binary_mode".to_owned(), Json::from(binary)),
        ("after_context".to_owned(), Json::from(after.or(both))),
        ("before_context".to_owned(), Json::from(before.or(both))),
        ("directories".to_owned(), Json::from(directories)),
        (
            "skip_devices".to_owned(),
            Json::from(devices == Some(b"skip".as_slice())),
        ),
        ("max_count".to_owned(), Json::from(max_count)),
    ]))
}

fn usage(stderr: Vec<u8>, status: i32) -> StreamError {
    StreamError::refusal(&stderr, status)
}

/// One `-A`, `-B` or `-C` value: a whole decimal, its digit groups split
/// by single underscores and blanks around it, 0 at least; a count past
/// `u64` saturates.
fn context_length(raw: &[u8]) -> Result<u64, StreamError> {
    let refused = || {
        let mut stderr = b"grep: ".to_vec();
        stderr.extend_from_slice(raw);
        stderr.extend_from_slice(b": invalid context length argument");
        usage(stderr, 2)
    };
    let text = std::str::from_utf8(raw).map_err(|_| refused())?;
    let text = text.trim_matches(host_space);
    let (negative, digits) = match text.as_bytes().first() {
        Some(b'-') => (true, &text[1..]),
        Some(b'+') => (false, &text[1..]),
        _ => (false, text),
    };
    let grouped = !digits.is_empty()
        && digits
            .split('_')
            .all(|group| !group.is_empty() && group.bytes().all(|b| b.is_ascii_digit()));
    if !grouped {
        return Err(refused());
    }
    let value = digits
        .bytes()
        .filter(u8::is_ascii_digit)
        .fold(0u128, |value, digit| {
            value
                .saturating_mul(10)
                .saturating_add(u128::from(digit - b'0'))
        });
    if negative && value > 0 {
        return Err(refused());
    }
    Ok(u64::try_from(value).unwrap_or(u64::MAX))
}

/// The blanks both hosts once trimmed from a context length: Unicode's
/// white space, less the separators and U+0085 one of them kept.
fn host_space(c: char) -> bool {
    matches!(
        c,
        '\t' | '\n' | '\u{0b}' | '\u{0c}' | '\r' | ' ' | '\u{a0}' | '\u{1680}' | '\u{2000}'
            ..='\u{200a}' | '\u{2028}' | '\u{2029}' | '\u{202f}' | '\u{205f}' | '\u{3000}'
    )
}

/// One `-d` word, whole or an unambiguous prefix, refused with the valid
/// words and grep's usage, exit 1.
fn directory(raw: &[u8]) -> Result<&'static str, StreamError> {
    if let Some(word) = DIRECTORIES.iter().find(|word| word.as_bytes() == raw) {
        return Ok(word);
    }
    let mut prefixed = DIRECTORIES
        .iter()
        .filter(|word| word.as_bytes().starts_with(raw));
    let kind = match (prefixed.next(), prefixed.next()) {
        (Some(word), None) => return Ok(word),
        (Some(_), Some(_)) => "ambiguous",
        _ => "invalid",
    };
    let words: Vec<String> = DIRECTORIES
        .iter()
        .map(|word| format!("  - '{word}'"))
        .collect();
    let refused = format!(
        "grep: {kind} argument '{}' for '--directories'\nValid arguments are:\n{}\n{USAGE}",
        quoted(raw),
        words.join("\n")
    );
    Err(usage(refused.into_bytes(), 1))
}

/// `-m` as grep 3.11 reads it: C blanks, a sign and digits; a negative
/// count is no limit, and a count past `u64` saturates.
fn max_count(raw: &[u8]) -> Result<Option<u64>, StreamError> {
    let (negative, value) =
        number::decimal(raw).ok_or_else(|| usage(b"grep: invalid max count".to_vec(), 2))?;
    Ok((!negative || value == 0).then(|| u64::try_from(value).unwrap_or(u64::MAX)))
}

pub(crate) fn open(config: &[u8]) -> Result<Box<dyn Stream>, StreamError> {
    let config: Config = parse_config(config)?;
    let terminator = if config.null_data { 0 } else { b'\n' };
    let options = Options {
        syntax: config.syntax,
        ignore_case: config.ignore_case,
        utf8: config.utf8,
        word: config.word,
        line: config.line,
        terminator,
        extents: config.only_matching,
        inside: false,
    };
    let compiled = Regex::compile_search(&config.patterns, &options, config.lookup)
        .map_err(|refused| StreamError::refusal(&refused.words(&config.origins), 2))?;
    let words = if config.lookup != Lookup::None && (config.word || config.line) {
        config
            .patterns
            .iter()
            .map(|pattern| std::str::from_utf8(pattern).ok())
            .collect::<Option<Vec<_>>>()
            .and_then(|patterns| {
                SearchHints::containing_words(
                    patterns,
                    config.syntax == Syntax::Fixed,
                    true,
                    config.ignore_case,
                    config.utf8,
                )
            })
    } else {
        None
    };
    let containing =
        words.or_else(|| SearchHints::substrings(compiled.needles?, config.ignore_case));
    let search =
        SearchMetadata::for_index(compiled.grouped, containing, config.can_use_word_index());
    let mut stderr = Vec::new();
    for warning in compiled.warnings {
        stderr.extend_from_slice(b"grep: warning: ");
        stderr.extend_from_slice(warning.as_bytes());
        stderr.push(b'\n');
    }
    Ok(Box::new(Grep {
        config,
        regex: compiled.regex,
        search,
        terminator,
        input: None,
        grouped: false,
        opened: false,
        stderr,
        budget: STEPS,
    }))
}

fn pad(out: &mut Vec<u8>, value: u64, width: usize) {
    crate::commands::builtin::utils::integer::decimal(value, false, width, out);
}

/// A buffer length as a 64-bit count.
fn wide(len: usize) -> u64 {
    u64::try_from(len).unwrap_or(u64::MAX)
}

impl Grep {
    fn input(&mut self) -> Result<(&Config, &mut Input), StreamError> {
        let input = self
            .input
            .as_mut()
            .ok_or_else(|| StreamError::new("grep stream fed before begin"))?;
        Ok((&self.config, input))
    }

    /// Spend `cost` of this call's steps.
    fn spend(&mut self, cost: usize) {
        self.budget = self.budget.saturating_sub(wide(cost));
    }

    /// Write one output line unless it is binary output, which is left out
    /// and reported once with the notice: any line once the input is binary,
    /// and under UTF-8 a line holding a byte no character owns. Whether the
    /// line was written.
    fn emit(
        config: &Config,
        input: &mut Input,
        stderr: &mut Vec<u8>,
        out: &mut Vec<u8>,
        text: &[u8],
        (number, selected, offset): (u64, bool, u64),
    ) -> bool {
        if config.binary != BinaryFiles::Text
            && (input.nul || (config.utf8 && std::str::from_utf8(text).is_err()))
        {
            Self::notice(config, input, stderr);
            return false;
        }
        let separator = if selected { b':' } else { b'-' };
        if input.show {
            out.extend_from_slice(&input.label);
            out.push(if config.null { 0 } else { separator });
        }
        let mut fields = false;
        if config.line_numbers {
            pad(out, number, input.width);
            out.push(separator);
            fields = true;
        }
        if config.byte_offsets {
            pad(out, offset, input.width);
            out.push(separator);
            fields = true;
        }
        if config.initial_tab && (input.show || fields) && !text.is_empty() {
            out.push(b'\t');
        }
        out.extend_from_slice(text);
        out.push(if config.null_data { 0 } else { b'\n' });
        true
    }

    fn notice(config: &Config, input: &mut Input, stderr: &mut Vec<u8>) {
        if config.binary == BinaryFiles::Binary && !input.notified {
            stderr.extend_from_slice(b"grep: ");
            stderr.extend_from_slice(&input.label);
            stderr.extend_from_slice(b": binary file matches\n");
            input.notified = true;
        }
    }

    /// Count one line, settle any summary and print a group's separator.
    /// A selected line may take further steps to print.
    fn open_line(
        &mut self,
        hay: &[u8],
        start: usize,
        end: usize,
        matched: bool,
        out: &mut Vec<u8>,
    ) -> Option<Opened> {
        let Grep {
            config,
            input: Some(input),
            grouped,
            opened: first_opened,
            stderr,
            ..
        } = self
        else {
            return None;
        };
        let text = &hay[start..end];
        input.number += 1;
        let number = input.number;
        let offset = input.offset;
        input.offset += wide(text.len()) + 1;
        let capped = config.max_count.is_some_and(|max| input.count >= max);
        let hit = matched != config.invert && !capped;
        if hit {
            input.count += 1;
            if config.max_count == Some(input.count) {
                input.positioned = Some(input.offset);
            }
            if config.quiet || config.files_without_match {
                input.stop = Stop::Return;
                return None;
            }
            if config.files_with_matches {
                out.extend_from_slice(&input.list_label);
                out.push(if config.null { 0 } else { b'\n' });
                input.stop = Stop::Return;
                return None;
            }
        }
        if config.count {
            if config.max_count.is_some_and(|max| input.count >= max) {
                input.stop = Stop::Break;
            }
            return None;
        }
        let mut opened = Opened {
            number,
            offset,
            hit,
            printed: false,
            written: 0,
        };
        if hit {
            // Each selected line is a group of its own, but with -v those next
            // to each other are one.
            if !config.invert || input.follows != number {
                // -o uses the same group boundaries without buffering the context.
                let first = number
                    .saturating_sub(wide(config.before))
                    .max(input.reached.unwrap_or(1));
                if *grouped
                    && !input.nul
                    && input.reached != Some(first)
                    && let Some(separator) = &config.separator
                {
                    out.extend_from_slice(separator);
                    opened.written += 1;
                }
                *first_opened |= !*grouped && !input.nul;
                *grouped = true;
            }
            input.follows = number + 1;
            if !config.only_matching && input.before.lines == 0 {
                let line = (number, true, offset);
                opened.printed = Self::emit(config, input, stderr, out, text, line);
                opened.written += 1;
            }
        } else if number <= input.after_until {
            let line = (number, false, offset);
            opened.printed =
                config.only_matching || Self::emit(config, input, stderr, out, text, line);
        }
        Some(opened)
    }

    /// Print one -o match, `hay[from..to]`, of the line `open_line` began
    /// at `start`.
    fn print_match(
        &mut self,
        hay: &[u8],
        start: usize,
        opened: &mut Opened,
        from: usize,
        to: usize,
        out: &mut Vec<u8>,
    ) {
        let Grep {
            config,
            input: Some(input),
            stderr,
            ..
        } = self
        else {
            return;
        };
        let line = (opened.number, true, opened.offset + wide(from - start));
        opened.printed = Self::emit(config, input, stderr, out, &hay[from..to], line);
        opened.written += 1;
    }

    /// Finish settling a line: the binary notice for a selected line that
    /// printed nothing, the stops a binary input and -m make, where the
    /// output got to, and holding the line for later leading context.
    fn close_line(&mut self, hay: &[u8], start: usize, end: usize, opened: Opened) {
        let Grep {
            config,
            input: Some(input),
            stderr,
            ..
        } = self
        else {
            return;
        };
        // A selected line with nothing to print (-o on an empty match) still
        // earns the notice.
        if opened.hit && opened.written == 0 && input.nul {
            Self::notice(config, input, stderr);
        }
        if input.nul && input.count > 0 && config.binary == BinaryFiles::Binary {
            input.stop = Stop::Return;
            return;
        }
        input.trailing = 0;
        if opened.printed || opened.hit && config.only_matching {
            input.reach(opened.number + 1, input.offset);
            if opened.hit {
                input.after_until = opened.number.saturating_add(config.after);
            }
        } else {
            // Trailing context ends at a line that is left out.
            input.after_until = 0;
            if opened.hit {
                input.trailing = if config.keeps_head() { config.after } else { 0 };
            } else if config.context() != 0 {
                input
                    .before
                    .hold(&hay[start..=end], 1, config.before, self.terminator);
            }
        }
        if config.max_count.is_some_and(|max| input.count >= max)
            && opened.number >= input.after_until
        {
            input.stop = Stop::Break;
        }
    }

    /// Hand back whole context lines until the input or output budget
    /// runs out. The selected line goes last, with its original positions.
    fn print_context(
        &mut self,
        hay: &[u8],
        matches: &mut Matches,
        out: &mut Vec<u8>,
        limit: usize,
    ) -> bool {
        let Some(input) = &mut self.input else {
            return true;
        };
        let data = std::mem::take(&mut input.before.data);
        let opened = &mut matches.opened;
        while input.before.lines > 0 {
            if out.len() >= limit || self.budget == 0 {
                input.before.data = data;
                return false;
            }
            let rest = &data[input.before.start..];
            let end = memchr(self.terminator, rest).unwrap();
            let number = opened.number - wide(input.before.lines);
            let offset = opened.offset - wide(rest.len());
            if Self::emit(
                &self.config,
                input,
                &mut self.stderr,
                out,
                &rest[..end],
                (number, false, offset),
            ) {
                input.reach(number + 1, offset + wide(end + 1));
            }
            input.before.start += end + 1;
            input.before.lines -= 1;
            self.budget = self.budget.saturating_sub(wide(end + 1));
        }
        input.before.start = 0;
        input.before.data = data;
        input.before.data.clear();
        crate::release_capacity(&mut input.before.data);
        if out.len() >= limit || self.budget == 0 {
            return false;
        }
        self.print_match(hay, matches.start, opened, matches.start, matches.end, out);
        true
    }

    /// Keep what `hay[..to]`, settled by now, adds to the input's head.
    fn keep_head(&mut self, hay: &[u8], to: usize) {
        let Some(input) = &mut self.input else {
            return;
        };
        if !self.config.keeps_head() || input.finishing {
            return;
        }
        if input.offset > FIRST_READ {
            input.head = Vec::new();
            return;
        }
        let fresh = usize::try_from(input.offset).map_or(to, |end| end - input.head.len());
        input.head.extend_from_slice(&hay[to - fresh..to]);
    }

    /// Print the trailing context of a group whose last line was left out:
    /// as many lines as asked for from where the output got to, or from the
    /// input's start, up to the first that is left out too. False when the
    /// input or output budget runs out first.
    fn print_trailing(&mut self, out: &mut Vec<u8>, limit: usize) -> bool {
        let Grep {
            config,
            input: Some(input),
            stderr,
            terminator,
            budget,
            ..
        } = self
        else {
            return true;
        };
        if input.trailing == 0 {
            return true;
        }
        let mut number = input.reached.unwrap_or(1);
        input.reached = Some(number);
        let head = std::mem::take(&mut input.head);
        let from = usize::try_from(input.reached_at).unwrap_or(usize::MAX);
        let unprinted = head.get(from..).unwrap_or_default();
        for line in unprinted.split_inclusive(|byte| byte == terminator) {
            if input.trailing == 0 {
                break;
            }
            if out.len() >= limit || *budget == 0 {
                input.head = head;
                return false;
            }
            *budget = budget.saturating_sub(wide(line.len()));
            let position = (number, false, input.reached_at);
            if !Self::emit(
                config,
                input,
                stderr,
                out,
                &line[..line.len() - 1],
                position,
            ) {
                break;
            }
            number += 1;
            input.reach(number, input.reached_at + wide(line.len()));
            input.trailing -= 1;
        }
        input.trailing = 0;
        input.head = head;
        true
    }

    /// End the input where a -P search gave up, in GNU grep's words.
    fn give_up(&mut self) {
        let Some(input) = self.input.as_mut() else {
            return;
        };
        self.stderr.extend_from_slice(b"grep: ");
        self.stderr.extend_from_slice(&input.label);
        self.stderr.extend_from_slice(b": ");
        self.stderr
            .extend_from_slice(crate::utils::regex::EXCEEDED.as_bytes());
        self.stderr.push(b'\n');
        input.failed = true;
        input.stop = Stop::Return;
    }

    fn reading(&self) -> bool {
        self.input
            .as_ref()
            .is_some_and(|input| input.stop == Stop::Reading)
    }

    /// Print the -o matches of the line `matches` holds, from where they
    /// left off; false when the call's steps ran out first.
    fn print_matches(
        &mut self,
        hay: &[u8],
        matches: &mut Matches,
        out: &mut Vec<u8>,
        limit: usize,
    ) -> bool {
        while matches.at <= matches.end {
            if self.budget == 0 || out.len() >= limit {
                return false;
            }
            let at = matches.at;
            let found = self
                .regex
                .extent(hay, matches.start, at, matches.end, &mut self.budget);
            match found {
                Step::Paused => return false,
                Step::Done(None) => {
                    if self.regex.exceeded() {
                        self.give_up();
                    }
                    self.spend(matches.end - at);
                    return true;
                }
                Step::Done(Some((from, to))) if to > from => {
                    self.print_match(hay, matches.start, &mut matches.opened, from, to, out);
                    matches.at = to;
                }
                Step::Done(Some((from, _))) => {
                    matches.at = from + self.regex.unit_len(hay, from, matches.end);
                }
            }
            self.spend(matches.at - at);
        }
        true
    }

    /// Find the next matching record. A gap that stopped to print context
    /// already knows where the search ended.
    fn next_hit(
        &mut self,
        hay: &[u8],
        scan: &mut Scan,
        count_only: bool,
    ) -> Step<Option<(usize, usize)>> {
        if let Some(hit) = scan.next.take() {
            return Step::Done((hit.0 <= scan.to).then_some(hit));
        }
        let term = self.terminator;
        if self.regex.spans_records() {
            let Step::Done(found) = self.regex.find(hay, scan.pos, scan.to, &mut self.budget)
            else {
                return Step::Paused;
            };
            let hit = found.map(|at| {
                let start = if count_only {
                    scan.pos
                } else {
                    memrchr(term, &hay[scan.pos..at]).map_or(scan.pos, |line| scan.pos + line + 1)
                };
                (start, at + memchr(term, &hay[at..=scan.to]).unwrap_or(0))
            });
            self.spend(hit.map_or(scan.to + 1, |(_, end)| end + 1) - scan.pos);
            return Step::Done(hit);
        }
        while scan.test <= scan.to {
            if self.budget == 0 {
                return Step::Paused;
            }
            let at = if let Some(at) = scan.gated.take() {
                at
            } else {
                // The gate reads no further than the steps left
                // allow, a whole record at least, so a long run of
                // records it passes over still hands control back
                // between calls.
                let limit = scan
                    .test
                    .saturating_add(usize::try_from(self.budget).unwrap_or(usize::MAX));
                let edge = if limit >= scan.to {
                    scan.to
                } else {
                    memrchr(term, &hay[scan.test..=limit]).map_or_else(
                        || {
                            scan.test
                                + memchr(term, &hay[scan.test..=scan.to])
                                    .unwrap_or(scan.to - scan.test)
                        },
                        |line| scan.test + line,
                    )
                };
                // The records before the first the gate passes hold
                // no match, so none of them is tested on its own.
                let Step::Done(candidate) =
                    self.regex.passes(hay, scan.test, edge, &mut self.budget)
                else {
                    return Step::Paused;
                };
                let Some(at) = candidate else {
                    self.spend(edge + 1 - scan.test);
                    scan.test = edge + 1;
                    continue;
                };
                let start = memrchr(term, &hay[scan.test..at])
                    .map_or(scan.test, |line| scan.test + line + 1);
                self.spend(start - scan.test);
                scan.test = start;
                at
            };
            let start = scan.test;
            let end = start + memchr(term, &hay[start..=scan.to]).unwrap_or(scan.to - start);
            match self
                .regex
                .matches_from(hay, start, at, end, &mut self.budget)
            {
                Step::Paused => {
                    scan.gated = Some(at);
                    return Step::Paused;
                }
                Step::Done(true) => {
                    // The gate read the record up to its match.
                    self.spend(at - start);
                    return Step::Done(Some((start, end)));
                }
                Step::Done(false) if self.regex.exceeded() => {
                    self.give_up();
                    return Step::Done(None);
                }
                Step::Done(false) => {
                    self.spend(end + 1 - start);
                    scan.test = end + 1;
                }
            }
        }
        Step::Done(None)
    }

    /// Settle the lines `scan` covers, false when the call's steps ran out
    /// before they were all settled.
    fn scan(&mut self, hay: &[u8], scan: &mut Scan, out: &mut Vec<u8>) -> bool {
        let term = self.terminator;
        let limit = out.len().saturating_add(OUTPUT);
        // A plain count needs neither the text between hits nor the byte
        // position that a capped search reports to its caller.
        let config = &self.config;
        let count_only = config.count
            && config.max_count.is_none()
            && !config.quiet
            && !config.files_with_matches
            && !config.files_without_match;
        loop {
            if !self.reading() || scan.pos > scan.to {
                return true;
            }
            if self.budget == 0 || out.len() >= limit {
                return false;
            }
            if let Some(mut matches) = scan.matches.take() {
                let complete = if self.config.only_matching {
                    self.print_matches(hay, &mut matches, out, limit)
                } else {
                    self.print_context(hay, &mut matches, out, limit)
                };
                if !complete {
                    scan.matches = Some(matches);
                    return false;
                }
                self.close_line(hay, matches.start, matches.end, matches.opened);
                scan.pos = matches.end + 1;
                scan.test = scan.pos;
                continue;
            }
            let Step::Done(hit) = self.next_hit(hay, scan, count_only) else {
                return false;
            };
            let Some(input) = &mut self.input else {
                return true;
            };
            if input.stop != Stop::Reading {
                return true;
            }
            if count_only {
                if self.config.invert {
                    // Count only the terminators before the matching line's
                    // own terminator, or the entire gap after the last hit.
                    let until = hit.map_or(scan.to + 1, |(_, end)| end);
                    input.count += wide(memchr_iter(term, &hay[scan.pos..until]).count());
                }
                let Some((_, end)) = hit else { return true };
                if !self.config.invert {
                    input.count += 1;
                }
                scan.pos = end + 1;
                scan.test = scan.pos;
                continue;
            }
            let gap_end = hit.map_or(scan.to + 1, |(start, _)| start);
            // With -v the lines before the next match go on with the group.
            if input.trailing > 0 && !(self.config.invert && scan.pos < gap_end) {
                self.keep_head(hay, scan.pos);
                if !self.print_trailing(out, limit) {
                    scan.next = Some(hit.unwrap_or((gap_end, gap_end)));
                    return false;
                }
            }
            let Some(input) = &mut self.input else {
                return true;
            };
            // A gap can be counted as a block unless a line in it prints
            // or decides something on its own.
            if scan.pos < gap_end
                && !self.config.invert
                && input.number >= input.after_until
                && !(input.nul
                    && input.count > 0
                    && self.config.binary == BinaryFiles::Binary
                    && !self.config.count)
            {
                let gap = &hay[scan.pos..gap_end];
                let lines = memchr_iter(term, gap).count();
                if self.config.context() > 0 {
                    input.before.hold(gap, lines, self.config.before, term);
                }
                input.number += wide(lines);
                input.offset += wide(gap.len());
                scan.pos = gap_end;
            }
            let start = scan.pos;
            let matched = start == gap_end;
            let end = if matched {
                let Some((_, end)) = hit else { return true };
                end
            } else {
                scan.next = Some(hit.unwrap_or((gap_end, gap_end)));
                start + memchr(term, &hay[start..gap_end]).unwrap()
            };
            let deferred =
                input.before.lines > 0 || self.config.only_matching && !self.config.invert;
            if let Some(opened) = self.open_line(hay, start, end, matched, out) {
                if opened.hit && deferred {
                    scan.matches = Some(Matches {
                        start,
                        end,
                        at: start,
                        opened,
                    });
                    continue;
                }
                self.close_line(hay, start, end, opened);
            }
            scan.pos = end + 1;
            scan.test = scan.pos;
        }
    }

    /// Go on with the scan of `pending`, a fresh budget of steps for it;
    /// once it ends its lines go, and after `finish` the input ends.
    fn settle(&mut self, out: &mut Vec<u8>) {
        self.budget = STEPS;
        let Some(input) = self.input.as_mut() else {
            return;
        };
        if let Some(mut scan) = input.scan.take() {
            let hay = std::mem::take(&mut input.pending);
            let ended = self.scan(&hay, &mut scan, out);
            if ended {
                self.keep_head(&hay, scan.pos);
            }
            let Some(input) = self.input.as_mut() else {
                return;
            };
            input.pending = hay;
            if !ended {
                input.scan = Some(scan);
                return;
            }
            input.pending.drain(..=scan.to);
            crate::release_capacity(&mut input.pending);
        }
        if self.input.as_ref().is_some_and(|input| input.finishing) {
            self.end(out);
        }
    }

    /// Print what the end of an input leaves: the trailing context of a last
    /// line that was left out, a last line with no terminator, the summary.
    fn end(&mut self, out: &mut Vec<u8>) {
        let limit = out.len().saturating_add(OUTPUT);
        if !self.print_trailing(out, limit) {
            return;
        }
        let term = self.terminator;
        let Some(input) = self.input.as_mut() else {
            return;
        };
        if input.stop != Stop::Reading || input.pending.is_empty() {
            self.summary(out);
            return;
        }
        // It is read apart from the lines before it: it is no part of a
        // group there, and where it is left out none of them is its context.
        input.follows = 0;
        input.head = Vec::new();
        input.pending.reserve_exact(1);
        input.pending.push(term);
        input.scan = Some(Scan::new(input.pending.len() - 1));
        self.settle(out);
    }

    /// What an input prints last: -L's name or -c's count.
    fn summary(&mut self, out: &mut Vec<u8>) {
        let config = &self.config;
        let Some(input) = self.input.as_mut() else {
            return;
        };
        if input.nul && config.binary == BinaryFiles::WithoutMatch {
            input.count = 0;
        }
        let report = !config.quiet && input.stop != Stop::Return;
        if config.files_without_match {
            if report || (!config.quiet && config.max_count == Some(0)) {
                out.extend_from_slice(&input.list_label);
                out.push(if config.null { 0 } else { b'\n' });
            }
        } else if report && config.count && !config.files_with_matches {
            if input.show {
                out.extend_from_slice(&input.label);
                out.push(if config.null { 0 } else { b':' });
            }
            pad(out, input.count, 0);
            out.push(b'\n');
        }
        input.stop = Stop::Return;
    }
}

impl Stream for Grep {
    fn begin(&mut self, config: &[u8]) -> Result<(), StreamError> {
        let begin: Begin = parse_config(config)?;
        if self.busy() {
            self.regex.forget();
        }
        let width = if !self.config.initial_tab {
            0
        } else {
            begin.size.map_or(UNKNOWN_SIZE_WIDTH, |size| {
                let max = size.saturating_add(u64::from(self.config.line_numbers));
                max.max(1).ilog10() as usize + 1
            })
        };
        // GNU selects nothing under -m0 and reads nothing.
        let stop = if self.config.max_count == Some(0) {
            Stop::Return
        } else {
            Stop::Reading
        };
        self.input = Some(Input {
            list_label: begin.list_label.unwrap_or_else(|| begin.label.clone()),
            label: begin.label,
            show: begin.show_filename,
            width,
            pending: Vec::new(),
            skipped: 0,
            nul: false,
            count: 0,
            number: 0,
            offset: 0,
            reached: None,
            reached_at: 0,
            head: Vec::new(),
            trailing: 0,
            follows: 0,
            after_until: 0,
            positioned: None,
            before: Before::default(),
            notified: false,
            failed: false,
            stop,
            scan: None,
            finishing: false,
        });
        Ok(())
    }

    fn feed(&mut self, block: &[u8], out: &mut Vec<u8>) -> Result<(), StreamError> {
        let term = self.terminator;
        let (config, input) = self.input()?;
        if input.scan.is_some() {
            return Err(StreamError::new("grep stream fed while busy"));
        }
        if input.stop != Stop::Reading {
            return Ok(());
        }
        let probe = config.binary != BinaryFiles::Text && !config.null_data;
        if probe && !input.nul && memchr(0, block).is_some() {
            input.nul = true;
            if config.binary == BinaryFiles::WithoutMatch {
                input.pending.clear();
                crate::release_capacity(&mut input.pending);
                input.stop = Stop::Break;
                return Ok(());
            }
        }
        let start = input.pending.len();
        // A block of whole records can be searched in place. Only a scan
        // that needs another turn must own the block after feed returns.
        if start == 0 && !input.nul && block.last() == Some(&term) {
            let mut scan = Scan::new(block.len() - 1);
            self.budget = STEPS;
            if self.scan(block, &mut scan, out) {
                self.keep_head(block, scan.pos);
            } else {
                let (_, input) = self.input()?;
                input.pending.extend_from_slice(block);
                input.scan = Some(scan);
            }
            return Ok(());
        }
        records::append(&mut input.pending, block)
            .map_err(|_| StreamError::refusal(b"grep: memory exhausted", 2))?;
        if input.nul {
            for byte in &mut input.pending[start..] {
                if *byte == 0 {
                    *byte = b'\n';
                }
            }
        }
        let Some(last) = memrchr(term, &input.pending[start..]) else {
            let len = input.pending.len();
            if input.skipped + len > MAX_HELD {
                return Err(StreamError::refusal(b"grep: memory exhausted", 2));
            }
            // For a fixed-string summary keep one complete hit, or the suffix
            // that can still start one. Leave the line open for the next
            // block's binary probe, and keep -m's original byte position.
            if len >= PIECE
                && config.summary()
                && config.syntax == Syntax::Fixed
                && !config.ignore_case
                && !config.line
                && !config.word
                && let [needle] = config.patterns.as_slice()
                && !needle.is_empty()
                && needle.len() <= len / 2
                && needle.is_ascii()
            {
                let skipped = len - needle.len();
                let start = memmem::find(&input.pending, needle).unwrap_or(skipped);
                input.pending.copy_within(start..start + needle.len(), 0);
                input.pending.truncate(needle.len());
                input.skipped += skipped;
                input.offset += wide(skipped);
            }
            return Ok(());
        };
        input.skipped = 0;
        input.scan = Some(Scan::new(start + last));
        self.settle(out);
        Ok(())
    }

    fn finish(&mut self, out: &mut Vec<u8>) -> Result<(), StreamError> {
        if self.busy() {
            return Err(StreamError::new("grep stream finished while busy"));
        }
        self.input()?.1.finishing = true;
        self.budget = STEPS;
        self.end(out);
        Ok(())
    }

    fn busy(&self) -> bool {
        self.input
            .as_ref()
            .is_some_and(|input| input.scan.is_some() || input.finishing && input.trailing > 0)
    }

    fn drain(&mut self, out: &mut Vec<u8>) -> Result<(), StreamError> {
        if self.busy() {
            self.settle(out);
        }
        Ok(())
    }

    fn done(&self) -> bool {
        self.input
            .as_ref()
            .is_some_and(|input| input.stop != Stop::Reading)
    }

    fn status(&self) -> i32 {
        match &self.input {
            Some(input) if input.failed => 2,
            input => i32::from(input.as_ref().is_none_or(|input| input.count == 0)),
        }
    }

    fn take_stderr(&mut self, err: &mut Vec<u8>) {
        err.append(&mut self.stderr);
    }

    /// Before the first input, the compiled hints. During a search,
    /// `positioned` is the byte past -m's last selected line if reached,
    /// `selected` whether any input so far had a line selected, and `opened`
    /// whether a separator goes before the first group of lines, if one does
    /// before any.
    fn metadata(&self, out: &mut Vec<u8>) {
        if self.config.lookup != Lookup::None && self.input.is_none() {
            serde_json::to_writer(out, &self.search).expect("grep hints serialize");
            return;
        }
        out.extend_from_slice(br#"{"positioned":"#);
        if let Some(offset) = self.input.as_ref().and_then(|input| input.positioned) {
            pad(out, offset, 0);
        } else {
            out.extend_from_slice(b"null");
        }
        let (selected, opened) = (self.grouped, self.opened);
        out.extend_from_slice(format!(r#","selected":{selected},"opened":{opened}}}"#).as_bytes());
    }
}

#[cfg(test)]
mod tests {
    use std::fmt::Write;

    use serde_json::{Value, json};

    use super::FIRST_READ;
    use crate::{Stream, open};

    fn metadata(config: Value) -> Value {
        let stream = open("grep", &serde_json::to_vec(&config).unwrap()).unwrap();
        let mut out = Vec::new();
        stream.metadata(&mut out);
        serde_json::from_slice(&out).unwrap()
    }

    #[test]
    fn caseless_grouped_hints_follow_greps_dialect_and_folds() {
        for (syntax, terms) in [
            ("extended", json!(["signed", "kit"])),
            ("basic", json!(["signed|kit"])),
            ("fixed", json!(["signed|kit"])),
        ] {
            let config = json!({
                "patterns": ["SIGNED|KIT", "signed|kit"],
                "syntax": syntax,
                "utf8": true,
                "ignore_case": true,
                "lookup": "grouped",
            });
            let hints = metadata(config);
            assert_eq!(hints["containing"], Value::Null);
            assert_eq!(
                hints["grouped"],
                json!({"texts": terms, "whole_word": false, "ignore_case": true}),
                "{syntax}"
            );
        }
        let (out, err, status) = grep(
            r#"{"patterns":["signed|kit"],"syntax":"extended","utf8":true,"ignore_case":true}"#,
            &["ſigned\nKit\nkıt\n".as_bytes()],
        );
        assert_eq!(
            (out.as_str(), err.as_str(), status),
            ("ſigned\nKit\n", "", 0)
        );
    }

    #[test]
    fn caseless_alternatives_share_one_lookup_term() {
        let mut config = json!({
            "patterns": ["ALPHA|alpha"], "syntax": "extended",
            "utf8": true, "ignore_case": true, "lookup": "grouped",
        });
        let substring = json!({"texts": ["alpha"], "whole_word": false, "ignore_case": true});
        let word = json!({"texts": ["alpha"], "whole_word": true, "ignore_case": true});
        assert_eq!(
            metadata(config.clone()),
            json!({"grouped":null, "containing":substring})
        );
        config["word"] = json!(true);
        assert_eq!(
            metadata(config.clone()),
            json!({"grouped":word, "containing":substring})
        );
        config["patterns"] = json!(["ALPHA", "alpha"]);
        config["syntax"] = json!("fixed");
        assert_eq!(metadata(config), json!({"grouped":null, "containing":word}));
    }

    #[test]
    fn grep_word_hints_respect_the_index_contract() {
        for (lookup, text, utf8, whole) in [
            ("containing", "NEEDLE", false, true),
            ("grouped", "NEEDLE", false, false),
            ("containing", "foo!", false, false),
            ("grouped", "foo!", true, false),
            ("grouped", "alpha", true, true),
        ] {
            let hints = metadata(json!({
                "patterns":[text], "syntax":"fixed", "word":true,
                "ignore_case":true, "utf8":utf8, "lookup":lookup,
            }));
            assert_eq!(hints["containing"]["whole_word"], whole, "{lookup} {text}");
            assert_eq!(hints["grouped"], Value::Null);
        }
    }

    #[test]
    fn grep_hints_keep_containing_substrings_conservative() {
        let mut config = json!({
            "patterns": ["alpha[0-9]"],
            "syntax": "extended",
            "utf8": true,
            "ignore_case": true,
            "word": true,
        });
        assert_eq!(
            metadata(config.clone()),
            json!({"positioned": null, "selected": false, "opened": false})
        );
        config["lookup"] = json!("grouped");
        assert_eq!(
            metadata(config.clone()),
            json!({
                "grouped": null,
                "containing": {"texts": ["alpha"], "whole_word": false, "ignore_case": true}
            })
        );
        for pattern in ["alpha|", "alpha|a.", "ÿÿ|alpha", "alpha|a*"] {
            config["patterns"] = json!([pattern]);
            assert_eq!(
                metadata(config.clone())["grouped"],
                Value::Null,
                "{pattern}"
            );
        }
        config["patterns"] = json!(["Go", "Go"]);
        assert_eq!(
            metadata(config.clone()),
            json!({
                "grouped": null,
                "containing": {"texts": ["go"], "whole_word": true, "ignore_case": true}
            })
        );
        config["syntax"] = json!("perl");
        config["patterns"] = json!(["alpha(?=!)"]);
        assert_eq!(
            metadata(config)["containing"],
            json!({"texts": ["alpha"], "whole_word": false, "ignore_case": true})
        );
    }

    /// What `stream` prints for one more input, fed as `chunks`.
    fn search<'a>(stream: &mut dyn Stream, chunks: impl Iterator<Item = &'a [u8]>) -> Vec<u8> {
        stream.begin(br#"{"label":"in"}"#).expect("begins");
        let mut out = Vec::new();
        for chunk in chunks {
            if stream.done() {
                break;
            }
            stream.feed(chunk, &mut out).expect("feeds");
            while stream.busy() {
                stream.drain(&mut out).expect("drains");
            }
        }
        stream.finish(&mut out).expect("finishes");
        while stream.busy() {
            stream.drain(&mut out).expect("drains");
        }
        out
    }

    /// Run `chunks` as one input; stdout, stderr and the status.
    fn grep(config: &str, chunks: &[&[u8]]) -> (String, String, i32) {
        let mut stream = open("grep", config.as_bytes()).expect("opens");
        let mut err = Vec::new();
        stream.take_stderr(&mut err);
        let out = search(stream.as_mut(), chunks.iter().copied());
        stream.take_stderr(&mut err);
        let text = |bytes: Vec<u8>| String::from_utf8_lossy(&bytes).into_owned();
        (text(out), text(err), stream.status())
    }

    #[test]
    fn perl_patterns_print_their_keep_trimmed_matches() {
        let config = r#"{"patterns":["id=\\K\\d+"],"syntax":"perl","only_matching":true}"#;
        let (out, _, status) = grep(config, &[b"id=42 id=7\nnone\n"]);
        assert_eq!(out, "42\n7\n");
        assert_eq!(status, 0);
    }

    /// A -P pattern that needs no backtracker is searched for in many lines
    /// at once, and prints what the same extended pattern does.
    #[test]
    fn a_regular_perl_pattern_prints_what_an_extended_one_does() {
        let text = b"foo bar\n\n bar foo\nfoobar\nfoo\n1 a\nlast foo";
        for pattern in [
            "foo$", "^foo", "[^a]*o", "o|r", r"\\bbar", r"\\w+", r"\\s", "^$", "x*", "zz",
        ] {
            for options in [
                "",
                r#","count":true"#,
                r#","count":true,"invert":true"#,
                r#","invert":true,"line_numbers":true"#,
                r#","only_matching":true,"byte_offsets":true"#,
                r#","only_matching":true,"word":true"#,
                r#","line":true,"line_numbers":true"#,
                r#","max_count":2,"after":1"#,
                r#","ignore_case":true,"files_with_matches":true"#,
            ] {
                let run = |syntax: &str, size: usize| {
                    let config = format!(
                        r#"{{"patterns":["{pattern}"],"syntax":"{syntax}","utf8":true{options}}}"#
                    );
                    grep(&config, &text.chunks(size).collect::<Vec<_>>())
                };
                for size in [3, text.len()] {
                    assert_eq!(
                        run("perl", size),
                        run("extended", size),
                        "{pattern}{options}"
                    );
                }
            }
        }
    }

    #[test]
    fn perl_word_and_line_wrap_the_pattern_as_gnu_does() {
        let word = r#"{"patterns":["ab"],"syntax":"perl","word":true}"#;
        assert_eq!(grep(word, &[b"ab\nabc\nx ab y\n"]).0, "ab\nx ab y\n");
        let line = r#"{"patterns":["a|ab"],"syntax":"perl","line":true}"#;
        assert_eq!(grep(line, &[b"ab\nabc\n"]).0, "ab\n");
    }

    #[test]
    fn perl_takes_one_pattern_and_refuses_in_pcre2s_words() {
        let two = r#"{"patterns":["a","b"],"syntax":"perl"}"#;
        assert_eq!(
            open("grep", two.as_bytes())
                .err()
                .map(|err| err.to_string()),
            Some("the -P option only supports a single pattern".to_string())
        );
        let same = r#"{"patterns":["a","a"],"syntax":"perl"}"#;
        assert_eq!(grep(same, &[b"a\nb\n"]).0, "a\n");
        let bad = r#"{"patterns":["a("],"syntax":"perl"}"#;
        assert_eq!(
            open("grep", bad.as_bytes())
                .err()
                .map(|err| err.to_string()),
            Some("missing closing parenthesis".to_string())
        );
    }

    /// Each pattern is refused once, in order, and one from a file goes by
    /// its place there. The bracket complaint waits for a list with nothing
    /// else wrong, and names no place.
    #[test]
    fn a_list_is_refused_a_line_for_each_bad_pattern() {
        let refused = |patterns: &str, origins: &str| {
            let config =
                format!(r#"{{"patterns":{patterns},"origins":{origins},"syntax":"extended"}}"#);
            open("grep", config.as_bytes())
                .err()
                .map(|err| err.to_string())
        };
        assert_eq!(
            refused(
                r#"["(","a","(","[a","[:space:]","("]"#,
                r#"["","p:1","p:2","p:3","p:4",""]"#
            ),
            Some("Unmatched ( or \\(\ngrep: p:3: Unmatched [, [^, [:, [., or [=".to_string())
        );
        assert_eq!(
            refused(r#"["a","("]"#, r#"["p:1","p:2"]"#),
            Some("p:2: Unmatched ( or \\(".to_string())
        );
        assert_eq!(
            refused(r#"["[:space:]","[:digit:]"]"#, r#"["p:1","p:2"]"#),
            Some("character class syntax is [[:space:]], not [:space:]".to_string())
        );
    }

    #[test]
    fn perl_ends_the_input_where_a_search_gives_up() {
        let config = r#"{"patterns":["^(a|a)+\\1c|^ok"],"syntax":"perl"}"#;
        let mut hay = vec![b'a'; 40];
        hay.extend_from_slice(b"xc\nok\n");
        let (out, err, status) = grep(config, &[&hay]);
        assert_eq!(out, "");
        assert_eq!(err, "grep: in: exceeded PCRE's backtracking limit\n");
        assert_eq!(status, 2);
    }

    #[test]
    fn perl_searches_charge_their_backtracking_between_steps() {
        let config = r#"{"patterns":["^(a|a)+\\1c|x$"],"syntax":"perl","count":true}"#;
        let mut stream = open("grep", config.as_bytes()).expect("opens");
        stream.begin(br#"{"label":"in"}"#).expect("begins");
        let mut out = Vec::new();
        let data = format!("{}x\n", "a".repeat(16)).repeat(64);
        stream.feed(data.as_bytes(), &mut out).expect("feeds");
        let mut calls = 1;
        while stream.busy() {
            stream.drain(&mut out).expect("drains");
            calls += 1;
        }
        stream.finish(&mut out).expect("finishes");
        while stream.busy() {
            stream.drain(&mut out).expect("drains");
        }
        assert!(calls > 8, "64 costly lines took {calls} calls");
        assert_eq!(out, b"64\n");
    }

    #[test]
    fn context_groups_are_separated() {
        let config = r#"{"patterns":["a"],"syntax":"basic","line_numbers":true,"after":1,"separator":"--\n"}"#;
        let (out, _, status) = grep(config, &[b"a\nb\nc\nd\na\n"]);
        assert_eq!(out, "1:a\n2-b\n--\n5:a\n");
        assert_eq!(status, 0);
    }

    /// What an input prints by the rules real grep's output follows, written
    /// for an input held whole. A letter stands for a line: `a` and `b` hold
    /// a match, `c` and `d` none, and `b` and `d` are left out. The last line
    /// of an `open` input has no newline.
    #[derive(Default)]
    struct Page {
        out: String,
        /// The line after the last one printed.
        reached: Option<usize>,
    }

    impl Page {
        fn line(&mut self, kinds: &[u8], at: usize, mark: char) -> bool {
            let whole = matches!(kinds[at], b'a' | b'c');
            if whole {
                writeln!(self.out, "{}{mark}{}", at + 1, char::from(kinds[at])).unwrap();
                self.reached = Some(at + 1);
            }
            whole
        }

        /// A group's trailing context goes on from where the output got to,
        /// and ends at a line that is left out.
        fn trail(&mut self, kinds: &[u8], until: usize, after: usize) {
            let from = self.reached.unwrap_or(0);
            self.reached = Some(from);
            for at in (from..until).take(after) {
                if !self.line(kinds, at, '-') {
                    break;
                }
            }
        }

        fn print(
            kinds: &str,
            open: bool,
            [after, before, max]: [usize; 3],
            invert: bool,
            grouped: &mut bool,
        ) -> String {
            let kinds = kinds.as_bytes();
            let hit = |at: usize| at < kinds.len() && matches!(kinds[at], b'a' | b'b') != invert;
            let apart = |at: usize| open && at + 1 == kinds.len();
            let mut page = Page::default();
            let (mut at, mut left, mut trails) = (0, max, false);
            while at < kinds.len() && left > 0 {
                if !hit(at) {
                    at += 1;
                    continue;
                }
                if trails {
                    page.trail(kinds, at, after);
                }
                let first = at.saturating_sub(before).max(page.reached.unwrap_or(0));
                if *grouped && page.reached != Some(first) {
                    page.out.push_str("--\n");
                }
                for at in first..at {
                    page.line(kinds, at, '-');
                }
                loop {
                    page.line(kinds, at, ':');
                    at += 1;
                    left -= 1;
                    if !invert || left == 0 || !hit(at) || apart(at) {
                        break;
                    }
                }
                *grouped = true;
                trails = after > 0 && !apart(at - 1);
            }
            if trails {
                page.trail(kinds, kinds.len(), after);
            }
            page.out
        }
    }

    /// Every input of up to five lines, one after another as the files of one
    /// command line, in pieces of any size.
    #[test]
    fn context_around_lines_that_are_left_out_follows_the_rules() {
        let mut inputs = vec![String::new()];
        let mut from = 0;
        for _ in 0..5 {
            let longer: Vec<String> = inputs[from..]
                .iter()
                .flat_map(|input| "abcd".chars().map(move |kind| format!("{input}{kind}")))
                .collect();
            from = inputs.len();
            inputs.extend(longer);
        }
        for (after, before) in [
            (0, 0),
            (1, 0),
            (0, 1),
            (1, 1),
            (2, 0),
            (2, 1),
            (1, 2),
            (3, 3),
        ] {
            for (invert, max, size) in [
                (false, 9, 1),
                (false, 9, 3),
                (false, 9, 99),
                (true, 9, 1),
                (true, 9, 99),
                (false, 1, 99),
                (false, 2, 3),
                (true, 1, 3),
                (true, 2, 99),
            ] {
                let config = json!({
                    "patterns": ["a"], "syntax": "basic", "utf8": true, "line_numbers": true,
                    "separator": "--\n", "invert": invert, "max_count": max,
                    "after": after, "before": before,
                });
                let mut stream = open("grep", &serde_json::to_vec(&config).unwrap()).unwrap();
                let mut grouped = false;
                for (input, open) in inputs
                    .iter()
                    .flat_map(|input| [(input, false), (input, true)])
                {
                    let text: Vec<u8> = input
                        .bytes()
                        .flat_map(|kind| match kind {
                            b'b' => &b"a\xff\n"[..],
                            b'd' => b"c\xff\n",
                            b'a' => b"a\n",
                            _ => b"c\n",
                        })
                        .copied()
                        .collect();
                    let text = &text[..text.len() - usize::from(open && !input.is_empty())];
                    assert_eq!(
                        String::from_utf8(search(stream.as_mut(), text.chunks(size))).unwrap(),
                        Page::print(input, open, [after, before, max], invert, &mut grouped),
                        "{input} open {open} in pieces of {size}: {config}"
                    );
                }
            }
        }
    }

    /// Real grep's answer is fixed only while the input fits its first read.
    #[test]
    fn a_line_left_out_far_into_an_input_has_no_trailing_context() {
        let config = r#"{"patterns":["a"],"syntax":"basic","utf8":true,"after":2,"byte_offsets":true,"separator":"--\n"}"#;
        let left_out = b"a\xff\n";
        let fits = (usize::try_from(FIRST_READ).unwrap() - left_out.len()) / 2;
        for (before, printed) in [(fits, "0-c\n2-c\n"), (fits + 1, "")] {
            let mut input = b"c\n".repeat(before);
            input.extend_from_slice(left_out);
            for size in [1 << 14, 100_000] {
                let chunks: Vec<&[u8]> = input.chunks(size).collect();
                let (out, err, status) = grep(config, &chunks);
                assert_eq!((out.as_str(), status), (printed, 0), "{before} by {size}");
                assert_eq!(err, "grep: in: binary file matches\n");
            }
        }
    }

    /// An input that selected a line opens the next one's group with the
    /// separator, whether or not it printed the line, and the separator is
    /// printed whatever its bytes are.
    #[test]
    fn a_group_that_printed_nothing_is_still_a_group() {
        for first in [&b"a\0\n"[..], b"a\xff\n"] {
            let config =
                r#"{"patterns":["a"],"syntax":"basic","utf8":true,"separator":"\u00ff\n"}"#;
            let mut stream = open("grep", config.as_bytes()).unwrap();
            assert_eq!(
                search(stream.as_mut(), [&b"c\n"[..]].into_iter()),
                b"",
                "no line selected"
            );
            assert_eq!(search(stream.as_mut(), [first].into_iter()), b"");
            assert_eq!(
                search(stream.as_mut(), [&b"a\n"[..]].into_iter()),
                b"\xff\na\n"
            );
        }
    }

    #[test]
    fn large_context_resumes_at_the_hit_and_preserves_the_next_gap() {
        for (pattern, invert) in [("hit", false), ("^x", true)] {
            let config = format!(
                r#"{{"patterns":["{pattern}"],"syntax":"basic","before":4096,"separator":"--\n","invert":{invert}}}"#
            );
            let mut stream = open("grep", config.as_bytes()).unwrap();
            stream.begin(br#"{"label":"in"}"#).unwrap();
            let rows = b"xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx\n".repeat(4096);
            let mut out = Vec::new();
            let mut piece = Vec::new();
            for data in [&rows[..], b"hit\nx\nx\nhit\n"] {
                stream.feed(data, &mut piece).unwrap();
                loop {
                    assert!(piece.len() <= super::OUTPUT + 32);
                    out.append(&mut piece);
                    if !stream.busy() {
                        break;
                    }
                    stream.drain(&mut piece).unwrap();
                }
            }
            stream.finish(&mut out).unwrap();
            assert_eq!(out, [&rows[..], b"hit\nx\nx\nhit\n"].concat());
        }
    }

    /// The context printed for a match that was left out can be far longer
    /// than the input's head, which it is taken from.
    #[test]
    fn long_trailing_context_is_handed_back_in_parts() {
        let label = "n".repeat(100);
        let begin = format!(r#"{{"label":"{label}","show_filename":true}}"#);
        let expected: String = (1..=40_000).map(|n| format!("{label}-{n}-a\n")).collect();
        for rest in ["", "a\na\n", "a", "x"] {
            let text = [&b"a\n".repeat(40_000), &b"x\xff\n"[..], rest.as_bytes()].concat();
            let config = br#"{"patterns":["x"],"syntax":"basic","utf8":true,"after":100000,"line_numbers":true,"separator":"--\n"}"#;
            let mut stream = open("grep", config).unwrap();
            stream.begin(begin.as_bytes()).unwrap();
            let (mut out, mut piece) = (Vec::new(), Vec::new());
            for finishing in [false, true] {
                if finishing {
                    stream.finish(&mut piece).unwrap();
                } else {
                    stream.feed(&text, &mut piece).unwrap();
                }
                loop {
                    assert!(piece.len() <= super::OUTPUT + label.len() + 16);
                    out.append(&mut piece);
                    if !stream.busy() {
                        break;
                    }
                    stream.drain(&mut piece).unwrap();
                }
            }
            let last = format!("--\n{label}:40002:x\n");
            let last = if rest == "x" { &last } else { "" };
            assert!(out == [&expected, last].concat().as_bytes(), "{rest:?}");
        }
    }

    #[test]
    fn a_line_that_was_left_out_opens_a_group_and_a_binary_match_none() {
        for (texts, selected, opened) in [
            (&[&b"a\n"[..]][..], false, false),
            (&[b"x\n"], true, true),
            (&[b"x\xff\n"], true, true),
            (&[b"\0\nx\n"], true, false),
            (&[b"\0\nx\n", b"x\n"], true, false),
            (&[b"x\n", b"\0\nx\n"], true, true),
        ] {
            let config = r#"{"patterns":["x"],"syntax":"basic","utf8":true,"after":1}"#;
            let mut stream = open("grep", config.as_bytes()).unwrap();
            for text in texts {
                search(stream.as_mut(), [*text].into_iter());
            }
            let mut out = Vec::new();
            stream.metadata(&mut out);
            let said: Value = serde_json::from_slice(&out).unwrap();
            let want = json!({"positioned": null, "selected": selected, "opened": opened});
            assert_eq!(said, want, "{texts:?}");
        }
    }

    #[test]
    fn small_context_replaces_a_large_line_with_exact_positions() {
        let large = vec![b'x'; 512 * 1024];
        for before in [0, 1, 100] {
            let config = format!(
                r#"{{"patterns":["hit"],"syntax":"basic","before":{before},"line_numbers":true,"byte_offsets":true}}"#
            );
            let mut chunks = vec![large.as_slice(), b"\n"];
            chunks.extend(std::iter::repeat_n(b"small\n".as_slice(), 100));
            chunks.push(b"hit\n");
            let mut expected = String::new();
            for line in 102 - before..102 {
                let offset = large.len() + 1 + (line - 2) * 6;
                expected.push_str(&format!("{line}-{offset}-small\n"));
            }
            expected.push_str(&format!("102:{}:hit\n", large.len() + 601));
            assert_eq!(grep(&config, &chunks), (expected, String::new(), 0));
        }
    }

    #[test]
    fn alternating_context_sizes_survive_repeated_files() {
        let config = br#"{"patterns":["hit"],"syntax":"basic","before":1,"line_numbers":true}"#;
        let mut stream = open("grep", config).expect("opens");
        let mut large = vec![b'x'; 1024 * 1024];
        large.push(b'\n');
        for _ in 0..3 {
            stream.begin(br#"{"label":"in"}"#).expect("begins");
            let mut out = Vec::new();
            for chunk in [large.as_slice(), b"small\n", large.as_slice(), b"hit\n"] {
                stream.feed(chunk, &mut out).expect("feeds");
                crate::drain_all(stream.as_mut(), &mut out);
            }
            stream.finish(&mut out).expect("finishes");
            crate::drain_all(stream.as_mut(), &mut out);
            let expected = [b"3-".as_slice(), &large, b"4:hit\n"].concat();
            assert_eq!(out, expected);
            assert_eq!(stream.status(), 0);
        }
    }

    #[test]
    fn a_line_may_span_chunks_and_end_without_a_newline() {
        let config = r#"{"patterns":["bc"],"syntax":"basic","byte_offsets":true}"#;
        let (out, _, _) = grep(config, &[b"x\na", b"bc\nzz\nb", b"c"]);
        assert_eq!(out, "2:abc\n9:bc\n");
    }

    #[test]
    fn inverted_counts_skip_whole_gaps_across_input_and_budget_boundaries() {
        let mut data = b"\nmiss\nhit hit\n".repeat(6000);
        data.extend_from_slice(b"last");
        for width in [11, 65536, data.len()] {
            let chunks: Vec<_> = data.chunks(width).collect();
            let (out, err, status) = grep(
                r#"{"patterns":["hit"],"syntax":"basic","count":true,"invert":true}"#,
                &chunks,
            );
            assert_eq!(out, "12001\n");
            assert!(err.is_empty());
            assert_eq!(status, 0);
        }
        let (out, _, status) = grep(
            r#"{"patterns":["hit"],"syntax":"fixed","count":true,"invert":true,"null_data":true}"#,
            &[b"a\0hit\0b\0hit hit\0"],
        );
        assert_eq!(out, "2\n");
        assert_eq!(status, 0);
    }

    #[test]
    fn fixed_counts_keep_split_hits_binary_probes_and_original_positions() {
        let config = r#"{"patterns":["ERROR"],"syntax":"fixed","count":true}"#;
        let mut block = vec![b'x'; crate::PIECE];
        for split in 0..=5 {
            block.truncate(crate::PIECE);
            block.extend_from_slice(&b"ERROR"[..split]);
            let chunks: &[&[u8]] = &[&block, &b"ERROR"[split..], &block, b"\nmiss\nERROR"];
            assert_eq!(grep(config, chunks), ("2\n".into(), String::new(), 0));
        }
        let binary =
            r#"{"patterns":["ERROR"],"syntax":"fixed","count":true,"binary":"without-match"}"#;
        assert_eq!(
            grep(binary, &[&block, b"\0"]),
            ("0\n".into(), String::new(), 1)
        );

        let mut stream = open(
            "grep",
            br#"{"patterns":["ERROR"],"syntax":"fixed","count":true,"invert":true,"max_count":1}"#,
        )
        .unwrap();
        stream.begin(br#"{"label":"in"}"#).unwrap();
        let mut out = Vec::new();
        stream.feed(&block, &mut out).unwrap();
        stream.feed(b"\nmiss\nmore\n", &mut out).unwrap();
        stream.finish(&mut out).unwrap();
        assert_eq!(out, b"1\n");
        let mut metadata = Vec::new();
        stream.metadata(&mut metadata);
        assert_eq!(
            serde_json::from_slice::<serde_json::Value>(&metadata).unwrap()["positioned"],
            block.len() + 6
        );
    }

    #[test]
    fn max_count_stops_after_its_trailing_context() {
        let config =
            r#"{"patterns":["a"],"syntax":"basic","max_count":1,"after":1,"separator":"--\n"}"#;
        let (out, _, _) = grep(config, &[b"a\na\nb\n"]);
        assert_eq!(out, "a\na\n");
    }

    #[test]
    fn a_nul_makes_the_input_binary() {
        let config = r#"{"patterns":["a"],"syntax":"basic"}"#;
        let (out, err, status) = grep(config, &[b"a\0\na\n"]);
        assert_eq!((out.as_str(), status), ("", 0));
        assert_eq!(err, "grep: in: binary file matches\n");
        let config = r#"{"patterns":["a"],"syntax":"basic","count":true,"binary":"without-match"}"#;
        assert_eq!(
            grep(config, &[b"a\n", b"\0a\n"]),
            ("0\n".into(), String::new(), 1)
        );
    }

    #[test]
    fn a_stray_byte_under_utf8_is_left_out_with_the_notice() {
        let config = r#"{"patterns":["h"],"syntax":"basic","utf8":true,"line_numbers":true}"#;
        let (out, err, _) = grep(config, &[b"h\xff\nhello\n"]);
        assert_eq!(out, "2:hello\n");
        assert_eq!(err, "grep: in: binary file matches\n");
    }

    #[test]
    fn listing_and_counting() {
        let count = r#"{"patterns":["a"],"syntax":"basic","count":true,"invert":true}"#;
        assert_eq!(grep(count, &[b"a\nb\nc\n"]).0, "2\n");
        let listed = r#"{"patterns":["a"],"syntax":"basic","files_with_matches":true}"#;
        assert_eq!(grep(listed, &[b"b\na\n"]).0, "in\n");
        let unlisted =
            r#"{"patterns":["a"],"syntax":"basic","files_without_match":true,"max_count":0}"#;
        assert_eq!(grep(unlisted, &[b"a\n"]), ("in\n".into(), String::new(), 1));
    }

    #[test]
    fn only_matching_prints_each_longest_match() {
        let config =
            r#"{"patterns":["b","abc"],"syntax":"basic","only_matching":true,"byte_offsets":true}"#;
        let (out, _, _) = grep(config, &[b"xabc b\n"]);
        assert_eq!(out, "1:abc\n5:b\n");
    }

    #[test]
    fn null_data_records_end_at_nul() {
        let config = r#"{"patterns":["^b"],"syntax":"basic","null_data":true}"#;
        let (out, _, _) = grep(config, &[b"a\nb\0b\nc\0"]);
        assert_eq!(out, "b\nc\0");
    }

    #[test]
    fn quiet_wants_no_more_input_once_a_line_is_selected() {
        let mut stream = open(
            "grep",
            br#"{"patterns":["a"],"syntax":"basic","quiet":true}"#,
        )
        .expect("opens");
        stream.begin(br#"{"label":"in"}"#).expect("begins");
        let mut out = Vec::new();
        stream.feed(b"b\na\n", &mut out).expect("feeds");
        assert!(stream.done() && out.is_empty());
        assert_eq!(stream.status(), 0);
    }

    #[test]
    fn a_refused_pattern_and_a_warning() {
        let refused = open("grep", br#"{"patterns":["a\\{1"],"syntax":"basic"}"#).err();
        assert_eq!(refused.map(|err| err.message), Some("Unmatched \\{".into()));
        let (_, err, _) = grep(r#"{"patterns":["*a"],"syntax":"extended"}"#, &[b"a\n"]);
        assert_eq!(err, "grep: warning: * at start of expression\n");
    }

    #[test]
    fn a_slow_search_hands_back_control_between_steps() {
        // `ac` passes the gate, which reads `\1` as `(a|a)`; the run of
        // `a`s after it is backtracked through.
        let config = r#"{"patterns":["(a|a)*\\1c"],"syntax":"extended"}"#;
        let mut stream = open("grep", config.as_bytes()).expect("opens");
        stream.begin(br#"{"label":"in"}"#).expect("begins");
        let mut out = Vec::new();
        let line = format!("ac{}d\n", "a".repeat(60));
        stream.feed(line.as_bytes(), &mut out).expect("feeds");
        for _ in 0..3 {
            assert!(stream.busy());
            stream.drain(&mut out).expect("drains");
        }
        assert!(out.is_empty());
        assert!(stream.feed(b"b\n", &mut out).is_err());
    }

    #[test]
    fn beginning_another_input_discards_a_paused_search() {
        for (pattern, terminated) in [("hit", true), ("^x+hit", false)] {
            let config = json!({"patterns": [pattern], "syntax": "extended"});
            let mut stream = open("grep", &serde_json::to_vec(&config).unwrap()).unwrap();
            stream.begin(br#"{"label":"skipped"}"#).unwrap();
            let mut line = vec![b'x'; 90_000];
            if terminated {
                line.push(b'\n');
            }
            let mut out = Vec::new();
            stream.feed(&line, &mut out).unwrap();
            if !terminated {
                stream.finish(&mut out).unwrap();
            }
            assert!(stream.busy(), "{pattern}");
            stream.begin(br#"{"label":"next"}"#).unwrap();
            stream.feed(b"xhit\n", &mut out).unwrap();
            stream.finish(&mut out).unwrap();
            assert_eq!(out, b"xhit\n", "{pattern}");
            assert_eq!(stream.status(), 0);
        }
    }

    #[test]
    fn a_paused_search_resumes_where_it_stopped() {
        let config = r#"{"patterns":["(a|a)*\\1c"],"syntax":"extended","count":true}"#;
        let slow = format!("ac{}d\n", "a".repeat(17));
        let (out, _, status) = grep(config, &[slow.as_bytes(), b"aac\nxaacx\nc\n"]);
        assert_eq!((out.as_str(), status), ("2\n", 0));
    }

    #[test]
    fn a_paused_line_resumes_at_its_gate_match() {
        let config = r#"{"patterns":["(a|a)*\\1c"],"syntax":"extended","count":true}"#;
        let slow = format!("{}ac{}d\n", "x".repeat(1000), "a".repeat(17));
        let (out, _, status) = grep(config, &[slow.as_bytes(), b"aac\nxaacx\nc\n"]);
        assert_eq!((out.as_str(), status), ("2\n", 0));
    }

    #[test]
    fn a_long_run_of_lines_the_gate_passes_over_hands_back_control() {
        let config = r#"{"patterns":["(a)\\1"],"syntax":"extended","count":true}"#;
        let mut stream = open("grep", config.as_bytes()).expect("opens");
        stream.begin(br#"{"label":"in"}"#).expect("begins");
        let mut out = Vec::new();
        stream
            .feed("x\n".repeat(100_000).as_bytes(), &mut out)
            .expect("feeds");
        let mut calls = 1;
        while stream.busy() {
            stream.drain(&mut out).expect("drains");
            calls += 1;
        }
        stream.finish(&mut out).expect("finishes");
        while stream.busy() {
            stream.drain(&mut out).expect("drains");
        }
        assert!(calls > 2, "200,000 bytes took {calls} calls");
        assert_eq!(out, b"0\n");
    }

    #[test]
    fn lines_that_match_late_hand_back_control() {
        let config = r#"{"patterns":["(a)\\1"],"syntax":"extended","count":true}"#;
        let mut stream = open("grep", config.as_bytes()).expect("opens");
        stream.begin(br#"{"label":"in"}"#).expect("begins");
        let mut out = Vec::new();
        let line = format!("{}aa\n", "x".repeat(1000));
        stream
            .feed(line.repeat(200).as_bytes(), &mut out)
            .expect("feeds");
        let mut calls = 1;
        while stream.busy() {
            stream.drain(&mut out).expect("drains");
            calls += 1;
        }
        stream.finish(&mut out).expect("finishes");
        while stream.busy() {
            stream.drain(&mut out).expect("drains");
        }
        assert!(calls > 2, "200 lines of 1,003 bytes took {calls} calls");
        assert_eq!(out, b"200\n");
    }

    #[test]
    fn a_back_reference_tests_only_the_lines_its_gate_passes() {
        let config = r#"{"patterns":["\\b([a-z]+) \\1\\b"],"syntax":"extended","line_numbers":true,"before":1,"separator":"--\n"}"#;
        let (out, _, status) = grep(config, &[b"ab\nxy z\nthe the\nfoo bar\nis is\n"]);
        assert_eq!(out, "2-xy z\n3:the the\n4-foo bar\n5:is is\n");
        assert_eq!(status, 0);
        let invert = r#"{"patterns":["(a)\\1"],"syntax":"extended","invert":true,"count":true}"#;
        assert_eq!(grep(invert, &[b"aa\nb\nxaax\nc\n"]).0, "2\n");
    }

    #[test]
    fn a_huge_after_context_saturates() {
        let config = r#"{"patterns":["x"],"syntax":"basic","after":18446744073709551615,"separator":"--\n"}"#;
        assert_eq!(grep(config, &[b"x\nnext\n"]).0, "x\nnext\n");
    }

    #[test]
    fn only_matching_on_a_long_line_prints_between_steps() {
        let config = r#"{"patterns":["a"],"syntax":"basic","only_matching":true}"#;
        let mut stream = open("grep", config.as_bytes()).expect("opens");
        stream.begin(br#"{"label":"in"}"#).expect("begins");
        let mut out = Vec::new();
        let line = format!("{}a{}a\n", "x".repeat(1 << 21), "x".repeat(8));
        stream.feed(line.as_bytes(), &mut out).expect("feeds");
        let mut calls = 1;
        while stream.busy() {
            stream.drain(&mut out).expect("drains");
            calls += 1;
        }
        assert!(calls > 2, "the long line took {calls} calls");
        assert_eq!(out, b"a\na\n");
    }

    #[test]
    fn a_line_matched_by_one_pattern_skips_the_slow_ones() {
        let config = r#"{"patterns":[".","^(a*)*\\1b$"],"syntax":"extended","quiet":true}"#;
        let mut stream = open("grep", config.as_bytes()).expect("opens");
        stream.begin(br#"{"label":"in"}"#).expect("begins");
        let mut out = Vec::new();
        let line = format!("{}!\n", "a".repeat(60));
        stream.feed(line.as_bytes(), &mut out).expect("feeds");
        assert!(!stream.busy() && stream.done());
        assert_eq!(stream.status(), 0);
    }

    #[test]
    fn fields_size_to_inputs_past_four_gibibytes() {
        let config =
            r#"{"patterns":["x"],"syntax":"basic","line_numbers":true,"initial_tab":true}"#;
        let mut stream = open("grep", config.as_bytes()).expect("opens");
        stream
            .begin(br#"{"label":"in","size":5000000000}"#)
            .expect("begins");
        let mut out = Vec::new();
        stream.feed(b"x\n", &mut out).expect("feeds");
        assert_eq!(out, b"         1:\tx\n");
    }
}
