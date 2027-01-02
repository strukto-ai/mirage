// Adapted from grep-searcher 0.1.14, grep-printer 0.2.2, and grep-matcher 0.1.7.
// https://github.com/BurntSushi/ripgrep/tree/14.1.1/crates
// Licensed under MIT. See licenses/third_party/ripgrep.txt.
use std::borrow::{Borrow, Cow};
use std::collections::VecDeque;
use std::ops::{Deref, Range};
use std::sync::Arc;

use serde::{Deserialize, Serialize};

use crate::commands::builtin::rg_input::{BLOCK, Binary, Haystack, Origin};
use crate::commands::builtin::rg_matcher::{
    CaptureRequirement, LineFinder, Matches, NextLine, Options, Program, Search, line_start,
};
use crate::commands::builtin::utils::integer::decimal;
use crate::utils::regex::hints::{SearchHints, SearchMetadata, verbatim_regex};
use crate::utils::utf8::Validator as Utf8;
use crate::{Stream, StreamError, constants::WORK, parse_config};

const INPUT_LIMIT: usize = 96 * 1024;

/// Which regex engine runs the patterns: Rust's, PCRE2's (-P), or Rust's
/// with PCRE2 taking any pattern it refuses (--engine auto).
#[derive(Deserialize, Clone, Copy, PartialEq, Eq, Default)]
#[serde(rename_all = "lowercase")]
enum Engine {
    #[default]
    Default,
    Pcre2,
    Auto,
}

#[derive(Deserialize)]
#[serde(default, deny_unknown_fields)]
struct Config {
    /// Each entry is one whole pattern, its newlines included. An empty list
    /// matches nothing.
    patterns: Vec<String>,
    engine: Engine,
    ignore_case: bool,
    smart_case: bool,
    whole_word: bool,
    line_regexp: bool,
    fixed_string: bool,
    unicode: bool,
    ban_nul: bool,
    multiline: bool,
    multiline_dotall: bool,
    crlf: bool,
    null_data: bool,
    invert: bool,
    line_numbers: bool,
    column: bool,
    vimgrep: bool,
    byte_offsets: bool,
    only_matching: bool,
    #[serde(deserialize_with = "template_bytes")]
    replace: Option<Arc<Vec<u8>>>,
    trim: bool,
    #[serde(deserialize_with = "crate::saturating_u64_opt")]
    max_columns: Option<u64>,
    max_columns_preview: bool,
    null: bool,
    quiet: bool,
    count_only: bool,
    count_matches: bool,
    include_zero: bool,
    files_only: bool,
    files_without_match: bool,
    heading: bool,
    passthru: bool,
    #[serde(deserialize_with = "crate::saturating_u64_opt")]
    max_count: Option<u64>,
    stop_on_nonmatch: bool,
    stats: bool,
    json: bool,
    #[serde(deserialize_with = "crate::saturating_u64")]
    context_after: u64,
    #[serde(deserialize_with = "crate::saturating_usize")]
    context_before: usize,
    #[serde(deserialize_with = "crate::latin1_opt")]
    context_separator: Option<Vec<u8>>,
    #[serde(deserialize_with = "crate::latin1")]
    field_match_separator: Vec<u8>,
    #[serde(deserialize_with = "crate::latin1")]
    field_context_separator: Vec<u8>,
    #[serde(deserialize_with = "crate::saturating_usize_opt")]
    regex_size_limit: Option<usize>,
    #[serde(deserialize_with = "crate::saturating_usize_opt")]
    dfa_size_limit: Option<usize>,
    #[serde(skip)]
    max_capture_name: usize,
    /// `replace` read once, for a replaced line written whole.
    #[serde(skip)]
    template: Option<Template>,
    #[serde(skip)]
    record_context: bool,
    /// PCRE2 searches: -P, or --engine auto past a refusal.
    #[serde(skip)]
    pcre: bool,
}

impl Default for Config {
    fn default() -> Self {
        Self {
            patterns: Vec::new(),
            engine: Engine::Default,
            ignore_case: false,
            smart_case: false,
            whole_word: false,
            line_regexp: false,
            fixed_string: false,
            unicode: true,
            ban_nul: true,
            multiline: false,
            multiline_dotall: false,
            crlf: false,
            null_data: false,
            invert: false,
            line_numbers: false,
            column: false,
            vimgrep: false,
            byte_offsets: false,
            only_matching: false,
            replace: None,
            trim: false,
            max_columns: None,
            max_columns_preview: false,
            null: false,
            quiet: false,
            count_only: false,
            count_matches: false,
            include_zero: false,
            files_only: false,
            files_without_match: false,
            heading: false,
            passthru: false,
            max_count: None,
            stop_on_nonmatch: false,
            stats: false,
            json: false,
            context_after: 0,
            context_before: 0,
            context_separator: Some(b"--".to_vec()),
            field_match_separator: b":".to_vec(),
            field_context_separator: b"-".to_vec(),
            regex_size_limit: None,
            dfa_size_limit: None,
            max_capture_name: 0,
            template: None,
            record_context: false,
            pcre: false,
        }
    }
}

impl Config {
    fn terminator(&self) -> u8 {
        if self.null_data { 0 } else { b'\n' }
    }
    fn end(&self) -> &'static [u8] {
        if self.null_data {
            b"\0"
        } else if self.crlf {
            b"\r\n"
        } else {
            b"\n"
        }
    }
    /// The same prefix for a line, a replacement or an individual match.
    #[inline(never)]
    fn head(
        &self,
        label: &Option<Vec<u8>>,
        selected: bool,
        number: u64,
        column: Option<u64>,
        offset: u64,
        out: &mut Vec<u8>,
    ) {
        let sep = if selected {
            &self.field_match_separator
        } else {
            &self.field_context_separator
        };
        if let Some(label) = label {
            out.extend_from_slice(label);
            out.extend_from_slice(if self.null { b"\0" } else { sep });
        }
        if self.line_numbers {
            decimal(number, false, 0, out);
            out.extend_from_slice(sep);
        }
        if let Some(column) = column.filter(|_| self.column) {
            decimal(column, false, 0, out);
            out.extend_from_slice(sep);
        }
        if self.byte_offsets {
            decimal(offset, false, 0, out);
            out.extend_from_slice(sep);
        }
    }
    fn context(&self) -> bool {
        !self.summary() && !self.passthru && (self.context_before > 0 || self.context_after > 0)
    }
    /// The wider of the two contexts, none where none is printed.
    fn widest_context(&self) -> usize {
        let after = usize::try_from(self.context_after).unwrap_or(usize::MAX);
        if self.context() {
            self.context_before.max(after)
        } else {
            0
        }
    }
    fn summary(&self) -> bool {
        self.quiet
            || self.count_only
            || self.count_matches
            || self.files_only
            || self.files_without_match
    }
    /// Whether every match is counted: for --stats, and for --json, which a
    /// count or a listing takes the place of.
    fn counts(&self) -> bool {
        self.stats
            || self.json
                && !(self.count_only
                    || self.count_matches
                    || self.files_only
                    || self.files_without_match)
    }
    fn granular(&self) -> bool {
        self.column || self.vimgrep || self.replace.is_some() || self.only_matching
    }
    /// Whether a printed line goes with the matches on it: for what is
    /// printed of each, and under --stats, which finds them all, for the
    /// count that stands in for a line past --max-columns.
    fn marks(&self) -> bool {
        self.granular() || self.stats && self.max_columns.is_some()
    }
    /// Whether the output reads every match of a selected line rather than
    /// whether it has one, which decides how far a -P search goes on it:
    /// -q and the file listings stop at a match unless a count needs more.
    fn needs_every_match(&self) -> bool {
        if self.quiet {
            self.counts()
        } else if self.files_only || self.files_without_match {
            self.counts() || self.count_matches
        } else {
            self.granular() || self.counts() || self.count_matches
        }
    }

    /// Whether ripgrep searches each line alone, and not for the next match
    /// across lines.
    fn looks_at_each_line(&self) -> bool {
        self.passthru || self.null_data || self.pcre
    }

    /// Whether the first line not selected after one that is ends the
    /// search. Where the lines up to the next match are selected together,
    /// it is the second.
    fn stops_at_once(&self) -> bool {
        self.stop_on_nonmatch && (!self.invert || self.looks_at_each_line())
    }

    /// Only a line count can consume a whole run of confirmed lines
    /// without collecting match positions or stopping within the run.
    fn counts_lines(&self) -> bool {
        self.count_only
            && self.max_count.is_none()
            && !self.quiet
            && !self.files_only
            && !self.files_without_match
            && !self.needs_every_match()
    }

    /// A selected line prints as the input holds it, behind no more than
    /// its head: nothing reshapes it, and no line around it waits on it.
    fn prints_whole_lines(&self) -> bool {
        !self.summary()
            && !self.context()
            && !self.granular()
            && !self.json
            && !self.trim
            && self.max_columns.is_none()
            && !self.crlf
    }

    /// A run of confirmed lines can be printed without a record for each:
    /// they print whole, and neither a tally of matches nor a limit has to
    /// look at them one by one.
    fn prints_confirmed_lines(&self) -> bool {
        self.prints_whole_lines()
            && !self.invert
            && self.max_count.is_none()
            && !self.needs_every_match()
    }

    /// Whether a line of `len` bytes that prints whole fits in `budget`
    /// with the most its head and ending can take.
    fn whole_line_fits(&self, label: &Option<Vec<u8>>, len: usize, budget: usize) -> bool {
        len.saturating_add(label.as_ref().map_or(0, Vec::len))
            .saturating_add(self.field_match_separator.len().saturating_mul(3))
            .saturating_add(64)
            <= budget
    }

    /// Print a selected line whole, for a line `whole_line_fits` found fit.
    /// `line` holds its terminator when the input does.
    #[inline(always)]
    fn write_whole_line(
        &self,
        label: &Option<Vec<u8>>,
        line: &[u8],
        number: u64,
        offset: u64,
        out: &mut Vec<u8>,
        budget: &mut usize,
    ) {
        let before = out.len();
        if label.is_some() || self.line_numbers || self.byte_offsets {
            self.head(label, true, number, None, offset, out);
        }
        out.extend_from_slice(line);
        if line.last() != Some(&self.terminator()) {
            out.extend_from_slice(self.end());
        }
        *budget -= out.len() - before;
    }
}

#[derive(Default, Deserialize)]
#[serde(default, deny_unknown_fields)]
struct Begin {
    #[serde(deserialize_with = "crate::latin1")]
    name: Vec<u8>,
    #[serde(deserialize_with = "crate::latin1_opt")]
    label: Option<Vec<u8>>,
    binary_mode: Binary,
    #[serde(default = "auto_encoding")]
    encoding: String,
    origin: Origin,
    /// The input's size where the host knows it: a multiline search makes
    /// its haystack that big at the first read.
    size: Option<u64>,
}

fn auto_encoding() -> String {
    "auto".to_owned()
}

#[derive(Default, Serialize)]
struct Tally {
    selected: bool,
    binary: bool,
    skipped: bool,
    matches: u64,
    matched_lines: u64,
    searched: u64,
    nul: Option<u64>,
    /// What ended the search early, in ripgrep's words: a -P search that
    /// gave up at the backtracking limit.
    error: Option<&'static str>,
}

#[derive(Clone)]
struct Record<D = Arc<Vec<u8>>, M = Arc<Matches>> {
    data: D,
    content: Range<usize>,
    full_end: usize,
    number: u64,
    offset: u64,
    cr: bool,
    terminated: bool,
    matches: M,
    found: Range<usize>,
    matched: bool,
}

type OwnedRecord = Record<Vec<u8>, Matches>;

impl<D, M> Record<D, M> {
    fn hit(&self, invert: bool) -> bool {
        self.matched != invert
    }
}

impl<D: Borrow<Vec<u8>>, M> Record<D, M> {
    /// The line's own bytes, its ending among them.
    fn line(&self) -> &[u8] {
        &self.data.borrow()[self.content.start..self.full_end]
    }
}

impl OwnedRecord {
    fn share(self) -> Record {
        Record {
            data: Arc::new(self.data),
            content: self.content,
            full_end: self.full_end,
            number: self.number,
            offset: self.offset,
            cr: self.cr,
            terminated: self.terminated,
            matches: Arc::new(self.matches),
            found: self.found,
            matched: self.matched,
        }
    }
}

#[derive(Clone, Copy)]
struct Line {
    start: usize,
    end: usize,
    full_end: usize,
    cr: bool,
}

/// The bit of a line's end in `Lines` that marks a CR before its
/// terminator under --crlf; no haystack reaches that far.
const CR_LINE: usize = 1 << (usize::BITS - 1);

/// The lines of a multiline haystack, each held as where it ends past its
/// terminator, with `CR_LINE` set where a CR comes before that terminator
/// under --crlf. With `open`, the last one runs to the haystack's end
/// unterminated.
#[derive(Default)]
struct Lines {
    ends: Vec<usize>,
    open: bool,
}

impl Lines {
    fn len(&self) -> usize {
        self.ends.len()
    }
    fn is_empty(&self) -> bool {
        self.ends.is_empty()
    }
    fn get(&self, index: usize) -> Line {
        let start = index
            .checked_sub(1)
            .map_or(0, |previous| self.ends[previous] & !CR_LINE);
        let full_end = self.ends[index] & !CR_LINE;
        let cr = self.ends[index] & CR_LINE != 0;
        let end = if self.open && index + 1 == self.ends.len() {
            full_end
        } else {
            full_end - 1 - usize::from(cr)
        };
        Line {
            start,
            end,
            full_end,
            cr,
        }
    }
    /// The line holding byte `at`, the last one past them all.
    fn containing(&self, at: usize) -> usize {
        let Some(last) = self.ends.len().checked_sub(1) else {
            return 0;
        };
        self.ends[..last].partition_point(|&end| end & !CR_LINE <= at)
    }
}

/// The ends of the lines found so far in a multiline haystack, as `Lines`
/// holds them, and where the search for the next one stands, so finding
/// them stops at a budget and goes on as the haystack grows.
struct LineScan {
    ends: Buffer<usize>,
    at: usize,
    line_start: usize,
}

impl Default for LineScan {
    fn default() -> Self {
        Self {
            ends: Buffer::new(),
            at: 0,
            line_start: 0,
        }
    }
}

impl LineScan {
    /// Find the lines of `data` past where this scan stands, a budget's
    /// worth a call; true once it has reached the end of `data`.
    fn scan(&mut self, data: &[u8], terminator: u8, crlf: bool, budget: &mut usize) -> bool {
        while self.at < data.len() && *budget > 0 {
            if !self.ends.reserve(1, budget) || *budget == 0 {
                return false;
            }
            let room = self.ends.values.capacity() - self.ends.values.len();
            let from = self.at;
            let reach = data.len().min(from.saturating_add(*budget));
            let mut end = reach;
            let mut taken = 0;
            for offset in memchr::memchr_iter(terminator, &data[from..reach]) {
                let at = from + offset;
                let cr = crlf && at > self.line_start && data[at - 1] == b'\r';
                self.ends
                    .values
                    .push((at + 1) | if cr { CR_LINE } else { 0 });
                self.line_start = at + 1;
                taken += 1;
                if taken == room {
                    end = at + 1;
                    break;
                }
            }
            *budget -= end - from;
            self.at = end;
        }
        self.at >= data.len()
    }
    /// The lines of a haystack `len` bytes long once this scan has reached
    /// its end, the last unterminated where the haystack does not end in a
    /// terminator; None when the budget runs out first.
    fn finish(&mut self, len: usize, budget: &mut usize) -> Option<Lines> {
        let open = self.line_start < len;
        if open {
            if !self.ends.reserve(1, budget) || *budget == 0 {
                return None;
            }
            *budget -= 1;
            self.ends.values.push(len);
        }
        Some(Lines {
            ends: self.ends.take(),
            open,
        })
    }
}

#[derive(Clone, Copy)]
struct Region {
    first: usize,
    last: usize,
    from: usize,
    to: usize,
}

enum Piece {
    Literal(&'static [u8]),
    Bytes {
        data: Arc<Vec<u8>>,
        range: Range<usize>,
    },
    Json {
        data: Arc<Vec<u8>>,
        range: Range<usize>,
        scan: usize,
        valid: Utf8,
        stage: u8,
    },
}

impl Piece {
    #[inline(never)]
    fn bytes(data: Vec<u8>) -> Self {
        let end = data.len();
        Self::Bytes {
            data: Arc::new(data),
            range: 0..end,
        }
    }
    fn slice(data: Arc<Vec<u8>>, range: Range<usize>) -> Self {
        Self::Bytes { data, range }
    }
    fn json(data: Arc<Vec<u8>>, range: Range<usize>) -> Self {
        let scan = range.start;
        Self::Json {
            data,
            range,
            scan,
            valid: Utf8::default(),
            stage: 0,
        }
    }
    fn poll(&mut self, out: &mut Vec<u8>, budget: &mut usize) -> bool {
        match self {
            Self::Literal(text) => {
                let len = text.len().min(*budget);
                out.extend_from_slice(&text[..len]);
                *text = &text[len..];
                *budget -= len;
                text.is_empty()
            }
            Self::Bytes { data, range } => {
                let end = range.end.min(range.start.saturating_add(*budget));
                out.extend_from_slice(&data[range.start..end]);
                *budget -= end - range.start;
                range.start = end;
                range.start == range.end
            }
            Self::Json {
                data,
                range,
                scan,
                valid,
                stage,
            } => {
                if *stage == 0 {
                    let end = range.end.min(scan.saturating_add(*budget));
                    for &byte in &data[*scan..end] {
                        valid.push(byte);
                    }
                    *budget -= end - *scan;
                    *scan = end;
                    if end < range.end {
                        return false;
                    }
                    let prefix = if valid.invalid || valid.left != 0 {
                        b"{\"bytes\":\"".as_slice()
                    } else {
                        b"{\"text\":\""
                    };
                    if *budget < prefix.len() {
                        return false;
                    }
                    out.extend_from_slice(prefix);
                    *budget -= prefix.len();
                    *stage = 1;
                }
                let binary = valid.invalid || valid.left != 0;
                while range.start < range.end && *budget >= 8 {
                    if binary {
                        let len = (range.end - range.start).min(3);
                        let group = &data[range.start..range.start + len];
                        out.extend_from_slice(
                            &crate::commands::builtin::generic::base64::encode_group(group),
                        );
                        range.start += len;
                        *budget -= 4;
                    } else {
                        let byte = data[range.start];
                        match byte {
                            b'"' => out.extend_from_slice(b"\\\""),
                            b'\\' => out.extend_from_slice(b"\\\\"),
                            8 => out.extend_from_slice(b"\\b"),
                            9 => out.extend_from_slice(b"\\t"),
                            10 => out.extend_from_slice(b"\\n"),
                            12 => out.extend_from_slice(b"\\f"),
                            13 => out.extend_from_slice(b"\\r"),
                            0..=31 => {
                                const HEX: &[u8; 16] = b"0123456789abcdef";
                                out.extend_from_slice(&[
                                    b'\\',
                                    b'u',
                                    b'0',
                                    b'0',
                                    HEX[(byte >> 4) as usize],
                                    HEX[(byte & 15) as usize],
                                ]);
                            }
                            _ => out.push(byte),
                        }
                        range.start += 1;
                        *budget -= 6;
                    }
                }
                if range.start < range.end || *budget < 2 {
                    return false;
                }
                out.extend_from_slice(b"\"}");
                *budget -= 2;
                true
            }
        }
    }
}

struct Buffer<T: Copy> {
    values: Vec<T>,
    previous: Option<Vec<T>>,
    start: usize,
}

impl<T: Copy> Buffer<T> {
    fn new() -> Self {
        Self {
            values: Vec::new(),
            previous: None,
            start: 0,
        }
    }

    fn reserve(&mut self, additional: usize, budget: &mut usize) -> bool {
        loop {
            if self.previous.is_none() {
                if self.values.capacity().saturating_sub(self.values.len()) >= additional {
                    return true;
                }
                let capacity = self
                    .len()
                    .saturating_mul(2)
                    .saturating_add(additional)
                    .max(64);
                self.previous = Some(std::mem::replace(
                    &mut self.values,
                    Vec::with_capacity(capacity),
                ));
            }
            let previous = self.previous.as_ref().unwrap();
            let start = self.start + self.values.len();
            let end = previous.len().min(start.saturating_add(*budget));
            let copied = end - start;
            self.values.extend_from_slice(&previous[start..end]);
            *budget -= copied;
            if end < previous.len() {
                return false;
            }
            self.previous = None;
            self.start = 0;
        }
    }

    fn append(&mut self, input: &[T], budget: &mut usize) -> usize {
        if !self.reserve(input.len(), budget) {
            return 0;
        }
        let count = input.len().min(*budget);
        self.values.extend_from_slice(&input[..count]);
        *budget -= count;
        count
    }

    fn take(&mut self) -> Vec<T> {
        debug_assert!(self.previous.is_none());
        debug_assert_eq!(self.start, 0);
        std::mem::take(&mut self.values)
    }

    fn consume(&mut self, count: usize) {
        debug_assert!(self.previous.is_none());
        debug_assert!(count <= self.len());
        self.start += count;
        if self.start == self.values.len() {
            self.values.clear();
            self.start = 0;
        }
    }
}

impl<T: Copy> Deref for Buffer<T> {
    type Target = [T];

    fn deref(&self) -> &Self::Target {
        &self.previous.as_deref().unwrap_or(&self.values)[self.start..]
    }
}

struct Reference {
    dollar: usize,
    start: usize,
    at: usize,
    brace: bool,
    number: Option<u32>,
}

/// Capture-reference grammar follows grep-matcher 0.1.7 interpolate.rs.
/// Matching and printer selection follow grep-searcher 0.1.14 and grep-printer 0.2.2.
/// The MIT copyright and license notice accompanies this module.
struct Replacement {
    record: Record,
    range: Range<usize>,
    found: Range<usize>,
    template: Arc<Vec<u8>>,
    index: usize,
    position: usize,
    template_at: usize,
    copied: Option<Range<usize>>,
    stage: u8,
    out: Buffer<u8>,
    spans: Buffer<(usize, usize)>,
    span_start: usize,
    reference: Option<Reference>,
    max_capture_name: usize,
}

impl Replacement {
    fn new(
        record: Record,
        template: Arc<Vec<u8>>,
        range: Range<usize>,
        found: Range<usize>,
        max_capture_name: usize,
    ) -> Self {
        Self {
            index: found.start,
            position: range.start,
            record,
            range,
            found,
            template,
            template_at: 0,
            copied: None,
            stage: 0,
            out: Buffer::new(),
            spans: Buffer::new(),
            span_start: 0,
            reference: None,
            max_capture_name,
        }
    }
    fn append(&mut self, range: &mut Range<usize>, budget: &mut usize) {
        let end = range.end.min(range.start.saturating_add(*budget));
        range.start += self.out.append(&self.record.data[range.start..end], budget);
    }
    fn poll(&mut self, program: &Program, budget: &mut usize) -> bool {
        while *budget > 0 {
            if !self.out.reserve(1, budget) || !self.spans.reserve(1, budget) || *budget == 0 {
                return false;
            }
            if let Some(mut range) = self.copied.take() {
                self.append(&mut range, budget);
                if !range.is_empty() {
                    self.copied = Some(range);
                    return false;
                }
                if *budget == 0 {
                    return false;
                }
            }
            if self.index >= self.found.end {
                if self.position < self.range.end {
                    self.copied = Some(self.position..self.range.end);
                    self.position = self.range.end;
                    continue;
                }
                return true;
            }
            let mat = &self.record.matches[self.index];
            if self.stage == 0 {
                self.copied = Some(self.position..mat.start);
                self.position = mat.end;
                self.stage = 1;
                self.template_at = 0;
                self.span_start = self.out.len() + self.copied.as_ref().map_or(0, Range::len);
                continue;
            }
            if let Some(mut reference) = self.reference.take() {
                while reference.at < self.template.len() && *budget > 0 {
                    let byte = self.template[reference.at];
                    if !byte.is_ascii_alphanumeric() && byte != b'_' {
                        break;
                    }
                    reference.number = reference.number.and_then(|n| {
                        if !byte.is_ascii_digit() {
                            return None;
                        }
                        n.checked_mul(10)?.checked_add((byte - b'0') as u32)
                    });
                    reference.at += 1;
                    *budget -= 1;
                }
                if *budget == 0 {
                    self.reference = Some(reference);
                    return false;
                }
                if reference.at == reference.start
                    || reference.brace && self.template.get(reference.at) != Some(&b'}')
                {
                    self.out.values.push(b'$');
                    self.template_at = reference.dollar + 1;
                } else {
                    let capture = reference.number.map(|n| n as usize).or_else(|| {
                        if reference.at - reference.start > self.max_capture_name {
                            return None;
                        }
                        std::str::from_utf8(&self.template[reference.start..reference.at])
                            .ok()
                            .and_then(|name| program.capture_index(name))
                    });
                    self.copied = capture
                        .and_then(|i| self.record.matches.capture(self.index, i))
                        .map(|(a, b)| a..b);
                    self.template_at = reference.at + usize::from(reference.brace);
                }
                *budget -= 1;
                continue;
            }
            if self.template_at >= self.template.len() {
                self.spans.values.push((self.span_start, self.out.len()));
                self.index += 1;
                self.stage = 0;
                *budget -= 1;
                continue;
            }
            let at = self.template_at;
            let byte = self.template[at];
            if byte != b'$' {
                self.out.values.push(byte);
                self.template_at += 1;
                *budget -= 1;
                continue;
            }
            if self.template.get(at + 1) == Some(&b'$') {
                self.out.values.push(b'$');
                self.template_at += 2;
                *budget -= 1;
                continue;
            }
            let brace = self.template.get(at + 1) == Some(&b'{');
            let start = at + if brace { 2 } else { 1 };
            self.reference = Some(Reference {
                dollar: at,
                start,
                at: start,
                brace,
                number: Some(0),
            });
            *budget -= 1;
        }
        false
    }
}

/// A replacement template read once, as `Replacement` reads it a match at
/// a time: the bytes it copies and the groups it names, each name taken to
/// its group's number, so a replaced line that fits a step is written whole.
struct Template {
    bytes: Arc<Vec<u8>>,
    parts: Vec<TemplatePart>,
}

#[derive(Clone, Copy)]
enum TemplatePart {
    /// The template's own bytes, `start..end`.
    Bytes(usize, usize),
    /// What the group matched, or nothing for a group the pattern lacks or
    /// the match leaves unset.
    Group(Option<usize>),
}

impl Template {
    fn new(bytes: Arc<Vec<u8>>, program: &Program, max_capture_name: usize) -> Self {
        let template = bytes.as_slice();
        let mut parts = Vec::new();
        let (mut at, mut from) = (0, 0);
        while at < template.len() {
            if template[at] != b'$' {
                at += 1;
                continue;
            }
            if template.get(at + 1) == Some(&b'$') {
                parts.push(TemplatePart::Bytes(from, at + 1));
                at += 2;
                from = at;
                continue;
            }
            let brace = template.get(at + 1) == Some(&b'{');
            let start = at + if brace { 2 } else { 1 };
            let mut end = start;
            let mut number = Some(0u32);
            while end < template.len()
                && (template[end].is_ascii_alphanumeric() || template[end] == b'_')
            {
                let byte = template[end];
                number = number.and_then(|n| {
                    if !byte.is_ascii_digit() {
                        return None;
                    }
                    n.checked_mul(10)?.checked_add(u32::from(byte - b'0'))
                });
                end += 1;
            }
            if end == start || brace && template.get(end) != Some(&b'}') {
                at += 1;
                continue;
            }
            if at > from {
                parts.push(TemplatePart::Bytes(from, at));
            }
            let group = number.map(|n| n as usize).or_else(|| {
                if end - start > max_capture_name {
                    return None;
                }
                std::str::from_utf8(&template[start..end])
                    .ok()
                    .and_then(|name| program.capture_index(name))
            });
            parts.push(TemplatePart::Group(group));
            at = end + usize::from(brace);
            from = at;
        }
        if template.len() > from {
            parts.push(TemplatePart::Bytes(from, template.len()));
        }
        Self { bytes, parts }
    }

    /// The bytes the match at `index` is replaced with, none past `usize`.
    fn len(&self, matches: &Matches, index: usize) -> Option<usize> {
        self.parts.iter().try_fold(0usize, |total, part| {
            total.checked_add(match *part {
                TemplatePart::Bytes(start, end) => end - start,
                TemplatePart::Group(group) => group
                    .and_then(|group| matches.capture(index, group))
                    .map_or(0, |(start, end)| end - start),
            })
        })
    }

    /// The work replacing `matches` matches takes: a unit for each match,
    /// and one for each part it reads, whether the part writes bytes or not.
    fn work(&self, matches: usize) -> Option<usize> {
        matches.checked_mul(self.parts.len() + 1)
    }

    /// Write what the match at `index` of `data` is replaced with.
    fn write(&self, data: &[u8], matches: &Matches, index: usize, out: &mut Vec<u8>) {
        for part in &self.parts {
            match *part {
                TemplatePart::Bytes(start, end) => out.extend_from_slice(&self.bytes[start..end]),
                TemplatePart::Group(group) => {
                    if let Some((start, end)) =
                        group.and_then(|group| matches.capture(index, group))
                    {
                        out.extend_from_slice(&data[start..end]);
                    }
                }
            }
        }
    }
}

fn template_bytes<'de, D: serde::Deserializer<'de>>(
    deserializer: D,
) -> Result<Option<Arc<Vec<u8>>>, D::Error> {
    crate::latin1_opt(deserializer).map(|bytes| bytes.map(Arc::new))
}

enum Spans {
    None,
    One(usize, usize),
    Matches(Arc<Matches>, Range<usize>),
    Replaced(Arc<Vec<(usize, usize)>>),
}

impl Spans {
    fn is_empty(&self) -> bool {
        match self {
            Self::None => true,
            Self::One(start, end) => {
                debug_assert!(end >= start);
                false
            }
            Self::Matches(_, range) => range.is_empty(),
            Self::Replaced(spans) => spans.is_empty(),
        }
    }
    fn remaining(&self, from: usize, to: usize) -> usize {
        match self {
            Self::None => 0,
            Self::One(start, _) => usize::from(from <= *start && *start < to),
            Self::Matches(matches, range) => {
                let spans = &matches[range.clone()];
                spans.partition_point(|m| m.start < to) - spans.partition_point(|m| m.start < from)
            }
            Self::Replaced(spans) => {
                spans.partition_point(|&(s, _)| s < to) - spans.partition_point(|&(s, _)| s < from)
            }
        }
    }
}

struct Printed {
    data: Arc<Vec<u8>>,
    range: Range<usize>,
    number: u64,
    column: Option<u64>,
    offset: u64,
    selected: bool,
    terminated: bool,
    cr: bool,
    use_configured_ending: bool,
    spans: Spans,
    count: usize,
    trim_at: usize,
    omit_empty: bool,
    preview_at: usize,
    preview_chars: u64,
    grapheme: Option<crate::commands::builtin::rg_grapheme::Grapheme>,
    stage: u8,
}

impl Printed {
    fn plain(record: &Record, selected: bool, column: Option<u64>) -> Self {
        Self {
            data: record.data.clone(),
            range: record.content.clone(),
            number: record.number,
            column,
            offset: record.offset,
            selected,
            terminated: record.terminated,
            cr: record.cr,
            use_configured_ending: false,
            spans: Spans::None,
            count: 0,
            trim_at: record.content.start,
            omit_empty: false,
            preview_at: record.content.start,
            preview_chars: 0,
            grapheme: None,
            stage: 0,
        }
    }
    fn poll(
        &mut self,
        config: &Config,
        label: &Option<Vec<u8>>,
        pieces: &mut VecDeque<Piece>,
        budget: &mut usize,
    ) -> bool {
        if self.stage == 0 {
            if config.trim {
                while self.trim_at < self.range.end
                    && *budget > 0
                    && matches!(self.data[self.trim_at], b'\t'..=b'\r' | b' ')
                    && !config.end().contains(&self.data[self.trim_at])
                {
                    self.trim_at += 1;
                    *budget -= 1;
                }
                if *budget == 0 {
                    return false;
                }
            }
            // A trim that began ahead of the piece, at the start of its
            // line, takes only what of the line's own leading whitespace
            // the piece holds.
            self.range.start = self.range.start.max(self.trim_at);
            self.preview_at = self.range.start;
            self.stage = 1;
            if self.omit_empty && self.range.is_empty() {
                return true;
            }
        }
        let exceeded = config.max_columns.is_some_and(|limit| {
            limit > 0
                && self.range.len() as u64 + u64::from(self.terminated) + u64::from(self.cr) > limit
        });
        if exceeded && config.max_columns_preview {
            let limit = config.max_columns.unwrap_or(0);
            while self.preview_at < self.range.end && self.preview_chars < limit && *budget > 0 {
                if self.grapheme.is_none() {
                    self.grapheme = Some(crate::commands::builtin::rg_grapheme::Grapheme::new(
                        &self.data,
                        self.preview_at,
                        self.range.end,
                    ));
                }
                let Some(end) = self.grapheme.as_mut().unwrap().step(&self.data, budget) else {
                    return false;
                };
                self.preview_at = end;
                self.preview_chars += 1;
                self.grapheme = None;
            }
            if self.preview_at < self.range.end && self.preview_chars < limit {
                return false;
            }
        }
        let mut head = Vec::new();
        config.head(
            label,
            self.selected,
            self.number,
            self.column,
            self.offset,
            &mut head,
        );
        if !head.is_empty() {
            pieces.push_back(Piece::bytes(head));
        }
        if exceeded {
            let marked = config.marks() && !self.spans.is_empty();
            if config.max_columns_preview {
                pieces.push_back(Piece::slice(
                    self.data.clone(),
                    self.range.start..self.preview_at,
                ));
                if marked {
                    let remaining = self.spans.remaining(self.preview_at, self.range.end);
                    pieces.push_back(Piece::bytes(
                        format!(
                            " [... {remaining} more {}]",
                            if remaining == 1 { "match" } else { "matches" }
                        )
                        .into_bytes(),
                    ));
                } else {
                    pieces.push_back(Piece::Literal(b" [... omitted end of long line]"));
                }
            } else {
                let notice = if marked && !config.only_matching {
                    Piece::bytes(
                        format!("[Omitted long line with {} matches]", self.count).into_bytes(),
                    )
                } else if self.selected {
                    Piece::Literal(b"[Omitted long matching line]")
                } else {
                    Piece::Literal(b"[Omitted long context line]")
                };
                pieces.push_back(notice);
            }
            self.terminated = false;
        } else {
            pieces.push_back(Piece::slice(self.data.clone(), self.range.clone()));
        }
        pieces.push_back(Piece::Literal(
            if config.crlf
                && !config.null_data
                && self.terminated
                && !self.cr
                && !self.use_configured_ending
            {
                b"\n"
            } else {
                config.end()
            },
        ));
        true
    }
}

struct JsonRecord {
    record: Record,
    selected: bool,
    name: Arc<Vec<u8>>,
    index: usize,
    stage: u8,
    base: usize,
}

impl JsonRecord {
    fn poll(&mut self, config: &Config, pieces: &mut VecDeque<Piece>) -> bool {
        if self.stage == 0 {
            pieces.push_back(Piece::Literal(if self.selected {
                b"{\"type\":\"match\",\"data\":{\"path\":"
            } else {
                b"{\"type\":\"context\",\"data\":{\"path\":"
            }));
            pieces.push_back(Piece::json(self.name.clone(), 0..self.name.len()));
            pieces.push_back(Piece::Literal(b",\"lines\":"));
            pieces.push_back(Piece::json(
                self.record.data.clone(),
                self.record.content.start..self.record.full_end,
            ));
            let mut fields = Vec::with_capacity(96);
            fields.extend_from_slice(br#","line_number":"#);
            if config.line_numbers {
                decimal(self.record.number, false, 0, &mut fields);
            } else {
                fields.extend_from_slice(b"null");
            }
            fields.extend_from_slice(br#","absolute_offset":"#);
            decimal(self.record.offset, false, 0, &mut fields);
            fields.extend_from_slice(br#","submatches":["#);
            pieces.push_back(Piece::bytes(fields));
            self.stage = 1;
            return false;
        }
        if (self.selected != config.invert) && self.index < self.record.found.end {
            let mat = &self.record.matches[self.index];
            pieces.push_back(Piece::Literal(if self.index == self.record.found.start {
                b"{\"match\":"
            } else {
                b",{\"match\":"
            }));
            pieces.push_back(Piece::json(self.record.data.clone(), mat.start..mat.end));
            pieces.push_back(Piece::bytes(
                format!(
                    ",\"start\":{},\"end\":{}}}",
                    mat.start - self.base,
                    mat.end - self.base
                )
                .into_bytes(),
            ));
            self.index += 1;
            return false;
        }
        pieces.push_back(Piece::Literal(b"]}}\n"));
        true
    }
}

enum ContextMatches {
    Pending,
    Copy(Vec<u8>),
    Search(Box<Search>),
    Ready,
}

struct LineJob {
    record: Record,
    context_matches: ContextMatches,
    selected: bool,
    index: usize,
    replacement: Option<Replacement>,
    replaced: Option<Arc<Vec<u8>>>,
    spans: Arc<Vec<(usize, usize)>>,
    printed: Option<Printed>,
    json: Option<JsonRecord>,
    stage: u8,
}

impl LineJob {
    fn new(record: Record, selected: bool) -> Self {
        Self {
            index: record.found.start,
            record,
            context_matches: ContextMatches::Pending,
            selected,
            replacement: None,
            replaced: None,
            spans: Arc::new(Vec::new()),
            printed: None,
            json: None,
            stage: 0,
        }
    }
    fn poll(
        &mut self,
        config: &Config,
        program: &Program,
        label: &Option<Vec<u8>>,
        name: &Arc<Vec<u8>>,
        pieces: &mut VecDeque<Piece>,
        budget: &mut usize,
    ) -> bool {
        if matches!(self.context_matches, ContextMatches::Pending) {
            self.context_matches = if config.multiline
                && config.invert
                && !self.selected
                && (config.marks() || config.json)
            {
                ContextMatches::Copy(Vec::with_capacity(
                    self.record.full_end - self.record.content.start,
                ))
            } else {
                ContextMatches::Ready
            };
        }
        if let ContextMatches::Copy(data) = &mut self.context_matches {
            let from = self.record.content.start + data.len();
            let end = self.record.full_end.min(from.saturating_add(*budget));
            data.extend_from_slice(&self.record.data[from..end]);
            *budget -= end - from;
            if end < self.record.full_end {
                return false;
            }
            self.context_matches =
                ContextMatches::Search(Box::new(program.start(std::mem::take(data), true)));
            return false;
        }
        if let ContextMatches::Search(search) = &mut self.context_matches {
            if !search.step(program, budget) || *budget == 0 {
                return false;
            }
            *budget -= 1;
            let data = search.take_haystack();
            let mut matches = search.take_matches();
            if matches.last().is_some_and(|mat| mat.start >= data.len()) {
                matches.pop();
            }
            self.record.content = 0..self.record.content.len();
            self.record.full_end = data.len();
            self.record.data = Arc::new(data);
            self.record.found = 0..matches.len();
            self.record.matches = Arc::new(matches);
            self.index = 0;
            self.context_matches = ContextMatches::Ready;
            return false;
        }
        if config.json {
            if self.json.is_none() {
                self.json = Some(JsonRecord {
                    record: self.record.clone(),
                    selected: self.selected,
                    name: name.clone(),
                    index: self.record.found.start,
                    stage: 0,
                    base: self.record.content.start,
                });
            }
            return self.json.as_mut().unwrap().poll(config, pieces);
        }
        if let Some(printed) = self.printed.as_mut() {
            if !printed.poll(config, label, pieces, budget) {
                return false;
            }
            self.printed = None;
            return self.stage == 3;
        }
        let has_matches = (self.selected != config.invert) && !self.record.found.is_empty();
        if self.stage == 0 && has_matches && config.replace.is_some() {
            let end =
                self.record.content.end + usize::from(self.record.cr && !self.record.terminated);
            self.replacement = Some(Replacement::new(
                self.record.clone(),
                config.replace.clone().unwrap(),
                self.record.content.start..end,
                self.record.found.clone(),
                config.max_capture_name,
            ));
            self.stage = 1;
        }
        if self.stage == 1 {
            if !self.replacement.as_mut().unwrap().poll(program, budget) {
                return false;
            }
            let mut result = self.replacement.take().unwrap();
            self.replaced = Some(Arc::new(result.out.take()));
            self.spans = Arc::new(result.spans.take());
            self.stage = 2;
        }
        // A line's matches print as they are found, on a line of context too,
        // which holds them where the search is inverted.
        if config.only_matching && has_matches {
            if self.index >= self.record.found.end {
                return true;
            }
            let mat = &self.record.matches[self.index];
            let mut printed = Printed::plain(&self.record, self.selected, None);
            let (start, end) = if let Some(data) = &self.replaced {
                printed.data = data.clone();
                self.spans[self.index - self.record.found.start]
            } else {
                (
                    mat.start.min(self.record.content.end),
                    mat.end.min(self.record.content.end),
                )
            };
            let relative = if self.replaced.is_some() {
                start
            } else {
                start - self.record.content.start
            };
            printed.range = start..end;
            printed.trim_at = start;
            printed.terminated = false;
            printed.cr = false;
            printed.offset = self.record.offset + relative as u64;
            if config.column {
                printed.column = Some(relative as u64 + 1);
            }
            printed.spans = Spans::One(start, end);
            printed.count = 1;
            self.printed = Some(printed);
            self.index += 1;
            self.stage = if self.index >= self.record.found.end {
                3
            } else {
                2
            };
            return false;
        }
        if self.stage == 0 {
            self.stage = 2;
        }
        if self.stage == 2 {
            let mut printed = Printed::plain(&self.record, self.selected, None);
            printed.count = if has_matches && config.marks() {
                self.record.found.len()
            } else {
                0
            };
            if let Some(data) = &self.replaced {
                printed.data = data.clone();
                printed.range = 0..data.len();
                printed.trim_at = 0;
                printed.terminated = false;
                printed.cr = false;
                printed.spans = Spans::Replaced(self.spans.clone());
            } else if has_matches && config.marks() {
                printed.spans =
                    Spans::Matches(self.record.matches.clone(), self.record.found.clone());
            }
            let column_at = if config.vimgrep && has_matches {
                let index = self.index - self.record.found.start;
                if self.replaced.is_some() {
                    self.spans[index].0
                } else {
                    self.record.matches[self.index].start - self.record.content.start
                }
            } else if has_matches {
                if self.replaced.is_some() {
                    self.spans[0].0
                } else {
                    self.record.matches[self.record.found.start].start - self.record.content.start
                }
            } else {
                0
            };
            if config.column && has_matches {
                printed.column = Some(column_at as u64 + 1);
            }
            if config.vimgrep && has_matches {
                printed.offset += column_at as u64;
                self.index += 1;
                self.stage = if self.index >= self.record.found.end {
                    3
                } else {
                    2
                };
            } else {
                self.stage = 3;
            }
            self.printed = Some(printed);
            return false;
        }
        self.stage == 3
    }
}

enum Job {
    Line(LineJob),
    Region(RegionJob),
}

impl Job {
    fn poll(
        &mut self,
        config: &Config,
        program: &Program,
        label: &Option<Vec<u8>>,
        name: &Arc<Vec<u8>>,
        pieces: &mut VecDeque<Piece>,
        budget: &mut usize,
    ) -> bool {
        match self {
            Self::Line(job) => job.poll(config, program, label, name, pieces, budget),
            Self::Region(job) => job.poll(config, program, label, name, pieces, budget),
        }
    }
}

/// How far `--trim` has read into one line's leading whitespace, so the -o
/// pieces of a line read it once between them.
#[derive(Clone, Copy, Default)]
struct LineTrim {
    line: usize,
    read_to: usize,
}

impl LineTrim {
    /// Where the trim of a piece on the line that starts at `line` reads on
    /// from.
    fn resume(&mut self, line: usize) -> usize {
        if self.line != line {
            *self = Self {
                line,
                read_to: line,
            };
        }
        self.read_to
    }
}

struct RegionJob {
    data: Arc<Vec<u8>>,
    matches: Arc<Matches>,
    lines: Arc<Lines>,
    region: Region,
    match_at: usize,
    line_at: usize,
    printed: Option<Printed>,
    json: Option<JsonRecord>,
    replacement: Option<Replacement>,
    replaced: Option<Arc<Vec<u8>>>,
    spans: Arc<Vec<(usize, usize)>>,
    replacement_at: usize,
    replacement_end: usize,
    replacement_number: usize,
    per_match_initialized: bool,
    rendered_prefix_at: usize,
    rendered_prefix_lines: usize,
    rendered_line_at: usize,
    trim: LineTrim,
    /// The piece in hand trims on from `trim`, and moves it on when done.
    trimming: bool,
    stage: u8,
}

impl RegionJob {
    fn new(multi: &Multi, mut region: Region) -> Self {
        if multi
            .matches
            .get(region.to.saturating_sub(1))
            .is_some_and(|m| m.start == multi.data.len() && m.end == m.start)
        {
            region.to -= 1;
        }
        Self {
            data: multi.data.clone(),
            matches: multi.matches.clone(),
            lines: multi.lines.clone(),
            region,
            match_at: region.from,
            line_at: region.first,
            printed: None,
            json: None,
            replacement: None,
            replaced: None,
            spans: Arc::new(Vec::new()),
            replacement_at: 0,
            replacement_end: 0,
            replacement_number: 0,
            per_match_initialized: false,
            rendered_prefix_at: 0,
            rendered_prefix_lines: 0,
            rendered_line_at: 0,
            trim: LineTrim::default(),
            trimming: false,
            stage: 0,
        }
    }
    fn record(&self, index: usize) -> Record {
        let line = self.lines.get(index);
        Record {
            data: self.data.clone(),
            content: line.start..line.end,
            full_end: line.full_end,
            number: index as u64 + 1,
            offset: line.start as u64,
            cr: line.cr,
            terminated: line.full_end > line.end + usize::from(line.cr),
            matches: self.matches.clone(),
            found: 0..0,
            matched: false,
        }
    }
    fn containing_line(&self, at: usize) -> usize {
        self.lines.containing(at)
    }
    fn poll(
        &mut self,
        config: &Config,
        program: &Program,
        label: &Option<Vec<u8>>,
        name: &Arc<Vec<u8>>,
        pieces: &mut VecDeque<Piece>,
        budget: &mut usize,
    ) -> bool {
        if let Some(printed) = self.printed.as_mut() {
            if !printed.poll(config, label, pieces, budget) {
                return false;
            }
            if std::mem::take(&mut self.trimming) {
                self.trim.read_to = printed.trim_at;
            }
            self.printed = None;
            return false;
        }
        let first = self.lines.get(self.region.first);
        let last = self.lines.get(self.region.last);
        let first_column = self
            .matches
            .get(self.region.from)
            .filter(|_| self.region.from < self.region.to)
            .map_or(1, |mat| mat.start - first.start + 1);
        if config.json {
            if self.json.is_none() {
                let record = Record {
                    data: self.data.clone(),
                    content: first.start..last.end,
                    full_end: last.full_end,
                    number: self.region.first as u64 + 1,
                    offset: first.start as u64,
                    cr: last.cr,
                    terminated: last.full_end > last.end + usize::from(last.cr),
                    matches: self.matches.clone(),
                    found: self.region.from..self.region.to,
                    matched: true,
                };
                self.json = Some(JsonRecord {
                    record,
                    selected: true,
                    name: name.clone(),
                    index: self.region.from,
                    stage: 0,
                    base: first.start,
                });
            }
            return self.json.as_mut().unwrap().poll(config, pieces);
        }
        if self.region.from == self.region.to {
            if self.line_at > self.region.last {
                return true;
            }
            self.printed = Some(Printed::plain(&self.record(self.line_at), true, None));
            self.line_at += 1;
            return false;
        }
        if self.stage == 0 && config.replace.is_some() {
            let record = Record {
                data: self.data.clone(),
                content: first.start..last.end,
                full_end: last.full_end,
                number: self.region.first as u64 + 1,
                offset: first.start as u64,
                cr: last.cr,
                terminated: last.full_end > last.end + usize::from(last.cr),
                matches: self.matches.clone(),
                found: self.region.from..self.region.to,
                matched: true,
            };
            self.replacement = Some(Replacement::new(
                record,
                config.replace.clone().unwrap(),
                first.start..last.full_end,
                self.region.from..self.region.to,
                config.max_capture_name,
            ));
            self.stage = 1;
        }
        if self.stage == 1 {
            if !self.replacement.as_mut().unwrap().poll(program, budget) {
                return false;
            }
            let mut replacement = self.replacement.take().unwrap();
            self.replaced = Some(Arc::new(replacement.out.take()));
            self.spans = Arc::new(replacement.spans.take());
            self.stage = 2;
        }
        if config.vimgrep && !config.only_matching {
            if self.match_at >= self.region.to {
                return true;
            }
            let (data, base, end, begin, finish) = if let Some(data) = &self.replaced {
                let (begin, finish) = self.spans[self.match_at - self.region.from];
                (data.clone(), first.start, data.len(), begin, finish)
            } else {
                let mat = &self.matches[self.match_at];
                (self.data.clone(), 0, last.full_end, mat.start, mat.end)
            };
            if !self.per_match_initialized {
                self.replacement_at = if self.replaced.is_some() {
                    0
                } else {
                    first.start
                };
                self.replacement_end = self.replacement_at;
                self.replacement_number = 0;
                self.per_match_initialized = true;
            }
            if self.replacement_at >= end || self.replacement_at >= finish {
                self.match_at += 1;
                self.per_match_initialized = false;
                return false;
            }
            while self.replacement_end < end
                && *budget > 0
                && data[self.replacement_end] != config.terminator()
            {
                self.replacement_end += 1;
                *budget -= 1;
            }
            if self.replacement_end < end && *budget == 0 {
                return false;
            }
            let full_end = self.replacement_end + usize::from(self.replacement_end < end);
            if full_end <= begin {
                self.replacement_at = full_end;
                self.replacement_end = full_end;
                self.replacement_number += 1;
                return false;
            }
            let replaced = self.replaced.is_some();
            let terminated = self.replacement_end < end;
            let cr = config.crlf
                && !config.null_data
                && (!replaced || terminated)
                && self.replacement_end > self.replacement_at
                && data[self.replacement_end - 1] == b'\r';
            let content_end = self.replacement_end - usize::from(cr);
            let mut printed = Printed::plain(
                &self.record(self.region.first),
                true,
                if config.column {
                    Some(begin.saturating_sub(self.replacement_at) as u64 + 1)
                } else {
                    None
                },
            );
            printed.data = data;
            printed.range = self.replacement_at..content_end;
            printed.trim_at = self.replacement_at;
            printed.number = self.region.first as u64 + self.replacement_number as u64 + 1;
            printed.offset = (base + self.replacement_at) as u64;
            printed.cr = cr && !replaced;
            printed.terminated = terminated && !replaced;
            printed.count = 1;
            printed.spans = Spans::One(begin, finish);
            self.printed = Some(printed);
            self.match_at += 1;
            self.per_match_initialized = false;
            return false;
        }
        if config.only_matching {
            if self.match_at >= self.region.to {
                return true;
            }
            let mat = &self.matches[self.match_at];
            if let Some(data) = &self.replaced {
                let (start, end) = self.spans[self.match_at - self.region.from];
                if start == end {
                    self.match_at += 1;
                    return false;
                }
                if self.replacement_end == 0 {
                    while self.rendered_prefix_at < start && *budget > 0 {
                        if data[self.rendered_prefix_at] == config.terminator() {
                            self.rendered_prefix_lines += 1;
                            self.rendered_line_at = self.rendered_prefix_at + 1;
                        }
                        self.rendered_prefix_at += 1;
                        *budget -= 1;
                    }
                    if self.rendered_prefix_at < start {
                        return false;
                    }
                    self.replacement_at = start;
                    self.replacement_end = start;
                }
                while self.replacement_end < end
                    && *budget > 0
                    && data[self.replacement_end] != config.terminator()
                {
                    self.replacement_end += 1;
                    *budget -= 1;
                }
                if self.replacement_end < end && *budget == 0 {
                    return false;
                }
                let source_line = self.containing_line(mat.start);
                let record = self.record(source_line);
                let mut printed = Printed::plain(
                    &record,
                    true,
                    if config.column {
                        Some((start + 1) as u64)
                    } else {
                        None
                    },
                );
                printed.data = data.clone();
                let cr = config.crlf
                    && !config.null_data
                    && self.replacement_end > self.replacement_at
                    && data.get(self.replacement_end) == Some(&config.terminator())
                    && data[self.replacement_end - 1] == b'\r';
                printed.range = self.replacement_at..self.replacement_end - usize::from(cr);
                // A trim takes a line's leading whitespace, so one starts
                // where the replacement's first line does in the text
                // around it, and a piece that begins further in keeps its
                // own. The pieces of one line read its whitespace once.
                printed.trim_at = if !config.trim {
                    self.replacement_at
                } else if self.replacement_at == start {
                    self.trim.resume(self.rendered_line_at)
                } else {
                    self.trim.resume(self.replacement_at)
                };
                printed.omit_empty = true;
                printed.terminated = false;
                printed.cr = false;
                printed.offset = first.start as u64 + start as u64;
                printed.number = self.region.first as u64
                    + self.rendered_prefix_lines as u64
                    + self.replacement_number as u64
                    + 1;
                printed.spans = Spans::One(start, end);
                printed.count = 1;
                // A line of the replacement that holds nothing prints no
                // piece.
                if !printed.range.is_empty() {
                    self.trimming = config.trim;
                    self.printed = Some(printed);
                }
                if self.replacement_end >= end {
                    self.match_at += 1;
                    self.replacement_end = 0;
                    self.replacement_number = 0;
                } else {
                    self.replacement_end += 1;
                    self.replacement_at = self.replacement_end;
                    self.replacement_number += 1;
                }
                return false;
            }
            if mat.start == mat.end {
                self.match_at += 1;
                return false;
            }
            let first_line = self.containing_line(mat.start);
            let last_line = self.containing_line(mat.end.max(mat.start + 1).saturating_sub(1));
            if self.line_at < first_line {
                self.line_at = first_line;
            }
            let index = self.line_at;
            let record = self.record(index);
            let begin = mat.start.max(record.content.start).min(record.content.end);
            let end = mat.end.min(record.content.end).max(begin);
            let column = if config.column {
                Some((mat.start - first.start + 1) as u64)
            } else {
                None
            };
            let mut printed = Printed::plain(&record, true, column);
            printed.range = begin..end;
            // A trim takes the line's leading whitespace, not the piece's:
            // a piece that begins past it keeps its own, and one that lies
            // within it prints nothing. The pieces of one line read its
            // whitespace once.
            printed.trim_at = if config.trim {
                self.trim.resume(record.content.start)
            } else {
                begin
            };
            printed.omit_empty = true;
            printed.terminated = false;
            printed.cr = false;
            printed.offset = mat.start as u64;
            printed.spans = Spans::One(begin, end);
            printed.count = 1;
            // A line the match holds nothing of but its terminator prints
            // no piece.
            if begin < end {
                self.trimming = config.trim;
                self.printed = Some(printed);
            }
            if index >= last_line {
                self.match_at += 1;
                self.line_at = 0;
            } else {
                self.line_at += 1;
            }
            return false;
        }
        if let Some(data) = &self.replaced {
            if self.replacement_at >= data.len() {
                return true;
            }
            while self.replacement_end < data.len()
                && *budget > 0
                && data[self.replacement_end] != config.terminator()
            {
                self.replacement_end += 1;
                *budget -= 1;
            }
            if self.replacement_end < data.len() && *budget == 0 {
                return false;
            }
            let index = self.region.first + self.replacement_number;
            let record = self.record(index.min(self.lines.len() - 1));
            let mut printed = Printed::plain(
                &record,
                true,
                if config.column {
                    Some(first_column as u64)
                } else {
                    None
                },
            );
            printed.data = data.clone();
            let terminated = self.replacement_end < data.len();
            let cr = config.crlf
                && !config.null_data
                && terminated
                && self.replacement_end > self.replacement_at
                && data[self.replacement_end - 1] == b'\r';
            printed.range = self.replacement_at..self.replacement_end - usize::from(cr);
            printed.trim_at = self.replacement_at;
            printed.number = index as u64 + 1;
            printed.terminated = terminated;
            printed.cr = cr;
            printed.use_configured_ending = true;
            printed.spans = Spans::Replaced(self.spans.clone());
            printed.count = self.spans.len();
            self.printed = Some(printed);
            self.replacement_number += 1;
            self.replacement_at = self.replacement_end.saturating_add(1);
            self.replacement_end = self.replacement_at;
            return false;
        }
        if self.line_at > self.region.last {
            return true;
        }
        let record = self.record(self.line_at);
        let mut printed = Printed::plain(
            &record,
            true,
            if config.column {
                Some(first_column as u64)
            } else {
                None
            },
        );
        if config.marks() {
            printed.spans = Spans::Matches(self.matches.clone(), self.region.from..self.region.to);
            printed.count = self.region.to - self.region.from;
        }
        self.printed = Some(printed);
        self.line_at += 1;
        false
    }
}

struct Multi {
    data: Arc<Vec<u8>>,
    matches: Arc<Matches>,
    lines: Arc<Lines>,
    scan: LineScan,
    regions: Buffer<Region>,
    match_at: usize,
    plan_at: usize,
    region_at: usize,
    kept: usize,
    last_selected: Option<usize>,
    remaining: usize,
    summary_at: usize,
    covered: usize,
    stop_at: Option<usize>,
    stop_region: Option<usize>,
    stage: u8,
}

impl Multi {
    fn new(data: Vec<u8>, matches: Matches, scan: LineScan) -> Self {
        Self {
            data: Arc::new(data),
            matches: Arc::new(matches),
            lines: Arc::new(Lines::default()),
            scan,
            regions: Buffer::new(),
            match_at: 0,
            plan_at: 0,
            region_at: 0,
            kept: 0,
            last_selected: None,
            remaining: 0,
            summary_at: 0,
            covered: 0,
            stop_at: None,
            stop_region: None,
            stage: 0,
        }
    }
    fn line_at(&self, at: usize) -> usize {
        self.lines.containing(at)
    }
    /// The next line the plan has to visit after an unselected one, when
    /// nothing is printed on the way: past the region holding it under
    /// --invert-match, else the next region's first line, back by the
    /// before-context kept ahead of it; the end where no later line can be
    /// selected.
    #[inline(never)]
    fn next_wanted(&self, config: &Config, region: Option<Region>) -> usize {
        let next = match region {
            Some(region) if config.invert => region.last + 1,
            None if !config.invert => self
                .regions
                .get(self.region_at)
                .map_or(self.lines.len(), |region| region.first),
            _ => self.lines.len(),
        };
        if config.context() {
            next.saturating_sub(config.context_before)
        } else {
            next
        }
    }
    /// The plan is past every line it can still print: past the last
    /// selected line once --max-count is reached with no after-context
    /// pending, or past the line --stop-on-nonmatch stops at.
    #[inline(never)]
    fn planned_all(&self, config: &Config, selected: u64, after: u64) -> bool {
        if config.max_count.is_some_and(|limit| selected >= limit) {
            let last = if config.invert {
                self.last_selected
            } else {
                self.regions.get(self.kept - 1).map(|region| region.last)
            };
            if last.is_some_and(|last| self.plan_at > last) && (after == 0 || config.passthru) {
                return true;
            }
        }
        self.stop_at.is_some_and(|stop| self.plan_at > stop)
    }
    fn prepare(&mut self, config: &Config, budget: &mut usize) -> bool {
        if self.stage >= 2 {
            return true;
        }
        if self.stage == 0 {
            let crlf = config.crlf && !config.null_data;
            if !self
                .scan
                .scan(&self.data, config.terminator(), crlf, budget)
            {
                return false;
            }
            let Some(lines) = self.scan.finish(self.data.len(), budget) else {
                return false;
            };
            self.lines = Arc::new(lines);
            self.stage = 1;
        }
        while self.match_at < self.matches.len() && *budget > 0 {
            if !self.regions.reserve(1, budget) || *budget == 0 {
                return false;
            }
            let mat = &self.matches[self.match_at];
            if self.lines.is_empty()
                || mat.start >= self.data.len() && self.data.last() == Some(&config.terminator())
            {
                self.match_at = self.matches.len();
                break;
            }
            let first = self.line_at(mat.start);
            let last = self.line_at(mat.end.max(mat.start + 1).saturating_sub(1));
            if config.stop_on_nonmatch && !config.invert && self.stop_at.is_none() {
                if let Some(previous) = self.regions.last().filter(|region| region.last + 1 < first)
                {
                    self.stop_at = Some(previous.last + 1);
                    self.stop_region = Some(self.regions.len());
                }
            }
            if self.regions.last().is_some_and(|region| {
                region.last >= first
                    || !config.record_context && region.last.saturating_add(1) == first
            }) {
                let region = self.regions.values.last_mut().unwrap();
                region.last = region.last.max(last);
                region.to = self.match_at + 1;
            } else {
                self.regions.values.push(Region {
                    first,
                    last,
                    from: self.match_at,
                    to: self.match_at + 1,
                });
            }
            self.match_at += 1;
            *budget -= 1;
        }
        if self.match_at < self.matches.len() {
            return false;
        }
        self.stage = 2;
        true
    }
    /// Look through `lines`, which a summary counts, for a NUL, and say
    /// whether it ends the search: that of a walked file, which ripgrep then
    /// prints no count or listing for.
    fn quits(&self, lines: Range<usize>, binary: Binary, tally: &mut Tally) -> bool {
        if binary == Binary::Text || lines.is_empty() {
            return false;
        }
        if tally.nul.is_none() {
            let start = self.lines.get(lines.start).start;
            let end = self.lines.get(lines.end - 1).full_end;
            let nul = memchr::memchr(0, &self.data[start..end]);
            tally.nul = nul.map(|at| (start + at) as u64);
        }
        tally.skipped = tally.nul.is_some() && binary == Binary::Quit;
        tally.skipped
    }

    /// The first line past the regions counted so far.
    fn uncounted(&self) -> usize {
        let last = self.summary_at.checked_sub(1);
        last.map_or(0, |at| self.regions[at].last + 1)
    }

    /// Count the lines and matches of `region`, or one line that has none.
    fn tally(&self, region: Option<Region>, tally: &mut Tally) {
        let Some(region) = region else {
            tally.matched_lines += 1;
            return;
        };
        let omitted = self
            .matches
            .get(region.to.saturating_sub(1))
            .is_some_and(|m| m.start == self.data.len() && m.end == m.start);
        tally.matched_lines += (region.last - region.first + 1) as u64;
        tally.matches += (region.to - region.from - usize::from(omitted)) as u64;
    }

    fn count(
        &mut self,
        config: &Config,
        binary: Binary,
        tally: &mut Tally,
        count: &mut u64,
        budget: &mut usize,
    ) -> bool {
        if self.summary_at == 0 {
            if let Some(end) = self.stop_region {
                self.regions.values.truncate(end);
            }
        }
        let limit = config
            .max_count
            .and_then(|n| usize::try_from(n).ok())
            .unwrap_or(usize::MAX);
        // A listing ends at the first match, whose lines are looked through.
        let lists = (config.quiet || config.files_only) && !config.counts();
        while self.summary_at < self.regions.len() && *budget > 0 {
            let region = self.regions[self.summary_at];
            let kept = !config.invert
                && (if config.summary() && !config.record_context {
                    tally.matches < limit as u64
                } else {
                    self.summary_at < limit
                });
            let lines = if config.invert {
                self.uncounted()..region.first
            } else if kept && !(lists && self.kept > 0) {
                region.first..region.last + 1
            } else {
                0..0
            };
            if config.summary() && self.quits(lines, binary, tally) {
                return true;
            }
            self.covered += region.last - region.first + 1;
            if kept {
                self.kept += 1;
                self.tally(Some(region), tally);
            }
            self.summary_at += 1;
            *budget -= 1;
        }
        if self.summary_at < self.regions.len() {
            return false;
        }
        let rest = if config.invert && config.summary() {
            self.uncounted()..self.lines.len()
        } else {
            0..0
        };
        if self.quits(rest, binary, tally) {
            return true;
        }
        let units = if config.invert {
            self.lines.len().saturating_sub(self.covered)
        } else {
            self.regions.len()
        };
        if config.invert {
            self.kept = units.min(limit);
        }
        self.remaining = self.kept;
        // A summary counts the matches in the lines, which -v leaves none.
        tally.selected =
            self.kept > 0 && (config.record_context || !config.summary() || tally.matches > 0);
        if config.invert {
            tally.matched_lines = self.kept as u64;
        }
        *count = if config.record_context {
            if config.invert {
                if config.only_matching && config.count_only {
                    0
                } else {
                    self.kept as u64
                }
            } else if config.count_matches || config.only_matching {
                tally.matches
            } else {
                tally.matched_lines
            }
        } else if config.invert {
            0
        } else {
            tally.matches
        };
        self.stage = 3;
        true
    }
    fn record(&self, index: usize, found: Range<usize>) -> Record {
        let line = self.lines.get(index);
        Record {
            data: self.data.clone(),
            content: line.start..line.end,
            full_end: line.full_end,
            number: index as u64 + 1,
            offset: line.start as u64,
            cr: line.cr,
            terminated: line.full_end > line.end + usize::from(line.cr),
            matches: self.matches.clone(),
            matched: !found.is_empty(),
            found,
        }
    }
}

struct Input {
    name: Arc<Vec<u8>>,
    label: Option<Vec<u8>>,
    notice_label: Option<Vec<u8>>,
    binary: Binary,
    /// The input is searched as a slice (`Haystack`), so a line is looked
    /// through for a NUL as it is printed.
    slice: bool,
    /// Where ripgrep's buffer starts in the read being searched.
    start: u64,
    tally: Tally,
    pending: Buffer<u8>,
    queued: VecDeque<u8>,
    record: Vec<u8>,
    scan: usize,
    record_end: Option<usize>,
    search: Option<Box<Search>>,
    scratch: Option<Box<Search>>,
    /// A line searched again to settle whether it is selected: its length
    /// and the matches it prints.
    selecting: Option<(usize, Matches)>,
    /// Whether that search has the line's terminator in view, as
    /// `Program::selects_with_terminator` asks of a matched line, rather
    /// than its CRLF, as `Program::cr_selects` asks of an unmatched one.
    selecting_with_terminator: bool,
    /// Whether the search is a selected line's second, with the byte before
    /// it in view.
    looking_back: bool,
    searching_number: u64,
    searching_offset: u64,
    searching_cr: bool,
    searching_terminated: bool,
    number: u64,
    offset: u64,
    count: u64,
    selected: u64,
    /// Leading context waits here until a selected job is ready.
    before: VecDeque<Record>,
    ready: Option<Job>,
    trailing: Option<Job>,
    jobs: VecDeque<Job>,
    pieces: VecDeque<Piece>,
    after: u64,
    /// The last line printed, and where it ends.
    last_printed: Option<u64>,
    printed: u64,
    /// Where the last line that counted as a match ends.
    matched: u64,
    stop_seen: bool,
    stop_armed: bool,
    /// The line an inverted --stop-on-nonmatch search passes over before it
    /// stops, context only where the input ends with it.
    passed: Option<Record>,
    finishing: bool,
    finalized: bool,
    done: bool,
    multi: Option<Multi>,
    /// The bytes at the front of `pending` whose lines are searched one by
    /// one before the next search of many lines: the one `next_line`
    /// stopped on, and those kept for before-context.
    line_by_line: usize,
    /// Bytes at the front of `line_by_line` already known to hold no match,
    /// kept for leading context or selected under --invert-match.
    clear: usize,
    /// The last line of `line_by_line` holds a match `next_line` found,
    /// and the output needs no more than that it does, so the line is
    /// taken as selected with no search of its own.
    known_match: bool,
    /// A multiline search's reads, kept as they came until `gather` copies
    /// them into one haystack, so the input is never held in a buffer that
    /// grows by copying itself.
    reads: VecDeque<Vec<u8>>,
    /// The haystack `gather` is making, and how far into the first read it
    /// has copied.
    gathered: Vec<u8>,
    gathered_at: usize,
    /// The input's size from `begin`, until `gather` makes the haystack
    /// that big.
    size: Option<usize>,
    /// The lines found so far in `gathered`.
    lines: LineScan,
}

/// What a pass over the lines ahead did.
enum Passed {
    /// It passed lines that hold no match, the ones it read before the
    /// budget ran out among them, or found the next that may.
    Lines,
    /// No whole line is in reach; the next line is searched alone.
    Short,
}

/// A line `next_line` confirmed: the lines from `clear` to it hold no
/// match, `at` is a byte on it, and it ends, past its terminator, at `end`.
struct Confirmed {
    clear: usize,
    at: usize,
    end: usize,
}

/// What `print_lines` passed: `used` bytes, `hits` lines of them printed,
/// the last of which ends at `last`.
struct PrintedLines {
    used: usize,
    last: usize,
    hits: u64,
}

/// Hand each confirmed line of a bounded window to `take` without making a
/// record of it, until `take` refuses one. Leave that line, a candidate or
/// an unfinished search to the ordinary matcher. With how far into `lines`
/// the lines passed reach.
#[inline(always)]
fn walk_confirmed_lines(
    program: &Program,
    finder: &mut LineFinder,
    lines: &[u8],
    terminator: u8,
    mut found: NextLine,
    budget: &mut usize,
    mut take: impl FnMut(Confirmed, &mut usize) -> bool,
) -> usize {
    let mut used = 0;
    loop {
        match found {
            NextLine::Match(at) => {
                let at = used + at;
                let end = memchr::memchr(terminator, &lines[at..])
                    .map_or(lines.len(), |end| at + end + 1);
                let line = Confirmed {
                    clear: used,
                    at,
                    end,
                };
                if !take(line, budget) {
                    break;
                }
                used = end;
            }
            NextLine::None => {
                used = lines.len();
                break;
            }
            NextLine::Candidate(_) | NextLine::Paused(_) => break,
        }
        if used == lines.len() || used >= *budget {
            break;
        }
        found = program.next_line(finder, &lines[used..], terminator, budget);
    }
    *budget = budget.saturating_sub(used);
    used
}

impl Input {
    fn new(begin: Begin, config: &Config) -> Self {
        Self {
            name: Arc::new(begin.name),
            notice_label: begin.label.clone(),
            label: if config.heading && !config.summary() {
                None
            } else {
                begin.label
            },
            binary: begin.binary_mode,
            slice: false,
            start: 0,
            tally: Tally::default(),
            pending: Buffer::new(),
            queued: VecDeque::new(),
            record: Vec::new(),
            scan: 0,
            record_end: None,
            search: None,
            scratch: None,
            selecting: None,
            selecting_with_terminator: false,
            looking_back: false,
            searching_number: 0,
            searching_offset: 0,
            searching_cr: false,
            searching_terminated: false,
            number: 0,
            offset: 0,
            count: 0,
            selected: 0,
            before: VecDeque::new(),
            ready: None,
            trailing: None,
            jobs: VecDeque::new(),
            pieces: VecDeque::new(),
            after: 0,
            last_printed: None,
            printed: 0,
            matched: 0,
            stop_seen: false,
            stop_armed: false,
            passed: None,
            finishing: false,
            finalized: false,
            done: config.max_count == Some(0),
            multi: None,
            line_by_line: 0,
            clear: 0,
            known_match: false,
            reads: VecDeque::new(),
            gathered: Vec::new(),
            gathered_at: 0,
            size: begin.size.and_then(|size| usize::try_from(size).ok()),
            lines: LineScan::default(),
        }
    }

    /// Make one haystack of a multiline search's reads, a budget's worth a
    /// call, each read freed once it is copied and the lines of what is
    /// copied found while it is fresh. With the size `begin` gave, the
    /// haystack is made that big at the first read and takes each read as
    /// it comes; a read past that size hands what it holds back to the
    /// front of the reads. Otherwise the reads wait for the end of the
    /// input, where one haystack is made for them all, or a lone read is
    /// the haystack as it stands. True once no read is left that can be
    /// copied yet.
    #[inline(never)]
    fn gather(&mut self, config: &Config, budget: &mut usize) -> bool {
        let terminator = config.terminator();
        let crlf = config.crlf && !config.null_data;
        loop {
            if !self.lines.scan(&self.gathered, terminator, crlf, budget) {
                return false;
            }
            let Some(read) = self.reads.front() else {
                return true;
            };
            if self.gathered_at == 0 && read.len() > self.gathered.capacity() - self.gathered.len()
            {
                if !self.gathered.is_empty() {
                    self.reads.push_front(std::mem::take(&mut self.gathered));
                    continue;
                }
                if self.size.is_none() && !self.finishing {
                    return true;
                }
                let total = self.reads.iter().map(Vec::len).sum::<usize>();
                if let Some(size) = self.size.take() {
                    if self.gathered.try_reserve_exact(size.max(total)).is_ok() {
                        continue;
                    }
                }
                if !self.finishing {
                    return true;
                }
                if self.reads.len() == 1 {
                    self.gathered = self.reads.pop_front().expect("one read is held");
                } else {
                    self.gathered = Vec::with_capacity(total);
                }
                continue;
            }
            if *budget == 0 {
                return false;
            }
            let end = read.len().min(self.gathered_at.saturating_add(*budget));
            self.gathered
                .extend_from_slice(&read[self.gathered_at..end]);
            *budget -= end - self.gathered_at;
            self.gathered_at = end;
            if end == read.len() {
                self.reads.pop_front();
                self.gathered_at = 0;
            }
        }
    }

    /// Reads wait to be copied into a haystack made at the size `begin`
    /// gave, or lines of what it holds wait to be found, before the input
    /// ends.
    fn gathering(&self) -> bool {
        (self.gathered.capacity() > 0 || self.size.is_some()) && !self.reads.is_empty()
            || self.lines.at < self.gathered.len()
    }

    /// Consume complete lines, including a final unterminated one.
    fn advance(&mut self, bytes: usize, terminator: u8) -> u64 {
        let span = &self.pending[..bytes];
        let lines = memchr::memchr_iter(terminator, span).count() as u64
            + u64::from(span.last() != Some(&terminator));
        self.number += lines;
        self.offset += bytes as u64;
        self.tally.searched = self.offset;
        self.pending.consume(bytes);
        lines
    }

    /// Count the confirmed lines of `lines`, the front of what is pending.
    /// With how many bytes were passed and how many lines were confirmed.
    #[inline(never)]
    fn count_lines(
        config: &Config,
        program: &Program,
        finder: &mut LineFinder,
        lines: &[u8],
        found: NextLine,
        budget: &mut usize,
    ) -> (usize, u64) {
        let mut hits = 0;
        let count = |_: Confirmed, _: &mut usize| {
            hits += 1;
            true
        };
        let used = walk_confirmed_lines(
            program,
            finder,
            lines,
            config.terminator(),
            found,
            budget,
            count,
        );
        (used, hits)
    }

    /// Print the confirmed lines of `lines`, the front of what is pending,
    /// from where they lie, as `accept` prints a record of each. A line
    /// that does not fit what is left of the budget is left to its record,
    /// and so is one of a slice that holds a NUL, which `accept` hides.
    #[allow(clippy::too_many_arguments)]
    #[inline(never)]
    fn print_lines(
        &self,
        config: &Config,
        program: &Program,
        finder: &mut LineFinder,
        lines: &[u8],
        found: NextLine,
        out: &mut Vec<u8>,
        budget: &mut usize,
    ) -> PrintedLines {
        let terminator = config.terminator();
        let guarded = self.guarded();
        let mut hits = 0;
        let mut last = 0;
        let mut number = self.number;
        let print = |line: Confirmed, budget: &mut usize| {
            let start =
                line.clear + line_start(&lines[line.clear..], line.at - line.clear, terminator);
            let whole = &lines[start..line.end];
            if !config.whole_line_fits(&self.label, whole.len(), *budget)
                || guarded && memchr::memchr(0, whole).is_some()
            {
                return false;
            }
            if config.line_numbers {
                number += memchr::memchr_iter(terminator, &lines[line.clear..start]).count() as u64;
                number += 1;
            }
            let offset = self.offset + start as u64;
            config.write_whole_line(&self.label, whole, number, offset, out, budget);
            hits += 1;
            last = line.end;
            true
        };
        let used = walk_confirmed_lines(program, finder, lines, terminator, found, budget, print);
        PrintedLines { used, last, hits }
    }

    /// Move past what `print_lines` passed, with what `accept` notes of the
    /// last line it prints.
    fn pass_printed(&mut self, printed: PrintedLines, terminator: u8) {
        if printed.hits > 0 {
            self.advance(printed.last, terminator);
            self.last_printed = Some(self.number);
            self.printed = self.offset;
            self.matched = self.offset;
            self.selected += printed.hits;
            self.tally.selected = true;
        }
        if printed.used > printed.last {
            self.advance(printed.used - printed.last, terminator);
        }
    }

    /// Pass the lines ahead that hold no match, as grep-searcher's fast
    /// line search passes them: `next_line` reads as many whole lines as
    /// half the budget reaches at once, every line before the one it stops
    /// on counts as searched and unselected, and that one, with the
    /// `context_before` lines ahead of it, is left to be processed alone.
    /// Under --invert-match those lines are selected, so each is left to
    /// be taken alone, as unmatched with no search, as grep-searcher sinks
    /// the lines before the next match as inverted matches.
    /// A line it found a match on is taken as it stands when the output
    /// needs no more than that, as grep-searcher sinks a confirmed line.
    /// Where it stops on the first line it reached and that line needs a
    /// search of its own, every whole line held is searched alone, as each
    /// line was before, so lines that match one after another are not each
    /// read twice. Where the budget runs out first, the lines it read clear
    /// count as searched, and where it could not clear the first line, that
    /// line is searched alone, so every pass moves on.
    #[inline(never)]
    fn pass_lines(
        &mut self,
        config: &Config,
        program: &Program,
        finder: &mut LineFinder,
        out: &mut Vec<u8>,
        budget: &mut usize,
    ) -> Passed {
        let terminator = config.terminator();
        let pending: &[u8] = &self.pending;
        let reach = pending.len().min(*budget / 2);
        let window = if self.finishing && reach == pending.len() {
            reach
        } else {
            match memchr::memrchr(terminator, &pending[..reach]) {
                Some(at) => at + 1,
                None => return Passed::Short,
            }
        };
        if window == 0 {
            return Passed::Short;
        }
        let lines = &pending[..window];
        let found = program.next_line(finder, lines, terminator, budget);
        if config.prints_confirmed_lines() && self.tally.nul.is_none() {
            let printed = self.print_lines(config, program, finder, lines, found, out, budget);
            if printed.used > 0 {
                self.pass_printed(printed, terminator);
                return Passed::Lines;
            }
        }
        if config.counts_lines() && !(self.slice && self.binary == Binary::Quit) {
            let (used, hits) = Self::count_lines(config, program, finder, lines, found, budget);
            if used > 0 {
                let lines = self.advance(used, terminator);
                let selected = if config.invert { lines - hits } else { hits };
                self.count += selected;
                self.selected += selected;
                self.tally.selected |= selected > 0;
                return Passed::Lines;
            }
        }
        let (clear, alone, known) = match found {
            NextLine::Paused(at) => match line_start(pending, at.min(window - 1), terminator) {
                0 => (
                    0,
                    memchr::memchr(terminator, pending).map_or(pending.len(), |i| i + 1),
                    false,
                ),
                start => (start, start, false),
            },
            NextLine::None => (window, window, false),
            NextLine::Match(at) | NextLine::Candidate(at) => {
                let start = line_start(pending, at, terminator);
                let end = memchr::memchr(terminator, &pending[at..])
                    .map_or(pending.len(), |i| at + i + 1);
                let known = matches!(found, NextLine::Match(_)) && !config.needs_every_match();
                if start == 0 && !known {
                    let held = if self.finishing {
                        pending.len()
                    } else {
                        memchr::memrchr(terminator, pending).map_or(window, |at| at + 1)
                    };
                    (0, held.max(end), false)
                } else {
                    (start, end, known)
                }
            }
        };
        let mut skip = if config.invert { 0 } else { clear };
        if config.context() {
            for _ in 0..config.context_before {
                if skip == 0 {
                    break;
                }
                skip = line_start(pending, skip - 1, terminator);
            }
        }
        if skip > 0 {
            self.advance(skip, terminator);
        }
        self.line_by_line = alone - skip;
        self.clear = clear - skip;
        self.known_match = known;
        Passed::Lines
    }

    /// Take the line just searched, as `accept` takes it, and keep its
    /// bytes for the next line. With the matches `accept` leaves unused.
    #[inline(always)]
    fn take_line(
        &mut self,
        mut data: Vec<u8>,
        mut matches: Matches,
        matched: bool,
        config: &Config,
        out: &mut Vec<u8>,
        budget: &mut usize,
    ) -> Option<Matches> {
        let content = data.len();
        if self.searching_cr {
            data.push(b'\r');
        }
        if self.searching_terminated {
            data.push(config.terminator());
        }
        if !self.searching_terminated
            && !self.searching_cr
            && matches
                .last()
                .is_some_and(|m| m.start == content && m.end == content)
        {
            matches.pop();
        }
        let count = matches.len();
        let full_end = data.len();
        let record = OwnedRecord {
            data,
            content: 0..content,
            full_end,
            number: self.searching_number,
            offset: self.searching_offset,
            cr: self.searching_cr,
            terminated: self.searching_terminated,
            matches,
            found: 0..count,
            matched,
        };
        let Record {
            mut data, matches, ..
        } = self.accept(record, config, out, budget)?;
        debug_assert!(self.record.is_empty());
        data.clear();
        if data.capacity() <= INPUT_LIMIT && data.capacity() > self.record.capacity() {
            self.record = data;
        }
        Some(matches)
    }
    /// Whether the line being searched ends in a lone LF that the program
    /// selects lines with.
    fn searching_lone_lf(&self, program: &Program) -> bool {
        program.lone_lf_selects() && self.searching_terminated && !self.searching_cr
    }
    /// A search of `data` on the last finished search's automata and
    /// tables, when one is held, so a tree of small files builds them once.
    fn search_of(&mut self, program: &Program, data: Vec<u8>, all: bool) -> Box<Search> {
        match self.scratch.take() {
            Some(mut scratch) => {
                scratch.reset(data, all);
                scratch
            }
            None => Box::new(program.start(data, all)),
        }
    }
    /// Whether nothing is pending or queued, so a read can become the
    /// pending bytes as it is.
    fn fresh(&self) -> bool {
        self.pending.values.capacity() == 0
            && self.pending.previous.is_none()
            && self.queued.is_empty()
    }

    fn append(&mut self, input: &[u8]) {
        if self.fresh() {
            self.pending.values = input.to_vec();
            return;
        }
        if self.pending.previous.is_none()
            && self.queued.is_empty()
            && self
                .pending
                .values
                .capacity()
                .saturating_sub(self.pending.values.len())
                >= input.len()
        {
            self.pending.values.extend_from_slice(input);
            return;
        }
        if self.pending.previous.is_none() && self.queued.is_empty() {
            // A feed can precede drain. The copy below retires the old
            // allocation at twice what each feed brings, so what arrives
            // while it runs is under half the bytes held, and the queue
            // holds it without a per-chunk allocation.
            let capacity = (self.pending.len() / 2).saturating_add(INPUT_LIMIT);
            if self.queued.capacity() < capacity {
                self.queued = VecDeque::with_capacity(capacity);
            }
            self.pending.reserve(INPUT_LIMIT, &mut 0);
        }
        debug_assert!(self.queued.capacity() - self.queued.len() >= input.len());
        self.queued.extend(input);
        self.collect(&mut (input.len() * 2 + WORK));
    }

    fn collect(&mut self, budget: &mut usize) -> bool {
        if !self.pending.reserve(0, budget) {
            return false;
        }
        while !self.queued.is_empty() && *budget > 0 {
            let bytes = self.queued.as_slices().0;
            let copied = self.pending.append(bytes, budget);
            self.queued.drain(..copied);
        }
        let collected = self.pending.previous.is_none() && self.queued.is_empty();
        if collected && self.queued.capacity() > INPUT_LIMIT {
            self.queued = VecDeque::new();
        }
        collected
    }

    fn notice(&self) -> Vec<u8> {
        let mut out = Vec::new();
        if let Some(label) = &self.notice_label {
            out.extend_from_slice(label);
            out.extend_from_slice(b": ");
        }
        let said = match self.binary {
            Binary::Quit => "WARNING: stopped searching binary file after match",
            _ => "binary file matches",
        };
        out.extend_from_slice(
            format!(
                "{said} (found \"\\0\" byte around offset {})\n",
                self.tally.nul.unwrap_or(0)
            )
            .as_bytes(),
        );
        out
    }
    fn listed(&mut self, config: &Config) {
        if !config.quiet && self.tally.selected == config.files_only {
            self.pieces
                .push_back(Piece::slice(self.name.clone(), 0..self.name.len()));
            self.pieces.push_back(Piece::Literal(if config.null {
                b"\0"
            } else {
                config.end()
            }));
        }
    }
    fn finalize(&mut self, config: &Config) {
        if self.finalized {
            return;
        }
        self.finalized = true;
        if let Some(offset) = self.tally.nul.filter(|_| self.slice) {
            self.tally.searched = self.tally.searched.min(offset);
        }
        if config.max_count == Some(0) || self.tally.skipped || self.tally.error.is_some() {
            return;
        }
        if config.files_only || config.files_without_match || config.quiet {
            self.listed(config);
        } else if config.count_only || config.count_matches {
            if self.tally.selected || config.include_zero {
                let mut head = Vec::new();
                if let Some(label) = &self.label {
                    head.extend_from_slice(label);
                    head.push(if config.null { 0 } else { b':' });
                }
                decimal(self.count, false, 0, &mut head);
                head.extend_from_slice(config.end());
                self.pieces.push_back(Piece::bytes(head));
            }
        } else if self.tally.selected && self.tally.nul.is_some() && !config.json {
            self.tally.binary = self.last_printed.is_none();
            self.pieces.push_back(Piece::bytes(self.notice()));
        }
    }
    /// Whether every -o piece of `record`, each with the most its head and
    /// ending can take, fits in `budget`, so the pieces are written whole.
    fn pieces_fit(&self, record: &OwnedRecord, config: &Config, budget: usize) -> bool {
        let head = self
            .label
            .as_ref()
            .map_or(0, Vec::len)
            .saturating_add(config.field_match_separator.len().saturating_mul(4))
            .saturating_add(64);
        record.matches[record.found.clone()]
            .iter()
            .try_fold(0usize, |total, mat| {
                let piece = mat.end.min(record.content.end) - mat.start.min(record.content.end);
                total
                    .checked_add(piece)?
                    .checked_add(head)
                    .filter(|&total| total <= budget)
            })
            .is_some()
    }

    /// Write each -o piece of `record` with its head and ending, as
    /// `LineJob` prints them through `Printed`, for pieces `pieces_fit`
    /// found fit.
    #[inline(never)]
    fn write_pieces(
        &mut self,
        record: &OwnedRecord,
        config: &Config,
        out: &mut Vec<u8>,
        budget: &mut usize,
    ) {
        let before = out.len();
        for mat in &record.matches[record.found.clone()] {
            let start = mat.start.min(record.content.end);
            let end = mat.end.min(record.content.end);
            let relative = (start - record.content.start) as u64;
            config.head(
                &self.label,
                true,
                record.number,
                Some(relative + 1),
                record.offset + relative,
                out,
            );
            out.extend_from_slice(&record.data[start..end]);
            out.extend_from_slice(config.end());
        }
        *budget -= out.len() - before;
        self.mark(record);
    }

    /// Write `record` replaced as `template` replaces it, the line or each
    /// -o piece with its head and ending, as `LineJob` prints them through
    /// `Replacement` and `Printed`, for a record `replaced_fits` found fit.
    #[inline(never)]
    fn write_replaced(
        &mut self,
        template: &Template,
        record: &OwnedRecord,
        config: &Config,
        out: &mut Vec<u8>,
        budget: &mut usize,
    ) {
        let before = out.len();
        let content = record.content.clone();
        let mut position = content.start;
        if config.only_matching {
            let mut replaced = 0;
            for index in record.found.clone() {
                let mat = record.matches[index];
                replaced += mat.start - position;
                position = mat.end;
                let relative = replaced as u64;
                config.head(
                    &self.label,
                    true,
                    record.number,
                    Some(relative + 1),
                    record.offset + relative,
                    out,
                );
                let start = out.len();
                template.write(&record.data, &record.matches, index, out);
                replaced += out.len() - start;
                out.extend_from_slice(config.end());
            }
        } else {
            let first = record.matches[record.found.start].start - content.start;
            config.head(
                &self.label,
                true,
                record.number,
                Some(first as u64 + 1),
                record.offset,
                out,
            );
            for index in record.found.clone() {
                let mat = record.matches[index];
                out.extend_from_slice(&record.data[position..mat.start]);
                template.write(&record.data, &record.matches, index, out);
                position = mat.end;
            }
            out.extend_from_slice(&record.data[position..content.end]);
            out.extend_from_slice(config.end());
        }
        let work = template.work(record.found.len()).unwrap_or(0);
        *budget -= (out.len() - before).max(work);
        self.mark(record);
    }

    /// Whether `record` replaced as `template` replaces it, with the most
    /// its heads and endings can take, fits in `budget`, so it is written
    /// whole: the line, or each -o piece. The template's `work` for every
    /// match must fit too, as the writer charges it.
    fn replaced_fits(
        &self,
        template: &Template,
        record: &OwnedRecord,
        config: &Config,
        budget: usize,
    ) -> bool {
        if template
            .work(record.found.len())
            .is_none_or(|work| work > budget)
        {
            return false;
        }
        let head = self
            .label
            .as_ref()
            .map_or(0, Vec::len)
            .saturating_add(config.field_match_separator.len().saturating_mul(4))
            .saturating_add(64);
        let heads = if config.only_matching {
            record.found.len()
        } else {
            1
        };
        record
            .found
            .clone()
            .try_fold(record.content.len(), |total, index| {
                let mat = record.matches[index];
                total
                    .checked_sub(mat.end - mat.start)?
                    .checked_add(template.len(&record.matches, index)?)
            })
            .and_then(|total| total.checked_add(heads.checked_mul(head)?))
            .is_some_and(|total| total <= budget)
    }

    fn hold(&mut self, record: OwnedRecord, config: &Config) -> Option<OwnedRecord> {
        if config.context() && config.context_before > 0 {
            self.keep(record.share(), config);
            None
        } else {
            Some(record)
        }
    }

    /// Keep a line for the group of the next one selected.
    fn keep(&mut self, record: Record, config: &Config) {
        if config.context_before > 0 {
            if self.before.len() == config.context_before {
                self.before.pop_front();
            }
            self.before.push_back(record);
        }
    }

    /// The separator between two groups, where lines lie between the last
    /// one printed and the group of the line `number` selects.
    fn separate(&mut self, number: u64, config: &Config) {
        let first = self.before.front().map_or(number, |record| record.number);
        if self.last_printed.is_some_and(|last| first > last + 1)
            && let Some(separator) = &config.context_separator
        {
            let mut out = separator.clone();
            out.extend_from_slice(config.end());
            self.pieces.push_back(Piece::bytes(out));
        }
    }

    /// Whether a NUL is known, or looked for in what is printed.
    fn guarded(&self) -> bool {
        self.binary != Binary::Text && (self.slice || self.tally.nul.is_some())
    }

    /// Whether `line` is printed on its own and holds no NUL, as nearly
    /// every one is.
    fn clean(&self, line: &[u8]) -> bool {
        self.tally.nul.is_none() && self.before.is_empty() && memchr::memchr(0, line).is_none()
    }

    /// End the search where a NUL keeps `line`, next to be printed, from the
    /// output, and say whether it still counts as a match; None prints it.
    ///
    /// ripgrep prints the lines ahead of a match first. One of them a NUL
    /// hides ends the search before the match is counted, so a file may end
    /// with no match, and no notice, after some of its lines.
    #[inline(never)]
    fn hidden(
        &mut self,
        line: &[u8],
        offset: u64,
        number: u64,
        selected: bool,
        config: &Config,
    ) -> Option<bool> {
        let mut nul = self.tally.nul;
        let quits = self.binary == Binary::Quit;
        let mut hides = |line: &[u8], offset: u64| {
            if nul.is_none() {
                nul = memchr::memchr(0, line).map(|at| offset + at as u64);
            }
            nul.is_some() && (quits || !config.json)
        };
        let ahead = if selected {
            let mut before = self.before.iter();
            before.position(|record| hides(record.line(), record.offset))
        } else {
            None
        };
        let hidden = ahead.is_some() || hides(line, offset);
        self.tally.nul = nul;
        if !hidden {
            return None;
        }
        self.done = true;
        let counted = selected && ahead.is_none() && !quits;
        if config.context() && (counted || !self.before.is_empty()) {
            self.separate(number, config);
        }
        if let Some(at) = ahead {
            self.before.truncate(at);
        }
        if selected && let Some(last) = self.before.pop_back() {
            self.ready = Some(Job::Line(LineJob::new(last, false)));
        }
        Some(counted)
    }

    /// Whether ripgrep's buffer holds text before the line being searched. A
    /// read fills it on from the last line that had ended, so the next one
    /// starts the buffer.
    fn follows(&self) -> bool {
        if self.slice {
            return self.searching_offset > 0;
        }
        self.searching_terminated && self.searching_offset > self.start
    }

    /// How far ripgrep says it searched where the search ended early: a
    /// slice to the end of its last match, or of the line it was at where
    /// each is searched alone, and none of the read of a file it reads.
    /// Under --invert-match it has found the next match by then, which lies
    /// past a NUL that ends the search.
    fn reached(&self, config: &Config) -> u64 {
        if !self.slice {
            return self.start;
        }
        let searched = self.tally.searched;
        let alone = config.looks_at_each_line() || config.stop_on_nonmatch && self.stop_seen;
        if config.invert && !alone && searched > 0 {
            self.tally.nul.unwrap_or(searched)
        } else if config.multiline || alone {
            searched
        } else {
            self.matched
        }
    }

    /// Look through a line of a slice that counts toward a summary for a
    /// NUL, and say whether it ends the search: that of a walked file, which
    /// ripgrep then prints no count or listing for.
    fn quits(&mut self, line: &[u8], offset: u64) -> bool {
        if self.tally.nul.is_none() {
            self.tally.nul = memchr::memchr(0, line).map(|at| offset + at as u64);
        }
        if self.tally.nul.is_none() || self.binary != Binary::Quit {
            return false;
        }
        self.matched = self.offset;
        self.tally.skipped = true;
        self.tally.selected = false;
        self.done = true;
        true
    }

    /// Count a selected line that holds `found` matches.
    fn select(&mut self, found: usize, config: &Config) {
        self.selected += 1;
        self.tally.selected = true;
        self.total(found, config);
    }

    /// Add a line that holds `found` matches to the totals, one past the
    /// limit that prints as context too.
    fn total(&mut self, found: usize, config: &Config) {
        self.matched = self.offset;
        if config.counts() {
            self.tally.matched_lines += 1;
            if !config.invert {
                self.tally.matches += found as u64;
            }
        }
    }

    fn mark<D, M>(&mut self, record: &Record<D, M>) {
        self.last_printed = Some(record.number);
        self.printed = record.offset + (record.full_end - record.content.start) as u64;
    }

    fn schedule(&mut self, record: Record, selected: bool) {
        self.mark(&record);
        self.jobs
            .push_back(Job::Line(LineJob::new(record, selected)));
        debug_assert!(self.jobs.len() <= 2);
    }
    fn accept(
        &mut self,
        record: OwnedRecord,
        config: &Config,
        out: &mut Vec<u8>,
        budget: &mut usize,
    ) -> Option<OwnedRecord> {
        let hit = record.hit(config.invert);
        self.passed = None;
        if hit
            && config.summary()
            && self.slice
            && self.binary != Binary::Text
            && self.quits(record.line(), record.offset)
        {
            return Some(record);
        }
        if config.quiet || config.files_only || config.files_without_match {
            if hit {
                self.select(record.found.len(), config);
                self.stop_seen = true;
                self.stop_armed |= config.stops_at_once();
                self.done = if config.counts() {
                    config.max_count.is_some_and(|n| self.selected >= n)
                } else {
                    config.quiet || !(config.pcre && config.files_without_match)
                };
            } else if self.stop_armed {
                self.done = true;
            } else {
                self.stop_armed = config.stop_on_nonmatch && self.stop_seen;
            }
            return Some(record);
        }
        let selecting = config.max_count.is_none_or(|n| self.selected < n);
        if self.guarded()
            && !config.summary()
            && (hit && selecting || config.passthru || self.after > 0)
            && !self.clean(record.line())
            && let Some(counted) = self.hidden(
                record.line(),
                record.offset,
                record.number,
                hit && selecting,
                config,
            )
        {
            if counted {
                self.select(record.found.len(), config);
            }
            return Some(record);
        }
        if !hit && self.stop_armed {
            let unused = if !config.count_only
                && !config.count_matches
                && (config.passthru || self.after > 0)
            {
                self.schedule(record.share(), false);
                None
            } else {
                Some(record)
            };
            self.done = true;
            return unused;
        }
        if !hit && config.stop_on_nonmatch && self.stop_seen && !self.stop_armed {
            self.stop_armed = true;
            if config.invert && self.after > 0 {
                let record = record.share();
                self.passed = Some(record.clone());
                self.keep(record, config);
                return None;
            }
            return self.hold(record, config);
        }
        let unused = if hit && selecting {
            self.stop_seen = true;
            self.stop_armed |= config.stops_at_once();
            self.select(record.found.len(), config);
            if config.count_only || config.count_matches {
                self.count += if !config.invert && (config.count_matches || config.only_matching) {
                    record.found.len() as u64
                } else if config.invert && config.only_matching && config.count_only {
                    0
                } else {
                    1
                };
                Some(record)
            } else if config.prints_whole_lines()
                && config.whole_line_fits(&self.label, record.data.len(), *budget)
            {
                config.write_whole_line(
                    &self.label,
                    &record.data,
                    record.number,
                    record.offset,
                    out,
                    budget,
                );
                self.mark(&record);
                Some(record)
            } else if config.only_matching
                && !config.context()
                && !config.json
                && !config.trim
                && config.max_columns.is_none()
                && !config.crlf
                && !config.vimgrep
                && !config.invert
                && config.replace.is_none()
                && !record.found.is_empty()
                && self.pieces_fit(&record, config, *budget)
            {
                self.write_pieces(&record, config, out, budget);
                Some(record)
            } else if let Some(template) = config.template.as_ref().filter(|template| {
                !config.context()
                    && !config.json
                    && !config.trim
                    && config.max_columns.is_none()
                    && !config.crlf
                    && !config.vimgrep
                    && !config.invert
                    && !record.found.is_empty()
                    && self.replaced_fits(template, &record, config, *budget)
            }) {
                self.write_replaced(template, &record, config, out, budget);
                Some(record)
            } else if config.context() {
                self.separate(record.number, config);
                self.ready = Some(Job::Line(LineJob::new(record.share(), true)));
                self.after = config.context_after;
                None
            } else {
                self.schedule(record.share(), true);
                None
            }
        } else if config.passthru && !config.summary() {
            if !selecting {
                self.done = true;
                return Some(record);
            }
            self.schedule(record.share(), false);
            None
        } else if self.after > 0 {
            self.after -= 1;
            if hit {
                self.total(record.found.len(), config);
            }
            self.schedule(record.share(), hit);
            None
        } else {
            self.hold(record, config)
        };
        if config.max_count.is_some_and(|n| self.selected >= n) && self.after == 0 {
            self.done = true;
        }
        unused
    }
}

struct Rg {
    haystack: Option<Haystack>,
    ending: bool,
    config: Config,
    program: Program,
    input: Option<Input>,
    /// What passes the lines that hold no match many at a time, kept from
    /// one input to the next; None where every line is searched alone, as
    /// grep-searcher searches them for an inverted, passthru or
    /// stop-on-nonmatch search, or a pattern that `searches_many_lines`
    /// does not hold for.
    finder: Option<LineFinder>,
}

pub(crate) fn open(config: &[u8]) -> Result<Box<dyn Stream>, StreamError> {
    Ok(Box::new(Rg::new(config)?))
}

impl Rg {
    fn new(config: &[u8]) -> Result<Self, StreamError> {
        let mut config: Config = parse_config(config)?;
        let patterns = config.patterns.as_slice();
        let options = Options {
            capture_requirement: if !config.summary()
                && !config.json
                && config
                    .replace
                    .as_ref()
                    .is_some_and(|template| template.contains(&b'$'))
            {
                CaptureRequirement::All
            } else {
                CaptureRequirement::WholeMatch
            },
            ignore_case: config.ignore_case,
            smart_case: config.smart_case,
            unicode: config.unicode,
            multiline: config.multiline,
            dotall: config.multiline && config.multiline_dotall,
            crlf: config.crlf,
            whole_word: config.whole_word,
            line_regexp: config.line_regexp,
            fixed: config.fixed_string,
            null_data: config.null_data,
            ban_nul: config.ban_nul,
            regex_size_limit: config.regex_size_limit,
            dfa_size_limit: config.dfa_size_limit,
        };
        let program = match config.engine {
            _ if patterns.is_empty() => Program::with_options(patterns, options)?,
            Engine::Default => Program::with_options(patterns, options).map_err(suggest_pcre2)?,
            Engine::Pcre2 => Program::pcre(&pcre_patterns(patterns, options.fixed), options)?,
            Engine::Auto => match Program::with_options(patterns, options) {
                Ok(program) => program,
                Err(refused) => Program::pcre(&pcre_patterns(patterns, options.fixed), options)
                    .map_err(|pcre| both_refused(&refused, &pcre))?,
            },
        };
        config.multiline = program.is_multiline();
        config.record_context = program.uses_record_context();
        config.pcre = program.runs_pcre();
        if config.json {
            config.context_separator = None;
        }
        config.max_capture_name = program
            .capture_names()
            .map(|(name, _)| name.len())
            .max()
            .unwrap_or(0);
        config.template = config
            .replace
            .clone()
            .map(|bytes| Template::new(bytes, &program, config.max_capture_name));
        let finder =
            (program.searches_many_lines() && !config.passthru && !config.stop_on_nonmatch)
                .then(|| program.line_finder());
        Ok(Rg {
            haystack: None,
            ending: false,
            config,
            program,
            input: None,
            finder,
        })
    }
}

/// The default engine's refusal, naming the engine that takes what it lacks.
fn suggest_pcre2(mut refused: StreamError) -> StreamError {
    if refused.message.contains("look-around") || refused.message.contains("backreferences") {
        refused.message.push_str(
            "\n\nConsider enabling PCRE2 with the --pcre2 flag, which can handle \
             backreferences\nand look-around.",
        );
    }
    refused
}

/// --engine auto's refusal of a pattern that neither engine takes.
fn both_refused(default: &StreamError, pcre: &StreamError) -> StreamError {
    let rule = "~".repeat(79);
    StreamError::new(format!(
        "regex could not be compiled with either the default regex engine or with PCRE2.\n\n\
         default regex engine error:\n{rule}\n{}\n{rule}\n\n\
         PCRE2 regex engine error:\n{}",
        default.message, pcre.message
    ))
}

/// The patterns PCRE2 is handed: under -F each literal escaped, every
/// ASCII character but a letter or digit behind a backslash.
fn pcre_patterns(patterns: &[String], fixed: bool) -> Vec<String> {
    if !fixed {
        return patterns.to_vec();
    }
    patterns
        .iter()
        .map(|pattern| {
            let mut out = String::with_capacity(pattern.len());
            for ch in pattern.chars() {
                if ch.is_ascii() && !ch.is_ascii_alphanumeric() {
                    out.push('\\');
                }
                out.push(ch);
            }
            out
        })
        .collect()
}

impl Rg {
    fn search_metadata(&self) -> SearchMetadata {
        let config = &self.config;
        if config.patterns.is_empty() {
            return SearchMetadata::default();
        }
        let patterns = || config.patterns.iter().map(String::as_str);
        let word = config.whole_word || config.line_regexp;
        let unicode_word = config.unicode || config.line_regexp;
        let pcre = self.program.runs_pcre();
        let ignore_case = config.ignore_case
            || (!pcre
                && config.smart_case
                && !patterns().any(|pattern| pattern.chars().any(char::is_uppercase)));
        // A line index cannot rule out a match spanning a line boundary.
        let mut containing = self
            .program
            .required_terms
            .as_ref()
            .filter(|hints| !hints.texts.iter().any(|text| text.contains('\n')))
            .cloned();
        if pcre {
            containing = SearchHints::containing_words(
                patterns(),
                config.fixed_string,
                word,
                ignore_case,
                config.unicode,
            )
            .or(containing);
        }
        let grouped = if config.fixed_string {
            SearchHints::literals(patterns(), word, ignore_case)
        } else if patterns().flat_map(|p| p.split('|')).all(verbatim_regex) {
            SearchHints::literals(patterns().flat_map(|p| p.split('|')), word, ignore_case)
        } else {
            None
        };
        let mut metadata = SearchMetadata::for_index(grouped, containing, unicode_word);
        metadata.outer_ignore_case = self.program.outer_ignore_case;
        metadata
    }

    fn search_busy(&self) -> bool {
        self.input.as_ref().is_some_and(|state| {
            state.pending.previous.is_some()
                || !state.queued.is_empty()
                || !state.pieces.is_empty()
                || !state.jobs.is_empty()
                || state.ready.is_some()
                || state.trailing.is_some()
                || state.search.is_some()
                || state.multi.is_some() && !state.done
                || self.config.multiline && !state.done && state.gathering()
                || !state.done
                    && (!self.config.multiline
                        && (state.scan < state.pending.len() || state.record_end.is_some())
                        || state.finishing)
                || state.finishing && !state.finalized
        })
    }
    fn drive(&mut self, out: &mut Vec<u8>) -> Result<(), StreamError> {
        if !self.search_busy() {
            let source = self
                .haystack
                .as_mut()
                .ok_or_else(|| StreamError::new("rg stream fed before begin"))?;
            let state = self.input.as_mut().expect("haystack has an input");
            if !state.done {
                let opened = source.open(state.printed);
                state.tally.nul = state.tally.nul.or(source.nul);
                state.slice = source.slice();
                state.start = source.start;
                if source.stopped {
                    // ripgrep then prints no count or listing for the file.
                    state.tally.skipped = source.untouched() || self.config.summary();
                    state.tally.selected &= !state.tally.skipped;
                    state.done = true;
                    self.ending = true;
                } else if opened && self.config.multiline {
                    source.hand(usize::MAX, |read| state.reads.push_back(read.into_owned()));
                } else if opened {
                    let limit = if state.fresh() { usize::MAX } else { BLOCK };
                    source.hand(limit, |read| match read {
                        // A file held whole to its first newline is not
                        // held twice.
                        Cow::Owned(read) => state.pending.values = read,
                        Cow::Borrowed(read) => state.append(read),
                    });
                }
            }
            if self.ending && (state.done || source.is_empty()) {
                state.finishing = true;
            }
        }
        self.step(out)
    }
    fn input(&mut self) -> Result<&mut Input, StreamError> {
        self.input
            .as_mut()
            .ok_or_else(|| StreamError::new("rg stream fed before begin"))
    }
    fn step(&mut self, out: &mut Vec<u8>) -> Result<(), StreamError> {
        let config = &self.config;
        let program = &self.program;
        let finder = &mut self.finder;
        let input = self
            .input
            .as_mut()
            .ok_or_else(|| StreamError::new("rg stream fed before begin"))?;
        let mut budget = WORK;
        while budget > 0 {
            if !input.collect(&mut budget) || budget == 0 {
                break;
            }
            if let Some(piece) = input.pieces.front_mut() {
                if !piece.poll(out, &mut budget) {
                    break;
                }
                input.pieces.pop_front();
                continue;
            }
            if let Some(job) = input.jobs.front_mut() {
                if job.poll(
                    config,
                    program,
                    &input.label,
                    &input.name,
                    &mut input.pieces,
                    &mut budget,
                ) {
                    input.jobs.pop_front();
                }
                budget = budget.saturating_sub(1);
                continue;
            }
            if input.ready.is_some()
                && let Some(record) = input.before.pop_front()
            {
                input.schedule(record, false);
                budget -= 1;
                continue;
            }
            if let Some(job) = input.ready.take() {
                match &job {
                    Job::Line(line) => input.mark(&line.record),
                    Job::Region(region) => {
                        input.last_printed = Some(region.region.last as u64 + 1);
                    }
                }
                input.jobs.push_back(job);
                budget -= 1;
                continue;
            }
            if let Some(job) = input.trailing.take() {
                input.jobs.push_back(job);
                budget -= 1;
                continue;
            }
            if input.done {
                if input.finishing && !input.finalized {
                    input.tally.searched = input.reached(config);
                    input.finalize(config);
                }
                break;
            }
            if let Some(search) = input.search.as_mut() {
                if !search.step(program, &mut budget) || budget == 0 {
                    break;
                }
                budget -= 1;
                let mut search = input.search.take().unwrap();
                if search.exceeded() {
                    input.tally.error = Some("PCRE2: error matching: match limit exceeded");
                    input.done = true;
                    continue;
                }
                let mut matches = search.take_matches();
                let mut data = search.take_haystack();
                let mut selected = false;
                if std::mem::take(&mut input.looking_back) {
                    data.remove(0);
                    matches.skip(1);
                    selected = true;
                } else if program.looks_back()
                    && !config.invert
                    && !matches.is_empty()
                    && input.follows()
                    && config.needs_every_match()
                    && !(input.searching_lone_lf(program) && data.last() == Some(&b'\n'))
                {
                    input.looking_back = true;
                    data.insert(0, config.terminator());
                    search.recycle_matches(matches, INPUT_LIMIT);
                    search.reset_behind(data);
                    input.search = Some(search);
                    continue;
                } else if input.searching_lone_lf(program) {
                    // The line without its LF is searched only once the line
                    // is selected, for the matches it prints.
                    let selecting = data.last() == Some(&b'\n');
                    selected = !selecting || !matches.is_empty();
                    if selecting {
                        data.pop();
                        matches.clear();
                        if selected && config.needs_every_match() {
                            search.recycle_matches(matches, INPUT_LIMIT);
                            search.reset(data, true);
                            input.search = Some(search);
                            continue;
                        }
                    }
                } else if let Some((content, rendered)) = input.selecting.take() {
                    if input.selecting_with_terminator {
                        let selected = matches.first().is_some_and(|mat| mat.start <= content);
                        search.recycle_matches(matches, INPUT_LIMIT);
                        matches = if selected {
                            rendered
                        } else {
                            program.no_matches()
                        };
                    } else {
                        selected = !matches.is_empty();
                        matches = rendered;
                    }
                    data.truncate(content);
                } else if !config.multiline
                    && matches.is_empty()
                    && input.searching_cr
                    && input.searching_terminated
                    && program.cr_selects()
                    && !config.passthru
                {
                    input.selecting = Some((data.len(), matches));
                    input.selecting_with_terminator = false;
                    data.extend_from_slice(b"\r\n");
                    search.reset(data, false);
                    input.search = Some(search);
                    continue;
                } else if program.selects_with_terminator()
                    && !matches.is_empty()
                    && input.searching_terminated
                    && data.last() == Some(&b'\r')
                    && !config.passthru
                    && !(config.stop_on_nonmatch && input.stop_seen)
                {
                    input.selecting = Some((data.len(), matches));
                    input.selecting_with_terminator = true;
                    data.push(config.terminator());
                    search.reset(data, false);
                    input.search = Some(search);
                    continue;
                }
                if config.multiline {
                    input.multi = Some(Multi::new(data, matches, std::mem::take(&mut input.lines)));
                } else {
                    let matched = selected || !matches.is_empty();
                    if let Some(matches) =
                        input.take_line(data, matches, matched, config, out, &mut budget)
                    {
                        search.recycle_matches(matches, INPUT_LIMIT);
                    }
                }
                input.scratch = Some(search);
                continue;
            }
            let guarded = input.guarded();
            if let Some(multi) = input.multi.as_mut() {
                if !multi.prepare(config, &mut budget) {
                    break;
                }
                if multi.stage == 2 {
                    if !multi.count(
                        config,
                        input.binary,
                        &mut input.tally,
                        &mut input.count,
                        &mut budget,
                    ) {
                        break;
                    }
                    if config.summary() {
                        input.done = true;
                        continue;
                    }
                    if guarded {
                        // A line counts as it is printed, not before.
                        input.tally.selected = false;
                        input.tally.matches = 0;
                        input.tally.matched_lines = 0;
                    }
                }
                if multi.plan_at >= multi.lines.len() {
                    input.done = true;
                    continue;
                }
                let index = multi.plan_at;
                while multi.region_at < multi.regions.len()
                    && multi.regions[multi.region_at].last < index
                {
                    multi.region_at += 1;
                }
                let region = multi
                    .regions
                    .get(multi.region_at)
                    .copied()
                    .filter(|r| r.first <= index && index <= r.last);
                let selected = if config.invert {
                    region.is_none() && (multi.remaining > 0 || input.after > 0)
                } else {
                    region.is_some() && (multi.region_at < multi.kept || input.after > 0)
                };
                if config.invert && selected {
                    multi.remaining = multi.remaining.saturating_sub(1);
                }
                if let Some(next) = (!selected && !config.passthru && input.after == 0)
                    .then(|| multi.next_wanted(config, region))
                    .filter(|&next| next > index + 1)
                {
                    multi.plan_at = next;
                    if multi.planned_all(config, input.selected, input.after) {
                        input.done = true;
                    }
                    budget = budget.saturating_sub(1);
                    continue;
                }
                let line = multi.lines.get(index);
                let from = multi.matches.partition_point(|m| m.start < line.start);
                let to = multi
                    .matches
                    .partition_point(|m| m.end <= line.full_end)
                    .max(from);
                let mut record = multi.record(index, from..to);
                if config.record_context {
                    record.matched = region.is_some();
                    record.found = region.map_or(0..0, |region| region.from..region.to);
                    if !record.terminated
                        && !record.cr
                        && record.found.end > record.found.start
                        && multi.matches[record.found.end - 1].start == multi.data.len()
                    {
                        record.found.end -= 1;
                    }
                }
                multi.plan_at += 1;
                let printed = match region.filter(|_| selected && !config.record_context) {
                    Some(region) => line.start..multi.lines.get(region.last).full_end,
                    None => line.start..line.full_end,
                };
                let hidden = if guarded && (selected || config.passthru || input.after > 0) {
                    let data = multi.data.clone();
                    let (line, number) = (&data[printed], record.number);
                    input.hidden(line, record.offset, number, selected, config)
                } else {
                    None
                };
                let multi = input.multi.as_mut().expect("a haystack is planned");
                if hidden.unwrap_or(selected) {
                    input.tally.selected = true;
                    let past = config
                        .max_count
                        .is_some_and(|limit| input.selected >= limit);
                    if config.counts() && (guarded || past) {
                        multi.tally(region.filter(|_| !config.invert), &mut input.tally);
                    }
                }
                if hidden.is_some() {
                    continue;
                }
                if selected {
                    input.selected += 1;
                    if config.context() {
                        let first = input.before.front().map_or(record.number, |r| r.number);
                        if input.last_printed.is_some_and(|last| first > last + 1) {
                            if let Some(separator) = &config.context_separator {
                                let mut bytes = separator.clone();
                                bytes.extend_from_slice(config.end());
                                input.pieces.push_back(Piece::bytes(bytes));
                            }
                        }
                        input.after =
                            if config.max_count.is_some_and(|limit| input.selected > limit) {
                                input.after.saturating_sub(1)
                            } else {
                                config.context_after
                            };
                    }
                    if let Some(region) =
                        region.filter(|_| !config.invert && !config.record_context)
                    {
                        multi.plan_at = region.last + 1;
                        input.ready = Some(Job::Region(RegionJob::new(multi, region)));
                        if multi.region_at + 1 == multi.regions.len()
                            && input.after == 0
                            && (config.passthru || config.context_after > 0)
                            && config
                                .max_count
                                .is_some_and(|limit| input.selected >= limit)
                        {
                            input.trailing = Some(Job::Line(LineJob::new(
                                multi.record(region.first, 0..0),
                                false,
                            )));
                        }
                    } else {
                        input.ready = Some(Job::Line(LineJob::new(record, true)));
                    }
                } else if config.passthru || input.after > 0 {
                    input.after = input.after.saturating_sub(1);
                    if !config.invert
                        && !config.record_context
                        && input.after == 0
                        && !config.passthru
                        && config
                            .max_count
                            .is_some_and(|limit| input.selected >= limit)
                        && multi.region_at + 1 == multi.regions.len()
                    {
                        input.trailing = Some(Job::Line(LineJob::new(record.clone(), false)));
                    }
                    input.ready = Some(Job::Line(LineJob::new(record, false)));
                } else if config.context() && config.context_before > 0 {
                    if input.before.len() == config.context_before {
                        input.before.pop_front();
                    }
                    input.before.push_back(record);
                }
                if selected {
                    multi.last_selected = Some(multi.plan_at - 1);
                }
                if multi.planned_all(config, input.selected, input.after) {
                    input.done = true;
                }
                budget = budget.saturating_sub(1);
                continue;
            }
            if config.multiline {
                if !input.gather(config, &mut budget) {
                    break;
                }
                if input.finishing {
                    let data = std::mem::take(&mut input.gathered);
                    input.tally.searched = data.len() as u64;
                    let mut search = input.search_of(program, data, true);
                    search.line_end = config.invert.then(|| config.terminator());
                    input.search = Some(search);
                    continue;
                }
                break;
            }
            if let Some(finder) = finder.as_mut().filter(|_| {
                input.record_end.is_none()
                    && input.scan == 0
                    && input.line_by_line == 0
                    && input.after == 0
            }) {
                match input.pass_lines(config, program, finder, out, &mut budget) {
                    Passed::Lines => continue,
                    Passed::Short => {}
                }
            }
            if input.record_end.is_none() {
                let end = input.pending.len().min(input.scan.saturating_add(budget));
                let scanned = if let Some(at) =
                    memchr::memchr(config.terminator(), &input.pending[input.scan..end])
                {
                    input.record_end = Some(input.scan + at);
                    at + 1
                } else {
                    end - input.scan
                };
                input.scan += scanned;
                budget -= scanned;
            }
            let terminated = input.record_end.is_some();
            if !terminated
                && !(input.finishing
                    && input.scan == input.pending.len()
                    && !input.pending.is_empty())
            {
                if input.finishing && input.pending.is_empty() {
                    if let Some(record) = input.passed.take() {
                        input.schedule(record, false);
                        continue;
                    }
                    input.done = true;
                    input.finalize(config);
                }
                break;
            }
            let end = input.record_end.unwrap_or(input.pending.len());
            let next = end + usize::from(terminated);
            let last = next == input.pending.len();
            let mut data = if input.pending.start == 0 && last {
                let mut data = input.pending.take();
                data.truncate(end);
                data
            } else {
                if input.record.capacity() == 0 {
                    input.record = Vec::with_capacity(next);
                }
                let start = input.record.len();
                let copied = (end - start).min(budget);
                input
                    .record
                    .extend_from_slice(&input.pending[start..start + copied]);
                budget -= copied;
                if start + copied < end {
                    break;
                }
                input.pending.consume(next);
                std::mem::take(&mut input.record)
            };
            let raw_len = data.len();
            let known = input.known_match && next == input.line_by_line;
            let clear = next <= input.clear;
            input.clear = input.clear.saturating_sub(next);
            input.line_by_line = input.line_by_line.saturating_sub(next);
            input.known_match &= input.line_by_line > 0;
            let cr = config.crlf && !config.null_data && data.last() == Some(&b'\r') && terminated;
            if cr {
                data.pop();
            }
            input.number += 1;
            input.searching_number = input.number;
            input.searching_offset = input.offset;
            input.searching_cr = cr;
            input.searching_terminated = terminated;
            input.offset += raw_len as u64 + u64::from(terminated);
            input.tally.searched = input.offset;
            input.scan = 0;
            input.record_end = None;
            if known || clear {
                input.take_line(data, program.no_matches(), known, config, out, &mut budget);
                continue;
            }
            let lone_lf = input.searching_lone_lf(program);
            if lone_lf {
                data.push(b'\n');
            }
            let all = config.needs_every_match() && !lone_lf;
            input.search = Some(input.search_of(program, data, all));
        }
        Ok(())
    }
}

impl Stream for Rg {
    fn begin(&mut self, config: &[u8]) -> Result<(), StreamError> {
        let begin: Begin = parse_config(config)?;
        self.haystack = Some(Haystack::new(
            begin.binary_mode,
            &begin.encoding,
            begin.origin,
            self.config.multiline,
            self.config.widest_context(),
            self.config.terminator(),
            self.program.looks_back(),
        )?);
        self.ending = false;
        // The last input's finished search carries its automata's states
        // and its tables over, so a tree of small files builds them once.
        let scratch = self.input.take().and_then(|input| input.scratch);
        let mut input = Input::new(begin, &self.config);
        input.scratch = scratch;
        self.input = Some(input);
        Ok(())
    }
    fn feed(&mut self, input: &[u8], out: &mut Vec<u8>) -> Result<(), StreamError> {
        if input.len() > INPUT_LIMIT {
            return Err(StreamError::new("rg input chunk exceeds 96 KiB"));
        }
        let state = self.input()?;
        if state.finishing {
            return Err(StreamError::new("rg stream fed after finish"));
        }
        if state.done {
            return Ok(());
        }
        self.haystack
            .as_mut()
            .expect("input has a haystack")
            .feed(input, false)?;
        self.drive(out)
    }
    fn feed_input(
        &mut self,
        index: usize,
        input: &[u8],
        out: &mut Vec<u8>,
    ) -> Result<(), StreamError> {
        if index == 0 {
            return self.feed(input, out);
        }
        if index == 2 {
            return crate::commands::builtin::rg_format::format(input, out);
        }
        Err(StreamError::new("unknown rg input"))
    }
    fn finish(&mut self, out: &mut Vec<u8>) -> Result<(), StreamError> {
        self.input()?;
        if !self.ending {
            self.haystack
                .as_mut()
                .expect("input has a haystack")
                .feed(b"", true)?;
            self.ending = true;
        }
        self.drive(out)
    }
    fn busy(&self) -> bool {
        self.search_busy()
            || self.input.as_ref().is_some_and(|state| {
                !state.done
                    && self
                        .haystack
                        .as_ref()
                        .is_some_and(|source| source.opens(state.printed) > 0)
                    || self.ending && !state.finalized
            })
    }
    fn drain(&mut self, out: &mut Vec<u8>) -> Result<(), StreamError> {
        self.drive(out)
    }
    fn done(&self) -> bool {
        self.input.as_ref().is_some_and(|state| state.done)
    }
    fn status(&self) -> i32 {
        if self
            .input
            .as_ref()
            .is_some_and(|state| state.tally.selected)
        {
            0
        } else {
            1
        }
    }
    fn metadata(&self, out: &mut Vec<u8>) {
        if let Some(state) = &self.input {
            serde_json::to_writer(out, &state.tally).expect("rg tally serializes");
        } else {
            serde_json::to_writer(out, &self.search_metadata()).expect("rg hints serialize");
        }
    }
}

#[cfg(test)]
mod tests {
    use super::{WORK, open};
    use crate::Stream;
    use serde_json::{Value, json};

    fn metadata(config: Value) -> Value {
        let stream = open(&serde_json::to_vec(&config).unwrap()).unwrap();
        let mut out = Vec::new();
        stream.metadata(&mut out);
        let mut hints: Value = serde_json::from_slice(&out).unwrap();
        hints.as_object_mut().unwrap().remove("outer_ignore_case");
        hints
    }

    #[test]
    fn rg_hints_keep_caseless_literals_and_safe_containing_alternatives() {
        let mut config = json!({"patterns": ["kit|signed|kit"], "smart_case": true});
        let hints = metadata(config.clone());
        assert_eq!(
            hints["grouped"],
            json!({"texts": ["kit", "signed"], "whole_word": false, "ignore_case": true})
        );
        assert_eq!(
            hints["containing"],
            json!({"texts": ["it", "igned"], "whole_word": false, "ignore_case": true})
        );
        config["patterns"] = json!(["Needles"]);
        assert_eq!(
            metadata(config.clone()),
            json!({
                "grouped": null,
                "containing": {"texts": ["Needles"], "whole_word": false, "ignore_case": false}
            })
        );
        config["patterns"] = json!(["kit|signed", "kit|signed"]);
        config["fixed_string"] = json!(true);
        assert_eq!(
            metadata(config)["grouped"],
            json!({"texts": ["kit|signed"], "whole_word": false, "ignore_case": true})
        );
    }

    #[test]
    fn rg_does_not_send_multiline_literals_to_a_line_index() {
        for (pattern, fixed) in [
            (r"ada here\nnothing", false),
            ("ada here\nnothing", false),
            ("ada here\nnothing", true),
        ] {
            let hints =
                metadata(json!({"patterns": [pattern], "fixed_string": fixed, "multiline": true}));
            assert_eq!(
                hints,
                json!({"grouped": null, "containing": null}),
                "{pattern:?}"
            );
        }

        let hints = metadata(json!({
            "patterns": [r"alpha.*water\nfall|bravo.*water\nfall"],
            "multiline": true
        }));
        assert_eq!(hints["containing"]["texts"], json!(["alpha", "bravo"]));
    }

    #[test]
    fn rg_keeps_word_lookups_safe_for_both_indexes() {
        for engine in ["default", "pcre2"] {
            let hints = metadata(json!({"patterns":["foo-"], "whole_word":true, "engine":engine}));
            for query in ["grouped", "containing"] {
                assert_ne!(hints[query]["whole_word"], true);
            }
            assert_eq!(
                metadata(
                    json!({"patterns":["Go"], "whole_word":true, "unicode":false, "engine":engine})
                ),
                json!({"grouped":null, "containing":null})
            );
        }
    }

    #[test]
    fn rg_grouped_hints_require_only_complete_nonempty_literals() {
        for pattern in [
            "query|",
            "query|ab",
            "query|a.*b",
            r"query\|other",
            "(?i)query",
        ] {
            let hints = metadata(json!({"patterns": [pattern], "ignore_case": true}));
            assert_eq!(hints["grouped"], Value::Null, "{pattern}");
        }
        assert_eq!(
            metadata(json!({"patterns": ["NEEDLE"], "whole_word": true, "unicode": false})),
            json!({
                "grouped": null,
                "containing": {"texts": ["NEEDLE"], "whole_word": false, "ignore_case": false}
            })
        );
        assert_eq!(
            metadata(json!({"patterns": ["Go"], "engine": "pcre2", "whole_word": true})),
            json!({
                "grouped": null,
                "containing": {"texts": ["Go"], "whole_word": true, "ignore_case": false}
            })
        );
        assert_eq!(
            metadata(json!({"patterns": ["kit"], "engine": "pcre2", "ignore_case": true})),
            json!({
                "grouped": {"texts": ["kit"], "whole_word": false, "ignore_case": true},
                "containing": null
            })
        );
        assert_eq!(
            metadata(json!({"patterns": []})),
            json!({"grouped": null, "containing": null})
        );
    }

    #[test]
    fn rg_hints_keep_complete_fragment_sets() {
        for (pattern, texts) in [
            ("no.show", vec!["show"]),
            ("no.show|needle", vec!["show", "needle"]),
            ("(no.)?show", vec!["show"]),
            ("no.show|needle.xy", vec!["show", "needle"]),
            ("x.reconciliation.y.zed", vec!["reconciliation"]),
            ("no.東京", vec!["東京"]),
        ] {
            let hints = metadata(json!({"patterns": [pattern]}));
            assert_eq!(
                hints,
                json!({
                    "grouped": null,
                    "containing": {"texts": texts, "ignore_case": false, "whole_word": false}
                }),
                "{pattern}"
            );
        }
        assert_eq!(
            metadata(json!({"patterns": ["no.show|needle"], "whole_word": true})),
            json!({
                "grouped": null,
                "containing": {"texts": ["show", "needle"], "ignore_case": false, "whole_word": false}
            })
        );
        assert_eq!(
            metadata(json!({"patterns": ["no.show|needle"], "ignore_case": true})),
            json!({
                "grouped": null,
                "containing": {"texts": ["how", "needle"], "ignore_case": true, "whole_word": false}
            })
        );
        assert_eq!(
            metadata(json!({"patterns": ["prefix.muchlongersuffix"]})),
            json!({
                "grouped": null,
                "containing": {"texts": ["prefix"], "ignore_case": false, "whole_word": false}
            })
        );
    }

    #[test]
    fn rg_hints_decline_incomplete_or_unusable_fragment_sets() {
        for config in [
            json!({"patterns": ["a*|needle"]}),
            json!({"patterns": ["no.show|"]}),
            json!({"patterns": ["needle|no"]}),
            json!({"patterns": ["no.show|.*"]}),
            json!({"patterns": [r"no.show|ab.(?-u:\xFF)xyz"]}),
            json!({"patterns": ["no.show|needle.xy"], "multiline": true}),
            json!({"patterns": ["no.show|needle.xy"], "null_data": true}),
        ] {
            assert_eq!(
                metadata(config.clone()),
                json!({"grouped": null, "containing": null}),
                "{config}"
            );
        }
        assert_eq!(
            metadata(json!({"patterns": ["no.show|needle"], "multiline": true}))["containing"],
            json!({"texts": ["show", "needle"], "ignore_case": false, "whole_word": false})
        );
        assert_eq!(
            metadata(json!({"patterns": ["no.show|needle"], "engine": "pcre2"}))["grouped"],
            Value::Null
        );
    }

    /// What `data` prints and tallies fed `width` bytes at a time, as
    /// `run` searches it but labelled `f`, with the lines that hold no match
    /// passed many at a time or each searched alone.
    fn run_lines(data: &[u8], config: &Value, width: usize, many: bool) -> (Vec<u8>, Value) {
        let begin = json!({"name": "f", "label": "f", "binary_mode": "text"});
        run_input(data, &begin, config, width, many)
    }

    fn run_input(
        data: &[u8],
        begin: &Value,
        config: &Value,
        width: usize,
        many: bool,
    ) -> (Vec<u8>, Value) {
        let mut stream = super::Rg::new(&serde_json::to_vec(config).unwrap()).unwrap();
        if !many {
            stream.finder = None;
        }
        stream.begin(&serde_json::to_vec(begin).unwrap()).unwrap();
        let mut out = Vec::new();
        for chunk in data.chunks(width) {
            stream.feed(chunk, &mut out).unwrap();
            while stream.busy() {
                stream.drain(&mut out).unwrap();
            }
            if stream.done() {
                break;
            }
        }
        stream.finish(&mut out).unwrap();
        while stream.busy() {
            stream.drain(&mut out).unwrap();
        }
        let mut metadata = Vec::new();
        stream.metadata(&mut metadata);
        (out, serde_json::from_slice(&metadata).unwrap())
    }

    #[test]
    fn counting_confirmed_lines_agrees_with_searching_each_line() {
        let mut data = b"hit hit\n\nmiss\nhit\r\n".repeat(850);
        data.extend_from_slice(b"hit");
        for pattern in ["hit", "hit|miss", "^$", "$", "h.+t", "absent"] {
            for invert in [false, true] {
                let config = json!({
                    "patterns": [pattern], "count_only": true, "invert": invert,
                    "include_zero": true,
                });
                let expected = run_lines(&data, &config, 997, false);
                for width in [17, super::WORK, 65536] {
                    assert_eq!(
                        run_lines(&data, &config, width, true),
                        expected,
                        "{config}, width {width}"
                    );
                }
            }
        }
    }

    #[test]
    fn printing_confirmed_lines_agrees_with_searching_each_line() {
        let long = "y".repeat(super::WORK - 40);
        let ended = format!("hit hit\n\nmiss\nhit\r\nh\u{e9}t hit\n{long} hit\nhit\n").repeat(10);
        let open = format!("{ended}hit");
        let null = ended.replace('\n', "\0");
        let raw = [ended.as_bytes(), b"\xffhit\xfe\n\xe2\x82hit"].concat();
        let label = "l".repeat(super::WORK);
        for (data, more) in [
            (ended.as_bytes(), json!({})),
            (open.as_bytes(), json!({})),
            (&raw, json!({})),
            (null.as_bytes(), json!({"null_data": true})),
            (open.as_bytes(), json!({"max_count": 3})),
            (open.as_bytes(), json!({"stats": true})),
            (open.as_bytes(), json!({"field_match_separator": label})),
            // Searches a run of printed lines must stay out of: what `accept`
            // keeps for them, the printer does not.
            (open.as_bytes(), json!({"stop_on_nonmatch": true})),
            (open.as_bytes(), json!({"passthru": true})),
            (open.as_bytes(), json!({"invert": true})),
        ] {
            for pattern in ["hit", "hit|miss", "^$", "$", "h.+t", "^h", "absent"] {
                for numbered in [false, true] {
                    let mut config = json!({
                        "patterns": [pattern], "line_numbers": numbered, "byte_offsets": numbered,
                    });
                    for (key, value) in more.as_object().unwrap() {
                        config[key] = value.clone();
                    }
                    let (printed, _) = run_lines(data, &config, 997, false);
                    for width in [17, super::WORK, 65536] {
                        // How far a search that ends early says it searched
                        // depends on the width, so that is compared at one.
                        let expected = run_lines(data, &config, width, false);
                        let found = run_lines(data, &config, width, true);
                        assert!(
                            found == expected && found.0 == printed,
                            "{config}, width {width}"
                        );
                    }
                }
            }
        }
    }

    #[test]
    fn printing_confirmed_lines_stops_at_a_nul_as_searching_each_line_does() {
        let hits = "hit 1\nhit 2\nmiss\n".repeat(4_000).into_bytes();
        let misses = "miss\n".repeat(14_000).into_bytes();
        let nul_on_hit = b"hit \0 3\nhit 4\n";
        let nul_on_miss = b"miss \0\nhit 4\nmiss\n";
        for data in [
            [&nul_on_hit[..], &hits].concat(),
            [&nul_on_miss[..], &hits].concat(),
            // Past the first 64 KiB, with and without a line printed ahead.
            [&hits, &nul_on_hit[..], &hits].concat(),
            [&hits, &nul_on_miss[..], &hits].concat(),
            [&misses, &nul_on_hit[..], &hits].concat(),
            [&misses, &nul_on_miss[..], &hits].concat(),
            [&hits, &b"hit \0"[..]].concat(),
            hits.clone(),
        ] {
            for mode in ["text", "convert", "quit"] {
                for origin in ["mapped", "file", "stdin"] {
                    let begin = json!({
                        "name": "f", "label": "f", "binary_mode": mode, "origin": origin,
                    });
                    for pattern in ["hit", "hit [0-9]", "4$"] {
                        let config = json!({"patterns": [pattern], "line_numbers": true});
                        let expected = run_input(&data, &begin, &config, 997, false);
                        for width in [997, super::WORK, 65536] {
                            assert!(
                                run_input(&data, &begin, &config, width, true) == expected,
                                "{pattern} {mode} {origin}, width {width}"
                            );
                        }
                    }
                }
            }
        }
    }

    #[test]
    fn leading_context_reuses_confirmed_misses_across_groups() {
        let mut stream =
            super::Rg::new(br#"{"patterns":["needle"],"context_before":2,"line_numbers":true}"#)
                .unwrap();
        stream.begin(br#"{"binary_mode":"text"}"#).unwrap();
        let mut out = Vec::new();
        for chunk in [b"x\na\nb\nneedle\n".as_slice(), b"y\nc\nd\nneedle\ntail\n"] {
            stream.feed(chunk, &mut out).unwrap();
            crate::drain_all(&mut stream, &mut out);
        }
        stream.finish(&mut out).unwrap();
        crate::drain_all(&mut stream, &mut out);
        assert_eq!(out, b"2-a\n3-b\n4:needle\n--\n6-c\n7-d\n8:needle\n");
        assert!(stream.input.unwrap().scratch.is_none());
    }

    #[test]
    fn a_pass_of_lines_that_outlasts_the_budget_moves_on_from_the_lines_it_read() {
        let mut short = b"a\n".repeat(40_000);
        short.extend_from_slice(b"az\n");
        short.extend_from_slice(&b"a\n".repeat(40_000));
        for (pattern, config, printed) in [
            ("a.*z", json!({"count_only": true}), "f:1\n"),
            ("a.*z", json!({"line_numbers": true}), "f:40001:az\n"),
            (
                "a.*z",
                json!({"context_before": 2, "line_numbers": true}),
                "f-39999-a\nf-40000-a\nf:40001:az\n",
            ),
            ("a\\w*z", json!({"only_matching": true}), "f:az\n"),
        ] {
            let mut config = config;
            config["patterns"] = json!([pattern]);
            let mut stream = super::Rg::new(&serde_json::to_vec(&config).unwrap()).unwrap();
            stream
                .begin(br#"{"name":"f","label":"f","binary_mode":"text"}"#)
                .unwrap();
            let mut out = Vec::new();
            let mut steps = 0;
            for chunk in short.chunks(64 * 1024).map(Some).chain([None]) {
                match chunk {
                    Some(chunk) => stream.feed(chunk, &mut out).unwrap(),
                    None => stream.finish(&mut out).unwrap(),
                }
                while stream.busy() {
                    stream.drain(&mut out).unwrap();
                    steps += 1;
                    assert!(steps < 10_000, "{config} never finished");
                }
            }
            assert_eq!(String::from_utf8_lossy(&out), printed, "{config}");
        }
    }

    #[test]
    fn a_template_too_long_to_count_or_read_in_a_step_leaves_the_line_to_its_job() {
        let program =
            super::Program::with_options(&["a".into()], super::Options::default()).unwrap();
        let matches = program.no_matches();
        let template = super::Template {
            bytes: std::sync::Arc::new(Vec::new()),
            parts: vec![
                super::TemplatePart::Bytes(0, usize::MAX),
                super::TemplatePart::Bytes(0, 1),
            ],
        };
        assert_eq!(template.len(&matches, 0), None);
        let absent = "$9".repeat(40);
        let template = super::Template::new(
            std::sync::Arc::new(absent.clone().into_bytes()),
            &program,
            0,
        );
        assert_eq!(template.len(&matches, 0), Some(0));
        assert_eq!(template.work(3000), Some(123_000));
        assert_eq!(template.work(usize::MAX), None);
        let empty = super::Template::new(std::sync::Arc::new(Vec::new()), &program, 0);
        assert_eq!(empty.work(100_000), Some(100_000));
        let data = [b"a".repeat(3000), b"\n".to_vec()].concat();
        let config = json!({"patterns": ["a"], "replace": format!("b{absent}")});
        let printed = [b"f:".to_vec(), b"b".repeat(3000), b"\n".to_vec()].concat();
        assert!(run_lines(&data, &config, 4096, true).0 == printed);
        let mut jobs = config.clone();
        jobs["max_columns"] = json!(1u64 << 40);
        assert!(run_lines(&data, &jobs, 4096, true).0 == printed);
        let data = [b"a".repeat(100_000), b"\n".to_vec()].concat();
        let config = json!({"patterns": ["a"], "replace": ""});
        assert_eq!(run_lines(&data, &config, 4096, true).0, b"f:\n");
    }

    #[test]
    fn a_crlf_line_anchor_selects_the_lines_ripgrep_selects_and_prints_their_trimmed_matches() {
        let data = b"ax\r\nb\n\r\nc\r\r\nfoo\r\nfoo\n";
        let every = "f:1:ax\r\nf-2-b\nf:3:\r\nf:4:c\r\r\nf:5:foo\r\nf-6-foo\n";
        let cases = [
            (
                r"(?mR:[^a-z\n]$)",
                json!({"line_numbers": true}),
                "f:4:c\r\r\n",
            ),
            (r"(?mR:[^a-z\n]$)", json!({"count_only": true}), "f:1\n"),
            (
                r"(?mR:[^a-z\n]$)",
                json!({"invert": true, "line_numbers": true}),
                "f:1:ax\r\nf:2:b\nf:3:\r\nf:5:foo\r\nf:6:foo\n",
            ),
            (
                r"(?mR:[^a-z\n]$)",
                json!({"only_matching": true, "line_numbers": true}),
                "f:4:\r\nf:4:\r\n",
            ),
            (
                r"(?mR:[^a-z\n]$)",
                json!({"passthru": true, "line_numbers": true}),
                every,
            ),
            (r"(?mR)\r$", json!({"line_numbers": true}), "f:4:c\r\r\n"),
            (r"(?mR)\r$", json!({"count_only": true}), "f:1\n"),
            (
                r"(?mR)\r$",
                json!({"invert": true, "line_numbers": true}),
                "f:1:ax\r\nf:2:b\nf:3:\r\nf:5:foo\r\nf:6:foo\n",
            ),
            (
                r"(?mR)\r$",
                json!({"only_matching": true, "line_numbers": true}),
                "f:4:\r\nf:4:\r\n",
            ),
            (
                r"(?mR)\r$",
                json!({"passthru": true, "line_numbers": true}),
                every,
            ),
            (
                r"(?mR)a|\r$",
                json!({"line_numbers": true}),
                "f:1:ax\r\nf:4:c\r\r\n",
            ),
            (r"(?mR)a|\r$", json!({"count_only": true}), "f:2\n"),
            (
                r"(?mR)a|\r$",
                json!({"invert": true, "line_numbers": true}),
                "f:2:b\nf:3:\r\nf:5:foo\r\nf:6:foo\n",
            ),
            (
                r"(?mR)a|\r$",
                json!({"only_matching": true, "line_numbers": true}),
                "f:1:a\nf:1:\r\nf:4:\r\nf:4:\r\n",
            ),
            (
                r"(?mR)a|\r$",
                json!({"passthru": true, "line_numbers": true}),
                every,
            ),
            (r"(?mR)\r^", json!({"line_numbers": true}), "f:4:c\r\r\n"),
            (
                r"(?mR)\r^",
                json!({"only_matching": true, "line_numbers": true}),
                "f:4:\r\nf:4:\r\n",
            ),
            (
                r"(?mR)\r^",
                json!({"invert": true, "line_numbers": true}),
                "f:1:ax\r\nf:2:b\nf:3:\r\nf:5:foo\r\nf:6:foo\n",
            ),
            (
                r"(?mR)\bfoo\r$",
                json!({"line_numbers": true}),
                "f:5:foo\r\n",
            ),
            (r"(?mR)\bfoo\r$", json!({"count_only": true}), "f:1\n"),
            (
                r"(?mR)\bfoo\r$",
                json!({"invert": true, "line_numbers": true}),
                "f:1:ax\r\nf:2:b\nf:3:\r\nf:4:c\r\r\nf:6:foo\n",
            ),
            (
                r"(?mR)\bfoo\r$",
                json!({"only_matching": true, "line_numbers": true}),
                "f:5:foo\r\n",
            ),
            (
                r"(?mR)\bfoo\r$",
                json!({"passthru": true, "line_numbers": true}),
                "f-1-ax\r\nf-2-b\nf-3-\r\nf-4-c\r\r\nf:5:foo\r\nf-6-foo\n",
            ),
        ];
        for (pattern, mut config, printed) in cases {
            config["patterns"] = json!([pattern]);
            for width in [1, 5, 4096] {
                for many in [true, false] {
                    let (out, _) = run_lines(data, &config, width, many);
                    assert_eq!(
                        String::from_utf8_lossy(&out),
                        printed,
                        "{config} fed {width} at a time, many lines {many}",
                    );
                }
            }
        }
    }

    #[test]
    fn lines_passed_many_at_a_time_print_what_each_line_searched_alone_prints() {
        let words = [
            "alpha",
            "ERROR",
            "WARN",
            "user=alice",
            "user=bob",
            "worker-3",
            "omega",
            "café",
            "Ünïcode",
            "x",
            "\t",
        ];
        let mut data = Vec::new();
        let mut seed = 7u64;
        for n in 0..400u64 {
            seed = seed
                .wrapping_mul(6_364_136_223_846_793_005)
                .wrapping_add(1_442_695_040_888_963_407);
            let mut line = format!("2026-11-{:02} ", n % 28 + 1);
            for k in 0..(seed >> 33) % 9 {
                line.push_str(words[((seed >> (k * 3 + 5)) % words.len() as u64) as usize]);
                line.push(' ');
            }
            if n % 97 == 0 {
                line.clear();
            }
            if n % 199 == 0 {
                line.push_str(&"y".repeat(WORK / 2 + 64));
            }
            data.extend_from_slice(line.as_bytes());
            data.push(b'\n');
        }
        let unterminated = [data.clone(), b"last ERROR omega".to_vec()].concat();
        let patterns = [
            "ERROR",
            "ERROR|WARN",
            r"worker-\d+",
            r"\w+ user=alice",
            "^2026-11-0[1-3]",
            "omega $",
            "^$",
            "x*",
            r"\bcafé\b",
            "(?i)error",
            r"user=(\w+)",
            r"user=(?P<who>\w+)( worker)?",
            "yyy",
            "[0-9]{2} omega",
            "[0-9]{2} (omega|alpha)",
            "[a-z]+-[0-9] ",
            "[A-Z]{3}N",
            "(?i)[a-z]{2}rn",
            r"[a-z]{3}ha\b",
        ];
        let configs = [
            json!({}),
            json!({"line_numbers": true, "byte_offsets": true}),
            json!({"count_only": true, "include_zero": true}),
            json!({"count_matches": true}),
            json!({"files_only": true}),
            json!({"quiet": true, "stats": true}),
            json!({"only_matching": true, "line_numbers": true, "column": true}),
            json!({"replace": "<$1>", "line_numbers": true}),
            json!({"replace": "[$who|${who}|$2|$$|$9|$1a|${1|${}|$", "column": true}),
            json!({"replace": "<$0>", "only_matching": true, "column": true, "byte_offsets": true}),
            json!({"json": true, "line_numbers": true}),
            json!({"context_before": 2, "line_numbers": true}),
            json!({"context_after": 1, "context_before": 3, "line_numbers": true}),
            json!({"max_count": 5, "context_after": 2}),
            json!({"vimgrep": true, "line_numbers": true, "column": true}),
            json!({"stats": true, "max_columns": 30, "whole_word": true}),
            json!({"line_regexp": true, "line_numbers": true}),
            json!({"invert": true, "line_numbers": true, "byte_offsets": true}),
            json!({"invert": true, "context_before": 2, "context_after": 1, "line_numbers": true}),
            json!({"invert": true, "count_only": true}),
            json!({"invert": true, "max_count": 7, "json": true}),
        ];
        for pattern in patterns {
            for config in &configs {
                let mut config = config.clone();
                config["patterns"] = json!([pattern]);
                for (haystack, width) in [(&data, 16 * 1024), (&unterminated, 333)] {
                    let alone = run_lines(haystack, &config, width, false);
                    let many = run_lines(haystack, &config, width, true);
                    assert!(
                        many == alone,
                        "{config} fed {width} at a time: {:?} against {:?}",
                        String::from_utf8_lossy(&many.0[..many.0.len().min(400)]),
                        String::from_utf8_lossy(&alone.0[..alone.0.len().min(400)]),
                    );
                    if config.get("max_columns").is_none() {
                        let mut jobs = config.clone();
                        jobs["max_columns"] = json!(1u64 << 40);
                        let printed = run_lines(haystack, &jobs, width, true);
                        assert!(
                            printed == many,
                            "{config} printed by its jobs fed {width} at a time: {:?} against {:?}",
                            String::from_utf8_lossy(&printed.0[..printed.0.len().min(400)]),
                            String::from_utf8_lossy(&many.0[..many.0.len().min(400)]),
                        );
                    }
                }
            }
        }
    }

    #[test]
    fn a_json_piece_whose_opening_outgrows_a_steps_last_units_waits_for_the_next_step() {
        let mut stream = super::Rg::new(br#"{"patterns":["x"],"json":true}"#).unwrap();
        stream
            .begin(br#"{"name":"f","label":null,"binary_mode":"text"}"#)
            .unwrap();
        for left in 0..12 {
            let input = stream.input.as_mut().unwrap();
            input
                .pieces
                .push_back(super::Piece::bytes(vec![b'.'; WORK - left]));
            input
                .pieces
                .push_back(super::Piece::json(std::sync::Arc::new(b"x".to_vec()), 0..0));
            let mut out = Vec::new();
            let mut steps = 0;
            while !stream.input.as_ref().unwrap().pieces.is_empty() {
                stream.step(&mut out).unwrap();
                steps += 1;
                assert!(steps < 4, "{left} units left");
            }
            let mut expected = vec![b'.'; WORK - left];
            expected.extend_from_slice(br#"{"text":""}"#);
            assert_eq!(out, expected, "{left} units left");
        }
    }

    #[test]
    fn a_search_of_many_lines_holds_only_for_line_bound_patterns() {
        for (pattern, config, many) in [
            ("ERROR", json!({}), true),
            ("^a|b$", json!({}), true),
            (r"\Aa", json!({}), false),
            (r"a\z", json!({}), false),
            ("(?-m:^)a", json!({}), false),
            ("a", json!({"invert": true}), true),
            ("a", json!({"passthru": true}), false),
            ("a", json!({"stop_on_nonmatch": true}), false),
            ("a", json!({"crlf": true}), false),
            ("a", json!({"null_data": true}), false),
            ("a", json!({"multiline": true}), false),
            ("a", json!({"engine": "pcre2"}), false),
        ] {
            let mut config = config;
            config["patterns"] = json!([pattern]);
            let stream = super::Rg::new(&serde_json::to_vec(&config).unwrap()).unwrap();
            assert_eq!(stream.finder.is_some(), many, "{config}");
        }
    }

    fn run(data: &[u8], config: Value) -> (Vec<u8>, Value, usize) {
        let mut stream = open(&serde_json::to_vec(&config).unwrap()).unwrap();
        stream
            .begin(br#"{"name":"<stdin>","label":null,"binary_mode":"text"}"#)
            .unwrap();
        let mut out = Vec::new();
        let mut calls = 0;
        for chunk in data.chunks(16 * 1024) {
            let before = out.len();
            stream.feed(chunk, &mut out).unwrap();
            assert!(out.len() - before <= WORK);
            while stream.busy() {
                let before = out.len();
                stream.drain(&mut out).unwrap();
                assert!(out.len() - before <= WORK);
                calls += 1;
                assert!(calls < 1_000_000);
            }
            if stream.done() {
                break;
            }
        }
        stream.finish(&mut out).unwrap();
        while stream.busy() {
            let before = out.len();
            stream.drain(&mut out).unwrap();
            assert!(out.len() - before <= WORK);
            calls += 1;
            assert!(calls < 1_000_000);
        }
        let mut metadata = Vec::new();
        stream.metadata(&mut metadata);
        (out, serde_json::from_slice(&metadata).unwrap(), calls)
    }

    #[test]
    fn long_field_separators_use_the_bounded_renderer() {
        let separator = ":".repeat(3 * WORK);
        let (out, _, _) = run(
            b"hit\n",
            json!({"patterns":["hit"], "line_numbers":true, "field_match_separator":separator}),
        );
        let mut expected = b"1".to_vec();
        expected.extend_from_slice(separator.as_bytes());
        expected.extend_from_slice(b"hit\n");
        assert_eq!(out, expected);
    }

    #[test]
    fn pcre2_prints_keep_trimmed_matches_and_groups() {
        let (out, metadata, _) = run(
            b"id=42 id=7\nnone\n",
            json!({"patterns":["id=\\K(?<n>\\d)(\\d)?"],"engine":"pcre2","only_matching":true,
                   "replace":"[$n|$2]"}),
        );
        assert_eq!(out, b"[4|2]\n[7|]\n");
        assert_eq!(metadata["selected"], true);
    }

    #[test]
    fn pcre2_wraps_the_list_for_word_and_line() {
        let word = json!({"patterns":["ab","x"],"engine":"pcre2","whole_word":true});
        assert_eq!(run(b"ab\nabc\nx y\n", word).0, b"ab\nx y\n");
        let line = json!({"patterns":["a|ab"],"engine":"pcre2","line_regexp":true});
        assert_eq!(run(b"ab\nabc\n", line).0, b"ab\n");
        let fixed = json!({"patterns":["a.b"],"engine":"pcre2","fixed_string":true});
        assert_eq!(run(b"axb\na.b\n", fixed).0, b"a.b\n");
    }

    #[test]
    fn pcre2_refusals_count_into_the_joined_pattern() {
        let err = open(br#"{"patterns":["a("],"engine":"pcre2"}"#)
            .err()
            .unwrap();
        assert_eq!(
            err.to_string(),
            "PCRE2: error compiling pattern at offset 6: missing closing parenthesis"
        );
        let err = open("{\"patterns\":[\"Ā(\"],\"engine\":\"pcre2\"}".as_bytes())
            .err()
            .unwrap();
        assert_eq!(
            err.to_string(),
            "PCRE2: error compiling pattern at offset 7: missing closing parenthesis"
        );
    }

    #[test]
    fn pcre2_without_unicode_reads_the_pattern_as_bytes() {
        let config = json!({"patterns":["[Ā]"],"engine":"pcre2","unicode":false});
        assert_eq!(run(b"\xc4\x80\nx\n\xc4z\n", config).0, b"\xc4\x80\n\xc4z\n");
    }

    #[test]
    fn auto_takes_pcre2_only_for_what_the_default_engine_refuses() {
        let behind = json!({"patterns":["(?<=a)b"],"engine":"auto","only_matching":true});
        assert_eq!(run(b"ab cb\n", behind).0, b"b\n");
        let plain = json!({"patterns":["a+"],"engine":"auto","only_matching":true});
        assert_eq!(run(b"caab\n", plain).0, b"aa\n");
        assert!(open(br#"{"patterns":["("],"engine":"auto"}"#).is_err());
    }

    #[test]
    fn pcre2_ends_the_input_where_a_search_gives_up() {
        let mut data = vec![b'a'; 40];
        data.extend_from_slice(b"xc\nok\n");
        let (out, metadata, _) = run(
            &data,
            json!({"patterns":["^(a|a)+\\1c|^ok"],"engine":"pcre2"}),
        );
        assert_eq!(out, b"");
        assert_eq!(
            metadata["error"],
            "PCRE2: error matching: match limit exceeded"
        );
    }

    #[test]
    fn pcre2_reads_a_lines_first_match_unless_the_output_needs_every_one() {
        let mut data = b"ok".to_vec();
        data.extend_from_slice(&[b'a'; 40]);
        data.extend_from_slice(b"xc\nok2\n");
        let pattern = "^ok|(a|a)+\\1c";
        let (out, metadata, _) = run(
            &data,
            json!({"patterns":[pattern],"engine":"pcre2","count_only":true}),
        );
        assert_eq!(
            (out.as_slice(), &metadata["error"]),
            (b"2\n".as_slice(), &Value::Null)
        );
        let (out, metadata, _) = run(
            &data,
            json!({"patterns":[pattern],"engine":"pcre2","only_matching":true}),
        );
        assert_eq!(out, b"");
        assert_eq!(
            metadata["error"],
            "PCRE2: error matching: match limit exceeded"
        );
    }

    #[test]
    fn pcre2_quiet_and_listings_stop_at_a_match() {
        let mut data = b"ok".to_vec();
        data.extend_from_slice(&[b'a'; 40]);
        data.extend_from_slice(b"xc\nok2\n");
        let pattern = "^ok|(a|a)+\\1c";
        for flag in ["quiet", "files_only"] {
            let config =
                json!({"patterns":[pattern],"engine":"pcre2","only_matching":true,flag:true});
            let (_, metadata, _) = run(&data, config);
            assert_eq!(metadata["selected"], true, "{flag}");
            assert_eq!(metadata["error"], Value::Null, "{flag}");
        }
        let mut later = b"ok\n".to_vec();
        later.extend_from_slice(&[b'a'; 40]);
        later.extend_from_slice(b"xc\n");
        let quiet = json!({"patterns":["^ok|^(a|a)+\\1c"],"engine":"pcre2","quiet":true,
                           "files_without_match":true});
        let (_, metadata, _) = run(&later, quiet);
        assert_eq!(metadata["selected"], true);
        assert_eq!(metadata["error"], Value::Null);
    }

    #[test]
    fn pcre2_a_failed_search_prints_no_count_or_listing() {
        let mut data = b"ok\n".to_vec();
        data.extend_from_slice(&[b'a'; 40]);
        data.extend_from_slice(b"xc\nok2\n");
        let pattern = "^ok|^(a|a)+\\1c";
        for flag in ["count_only", "count_matches", "files_without_match"] {
            let config =
                json!({"patterns":[pattern],"engine":"pcre2",flag:true,"include_zero":true});
            let (out, metadata, _) = run(&data, config);
            assert_eq!(out, b"", "{flag}");
            assert_eq!(
                metadata["error"], "PCRE2: error matching: match limit exceeded",
                "{flag}"
            );
        }
    }

    #[test]
    fn pcre2_searches_charge_their_backtracking_between_steps() {
        let data = format!("{}x\n", "a".repeat(16)).repeat(64);
        let config = json!({"patterns":["^(a|a)+\\1c|x$"],"engine":"pcre2","count_only":true});
        let (out, _, calls) = run(data.as_bytes(), config);
        assert_eq!(out, b"64\n");
        assert!(calls > 8, "64 costly lines took {calls} calls");
    }

    #[test]
    fn pcre2_null_data_matches_across_records_as_one() {
        let replace = json!({"patterns":["a\\x00b"],"engine":"pcre2","multiline":true,
                             "null_data":true,"replace":"X"});
        assert_eq!(run(b"a\0b\0", replace).0, b"X\0");
        let only = json!({"patterns":["a\\x00b"],"engine":"pcre2","multiline":true,
                          "null_data":true,"only_matching":true});
        assert_eq!(run(b"a\0b\0", only).0, b"a\0b\0");
    }

    /// Each case is a pattern, its options and what ripgrep 14.1.1 prints.
    fn check_pcre2<const N: usize>(data: &[u8], base: &Value, cases: [(&str, Value, &[u8]); N]) {
        for (pattern, options, expected) in cases {
            let mut config = base.clone();
            config["patterns"] = json!([pattern]);
            config["engine"] = json!("pcre2");
            for (key, value) in options.as_object().unwrap() {
                config[key] = value.clone();
            }
            assert_eq!(run(data, config).0, expected, "{pattern} {options}");
        }
    }

    /// Under --crlf PCRE2 ends a line at a CR, at an LF or at both, and a line
    /// that a lone LF ends keeps it while the line is selected.
    #[test]
    fn pcre2_reads_line_ends_under_crlf_as_ripgrep_does() {
        let lines = b"ab\r\nb b\n\r\na\rb\nxb";
        let cases = [
            (
                r"b\n",
                json!({"line_numbers":true}),
                b"2:b b\n4:a\rb\n".as_slice(),
            ),
            (
                r"\n",
                json!({"only_matching":true,"line_numbers":true}),
                b"2:b b\n4:a\rb\n".as_slice(),
            ),
            (
                r"b\z",
                json!({"line_numbers":true}),
                b"1:ab\r\n5:xb\r\n".as_slice(),
            ),
            (r"b\Z", json!({"count_only":true}), b"4\r\n".as_slice()),
            (
                r"b$",
                json!({"only_matching":true,"line_numbers":true}),
                b"1:b\r\n2:b\r\n4:b\r\n5:b\r\n".as_slice(),
            ),
            (
                r"^b",
                json!({"only_matching":true,"line_numbers":true}),
                b"2:b\r\n4:b\r\n".as_slice(),
            ),
            (r"a\N", json!({"line_numbers":true}), b"1:ab\r\n".as_slice()),
            (
                r"",
                json!({"line_regexp":true,"line_numbers":true}),
                b"3:\r\n".as_slice(),
            ),
            (
                r"\s",
                json!({"only_matching":true,"line_numbers":true,"trim":true}),
                b"2:\r\n4:\r\r\n".as_slice(),
            ),
            // Across lines a search that moves on steps over a CRLF whole,
            // unless the pattern names a CR or an LF.
            (
                r"\sb",
                json!({"multiline":true,"count_only":true}),
                b"2\r\n".as_slice(),
            ),
            (
                r"\nb",
                json!({"multiline":true,"count_only":true}),
                b"1\r\n".as_slice(),
            ),
            (
                r"$",
                json!({"multiline":true,"count_matches":true}),
                b"7\r\n".as_slice(),
            ),
            (
                r"",
                json!({"multiline":true,"line_regexp":true,"line_numbers":true}),
                b"3:\r\n".as_slice(),
            ),
        ];
        check_pcre2(lines, &json!({"crlf":true}), cases);
    }

    /// The matches ripgrep 14.1.1 counts under -U --crlf, the same when the
    /// first line is long enough for a search to look ahead.
    #[test]
    fn pcre2_steps_over_a_crlf_where_ripgrep_does() {
        let counts = [
            // An attempt counts from where it began, whatever `\K` lets go of.
            (r"(?s:.)\K\s", 5),
            (r"\s\K\sX", 1),
            (r"\s\K\S", 1),
            (r"\s\K\s", 4),
            (r"\s\K\w b", 0),
            (r"(?:\s\K|b)\s", 5),
            (r"\r\K\n", 4),
            // A set of all but one letter names none.
            (r"\s\w", 1),
            (r"\s[^\n]", 1),
            (r"\s(?i)[^\n]", 1),
            (r"\s(?=[^\n])", 1),
            (r"\s[^\n\r]", 3),
            (r"\s[^\nx]", 4),
            (r"\s[\n]", 4),
            // `^` and `.*` go from one line's start to the next.
            (r"^\s*\n", 1),
            (r"^.*\n", 0),
            (r".*\n", 0),
            (r".*?\n", 0),
            (r".{0,}\n", 0),
            (r"\N*\n", 0),
            (r"(.*)\n", 0),
            (r"(?=^)\s*\n", 1),
            (r"(?:^\n|^\s)\w", 0),
            (r"(?:^\s)+\n", 1),
            (r"(?:^\s)?\n", 4),
            (r"(|^)\s*\n", 3),
            (r"(?!x)\s*\n", 3),
            (r"(.*)\n\1", 4),
            (r"(?<a>.*)\n\k<a>", 4),
            (r"(?<a>.*)\n(?!(?P=a)x)", 4),
            (r"(?<a>.*)(?<b>x)?\n(?!\k<b>)", 0),
            (r"(?>.*)\n", 4),
            (r"(?=.*)\n", 4),
            (r".{0,5}\n", 4),
            (r"(?s).*\n", 1),
            // Unless one of two letters starts every match.
            (r"^\n", 4),
            (r"^\r?\n", 4),
            (r"^\r*\n", 1),
            (r"^[ \t]*\n", 0),
            (r"^(?:\n|X)", 5),
            (r"^(?:\n|X|b)", 2),
            (r"(?i)^(?:\n|X)", 1),
            (r"(?i:^\n|^X)", 1),
            (r"^\n|^\w", 3),
        ];
        for first in [1, 5000] {
            let text = format!("{}\r\nX\r\n\r\nb b\r\n", "a".repeat(first));
            for (pattern, count) in counts {
                let config = json!({"patterns":[pattern],"engine":"pcre2","crlf":true,
                                    "multiline":true,"count_matches":true});
                let printed = if count == 0 {
                    String::new()
                } else {
                    format!("{count}\r\n")
                };
                let (out, _, _) = run(text.as_bytes(), config);
                assert_eq!(out, printed.as_bytes(), "{pattern} after {first}");
            }
        }
    }

    #[test]
    fn pcre2_searches_across_nul_records_and_ends_no_line_at_the_end() {
        let cases = [
            (
                r"",
                json!({"multiline":true,"null_data":true,"only_matching":true}),
                b"".as_slice(),
            ),
            (
                r"",
                json!({"multiline":true,"null_data":true,"count_only":true}),
                b"8\0".as_slice(),
            ),
            (
                r"b",
                json!({"multiline":true,"null_data":true,"only_matching":true}),
                b"b\0b\0b\0".as_slice(),
            ),
            (
                r"\n^",
                json!({"multiline":true,"null_data":true,"count_matches":true}),
                b"1\0".as_slice(),
            ),
        ];
        check_pcre2(b"ab\0b\n\0\0b", &json!({}), cases);
        let cases = [
            (
                r"\n^",
                json!({"multiline":true,"count_only":true}),
                b"2\n".as_slice(),
            ),
            (
                r"^$",
                json!({"multiline":true,"count_only":true}),
                b"1\n".as_slice(),
            ),
        ];
        check_pcre2(b"a\n\nb\n", &json!({}), cases);
    }

    #[test]
    fn a_pattern_is_refused_in_ripgreps_words() {
        let refused = |config: Value| {
            let config = serde_json::to_vec(&config).unwrap();
            open(&config).err().expect("a refusal").message
        };
        let look = "regex parse error:\n    (?:(?=a)\n       ^^^\n\
                    error: look-around, including look-ahead and look-behind, is not supported";
        assert_eq!(
            refused(json!({"patterns":["(?=a"]})),
            format!(
                "{look}\n\nConsider enabling PCRE2 with the --pcre2 flag, which can handle \
                 backreferences\nand look-around."
            )
        );
        let rule = "~".repeat(79);
        assert_eq!(
            refused(json!({"patterns":["(?=a"],"engine":"auto"})),
            format!(
                "regex could not be compiled with either the default regex engine or with \
                 PCRE2.\n\ndefault regex engine error:\n{rule}\n{look}\n{rule}\n\n\
                 PCRE2 regex engine error:\n\
                 PCRE2: error compiling pattern at offset 8: missing closing parenthesis"
            )
        );
    }

    #[test]
    fn pcre2_multiline_spans_lines() {
        let config =
            json!({"patterns":["a\\nb"],"engine":"pcre2","multiline":true,"only_matching":true});
        assert_eq!(run(b"xa\nb\n", config).0, b"a\nb\n");
    }

    #[test]
    fn flat_buffer_growth_copies_at_most_its_budget() {
        let mut buffer = super::Buffer::new();
        let mut expected = Vec::new();
        let mut pauses = 0;
        for value in 0..4097 {
            loop {
                let before = buffer.values.len();
                let previous = buffer.previous.as_ref().map(Vec::len);
                let mut budget = 1;
                let count = buffer.append(&[value], &mut budget);
                assert_eq!(budget, 0);
                if count == 1 {
                    expected.push(value);
                    break;
                }
                pauses += 1;
                if previous.is_some() {
                    assert!(buffer.values.len() <= before + 1);
                } else {
                    assert!(buffer.values.len() <= 1);
                }
                assert_eq!(&*buffer, expected);
            }
        }
        assert!(pauses > 2048);
        assert_eq!(buffer.take(), expected);
    }

    #[test]
    fn buffer_growth_copies_only_unconsumed_values_within_its_budget() {
        let mut buffer = super::Buffer::new();
        let values = (0..4096).collect::<Vec<_>>();
        assert_eq!(buffer.append(&values, &mut 4096), 4096);
        buffer.consume(2048);
        let mut calls = 0;
        loop {
            let mut budget = 1;
            let complete = buffer.reserve(4096, &mut budget);
            assert_eq!(&*buffer, &values[2048..]);
            calls += 1;
            if complete {
                break;
            }
            assert_eq!(budget, 0);
            assert!(calls < 2048);
        }
        assert_eq!(calls, 2048);
        assert_eq!(buffer.take(), values[2048..]);
    }

    #[test]
    fn input_growth_accepts_repeated_feeds_before_drain() {
        let mut input = super::Input::new(super::Begin::default(), &super::Config::default());
        let mut expected = Vec::new();
        let mut growths = 0;
        for at in 0..257 {
            let len = [1, super::INPUT_LIMIT, 19, 64 * 1024, 0][at % 5];
            let bytes = vec![(at % 251) as u8; len];
            input.append(&bytes);
            expected.extend_from_slice(&bytes);
            growths += usize::from(input.pending.previous.is_some());
            assert_eq!(input.pending.len() + input.queued.len(), expected.len());
        }
        assert!(growths > 0);
        while !input.collect(&mut 1) {}
        assert_eq!(input.pending.take(), expected);
        assert!(input.queued.is_empty());
    }

    #[test]
    fn a_multiline_haystack_is_gathered_from_its_reads_a_budget_at_a_time() {
        let config = super::Config::default();
        let mut input = super::Input::new(super::Begin::default(), &config);
        let mut expected = Vec::new();
        for at in 0..40u8 {
            let read = vec![at; [1, 5000, 3, 64 * 1024][usize::from(at % 4)]];
            expected.extend_from_slice(&read);
            input.reads.push_back(read);
        }
        assert!(input.gather(&config, &mut 7));
        assert_eq!(input.reads.len(), 40);
        input.finishing = true;
        let mut calls = 0;
        while !input.gather(&config, &mut 7) {
            calls += 1;
            assert!(input.reads.len() <= 40);
        }
        assert!(calls > expected.len() / 7 - 1);
        assert!(input.reads.is_empty());
        assert_eq!(input.gathered, expected);
        let read = vec![b'a'; 1000];
        let held = read.as_ptr();
        let mut input = super::Input::new(super::Begin::default(), &config);
        input.reads.push_back(read);
        input.finishing = true;
        while !input.gather(&config, &mut 1) {}
        assert_eq!(input.gathered.as_ptr(), held);
    }

    #[test]
    fn a_multiline_search_given_its_size_copies_each_read_into_one_haystack_as_it_comes() {
        let mut data = Vec::new();
        for n in 0..20_000 {
            let word = if n % 7 == 0 { "ERROR" } else { "ok" };
            data.extend_from_slice(format!("line {n} {word}\r\n").as_bytes());
        }
        data.extend_from_slice(b"last ERROR");
        let config = json!({"patterns": [r"ERROR\r\nline"], "multiline": true, "crlf": true,
                            "line_numbers": true});
        let search = |size: Option<u64>| {
            let mut stream = super::Rg::new(&serde_json::to_vec(&config).unwrap()).unwrap();
            let begin = json!({"name": "f", "label": null, "binary_mode": "text", "size": size});
            stream.begin(&serde_json::to_vec(&begin).unwrap()).unwrap();
            let mut out = Vec::new();
            let mut held = 0;
            let mut haystacks = std::collections::HashSet::new();
            for chunk in data.chunks(64 * 1024) {
                stream.feed(chunk, &mut out).unwrap();
                while stream.busy() {
                    stream.drain(&mut out).unwrap();
                }
                let input = stream.input.as_ref().unwrap();
                held = held.max(input.reads.len());
                if !input.gathered.is_empty() {
                    haystacks.insert(input.gathered.as_ptr());
                }
            }
            stream.finish(&mut out).unwrap();
            while stream.busy() {
                stream.drain(&mut out).unwrap();
            }
            (out, held, haystacks.len())
        };
        let (alone, held, haystacks) = search(None);
        assert!(held > 3);
        assert_eq!(haystacks, 0);
        assert!(alone.windows(5).filter(|w| w == b"ERROR").count() > 2000);
        let (exact, held, haystacks) = search(Some(data.len() as u64));
        assert_eq!(exact, alone);
        assert_eq!(held, 0);
        assert_eq!(haystacks, 1);
        let (over, held, haystacks) = search(Some(data.len() as u64 * 2));
        assert_eq!(over, alone);
        assert_eq!(held, 0);
        assert_eq!(haystacks, 1);
        let (short, held, _) = search(Some(data.len() as u64 / 3));
        assert_eq!(short, alone);
        assert!(held > 1);
        let (huge, _, _) = search(Some(u64::MAX / 2));
        assert_eq!(huge, alone);
    }

    #[test]
    fn the_input_queue_holds_under_half_the_bytes_held_and_goes_once_drained() {
        let mut input = super::Input::new(super::Begin::default(), &super::Config::default());
        let mut held = 0;
        for at in 0..400 {
            let bytes = vec![b'a'; [super::INPUT_LIMIT, 64 * 1024, 7][at % 3]];
            input.append(&bytes);
            held += bytes.len();
            assert!(
                input.queued.capacity() <= held / 2 + super::INPUT_LIMIT,
                "feed {at}: a queue of {} for {held} bytes",
                input.queued.capacity()
            );
        }
        while !input.collect(&mut { WORK }) {}
        assert_eq!(input.pending.len(), held);
        assert_eq!(input.queued.capacity(), 0);
    }

    #[test]
    fn ordinary_records_preserve_offsets_across_feeds_while_busy() {
        let data = [
            b"x\r\n".to_vec(),
            b"a".repeat(70_000),
            b"needle\r\nneedle\r\n".to_vec(),
            b"b".repeat(1_000),
            b"needle\r".to_vec(),
        ]
        .concat();
        let config = serde_json::to_vec(&json!({
            "patterns":["(needle)"], "replace":"<$1>", "only_matching":true,
            "crlf":true, "line_numbers":true, "byte_offsets":true, "column":true, "stats":true,
        }))
        .unwrap();
        for chunk_size in [7, 16_381, 64 * 1024, super::INPUT_LIMIT] {
            for drain_feeds in [false, true] {
                let mut stream = open(&config).unwrap();
                stream.begin(b"{}").unwrap();
                let mut out = Vec::new();
                for chunk in data.chunks(chunk_size) {
                    let before = out.len();
                    stream.feed(chunk, &mut out).unwrap();
                    assert!(out.len() - before <= WORK);
                    while drain_feeds && stream.busy() {
                        let before = out.len();
                        stream.drain(&mut out).unwrap();
                        assert!(out.len() - before <= WORK);
                    }
                }
                stream.finish(&mut out).unwrap();
                while stream.busy() {
                    let before = out.len();
                    stream.drain(&mut out).unwrap();
                    assert!(out.len() - before <= WORK);
                }
                assert_eq!(
                    out,
                    b"2:70001:70003:<needle>\r\n3:1:70011:<needle>\r\n4:1001:71019:<needle>\r\n",
                    "chunk_size={chunk_size}, drain_feeds={drain_feeds}",
                );
                let mut metadata = Vec::new();
                stream.metadata(&mut metadata);
                let tally: Value = serde_json::from_slice(&metadata).unwrap();
                assert_eq!(tally["searched"], data.len());
                assert_eq!(tally["matched_lines"], 3);
                assert_eq!(tally["matches"], 3);
            }
        }
    }

    #[test]
    fn many_short_records_do_not_lose_the_last_record() {
        let data = [b"a\r\n".repeat(32_768), b"needle\r\n".to_vec()].concat();
        let (out, tally, _) = run(
            &data,
            json!({"patterns":["needle"], "crlf":true, "line_numbers":true, "byte_offsets":true, "stats":true}),
        );
        assert_eq!(out, b"32769:98304:needle\r\n");
        assert_eq!(tally["searched"], data.len());
        assert_eq!(tally["matches"], 1);
    }

    #[test]
    fn record_delimiters_preserve_offsets_at_work_boundaries() {
        for terminator in [b'\n', 0] {
            for len in [
                WORK - 1,
                WORK,
                WORK + 1,
                WORK * 2 - 1,
                WORK * 2,
                WORK * 2 + 1,
            ] {
                let data = [
                    vec![b'x'; len],
                    vec![terminator, terminator],
                    b"needle".to_vec(),
                    vec![terminator],
                    b"needle\r".to_vec(),
                ]
                .concat();
                let (out, tally, _) = run(
                    &data,
                    json!({
                        "patterns":["needle"], "fixed_string":true, "line_numbers":true,
                        "byte_offsets":true, "stats":true, "null_data":terminator == 0,
                        "ban_nul":false,
                    }),
                );
                let expected = [
                    format!("3:{}:needle", len + 2).into_bytes(),
                    vec![terminator],
                    format!("4:{}:needle\r", len + 9).into_bytes(),
                    vec![terminator],
                ]
                .concat();
                assert_eq!(out, expected, "terminator={terminator}, len={len}");
                assert_eq!(tally["searched"], data.len());
                assert_eq!(tally["matched_lines"], 2);
                assert_eq!(tally["matches"], 2);
            }
        }
    }

    #[test]
    fn ordinary_record_retention_preserves_acceptance_modes_and_tallies() {
        let data = b"z\naa\nz\na\nz\nz\na\nz\n";
        for (mut config, expected, lines, matches) in [
            (json!({}), b"aa\na\na\n".as_slice(), 3, 4),
            (json!({"quiet":true}), b"".as_slice(), 3, 4),
            (json!({"files_only":true}), b"<stdin>\n".as_slice(), 3, 4),
            (json!({"files_without_match":true}), b"".as_slice(), 3, 4),
            (json!({"count_only":true}), b"3\n".as_slice(), 3, 4),
            (json!({"count_matches":true}), b"4\n".as_slice(), 3, 4),
            (
                json!({"count_only":true,"invert":true}),
                b"5\n".as_slice(),
                5,
                0,
            ),
            (json!({"passthru":true}), data.as_slice(), 3, 4),
            (
                json!({"context_before":1,"context_after":1}),
                data.as_slice(),
                3,
                4,
            ),
            (
                json!({"context_after":2,"max_count":1}),
                b"aa\nz\na\n".as_slice(),
                2,
                3,
            ),
            (
                json!({"count_only":true,"max_count":1}),
                b"1\n".as_slice(),
                1,
                2,
            ),
            (json!({"max_count":1}), b"aa\n".as_slice(), 1, 2),
            (json!({"quiet":true,"max_count":1}), b"".as_slice(), 1, 2),
            (json!({"stop_on_nonmatch":true}), b"aa\n".as_slice(), 1, 2),
            (
                json!({"stop_on_nonmatch":true,"quiet":true}),
                b"".as_slice(),
                1,
                2,
            ),
            (
                json!({"stop_on_nonmatch":true,"files_only":true}),
                b"<stdin>\n".as_slice(),
                1,
                2,
            ),
            (
                json!({"stop_on_nonmatch":true,"passthru":true}),
                b"z\naa\nz\n".as_slice(),
                1,
                2,
            ),
            (
                json!({"stop_on_nonmatch":true,"invert":true}),
                b"z\nz\n".as_slice(),
                2,
                0,
            ),
        ] {
            config["patterns"] = json!(["a"]);
            config["stats"] = json!(true);
            let (out, tally, _) = run(data, config.clone());
            assert_eq!(out, expected, "{config}");
            assert_eq!(tally["selected"], true, "{config}");
            assert_eq!(tally["matched_lines"], lines, "{config}");
            assert_eq!(tally["matches"], matches, "{config}");
        }
    }

    // ripgrep 14.1.1.
    // Each from ripgrep 14.1.1.
    #[test]
    fn a_selected_line_is_matched_with_the_byte_before_it_in_view() {
        let (lines, nuls) = ("foo one\nfoo two\n,foo\n", "foo one\0foo two\0x\nfoo\0");
        for (data, config, want) in [
            (nuls, json!({"patterns": ["^foo"]}), "foo\0foo two\0foo\0"),
            (
                nuls,
                json!({"patterns": ["foo.*"], "line_regexp": true, "engine": "pcre2"}),
                "foo one\0foo two\0foo\0",
            ),
            (nuls, json!({"patterns": [r"\bfoo"]}), "foo\0foo\0foo\0"),
            (lines, json!({"patterns": ["^foo"]}), "foo\nfoo\n"),
            (lines, json!({"patterns": [r"\Afoo"]}), "foo\nfoo two\n"),
            (
                lines,
                json!({"patterns": [r"(?<!\n)foo"], "engine": "pcre2"}),
                "foo\nfoo two\nfoo\n",
            ),
            (
                lines,
                json!({"patterns": ["(?<=,)foo|^foo"], "engine": "pcre2"}),
                "foo\nfoo\nfoo\n",
            ),
        ] {
            let null_data = data.contains('\0');
            let with = |more: serde_json::Value| {
                let mut config = config.clone();
                config["null_data"] = null_data.into();
                config["ban_nul"] = (!null_data).into();
                config
                    .as_object_mut()
                    .unwrap()
                    .extend(more.as_object().unwrap().clone());
                config
            };
            let (out, _, _) = run(data.as_bytes(), with(json!({"only_matching": true})));
            assert_eq!(String::from_utf8_lossy(&out), want, "{config}");
            // Every line is still selected, and -v shows a context line alone.
            let (out, _, _) = run(data.as_bytes(), with(json!({"count_only": true})));
            let count = want.matches(if null_data { '\0' } else { '\n' }).count();
            let end = if null_data { '\0' } else { '\n' };
            assert_eq!(String::from_utf8_lossy(&out), format!("{count}{end}"));
        }
        let config = json!({"patterns": ["^foo"], "null_data": true, "ban_nul": false,
            "invert": true, "context_before": 1, "replace": "X"});
        let (out, _, _) = run(b"foo one\0foo two\0bar\0", config);
        assert_eq!(String::from_utf8_lossy(&out), "X two\0bar\0");
    }

    #[test]
    fn a_line_that_starts_ripgreps_buffer_has_nothing_before_it() {
        let nul = json!({"patterns": ["^foo"], "null_data": true, "ban_nul": false});
        let line = json!({"patterns": [r"\Afo"]});
        let behind = json!({"patterns": [r"(?<=\n)a|b"], "engine": "pcre2"});
        let long = |size: usize| [vec![b'x'; size - 1], b"\nfoo\nfoo\n".to_vec()].concat();
        let (stdin, block) = (long(8 * 1024), long(64 * 1024));
        for (data, config, read, mapped) in [
            // The last record, without its end.
            (
                &b"foo one\0foo two"[..],
                &nul,
                "foo\0foo\0",
                "foo\0foo two\0",
            ),
            // A line that ends in the three bytes read for a byte-order mark
            // is a read of its own, a longer one is not.
            (b"fo\nfoo\nfoo\n", &line, "fo\nfo\nfoo\n", "fo\nfoo\nfoo\n"),
            (b"f\n\nfoo\n", &line, "fo\n", "foo\n"),
            (b"foo\nfoo\n", &line, "fo\nfoo\n", "fo\nfoo\n"),
            (b"x\nab\n", &behind, "b\n", "a\nb\n"),
            (b"xyz\nab\n", &behind, "a\nb\n", "a\nb\n"),
            (b"fo\0foo\0", &nul, "foo\0", "foo\0"),
            (b"\xef\xbb\xbffo\nfoo\n", &line, "fo\nfoo\n", "fo\nfoo\n"),
            (&block, &line, "fo\nfoo\n", "foo\nfoo\n"),
        ] {
            let mut config = config.clone();
            config["only_matching"] = true.into();
            for binary in ["text", "convert"] {
                if binary == "convert" && data.contains(&0) {
                    continue;
                }
                for (origin, want) in [("file", read), ("stdin", read), ("mapped", mapped)] {
                    let (out, _) = print_binary(data, &config, binary, origin);
                    let shown = String::from_utf8_lossy(&data[..data.len().min(20)]);
                    assert_eq!(out, want, "{shown:?} {origin} {binary}");
                }
            }
        }
        // Standard input is handed over 8 KiB first, a file is not.
        let config = json!({"patterns": [r"\Afo"], "only_matching": true});
        for (origin, want) in [("stdin", "fo\nfoo\n"), ("file", "foo\nfoo\n")] {
            let (out, _) = print_binary(&stdin, &config, "text", origin);
            assert_eq!(out, want, "{origin}");
        }
    }

    #[test]
    fn an_inverted_stop_prints_the_line_it_passes_over_where_the_input_ends_there() {
        for (data, context, want) in [
            ("bbb\nccc\na N\n", 1, "bbb\nccc\na N\n"),
            ("bbb\nccc\na N", 2, "bbb\nccc\na N\n"),
            ("bbb\nccc\na N\nd N\n", 1, "bbb\nccc\nd N\n"),
            ("bbb\nccc\na N\nd N\ne N\n", 2, "bbb\nccc\nd N\n"),
            ("bbb\nccc\na N\n", 0, "bbb\nccc\n"),
        ] {
            let config = json!({
                "patterns": ["N"],
                "invert": true,
                "stop_on_nonmatch": true,
                "context_after": context,
            });
            let (out, _, _) = run(data.as_bytes(), config);
            assert_eq!(String::from_utf8_lossy(&out), want, "{data:?} {context}");
        }
    }

    #[test]
    fn retained_context_keeps_bytes_and_captures_while_unused_records_recycle() {
        let data = b"before\na1\nunused\nunused\nunused\na2\ntail\n".repeat(100);
        let (out, tally, _) = run(
            &data,
            json!({"patterns":["a([12])$"],"replace":"<$1>","context_before":1,"context_after":1,"stats":true}),
        );
        let group = b"before\n<1>\nunused\n--\nunused\n<2>\ntail\n";
        let expected = (0..100)
            .flat_map(|_| group.iter().copied())
            .collect::<Vec<_>>();
        assert_eq!(out, expected);
        assert_eq!(tally["matched_lines"], 200);
        assert_eq!(tally["matches"], 200);
        assert_eq!(tally["searched"], data.len());
    }

    #[test]
    fn record_completion_reuses_remaining_poll_allowance() {
        let data = b"event=42 status=ok\n".repeat(10_000);
        let (out, tally, calls) = run(
            &data,
            json!({"patterns":["event=[0-9]+.*status=fail"], "count_only":true, "stats":true}),
        );
        assert!(out.is_empty());
        assert_eq!(tally["searched"], data.len());
        assert_eq!(tally["matched_lines"], 0);
        assert!(calls < 100, "short negative records needed {calls} drains");
    }

    #[test]
    fn dense_literal_matches_share_poll_allowance() {
        let data = [vec![b'a'; 64 * 1024], b"\n".to_vec()].concat();
        for pattern in ["a", "abcdef|a"] {
            let (out, tally, calls) = run(
                &data,
                json!({"patterns":[pattern],"count_matches":true,"stats":true}),
            );
            assert_eq!(out, b"65536\n", "{pattern}");
            assert_eq!(tally["matched_lines"], 1, "{pattern}");
            assert_eq!(tally["matches"], 65_536, "{pattern}");
            assert_eq!(tally["searched"], data.len(), "{pattern}");
            assert!(calls < 2_000, "{pattern} needed {calls} drains");
        }
    }

    #[test]
    fn ready_output_does_not_start_an_unrelated_record_search() {
        use crate::Stream;
        let mut stream = super::Rg {
            haystack: None,
            ending: false,
            config: super::Config::default(),
            program: super::Program::with_options(
                &["needle".to_owned()],
                crate::commands::builtin::rg_matcher::Options::default(),
            )
            .unwrap(),
            input: None,
            finder: None,
        };
        stream.begin(b"{}").unwrap();
        let data = [b"needle\n".to_vec(), vec![b'x'; 64 * 1024], b"\n".to_vec()].concat();
        let mut out = Vec::new();
        stream.feed(&data, &mut out).unwrap();
        while out.is_empty() {
            stream.drain(&mut out).unwrap();
        }
        assert_eq!(out, b"needle\n");
        let input = stream.input.as_ref().unwrap();
        assert!(input.search.is_none());
        assert!(input.searching_number <= 1);
        assert!(stream.busy());
        stream.finish(&mut out).unwrap();
        while stream.busy() {
            stream.drain(&mut out).unwrap();
        }
        assert_eq!(out, b"needle\n");
    }

    fn matched_record(data: Vec<u8>, program: &super::Program) -> super::Record {
        let mut search = program.start(data, true);
        while !search.step(program, &mut 17) {}
        let matches = std::sync::Arc::new(search.take_matches());
        let data = std::sync::Arc::new(search.take_haystack());
        super::Record {
            content: 0..data.len(),
            full_end: data.len(),
            data,
            number: 1,
            offset: 0,
            cr: false,
            terminated: false,
            found: 0..matches.len(),
            matched: !matches.is_empty(),
            matches,
        }
    }

    #[test]
    fn replacement_bytes_and_spans_resume_with_one_work_unit() {
        let program =
            super::Program::with_options(&["(?<x>a)".into()], super::Options::default()).unwrap();
        let record = matched_record(vec![b'a'; 8192], &program);
        let mut replacement = super::Replacement::new(
            record,
            std::sync::Arc::new(b"<$x>".to_vec()),
            0..8192,
            0..8192,
            1,
        );
        let mut calls = 0;
        while !replacement.poll(&program, &mut 1) {
            calls += 1;
            assert!(calls < 1_000_000);
        }
        assert!(calls > 8192 * 4);
        assert_eq!(replacement.out.take(), b"<a>".repeat(8192));
        assert_eq!(
            replacement.spans.take(),
            (0..8192).map(|at| (at * 3, at * 3 + 3)).collect::<Vec<_>>()
        );
    }

    #[test]
    fn multiline_arrays_resume_with_one_work_unit() {
        let program = super::Program::with_options(
            &["a\\n".into()],
            super::Options {
                multiline: true,
                ..super::Options::default()
            },
        )
        .unwrap();
        let record = matched_record(b"a\nx\n".repeat(8192), &program);
        let matches = std::sync::Arc::try_unwrap(record.matches).ok().unwrap();
        let data = std::sync::Arc::try_unwrap(record.data).ok().unwrap();
        let mut multi = super::Multi::new(data, matches, super::LineScan::default());
        let config = super::Config {
            multiline: true,
            ..super::Config::default()
        };
        let mut calls = 0;
        while !multi.prepare(&config, &mut 1) {
            calls += 1;
            assert!(calls < 1_000_000);
        }
        assert!(calls > 8192 * 5);
        assert_eq!(multi.lines.len(), 16384);
        assert_eq!(multi.regions.len(), 8192);
        for (at, region) in multi.regions.iter().enumerate() {
            assert_eq!(
                (region.first, region.last, region.from, region.to),
                (at * 2, at * 2, at, at + 1)
            );
        }
    }

    #[test]
    fn a_whole_line_search_by_inner_literals_selects_the_lines_that_match() {
        let lines: [&[u8]; 5] = [
            b"ERROR user=alice",
            b"ERROR user=bob",
            b"user=alice ERROR",
            b"INFO no literal at all",
            b"x ERROR y user=alice z",
        ];
        let data: Vec<u8> = (0..400)
            .flat_map(|n| [lines[n % 5], b"\n"].concat())
            .collect();
        let config = json!({
            "patterns": [".*ERROR.*user=alice.*"],
            "line_regexp": true,
            "line_numbers": true,
        });
        let expected: Vec<u8> = (0..400)
            .filter(|n| n % 5 == 0 || n % 5 == 4)
            .flat_map(|n| [format!("{}:", n + 1).as_bytes(), lines[n % 5], b"\n"].concat())
            .collect();
        assert_eq!(run(&data, config).0, expected);
    }

    #[test]
    fn multiline_lines_are_the_same_whatever_the_budget() {
        let program = super::Program::with_options(
            &["b\\r?\\n".into()],
            super::Options {
                multiline: true,
                crlf: true,
                ..super::Options::default()
            },
        )
        .unwrap();
        let data = b"ab\r\n\n\r\nlonger line b\nb\r\ntail".repeat(64);
        let config = super::Config {
            multiline: true,
            crlf: true,
            ..super::Config::default()
        };
        let table = |budget: usize| {
            let record = matched_record(data.clone(), &program);
            let matches = std::sync::Arc::try_unwrap(record.matches).ok().unwrap();
            let data = std::sync::Arc::try_unwrap(record.data).ok().unwrap();
            let mut multi = super::Multi::new(data, matches, super::LineScan::default());
            while !multi.prepare(&config, &mut budget.clone()) {}
            let lines: Vec<_> = (0..multi.lines.len())
                .map(|index| multi.lines.get(index))
                .map(|line| (line.start, line.end, line.full_end, line.cr))
                .collect();
            let regions: Vec<_> = multi
                .regions
                .iter()
                .map(|region| (region.first, region.last, region.from, region.to))
                .collect();
            (lines, regions)
        };
        let whole = table(usize::MAX / 2);
        assert_eq!(whole.0.len(), 64 * 5 + 1);
        assert_eq!(whole.0[0], (0, 2, 4, true));
        assert_eq!(
            *whole.0.last().unwrap(),
            (data.len() - 4, data.len(), data.len(), false)
        );
        for budget in [1, 2, 3, 7, 64] {
            assert_eq!(table(budget), whole, "budget {budget}");
        }
    }

    #[test]
    fn multiline_stream_keeps_every_feed_while_busy() {
        let mut stream =
            open(br#"{"patterns":["a\\n"],"multiline":true,"count_only":true}"#).unwrap();
        stream.begin(b"{}").unwrap();
        let data = b"a\nx\n".repeat(32768);
        let mut out = Vec::new();
        for chunk in data.chunks(1024) {
            stream.feed(chunk, &mut out).unwrap();
        }
        stream.finish(&mut out).unwrap();
        while stream.busy() {
            stream.drain(&mut out).unwrap();
        }
        assert_eq!(out, b"32768\n");
    }

    #[test]
    fn growing_input_can_be_discarded_and_replaced() {
        let mut input = super::Input::new(super::Begin::default(), &super::Config::default());
        for _ in 0..100 {
            input.append(&vec![b'a'; 64 * 1024]);
            if input.pending.len() > 1024 * 1024 && input.pending.previous.is_some() {
                break;
            }
        }
        assert!(input.pending.previous.is_some());
        assert!(!std::mem::needs_drop::<super::Line>());
        assert!(!std::mem::needs_drop::<super::Region>());
        drop(input);
        let (out, _, _) = run(b"fresh\n", json!({"patterns":["fresh"]}));
        assert_eq!(out, b"fresh\n");
    }

    #[test]
    fn unterminated_cr_counts_toward_the_column_limit() {
        for (preview, expected) in [
            (false, b"[Omitted long matching line]\r\n".as_slice()),
            (true, b"abc [... omitted end of long line]\r\n".as_slice()),
        ] {
            let (out, _, _) = run(
                b"abc\r",
                json!({"patterns":["a"],"crlf":true,"max_columns":3,"max_columns_preview":preview}),
            );
            assert_eq!(out, expected);
        }
    }

    #[test]
    fn crlf_terminator_cr_selects_a_line_it_does_not_render() {
        for (config, expected) in [
            (
                json!({"patterns":["\\r"],"crlf":true,"multiline":true,"line_numbers":true,"column":true}),
                b"1:a\r\n2:b\r\n4:1:\rd\r\n".as_slice(),
            ),
            (
                json!({"patterns":["\\r"],"crlf":true,"multiline":true,"only_matching":true}),
                b"a\r\nb\r\n\r\r\n".as_slice(),
            ),
            (
                json!({"patterns":["\\r"],"crlf":true,"multiline":true,"line_numbers":true,"replace":"X"}),
                b"1:a\r\n2:b\r\n4:Xd\r\n".as_slice(),
            ),
            (
                json!({"patterns":["\\r"],"crlf":true,"multiline":true,"count_only":true}),
                b"3\r\n".as_slice(),
            ),
            (
                json!({"patterns":["\\r"],"crlf":true,"multiline":true,"invert":true,"line_numbers":true}),
                b"3:c\n".as_slice(),
            ),
            (
                json!({"patterns":["\\r"],"crlf":true,"multiline":true,"invert":true,"passthru":true,"line_numbers":true}),
                b"1:a\r\n2:b\r\n3:c\n4-\rd\r\n".as_slice(),
            ),
        ] {
            assert_eq!(run(b"a\r\nb\r\nc\n\rd\r\n", config).0, expected);
        }
    }

    #[test]
    fn crlf_keeps_an_unterminated_final_cr_as_content() {
        for (config, expected) in [
            (
                json!({"patterns":["a"],"crlf":true,"line_numbers":true}),
                b"2:a\r\r\n".as_slice(),
            ),
            (
                json!({"patterns":["a$"],"crlf":true,"multiline":true,"line_numbers":true}),
                b"2:a\r\r\n".as_slice(),
            ),
            (
                json!({"patterns":["\\r"],"crlf":true,"multiline":true,"only_matching":true}),
                b"x\r\n\r\r\n".as_slice(),
            ),
            (
                json!({"patterns":["\\r"],"crlf":true,"multiline":true,"line_numbers":true,"column":true}),
                b"1:x\r\n2:2:a\r\r\n".as_slice(),
            ),
        ] {
            assert_eq!(run(b"x\r\na\r", config).0, expected);
        }
    }

    #[test]
    fn adjacent_selected_lines_keep_one_context_group() {
        let (out, _, _) = run(
            b"x\na\na\n",
            json!({"patterns":["a"],"line_numbers":true,"context_before":1,"context_after":1}),
        );
        assert_eq!(out, b"1-x\n2:a\n3:a\n");
    }

    #[test]
    fn multiline_before_context_keeps_adjacent_regions_in_one_group() {
        let (out, _, _) = run(
            b"x\na\nb\na\nb\n",
            json!({"patterns":["a\\nb"],"multiline":true,"line_numbers":true,"context_before":1,"context_after":1}),
        );
        assert_eq!(out, b"1-x\n2:a\n3:b\n4:a\n5:b\n");
    }

    #[test]
    fn multiline_inverted_selected_lines_keep_one_context_group() {
        let (out, _, _) = run(
            b"x\na\na\n",
            json!({"patterns":["x\\n"],"multiline":true,"invert":true,"line_numbers":true,"context_before":1,"context_after":1}),
        );
        assert_eq!(out, b"1-x\n2:a\n3:a\n");
    }

    #[test]
    fn multiline_match_limit_prints_final_after_context_once() {
        let (out, _, _) = run(
            b"a\na\nb\nb\n",
            json!({"patterns":["a\\nb"],"multiline":true,"line_numbers":true,"max_count":1,"context_before":1,"context_after":1}),
        );
        assert_eq!(out, b"1-a\n2:a\n3:b\n4-b\n");
    }

    #[test]
    fn inverted_multiline_match_limit_stops_before_passthru_context() {
        let (out, _, _) = run(
            b"x\na\nb\n",
            json!({"patterns":["a\\nb"],"multiline":true,"invert":true,"passthru":true,"max_count":1}),
        );
        assert_eq!(out, b"x\n");
    }

    #[test]
    fn inverted_multiline_match_limit_counts_all_selected_lines() {
        let (out, _, _) = run(
            b"x\ny\nz\na\nb\n",
            json!({"patterns":["a\\nb"],"multiline":true,"invert":true,"passthru":true,"max_count":2}),
        );
        assert_eq!(out, b"x\ny\n");
    }

    #[test]
    fn inverted_multiline_context_searches_each_line_for_submatches() {
        let (out, _, _) = run(
            b"a\nb\nx\na\nb\n",
            json!({"patterns":["(?:a\\nb)|"],"multiline":true,"invert":true,"only_matching":true,"passthru":true}),
        );
        assert_eq!(out, b"\n\n\n\n\n\n\n\n\n\n");
    }

    #[test]
    fn inverted_multiline_context_does_not_print_a_matched_terminator_twice() {
        let (out, _, _) = run(
            b"aa\nx\n",
            json!({"patterns":["a\\n?"],"multiline":true,"invert":true,"only_matching":true,"passthru":true,"line_numbers":true}),
        );
        assert_eq!(out, b"1-a\n1-a\n2:x\n");
    }

    #[test]
    fn multiline_match_limit_preserves_final_pending_region_context_replay() {
        let (out, _, _) = run(
            b"a\nb\nx\na\nb\n",
            json!({"patterns":["a\\nb"],"multiline":true,"line_numbers":true,"max_count":1,"context_after":1}),
        );
        assert_eq!(out, b"1:a\n2:b\n3-x\n3-x\n");
        let (out, _, _) = run(
            b"a\nb\nx\na\nb\nx\na\nb\n",
            json!({"patterns":["a\\nb"],"multiline":true,"line_numbers":true,"max_count":1,"context_after":1}),
        );
        assert_eq!(out, b"1:a\n2:b\n3-x\n");
    }

    #[test]
    fn multiline_after_context_keeps_later_selected_regions_whole() {
        let (out, metadata, _) = run(
            b"a\nb\nx\na\nb\n",
            json!({"patterns":["a\\nb"],"multiline":true,"line_numbers":true,"max_count":1,"context_after":2,"stats":true}),
        );
        assert_eq!(out, b"1:a\n2:b\n3-x\n4:a\n5:b\n4-a\n");
        assert_eq!(metadata["matches"], 2);
        assert_eq!(metadata["matched_lines"], 4);
    }

    #[test]
    fn a_multiline_jump_over_unselected_lines_keeps_the_before_context() {
        let data: String = (1..=40)
            .map(|n| match n {
                12 | 30 => "open\n".to_owned(),
                13 | 31 => "shut\n".to_owned(),
                _ => format!("line {n}\n"),
            })
            .collect();
        let lines = |from: usize, to: usize| -> String {
            (from..=to).map(|n| format!("{n}:line {n}\n")).collect()
        };
        for (config, expected) in [
            (
                json!({"patterns":["open\\nshut"],"context_before":2}),
                "10-line 10\n11-line 11\n12:open\n13:shut\n--\n\
                 28-line 28\n29-line 29\n30:open\n31:shut\n"
                    .to_owned(),
            ),
            (
                json!({"patterns":["open(?s:.*)shut"],"invert":true,"context_before":2}),
                lines(1, 11) + "--\n30-open\n31-shut\n" + &lines(32, 40),
            ),
            (
                json!({"patterns":["open(?s:.*)shut"],"invert":true,"context_before":3,
                       "context_after":1}),
                lines(1, 11) + "12-open\n--\n29-line 29\n30-open\n31-shut\n" + &lines(32, 40),
            ),
        ] {
            let mut config = config;
            config["multiline"] = json!(true);
            config["line_numbers"] = json!(true);
            let (out, _, _) = run(data.as_bytes(), config.clone());
            assert_eq!(String::from_utf8(out).unwrap(), expected, "{config}");
        }
    }

    #[test]
    fn multiline_passthru_searches_to_the_end_when_limit_exceeds_matches() {
        let (out, _, _) = run(
            b"a\nb\nx\n",
            json!({"patterns":["a\\nb"],"multiline":true,"passthru":true,"line_numbers":true,"max_count":2}),
        );
        assert_eq!(out, b"1:a\n2:b\n3-x\n");
    }

    #[test]
    fn inverted_multiline_context_search_yields_for_a_long_line() {
        let data = [b"a".repeat(100_000), b"\nx\n".to_vec()].concat();
        let (out, _, calls) = run(
            &data,
            json!({"patterns":["a+\\n"],"multiline":true,"invert":true,"only_matching":true,"passthru":true}),
        );
        assert_eq!(out, data);
        assert!(calls > 10);
    }

    #[test]
    fn replacement_locations_are_positions_in_the_replaced_bytes() {
        let (out, _, _) = run(
            "éx xx\n".as_bytes(),
            json!({"patterns":["(?<letter>x)"],"replace":"<${letter}>","only_matching":true,"byte_offsets":true,"column":true,"line_numbers":true}),
        );
        assert_eq!(out, b"1:3:2:<x>\n1:7:6:<x>\n1:10:9:<x>\n");
    }

    #[test]
    fn ten_thousand_groups_search_without_unused_captures() {
        let pattern = "(a)".repeat(10_000);
        let data = [vec![b'a'; 10_000], vec![b'\n']].concat();
        for quiet in [false, true] {
            let (out, tally, _) = run(
                &data,
                json!({"patterns":[pattern], "quiet":quiet, "line_regexp":true}),
            );
            assert_eq!(out, if quiet { Vec::new() } else { data.clone() });
            assert_eq!(tally["selected"], true);
        }
        let (out, _, _) = run(
            &data,
            json!({"patterns":[pattern], "replace":"literal", "line_regexp":true}),
        );
        assert_eq!(out, b"literal\n");
        for mode in [
            "quiet",
            "files_only",
            "files_without_match",
            "count_only",
            "count_matches",
            "json",
        ] {
            let mut config = json!({"patterns":[pattern], "replace":"$1"});
            config[mode] = json!(true);
            assert!(
                open(&serde_json::to_vec(&config).unwrap()).is_ok(),
                "{mode}"
            );
        }
    }

    #[test]
    fn capture_replacement_reports_scratch_refusal_before_searching() {
        let config = serde_json::to_vec(&json!({
            "patterns":["(a)".repeat(10_000)], "replace":"$1",
        }))
        .unwrap();
        let error = open(&config).err().unwrap();
        assert_eq!(
            error.message,
            "regex search working memory exceeds the 67108864 byte limit"
        );
    }

    #[test]
    fn replacement_preserves_whole_named_and_unmatched_capture_priority() {
        let (out, _, _) = run(
            b"a ab\n",
            json!({
                "patterns":["(?<first>a|ab)(?<optional>b)?"],
                "replace":"<$0|${first}|$2|${optional}>",
                "only_matching":true,
            }),
        );
        assert_eq!(out, b"<a|a||>\n<ab|a|b|b>\n");
    }

    #[test]
    fn unterminated_final_empty_matches_select_without_a_submatch() {
        let (out, metadata, _) = run(b"x", json!({"patterns":["$"],"only_matching":true}));
        assert_eq!(out, b"x\n");
        assert_eq!(metadata["selected"], true);
    }

    #[test]
    fn empty_matches_use_byte_positions_and_skip_a_nonempty_matches_end() {
        let (out, _, _) = run(
            "ébx\n".as_bytes(),
            json!({"patterns":["b*"],"only_matching":true,"byte_offsets":true}),
        );
        assert_eq!(out, b"0:\n1:\n2:b\n4:\n");
    }

    #[test]
    fn multiline_adjacent_matches_share_a_json_region() {
        let (out, _, _) = run(
            b"a\na\nb\na\n",
            json!({"patterns":["a\\n?"],"multiline":true,"json":true,"line_numbers":true}),
        );
        let records: Vec<Value> = out
            .split(|&byte| byte == b'\n')
            .filter(|line| !line.is_empty())
            .map(|line| serde_json::from_slice(line).unwrap())
            .collect();
        assert_eq!(records.len(), 2);
        assert_eq!(records[0]["data"]["lines"]["text"], "a\na\n");
        assert_eq!(
            records[0]["data"]["submatches"].as_array().unwrap().len(),
            2
        );
    }

    #[test]
    fn multiline_counts_matches_inside_merged_regions() {
        let (out, _, _) = run(
            b"a\na\nb\na\n",
            json!({"patterns":["a\\n?"],"multiline":true,"count_only":true}),
        );
        assert_eq!(out, b"3\n");
    }

    #[test]
    fn inverted_json_context_reports_real_regex_submatches() {
        let (out, _, _) = run(
            b"x\ny\n",
            json!({"patterns":["x"],"json":true,"invert":true,"context_before":1,"line_numbers":true}),
        );
        let first: Value =
            serde_json::from_slice(out.split(|&b| b == b'\n').next().unwrap()).unwrap();
        assert_eq!(first["type"], "context");
        assert_eq!(first["data"]["submatches"][0]["match"]["text"], "x");
    }

    #[test]
    fn json_preserves_malformed_bytes() {
        let (out, _, _) = run(
            b"\xffx\n",
            json!({"patterns":["x"],"json":true,"line_numbers":true,"ban_nul":false}),
        );
        let record: Value = serde_json::from_slice(&out).unwrap();
        assert_eq!(record["data"]["lines"]["bytes"], "/3gK");
        assert_eq!(record["data"]["submatches"][0]["start"], 1);
    }

    /// What rg prints for a file, a line of dots standing for one of
    /// `filler`, whether it matched, and how far it says it searched.
    fn searched(data: &[u8], config: &Value, mode: &str, origin: &str) -> (String, bool, u64) {
        let mut stream = open(&serde_json::to_vec(config).unwrap()).unwrap();
        let begin = json!({"name": "f", "binary_mode": mode, "origin": origin});
        stream.begin(&serde_json::to_vec(&begin).unwrap()).unwrap();
        let mut out = Vec::new();
        for chunk in data.chunks(10_000) {
            stream.feed(chunk, &mut out).unwrap();
            while stream.busy() {
                stream.drain(&mut out).unwrap();
            }
        }
        stream.finish(&mut out).unwrap();
        while stream.busy() {
            stream.drain(&mut out).unwrap();
        }
        let mut tally = Vec::new();
        stream.metadata(&mut tally);
        let tally: Value = serde_json::from_slice(&tally).unwrap();
        let out = String::from_utf8(out).unwrap();
        (
            out.replace(&".".repeat(79), "."),
            stream.status() == 0,
            tally["searched"].as_u64().unwrap(),
        )
    }

    fn print_binary(data: &[u8], config: &Value, mode: &str, origin: &str) -> (String, bool) {
        let (out, matched, _) = searched(data, config, mode, origin);
        (out, matched)
    }

    fn filler() -> Vec<u8> {
        [vec![b'.'; 79], b"\n".to_vec()].concat().repeat(900)
    }

    fn found(nul: usize) -> String {
        format!("binary file matches (found \"\\0\" byte around offset {nul})\n")
    }

    #[test]
    fn a_nul_hides_the_line_ahead_of_a_match_and_the_match_behind_it() {
        let (none, some) = (|| (String::new(), false), |nul| (found(nul), true));
        // The file, then what it prints mapped and read.
        for (data, context, mapped, read) in [
            (&b"one\nfoo \0\n"[..], json!({}), some(8), some(8)),
            (
                b"one\nfoo \0\n",
                json!({"context_after": 1}),
                some(8),
                some(8),
            ),
            (
                b"one\nfoo \0\n",
                json!({"context_before": 1}),
                none(),
                none(),
            ),
            (b"one\nfoo \0\n", json!({"passthru": true}), none(), none()),
            (b"foo \0\n", json!({"context_before": 1}), some(4), some(4)),
            (b"foo \0\n", json!({"passthru": true}), some(4), some(4)),
            // Read, the NUL ends a line ahead of the match.
            (b"x\0 foo\n", json!({}), some(1), some(1)),
            (b"x\0 foo\n", json!({"context_before": 1}), some(1), none()),
            (b"x\0 foo\n", json!({"passthru": true}), some(1), none()),
        ] {
            for multiline in [false, true] {
                let mut config = context.clone();
                config["patterns"] = json!([if multiline { r"foo.*\n" } else { "foo" }]);
                config["multiline"] = json!(multiline);
                // Across lines the whole file is searched as one, read or not.
                let read = if multiline { &mapped } else { &read };
                let printed = |origin| print_binary(data, &config, "convert", origin);
                assert_eq!(printed("mapped"), mapped, "{config} {data:?}");
                assert_eq!(&printed("file"), read, "{config} {data:?}");
                assert_eq!(&printed("stdin"), read, "{config} {data:?}");
            }
        }
    }

    #[test]
    fn a_nul_ends_a_line_of_a_file_that_is_read_but_not_mapped() {
        for (config, mapped, read) in [
            (
                json!({"patterns": ["foo"], "invert": true}),
                String::new(),
                found(2),
            ),
            (
                json!({"patterns": ["foo"], "invert": true, "files_only": true}),
                String::new(),
                "f\n".to_owned(),
            ),
            (
                json!({"patterns": ["bar"], "invert": true, "count_only": true}),
                "1\n".to_owned(),
                "2\n".to_owned(),
            ),
            (
                json!({"patterns": ["a . foo"], "line_regexp": true, "count_only": true}),
                "1\n".to_owned(),
                String::new(),
            ),
        ] {
            for (origin, out) in [("mapped", mapped), ("file", read)] {
                let matched = !out.is_empty();
                assert_eq!(
                    print_binary(b"a \0 foo\n", &config, "convert", origin),
                    (out, matched),
                    "{config} {origin}"
                );
            }
        }
    }

    #[test]
    fn a_nul_past_the_first_read_hides_what_that_read_brings() {
        let plain = json!({"patterns": ["foo"]});
        let after = json!({"patterns": ["foo"], "context_after": 1});
        let before = json!({"patterns": ["foo"], "context_before": 2});
        let ending = |tail: &[u8]| [&b"foo\n"[..], &filler(), tail].concat();
        let lone = [filler(), b"x\nbar\0\nfoo\n".to_vec()].concat();
        let own = [filler(), b"foo \0\n".to_vec()].concat();
        // A mapped file is looked through only where it prints; a read one
        // is known to be binary once the NUL has come.
        for (data, config, mapped, read) in [
            (
                ending(b"bar\0\n"),
                &plain,
                "foo\n".to_owned(),
                format!("foo\n{}", found(72_007)),
            ),
            (
                ending(b"bar\0\nfoo\n"),
                &plain,
                "foo\nfoo\n".to_owned(),
                format!("foo\n{}", found(72_007)),
            ),
            (
                ending(b"bar\0\nfoo\n"),
                &before,
                format!("foo\n--\n.\n{}", found(72_007)),
                format!("foo\n--\n{}", found(72_007)),
            ),
            (
                ending(b"foo\nbar\0\n"),
                &after,
                format!("foo\n.\n--\nfoo\n{}", found(72_011)),
                format!("foo\n.\n--\n{}", found(72_011)),
            ),
            (own.clone(), &plain, found(72_004), found(72_004)),
        ] {
            for (origin, out) in [("mapped", mapped), ("file", read)] {
                assert_eq!(
                    print_binary(&data, config, "convert", origin),
                    (out, true),
                    "{config} {origin}"
                );
            }
        }
        // The lines ahead of the one that hides the match are printed.
        for (data, origin, out, matched) in [
            (&lone, "mapped", "x\n".to_owned(), false),
            (&lone, "file", String::new(), false),
            (&own, "mapped", format!(".\n.\n{}", found(72_004)), true),
            (&own, "file", String::new(), false),
        ] {
            assert_eq!(
                print_binary(data, &before, "convert", origin),
                (out, matched),
                "{origin}"
            );
        }
    }

    #[test]
    fn a_walked_file_says_where_a_nul_ended_its_search_after_a_match() {
        let data = [&b"foo\n"[..], &filler(), b"bar\0\nfoo\n"].concat();
        let warning = "WARNING: stopped searching binary file after match \
                       (found \"\\0\" byte around offset 72007)\n";
        for (config, out, matched) in [
            (
                json!({"patterns": ["foo"]}),
                format!("foo\n{warning}"),
                true,
            ),
            (json!({"patterns": ["bar"]}), String::new(), false),
            (
                json!({"patterns": ["foo"], "count_only": true}),
                String::new(),
                false,
            ),
            (
                json!({"patterns": ["foo"], "files_only": true}),
                "f\n".to_owned(),
                true,
            ),
            // Every match is counted for --stats, so the NUL is met; --json
            // counts none where the listing takes its place.
            (
                json!({"patterns": ["foo"], "files_only": true, "stats": true}),
                String::new(),
                false,
            ),
            (
                json!({"patterns": ["foo"], "files_only": true, "json": true}),
                "f\n".to_owned(),
                true,
            ),
        ] {
            assert_eq!(
                print_binary(&data, &config, "quit", "file"),
                (out, matched),
                "{config}"
            );
        }
    }

    #[test]
    fn a_mapped_walked_file_is_left_at_a_line_that_counts_and_holds_a_nul() {
        let data = [&b"foo\n"[..], &filler(), b"foo \0\nfoo\n"].concat();
        for (config, out) in [
            (json!({"count_only": true}), ""),
            (json!({"count_matches": true}), ""),
            (json!({"files_only": true}), "f\n"),
            (json!({"files_only": true, "stats": true}), ""),
            // The line with the NUL is not one -v counts.
            (json!({"count_only": true, "invert": true}), "900\n"),
        ] {
            let mut config = config;
            config["patterns"] = json!(["foo"]);
            assert_eq!(
                print_binary(&data, &config, "quit", "mapped"),
                (out.to_owned(), !out.is_empty()),
                "{config}"
            );
        }
    }

    #[test]
    fn an_inverted_search_across_lines_goes_on_past_the_line_a_match_ends_on() {
        let data = b"bar\nfoo\nfoo\nbar\n";
        for (pattern, out) in [
            // The match takes the first two lines, and nothing ahead of the
            // third is left for a second one to start with.
            (r"\s+foo", "foo\nbar\n"),
            (r"foo\n", "bar\nbar\n"),
            (r"r\nfoo\nfoo", "bar\n"),
            (r"\bfoo\s", "bar\nbar\n"),
            (r"x*\s?", ""),
        ] {
            for engine in ["default", "pcre2"] {
                let config = json!({
                    "patterns": [pattern], "engine": engine, "multiline": true, "invert": true,
                });
                assert_eq!(
                    print_binary(data, &config, "convert", "mapped"),
                    (out.to_owned(), !out.is_empty()),
                    "{config}"
                );
            }
        }
        // A summary counts the matches in the lines, which -v leaves none.
        for (option, out) in [
            ("count_only", ""),
            ("files_only", ""),
            ("quiet", ""),
            ("files_without_match", "f\n"),
        ] {
            let config =
                json!({"patterns": [r"foo\n"], "multiline": true, "invert": true, option: true});
            assert_eq!(
                print_binary(data, &config, "convert", "mapped"),
                (out.to_owned(), false),
                "{option}"
            );
        }
    }

    #[test]
    fn a_summary_across_lines_looks_through_what_it_counts_for_a_nul() {
        let ahead = [&b"foo\n"[..], &filler(), b"foo \0\nfoo\n"].concat();
        let lone = [filler(), b"foo \0\nfoo\n".to_vec()].concat();
        for (option, first, second) in [
            ("count_only", "", ""),
            ("count_matches", "", ""),
            // The first match ends the search, the NUL behind it or in it.
            ("files_only", "f\n", ""),
        ] {
            let config = json!({"patterns": [r"foo.*\n"], "multiline": true, option: true});
            for (data, out) in [(&ahead, first), (&lone, second)] {
                assert_eq!(
                    print_binary(data, &config, "quit", "file"),
                    (out.to_owned(), !out.is_empty()),
                    "{option}"
                );
            }
        }
    }

    #[test]
    fn a_search_that_ends_early_says_how_far_ripgrep_searched() {
        let (plain, binary, last) = (
            &b"ab\nfoo 1\nx\nfoo 2\ny\n"[..],
            &b"bar\nx\0 foo\n"[..],
            &b"foo\nx\n"[..],
        );
        for (data, config, mapped, read) in [
            // A search that ends with the file counts all of it.
            (plain, json!({}), 19, 19),
            (plain, json!({"count_only": true}), 19, 19),
            (plain, json!({"files_only": true}), 19, 19),
            // One that does not counts none of the read it ends in; the
            // first read is three bytes where a line ends in them.
            (plain, json!({"max_count": 1}), 9, 3),
            (plain, json!({"max_count": 1, "context_after": 1}), 9, 0),
            (plain, json!({"stop_on_nonmatch": true}), 11, 3),
            (last, json!({"max_count": 1}), 4, 0),
            // A mapped file's NUL is where its search ends.
            (binary, json!({}), 5, 0),
            (binary, json!({"count_only": true}), 5, 11),
            (binary, json!({"invert": true}), 5, 0),
            (binary, json!({"max_count": 1}), 5, 0),
            // Across lines the whole file is one slice, read or not.
            (
                plain,
                json!({"patterns": [r"foo 1\nx"], "multiline": true}),
                19,
                19,
            ),
        ] {
            let mut config = config;
            if config["patterns"].is_null() {
                config["patterns"] = json!(["foo"]);
            }
            config["stats"] = json!(true);
            for (origin, want) in [("mapped", mapped), ("file", read)] {
                let (_, _, found) = searched(data, &config, "convert", origin);
                assert_eq!(found, want, "{config} {origin}");
            }
        }
    }

    #[test]
    fn crlf_replacement_column_limit_counts_replaced_bytes() {
        for preview in [false, true] {
            for data in [b"a\r\n".as_slice(), b"a\n".as_slice(), b"a\r".as_slice()] {
                for maximum in [0, 1, 2] {
                    let (out, _, _) = run(
                        data,
                        json!({"patterns":["a"],"replace":"X","crlf":true,"max_columns":maximum,"max_columns_preview":preview}),
                    );
                    let expected = if data == b"a\r" {
                        if maximum == 1 {
                            if preview {
                                b"X [... 0 more matches]\r\n".as_slice()
                            } else {
                                b"[Omitted long line with 1 matches]\r\n".as_slice()
                            }
                        } else {
                            b"X\r\r\n".as_slice()
                        }
                    } else {
                        b"X\r\n".as_slice()
                    };
                    assert_eq!(out, expected, "{data:?}, M={maximum}, preview={preview}");
                }
            }
        }
    }

    #[test]
    fn crlf_anchors_and_replacements_use_original_line_offsets() {
        let (out, _, _) = run(
            b"ax\r\nbx\n",
            json!({"patterns":["x$"],"replace":"long","crlf":true,"line_numbers":true,"byte_offsets":true,"column":true}),
        );
        assert_eq!(out, b"1:2:0:along\r\n2:2:4:blong\r\n");
    }

    #[test]
    fn multiline_crlf_match_slices_measure_only_rendered_content() {
        for preview in [false, true] {
            for vimgrep in [false, true] {
                let (out, _, _) = run(
                    b"a\r\nb\r\n",
                    json!({"patterns":["a\\r?\\nb"],"crlf":true,"multiline":true,"only_matching":true,"vimgrep":vimgrep,"max_columns":1,"max_columns_preview":preview}),
                );
                assert_eq!(out, b"a\r\nb\r\n", "preview={preview}, vimgrep={vimgrep}");
            }
        }
    }

    #[test]
    fn multiline_crlf_match_slices_preserve_offsets_and_record_content() {
        let (out, _, _) = run(
            b"xxa\r\nbb\r\n",
            json!({"patterns":["a\\r?\\nb"],"crlf":true,"multiline":true,"only_matching":true,"line_numbers":true,"column":true,"byte_offsets":true,"max_columns":1}),
        );
        assert_eq!(out, b"1:3:2:a\r\n2:3:2:b\r\n");
        let (out, _, _) = run(
            b"a\r\nb\rc\r\n",
            json!({"patterns":["a\\r?\\nb\\r"],"crlf":true,"multiline":true,"only_matching":true}),
        );
        assert_eq!(out, b"a\r\nb\r\r\n");
        let (out, _, _) = run(
            b"a\r\nb\r\0",
            json!({"patterns":["a\\r?\\nb\\r"],"crlf":true,"multiline":true,"only_matching":true,"null_data":true,"ban_nul":false}),
        );
        assert_eq!(out, b"a\r\nb\r\0");
    }

    #[test]
    fn trim_removes_vertical_tab_from_selected_and_context_records() {
        let data = b"\x0bbefore\n\t\x0balpha\n\x0c\x0bafter\n";
        let (out, _, _) = run(
            data,
            json!({"patterns":["alpha"],"trim":true,"line_numbers":true,"column":true,"byte_offsets":true,"context_before":1,"context_after":1}),
        );
        assert_eq!(out, b"1-0-before\n2:3:8:alpha\n3-16-after\n");
        let (out, _, _) = run(b"\x0balpha\n", json!({"patterns":["alpha"]}));
        assert_eq!(out, b"\x0balpha\n");
        let (out, _, _) = run(
            b"\x0balpha\0",
            json!({"patterns":["alpha"],"trim":true,"null_data":true,"ban_nul":false}),
        );
        assert_eq!(out, b"alpha\0");
    }

    #[test]
    fn trim_removes_vertical_tab_from_matches_and_captures_without_moving_offsets() {
        for replace in [None, Some("$1")] {
            let (out, _, _) = run(
                b"\x0balpha\n",
                json!({"patterns":["(\\valpha)"],"replace":replace,"trim":true,"only_matching":true,"line_numbers":true,"column":true,"byte_offsets":true}),
            );
            assert_eq!(out, b"1:1:0:alpha\n", "replace={replace:?}");
        }
    }

    #[test]
    fn multiline_crlf_replacements_frame_the_rendered_records() {
        for (data, replacement, expected) in [
            (b"a\r\nb\r\n".as_slice(), "X", b"X\r\n".as_slice()),
            (b"a\nb\n".as_slice(), "X", b"X\r\n".as_slice()),
            (b"a\r\nb".as_slice(), "X", b"X\r\n".as_slice()),
            (b"a\r\nb\r".as_slice(), "X", b"X\r\r\n".as_slice()),
            (b"a\r\nb\r\n".as_slice(), "X\r\nY", b"X\r\nY\r\n".as_slice()),
            (b"a\r\nb\r\n".as_slice(), "$0", b"a\r\nb\r\n".as_slice()),
        ] {
            let (out, _, _) = run(
                data,
                json!({"patterns":["a\\r?\\nb"],"replace":replacement,"crlf":true,"multiline":true}),
            );
            assert_eq!(out, expected, "{data:?}, replace={replacement:?}");
        }
    }

    #[test]
    fn multiline_crlf_match_replacements_keep_only_literal_final_crs() {
        for vimgrep in [false, true] {
            for (data, replacement, expected) in [
                (b"a\nb\n".as_slice(), "X\r", b"X\r\n".as_slice()),
                (b"a\nb".as_slice(), "X\r", b"X\r\r\n".as_slice()),
                (b"a\r\nb\r\n".as_slice(), "X\r\nY", b"X\r\nY\r\n".as_slice()),
                (b"a\r\nb\r\n".as_slice(), "$0", b"a\r\nb\r\n".as_slice()),
            ] {
                let (out, _, _) = run(
                    data,
                    json!({"patterns":["a\\r?\\nb"],"replace":replacement,"crlf":true,"multiline":true,"only_matching":true,"vimgrep":vimgrep}),
                );
                assert_eq!(
                    out, expected,
                    "{data:?}, replace={replacement:?}, vimgrep={vimgrep}"
                );
            }
        }
        for (data, replacement, expected) in [
            (b"a\nb\n".as_slice(), "X", b"X\r\n".as_slice()),
            (b"a\nb".as_slice(), "X\r", b"X\r\r\n".as_slice()),
            (b"a\r\nb\r".as_slice(), "X", b"X\r\r\n".as_slice()),
        ] {
            let (out, _, _) = run(
                data,
                json!({"patterns":["a\\r?\\nb"],"replace":replacement,"crlf":true,"multiline":true,"vimgrep":true}),
            );
            assert_eq!(out, expected, "{data:?}, replace={replacement:?}");
        }
    }

    #[test]
    fn multiline_crlf_replacement_limits_measure_rendered_records() {
        for preview in [false, true] {
            for (data, maximum) in [(b"a\r\nb\r\n".as_slice(), 3), (b"a\nb\n".as_slice(), 2)] {
                let config = json!({"patterns":["a\\r?\\nb"],"replace":"X","crlf":true,"multiline":true,"max_columns":maximum,"max_columns_preview":preview});
                let (out, _, _) = run(data, config.clone());
                assert_eq!(out, b"X\r\n", "{data:?}, M={maximum}, preview={preview}");
                let mut limited = config;
                limited["max_columns"] = json!(maximum - 1);
                let (out, _, _) = run(data, limited);
                assert_ne!(
                    out,
                    b"X\r\n",
                    "{data:?}, M={}, preview={preview}",
                    maximum - 1
                );
                assert!(out.ends_with(b"\r\n"));
            }
        }
    }

    #[test]
    fn multiline_replacement_limits_count_all_matches_in_the_region() {
        for (maximum, preview, expected) in [(3, false, b"2"), (1, true, b"1")] {
            let (out, _, _) = run(
                b"a\r\nba\r\nb\r\n",
                json!({"patterns":["a\\r?\\nb"],"replace":"X","crlf":true,"multiline":true,"max_columns":maximum,"max_columns_preview":preview}),
            );
            let counts = out
                .iter()
                .copied()
                .filter(|byte| byte.is_ascii_digit())
                .collect::<Vec<_>>();
            assert_eq!(counts, expected);
            assert!(out.ends_with(b"\r\n"));
        }
    }

    #[test]
    fn multiline_null_replacements_preserve_cr_as_record_content() {
        for only_matching in [false, true] {
            for replacement in ["X\r", "X\r\nY"] {
                let (out, _, _) = run(
                    b"a\r\nb\0",
                    json!({"patterns":["a\\r?\\nb"],"replace":replacement,"crlf":true,"multiline":true,"null_data":true,"ban_nul":false,"only_matching":only_matching}),
                );
                assert_eq!(out, [replacement.as_bytes(), b"\0"].concat());
            }
        }
        for multiline in [false, true] {
            let pattern = if multiline { "a\\r?\\nb" } else { "b" };
            for vimgrep in [false, true] {
                for replace in [None, Some("X")] {
                    let data = b"a\r\nb\r\0";
                    let (out, _, _) = run(
                        data,
                        json!({"patterns":[pattern],"replace":replace,"crlf":true,"multiline":multiline,"null_data":true,"ban_nul":false,"vimgrep":vimgrep}),
                    );
                    let expected = if replace.is_none() {
                        data.as_slice()
                    } else if multiline {
                        b"X\r\0".as_slice()
                    } else {
                        b"a\r\nX\r\0".as_slice()
                    };
                    assert_eq!(
                        out, expected,
                        "multiline={multiline}, vimgrep={vimgrep}, replace={replace:?}"
                    );
                }
            }
        }
    }

    #[test]
    fn capture_references_follow_the_upstream_ascii_grammar() {
        let (out, _, _) = run(
            b"a\n",
            json!({"patterns":["(?<x>a)"],"replace":"${x}-$x-$1x-${x-y}-${4294967296}-$$"}),
        );
        assert_eq!(out, b"a-a--${x-y}--$\n");
    }

    #[test]
    fn preview_counts_graphemes_and_preserves_original_bytes() {
        let (out, _, _) = run(
            "e\u{301}xyz\n".as_bytes(),
            json!({"patterns":["."],"max_columns":1,"max_columns_preview":true}),
        );
        assert_eq!(out, "e\u{301} [... omitted end of long line]\n".as_bytes());
    }

    #[test]
    fn long_capture_expansion_and_json_each_need_several_drains() {
        let data = [b"a".repeat(100_000), b"\n".to_vec()].concat();
        let (out, _, calls) = run(&data, json!({"patterns":["(a+)"],"replace":"$1$1"}));
        assert_eq!(out.len(), 200_001);
        assert!(calls > 10);
        let (out, _, calls) = run(&data, json!({"patterns":["a+"],"json":true}));
        let record: Value = serde_json::from_slice(&out).unwrap();
        assert_eq!(
            record["data"]["lines"]["text"].as_str().unwrap().len(),
            100_001
        );
        assert!(calls > 10);
    }

    #[test]
    fn multiline_replacement_line_numbers_follow_the_rendered_prefix() {
        let (out, _, _) = run(
            b"a\na\n",
            json!({"patterns":["a\\n?"],"replace":"Q\nR\nS","multiline":true,"only_matching":true,"column":true,"line_numbers":true,"byte_offsets":true}),
        );
        assert_eq!(
            out,
            b"1:1:0:Q\n2:1:0:R\n3:1:0:S\n3:6:5:Q\n4:6:5:R\n5:6:5:S\n"
        );
    }

    #[test]
    fn only_matching_prints_no_piece_for_a_line_a_match_holds_only_the_terminator_of() {
        let lines = b"bar\n\nfoo\n2026\n".as_slice();
        let numbered = json!({"line_numbers":true,"column":true,"byte_offsets":true});
        for (data, pattern, extra, expected) in [
            (lines, "\\n\\d{4}", json!({}), b"2026\n".as_slice()),
            (lines, "bar\\n+foo", json!({}), b"bar\nfoo\n"),
            (lines, "\\n", json!({}), b""),
            (lines, "\\n\\d{4}", numbered.clone(), b"4:4:8:2026\n"),
            (lines, "bar\\n+foo", numbered, b"1:1:0:bar\n3:1:0:foo\n"),
            (
                lines,
                "bar\\n+foo",
                json!({"replace":"$0","line_numbers":true}),
                b"1:bar\n3:foo\n",
            ),
            (
                b"axb\naxb\n",
                "xb\\n",
                json!({"replace":"Q\n\nR","line_numbers":true}),
                b"1:Q\n3:R\n3:Q\n5:R\n",
            ),
            (b"axb\naxb\n", "xb\\n", json!({"replace":"\n"}), b""),
        ] {
            let mut config = json!({"patterns":[pattern],"multiline":true,"only_matching":true});
            let more = extra.as_object().unwrap().clone();
            config.as_object_mut().unwrap().extend(more);
            let (out, metadata, _) = run(data, config);
            assert_eq!(out, expected, "{pattern} {extra}");
            assert_eq!(metadata["selected"], true);
        }
    }

    #[test]
    fn a_multiline_trim_takes_a_lines_leading_whitespace_not_a_pieces() {
        let lines = b"  foo  bar\n   baz  qux\n\tend\n".as_slice();
        let numbered = json!({"line_numbers":true});
        for (pattern, extra, expected) in [
            ("o  bar\\n +baz", json!({}), b"o  bar\nbaz\n".as_slice()),
            (" +bar\\n +baz", json!({}), b"  bar\nbaz\n"),
            ("\\s+", json!({}), b"  \n  \n"),
            (
                "\\s+\\w+",
                numbered.clone(),
                b"1:foo\n1:  bar\n2:baz\n2:  qux\n3:end\n",
            ),
            (
                "\\s+\\w+",
                json!({"line_numbers":true,"column":true}),
                b"1:1:foo\n1:6:  bar\n2:11:baz\n2:18:  qux\n3:23:end\n",
            ),
            (
                "\\s+\\w+",
                json!({"byte_offsets":true}),
                b"0:foo\n5:  bar\n10:baz\n17:  qux\n22:end\n",
            ),
            (
                "\\s+\\w+",
                json!({"replace":"<$0>","line_numbers":true}),
                b"1:<  foo>\n1:<  bar>\n1:<\n2:baz>\n2:<  qux>\n2:<\n3:end>\n",
            ),
            (
                "\\s+\\w+",
                json!({"replace":" <$0>","line_numbers":true}),
                b"1:<  foo>\n1: <  bar>\n1: <\n2:baz>\n2: <  qux>\n2: <\n3:end>\n",
            ),
            ("^\\s+foo", json!({"replace":"  $0"}), b"foo\n"),
            ("qux\\n", json!({"replace":"\t$0"}), b"\tqux\n"),
            (
                " +bar\\n +baz",
                json!({"replace":"[$0]"}),
                b"[  bar\nbaz]\n",
            ),
            (
                "bar\\n +baz",
                json!({"replace":"  <$0>"}),
                b"  <bar\nbaz>\n",
            ),
            (" +bar", json!({}), b"bar\n"),
            (" +", numbered, b"1:\n1:\n2:\n2:\n"),
        ] {
            let mut config = json!({
                "patterns":[pattern],"multiline":true,"only_matching":true,"trim":true
            });
            let more = extra.as_object().unwrap().clone();
            config.as_object_mut().unwrap().extend(more);
            let (out, metadata, _) = run(lines, config);
            assert_eq!(
                String::from_utf8_lossy(&out),
                String::from_utf8_lossy(expected),
                "{pattern} {extra}"
            );
            assert_eq!(metadata["selected"], true);
        }
        let (out, _, _) = run(
            lines,
            json!({"patterns":["\\s+"],"only_matching":true,"trim":true}),
        );
        assert_eq!(out, b"\n\n\n\n\n");
    }

    #[test]
    fn the_pieces_of_a_line_read_its_leading_whitespace_once_between_them() {
        // Each piece inside the indent would read it again from the line's
        // start: 20,000 one-space pieces, 200 million bytes.
        let data = [b" ".repeat(20_000), b"x  y\n\t\t\tz\n".to_vec()].concat();
        for (extra, expected) in [
            (json!({}), b" \n \n".as_slice()),
            (json!({"line_numbers":true}), b"1: \n1: \n"),
            (json!({"replace":" "}), b" \n \n \n \n \n \n \n"),
        ] {
            let mut config = json!({
                "patterns":["\\s"],"multiline":true,"only_matching":true,"trim":true
            });
            let more = extra.as_object().unwrap().clone();
            config.as_object_mut().unwrap().extend(more);
            let (out, _, calls) = run(&data, config);
            assert_eq!(out, expected, "{extra}");
            assert!(calls < 100, "{extra}: {calls} calls");
        }
    }

    #[test]
    fn a_multiline_search_kept_across_inputs_finds_each_ones_own_matches() {
        let config = json!({"patterns":["a\\nb"],"multiline":true,"line_numbers":true});
        let mut stream = open(&serde_json::to_vec(&config).unwrap()).unwrap();
        let mut out = Vec::new();
        for data in [
            b"a\nb\nc\n".as_slice(),
            b"x\na\nb\n",
            b"none\n",
            b"ab\na\nb a\nb\n",
        ] {
            stream
                .begin(br#"{"name":"<stdin>","label":null,"binary_mode":"text"}"#)
                .unwrap();
            stream.feed(data, &mut out).unwrap();
            stream.finish(&mut out).unwrap();
            while stream.busy() {
                stream.drain(&mut out).unwrap();
            }
        }
        assert_eq!(out, b"1:a\n2:b\n2:a\n3:b\n2:a\n3:b a\n4:b\n");
    }

    #[test]
    fn null_multiline_assertions_keep_nul_in_the_matching_context() {
        for (pattern, data, expected, selected) in [
            ("a$", b"a\0".as_slice(), b"".as_slice(), false),
            ("^a", b"\0a\0".as_slice(), b"".as_slice(), false),
            ("a$", b"a\n\0".as_slice(), b"a\n\0".as_slice(), true),
            ("^a", b"\na\0".as_slice(), b"\na\0".as_slice(), true),
        ] {
            let (out, tally, _) = run(
                data,
                json!({"patterns":[pattern],"multiline":true,"null_data":true,"ban_nul":false}),
            );
            assert_eq!(out, expected, "{pattern:?} on {data:?}");
            assert_eq!(tally["selected"], selected, "{pattern:?} on {data:?}");
        }
    }

    #[test]
    fn null_multiline_record_counts_are_distinct_from_match_counts() {
        for (pattern, data, count, matches) in [
            (
                "a",
                b"a a\0".as_slice(),
                b"1\0".as_slice(),
                b"2\0".as_slice(),
            ),
            (
                "^a",
                b"a\na\0".as_slice(),
                b"1\0".as_slice(),
                b"2\0".as_slice(),
            ),
            (
                "a$",
                b"a\na\0".as_slice(),
                b"1\0".as_slice(),
                b"1\0".as_slice(),
            ),
            (
                "^a",
                b"\na\0\na\0".as_slice(),
                b"2\0".as_slice(),
                b"2\0".as_slice(),
            ),
            (
                "a$",
                b"a\n\0a\n\0".as_slice(),
                b"2\0".as_slice(),
                b"2\0".as_slice(),
            ),
        ] {
            for (counts_matches, expected) in [(false, count), (true, matches)] {
                let (out, tally, _) = run(
                    data,
                    json!({"patterns":[pattern],"multiline":true,"null_data":true,"ban_nul":false,
                        "count_only":!counts_matches,"count_matches":counts_matches}),
                );
                assert_eq!(
                    out, expected,
                    "{pattern:?} on {data:?}, matches={counts_matches}"
                );
                assert_eq!(tally["selected"], true);
            }
        }
    }

    #[test]
    fn null_multiline_inverted_record_counts_remain_selected() {
        for counts_matches in [false, true] {
            let (out, tally, _) = run(
                b"b\0x\0",
                json!({"patterns":["a$"],"multiline":true,"null_data":true,"ban_nul":false,
                    "invert":true,"count_only":!counts_matches,"count_matches":counts_matches}),
            );
            assert_eq!(out, b"2\0");
            assert_eq!(tally["selected"], true);
        }
    }

    #[test]
    fn null_record_empty_matches_use_ordinary_rendering_and_selection() {
        for (data, config, expected, selected) in [
            (vec![97, 10], serde_json::from_str(r#"{"patterns":["^|$"],"multiline":true,"null_data":true,"ban_nul":false,"only_matching":true}"#).unwrap(), vec![0, 0], true),
            (vec![97, 10], serde_json::from_str(r#"{"patterns":["^|$"],"multiline":true,"null_data":true,"ban_nul":false,"only_matching":true,"line_numbers":true,"column":true,"byte_offsets":true}"#).unwrap(), vec![49, 58, 49, 58, 48, 58, 0, 49, 58, 50, 58, 49, 58, 0], true),
            (vec![97, 10], serde_json::from_str(r#"{"patterns":["^|$"],"multiline":true,"null_data":true,"ban_nul":false,"vimgrep":true,"line_numbers":true,"column":true}"#).unwrap(), vec![49, 58, 49, 58, 97, 10, 0, 49, 58, 50, 58, 97, 10, 0], true),
            (vec![97, 10], serde_json::from_str(r#"{"patterns":["^|$"],"multiline":true,"null_data":true,"ban_nul":false,"count_only":true}"#).unwrap(), vec![49, 0], true),
            (vec![97, 10], serde_json::from_str(r#"{"patterns":["^|$"],"multiline":true,"null_data":true,"ban_nul":false,"count_matches":true}"#).unwrap(), vec![50, 0], true),
            (vec![97, 10], serde_json::from_str(r#"{"patterns":["^|$"],"multiline":true,"null_data":true,"ban_nul":false}"#).unwrap(), vec![97, 10, 0], true),
            (vec![97, 10], serde_json::from_str(r#"{"patterns":["^|$"],"multiline":true,"null_data":true,"ban_nul":false,"quiet":true}"#).unwrap(), vec![], true),
            (vec![97, 10, 0], serde_json::from_str(r#"{"patterns":["^|$"],"multiline":true,"null_data":true,"ban_nul":false,"only_matching":true}"#).unwrap(), vec![0, 0, 0], true),
            (vec![97, 10, 0], serde_json::from_str(r#"{"patterns":["^|$"],"multiline":true,"null_data":true,"ban_nul":false,"only_matching":true,"line_numbers":true,"column":true,"byte_offsets":true}"#).unwrap(), vec![49, 58, 49, 58, 48, 58, 0, 49, 58, 50, 58, 49, 58, 0, 49, 58, 51, 58, 50, 58, 0], true),
            (vec![97, 10, 0], serde_json::from_str(r#"{"patterns":["^|$"],"multiline":true,"null_data":true,"ban_nul":false,"vimgrep":true,"line_numbers":true,"column":true}"#).unwrap(), vec![49, 58, 49, 58, 97, 10, 0, 49, 58, 50, 58, 97, 10, 0, 49, 58, 51, 58, 97, 10, 0], true),
            (vec![97, 10, 0], serde_json::from_str(r#"{"patterns":["^|$"],"multiline":true,"null_data":true,"ban_nul":false,"count_only":true}"#).unwrap(), vec![49, 0], true),
            (vec![97, 10, 0], serde_json::from_str(r#"{"patterns":["^|$"],"multiline":true,"null_data":true,"ban_nul":false,"count_matches":true}"#).unwrap(), vec![51, 0], true),
            (vec![97, 10, 0], serde_json::from_str(r#"{"patterns":["^|$"],"multiline":true,"null_data":true,"ban_nul":false}"#).unwrap(), vec![97, 10, 0], true),
            (vec![97, 10, 0], serde_json::from_str(r#"{"patterns":["^|$"],"multiline":true,"null_data":true,"ban_nul":false,"quiet":true}"#).unwrap(), vec![], true),
            (vec![97], serde_json::from_str(r#"{"patterns":["$"],"multiline":true,"null_data":true,"ban_nul":false,"only_matching":true}"#).unwrap(), vec![97, 0], true),
            (vec![97], serde_json::from_str(r#"{"patterns":["$"],"multiline":true,"null_data":true,"ban_nul":false,"only_matching":true,"line_numbers":true,"column":true,"byte_offsets":true}"#).unwrap(), vec![49, 58, 48, 58, 97, 0], true),
            (vec![97], serde_json::from_str(r#"{"patterns":["$"],"multiline":true,"null_data":true,"ban_nul":false,"vimgrep":true,"line_numbers":true,"column":true}"#).unwrap(), vec![49, 58, 97, 0], true),
            (vec![97], serde_json::from_str(r#"{"patterns":["$"],"multiline":true,"null_data":true,"ban_nul":false,"count_only":true}"#).unwrap(), vec![49, 0], true),
            (vec![97], serde_json::from_str(r#"{"patterns":["$"],"multiline":true,"null_data":true,"ban_nul":false,"count_matches":true}"#).unwrap(), vec![48, 0], true),
            (vec![97], serde_json::from_str(r#"{"patterns":["$"],"multiline":true,"null_data":true,"ban_nul":false}"#).unwrap(), vec![97, 0], true),
            (vec![97], serde_json::from_str(r#"{"patterns":["$"],"multiline":true,"null_data":true,"ban_nul":false,"quiet":true}"#).unwrap(), vec![], true),
        ] {
            let (out, tally, _) = run(&data, config);
            assert_eq!(out, expected);
            assert_eq!(tally["selected"], selected);
        }
    }
}
