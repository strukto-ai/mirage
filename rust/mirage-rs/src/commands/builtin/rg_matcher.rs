// Ordered NFA execution adapted from regex-automata 0.4.7,
// src/nfa/thompson/pikevm.rs. Copyright (c) 2014 The Rust Project Developers.
// Licensed under MIT OR Apache-2.0. The license texts are retained in the
// repository's third-party license records.
// The advice after a refused pattern is ripgrep 14.1.1's, licensed under MIT.
// See licenses/third_party/ripgrep.txt.

use std::ops::Deref;

use grep_regex::{CompiledNfa, LiteralFilters, RegexMatcherBuilder};
use regex_automata::hybrid::{LazyStateID, dfa};
use regex_automata::nfa::thompson::backtrack::{self, BoundedBacktracker};
use regex_automata::nfa::thompson::{self, NFA, State, WhichCaptures};
use regex_automata::util::look::Look;
use regex_automata::util::prefilter::Prefilter;
use regex_automata::util::primitives::{NonMaxUsize, StateID};
use regex_automata::{Anchored, Input, MatchErrorKind, MatchKind, PatternID, Span};
use regex_syntax::hir::Hir;

use crate::io::memory::{memory_fits, memory_room};
use crate::utils::pcre::{self, Pcre};
use crate::utils::regex::counted::{self, Counted, End, Reading};
use crate::utils::regex::hints::SearchHints;
use crate::utils::regex::{Step, literal::Literal, suits_automata};

use crate::StreamError;

#[derive(Clone, Copy, Debug)]
pub(crate) enum CaptureRequirement {
    WholeMatch,
    All,
}

struct SearchMemoryLimit(usize);

const SEARCH_MEMORY_LIMIT: SearchMemoryLimit = SearchMemoryLimit(64 * 1024 * 1024);

/// The backtracking steps of a -P search that weigh as much as one byte of
/// rg's work, so a search past every quick limit ends a step of it.
const PCRE_STEPS_PER_UNIT: usize = 16;

/// rg's own limit on a compiled pattern, in bytes, and how many times the
/// size it counts compiling one takes at most.
const REGEX_SIZE: usize = 100 << 20;
const COMPILED: usize = 5;

/// What one of Unicode's large classes takes as it is read, in bytes: all
/// of a pattern's are read before its size is counted.
const CLASS: usize = 20_000;

/// The states each automaton of a search may hold, in bytes: room for an
/// ordinary pattern's many times over, and too little for one whose NFA is
/// so large that building a state would hold the host, which the NFA
/// searches alone.
const AUTOMATON_STATES: usize = 512 * 1024;

/// The bytes an automaton must read for each state it builds, once its
/// states have filled their room, or give the search up: a counted search
/// takes less time than building one does.
const AUTOMATON_BYTES_PER_STATE: usize = 64;

/// The same where the NFA is all there is to give it to, and how often the
/// automaton may first fill its room again.
const LAST_BYTES_PER_STATE: usize = 10;
const LAST_REFILLS: usize = 3;

/// The most bytes an automaton reads before the states it built on the way
/// are counted against the budget.
const STRETCH: usize = 64;

/// The most (NFA state, position) pairs the backtracker may visit to read a
/// found match's groups, the bound of its work in one step; a longer match
/// leaves its groups to the NFA, a step at a time.
const BACKTRACK_VISITS: usize = 64 * 1024;

impl SearchMemoryLimit {
    fn check(&self, nfa: &NFA) -> Result<(), StreamError> {
        let states = nfa.states().len();
        let consuming = nfa
            .states()
            .iter()
            .filter(|state| {
                matches!(
                    state,
                    State::Match { .. }
                        | State::ByteRange { .. }
                        | State::Sparse(_)
                        | State::Dense(_)
                )
            })
            .count();
        let slots = nfa.group_info().slot_len();
        if Self::required_bytes(states, consuming, slots).is_some_and(|bytes| bytes <= self.0) {
            return Ok(());
        }
        Err(StreamError::new(format!(
            "regex search working memory exceeds the {} byte limit",
            self.0
        )))
    }

    fn required_bytes(states: usize, consuming: usize, slots: usize) -> Option<usize> {
        let tables = states.checked_mul(2)?.checked_mul(
            std::mem::size_of::<StateID>()
                + std::mem::size_of::<u64>()
                + std::mem::size_of::<Vec<Option<usize>>>(),
        )?;
        let captures = consuming
            .checked_add(1)?
            .checked_mul(2)?
            .checked_mul(slots)?
            .checked_mul(std::mem::size_of::<Option<usize>>())?;
        let frames = states
            .checked_mul(2)?
            .checked_mul(std::mem::size_of::<Frame>())?;
        tables.checked_add(captures)?.checked_add(frames)
    }
}

#[derive(Clone, Copy, Debug)]
pub(crate) struct Options {
    pub(crate) capture_requirement: CaptureRequirement,
    pub(crate) ignore_case: bool,
    pub(crate) smart_case: bool,
    pub(crate) unicode: bool,
    pub(crate) multiline: bool,
    pub(crate) dotall: bool,
    pub(crate) crlf: bool,
    pub(crate) whole_word: bool,
    pub(crate) line_regexp: bool,
    pub(crate) fixed: bool,
    pub(crate) null_data: bool,
    pub(crate) ban_nul: bool,
    pub(crate) regex_size_limit: Option<usize>,
    pub(crate) dfa_size_limit: Option<usize>,
}

impl Default for Options {
    fn default() -> Self {
        Self {
            capture_requirement: CaptureRequirement::All,
            ignore_case: false,
            smart_case: false,
            unicode: true,
            multiline: false,
            dotall: false,
            crlf: false,
            whole_word: false,
            line_regexp: false,
            fixed: false,
            null_data: false,
            ban_nul: false,
            regex_size_limit: None,
            dfa_size_limit: None,
        }
    }
}

pub(crate) struct Program {
    nfa: NFA,
    /// The lazy automata that find a match, one read forwards to where it
    /// ends and one backwards to where it starts, so the NFA runs only to
    /// record groups. None for a pattern past what they take.
    automata: Option<(dfa::DFA, dfa::DFA)>,
    /// What finds a match where the automata cannot: a pattern whose counts
    /// they have no room for, a text that keeps them building states, or a
    /// byte they do not read. None for a pattern it does not run, which
    /// leaves the search to the NFA. Where -P backtracks, it finds the first
    /// place in a long haystack that a match could start at.
    counted: Option<Box<Counted>>,
    filters: LiteralFilters,
    /// A literal alone or with exact class repetitions on either side.
    exact: Option<Box<Literal>>,
    /// What reads the groups of a match the automata found, in one step,
    /// when the match is short enough for its bounded memory.
    backtracker: Option<BoundedBacktracker>,
    /// Whether a search of many lines at once stops at the first line a
    /// search of each line alone finds a match on: a line search, whose
    /// pattern the builder stripped of the line terminator, that asserts
    /// neither end of the haystack, which a line alone would place at its
    /// own ends. As grep-searcher, it holds for `^` and `$` although
    /// `non_matching` leaves the terminator out for them.
    many_lines: bool,
    /// Whether a line a search of it alone matches is selected only when a
    /// match still starts on it with its terminator in view, as
    /// grep-searcher's fast line search reads a line in its buffer: neither
    /// CRLF line anchor matches between a line's last `\r` and its
    /// terminator. Not where grep-regex finds lines by their inner literals,
    /// as it checks each of those alone, without its terminator.
    selects_with_terminator: bool,
    /// -P's matcher, which searches in place of the NFA where the pattern
    /// has what only a backtracker reads, and reads the groups of a match
    /// where it has not.
    pcre: Option<Box<Pcre>>,
    /// The groups each -P match records: all of them, or the whole match.
    pcre_groups: usize,
    multiline: bool,
    cr_selects: bool,
    lone_lf_selects: bool,
    record_context: bool,
    looks_back: bool,
    pub(crate) required_terms: Option<SearchHints>,
    /// None when the default matcher did not compile an expression.
    pub(crate) outer_ignore_case: Option<bool>,
}

impl Program {
    pub(crate) fn with_options(patterns: &[String], options: Options) -> Result<Self, StreamError> {
        if patterns.is_empty() {
            return Ok(Self {
                nfa: NFA::never_match(),
                automata: None,
                counted: None,
                filters: LiteralFilters::default(),
                exact: None,
                backtracker: None,
                many_lines: false,
                selects_with_terminator: false,
                pcre: None,
                pcre_groups: 0,
                required_terms: None,
                outer_ignore_case: None,
                multiline: false,
                cr_selects: false,
                lone_lf_selects: false,
                record_context: false,
                looks_back: false,
            });
        }
        let mut builder = RegexMatcherBuilder::new();
        builder
            .multi_line(true)
            .case_insensitive(options.ignore_case)
            .case_smart(options.smart_case)
            .unicode(options.unicode)
            .fixed_strings(options.fixed)
            .whole_line(options.line_regexp)
            .word(options.whole_word);
        if options.multiline {
            builder.dot_matches_new_line(options.dotall);
            if options.crlf {
                builder.crlf(true).line_terminator(None);
            }
        } else {
            builder
                .line_terminator(Some(b'\n'))
                .dot_matches_new_line(false);
            if options.crlf {
                builder.crlf(true);
            }
            if options.null_data {
                builder.line_terminator(Some(0));
            }
        }
        let limit = options.regex_size_limit.unwrap_or(REGEX_SIZE);
        let most = memory_room().map_or(limit, |room| room / COMPILED);
        builder.size_limit(limit.min(most));
        let large = |pair: &&[u8]| matches!(pair, [b'\\', b'w' | b'W' | b'p' | b'P']);
        let classes = patterns
            .iter()
            .map(|pattern| pattern.as_bytes().windows(2).filter(large).count())
            .sum::<usize>();
        if !options.fixed && !memory_fits(classes.saturating_mul(CLASS)) {
            return Err(StreamError::new("memory exhausted"));
        }
        if let Some(limit) = options.dfa_size_limit {
            builder.dfa_size_limit(limit);
        }
        if options.ban_nul {
            builder.ban_byte(Some(0));
        }
        let captures = match options.capture_requirement {
            CaptureRequirement::WholeMatch => WhichCaptures::Implicit,
            CaptureRequirement::All => WhichCaptures::All,
        };
        let CompiledNfa {
            nfa,
            reverse,
            non_matching_bytes: non_matching,
            lookup_terms: required_terms,
            outer_ignore_case,
            literal_filters: filters,
            hir,
        } = builder.build_nfa(patterns, captures).map_err(|err| {
            let mut message = err.to_string();
            if message.contains("the literal") && message.contains("not allowed") {
                message.push_str(
                    "\n\nConsider enabling multiline mode with the --multiline flag \
                     (or -U for short).\nWhen multiline mode is enabled, new line \
                     characters can be matched.",
                );
            }
            if message.contains("pattern contains \"\\0\"") {
                message.push_str(
                    "\n\nConsider enabling text mode with the --text flag (or -a for short). \
                     Otherwise,\nbinary detection is enabled and matching a NUL byte is \
                     impossible.",
                );
            }
            StreamError::new(message)
        })?;
        let counted = Counted::new(
            &hir,
            Reading {
                terminator: b'\n',
                text: false,
                word: None,
                preferred: true,
            },
        )
        .map(Box::new);
        let groups = nfa.group_info().group_len(PatternID::ZERO) > 1;
        if groups || counted.is_none() {
            SEARCH_MEMORY_LIMIT.check(&nfa)?;
        }
        let automata = reverse.and_then(|reverse| {
            lazy_automata(
                &nfa,
                reverse,
                filters.prefix.is_some(),
                counted.is_some(),
                &options,
            )
        });
        let terminator = if options.null_data { 0 } else { b'\n' };
        let multiline = options.multiline
            && (!non_matching.contains(terminator)
                || options.null_data && !non_matching.contains(b'\n'));
        let exact = if filters.exact.is_some()
            || matches!(hir.kind(), regex_syntax::hir::HirKind::Concat(_))
        {
            Literal::new(&hir).map(Box::new)
        } else {
            None
        };
        let backtracker = (groups && (automata.is_some() || counted.is_some()))
            .then(|| {
                BoundedBacktracker::builder()
                    .configure(BoundedBacktracker::config().visited_capacity(BACKTRACK_VISITS / 8))
                    .build_from_nfa(nfa.clone())
                    .ok()
            })
            .flatten();
        let looks = nfa.look_set_any();
        let line_search = !options.multiline && !options.null_data && !options.crlf;
        let crlf_anchors =
            line_search && (looks.contains(Look::StartCRLF) || looks.contains(Look::EndCRLF));
        let checks_candidates = crlf_anchors
            && builder
                .checks_candidate_lines(patterns)
                .map_err(|err| StreamError::new(err.to_string()))?;
        let many_lines = line_search
            && !looks.contains(Look::Start)
            && !looks.contains(Look::End)
            && !checks_candidates;
        Ok(Self {
            nfa,
            automata,
            counted,
            filters,
            exact,
            backtracker,
            many_lines,
            selects_with_terminator: crlf_anchors && !checks_candidates,
            pcre: None,
            pcre_groups: 0,
            multiline,
            cr_selects: options.multiline
                && !multiline
                && options.crlf
                && !options.null_data
                && !non_matching.contains(b'\r'),
            lone_lf_selects: false,
            record_context: options.multiline
                && options.null_data
                && non_matching.contains(terminator)
                && !non_matching.contains(b'\n'),
            looks_back: !options.multiline
                && (looks.contains(Look::Start)
                    || options.null_data
                        && (looks.contains(Look::StartLF) || looks.contains(Look::StartCRLF))),
            outer_ignore_case: Some(outer_ignore_case),
            required_terms: required_terms.map(|(texts, whole_word, ignore_case)| SearchHints {
                texts,
                whole_word,
                ignore_case,
            }),
        })
    }

    /// rg -P's program: the list handed to PCRE2 as ripgrep hands it,
    /// `(?:a)|(?:b)`, wrapped for -w and -x, so a refusal's offset counts
    /// into that string.
    pub(crate) fn pcre(patterns: &[String], options: Options) -> Result<Self, StreamError> {
        let joined = patterns
            .iter()
            .map(|pattern| format!("(?:{pattern})"))
            .collect::<Vec<_>>()
            .join("|");
        let display = if options.line_regexp {
            format!("(?m:^)(?:{joined})(?m:$)")
        } else if options.whole_word {
            format!("(?<!\\w)(?:{joined})(?!\\w)")
        } else {
            joined
        };
        let looks_back = !options.multiline && pcre_looks_back(patterns, &options);
        let mode = pcre::Mode {
            unicode: options.unicode,
            bytes: !options.unicode,
            ignore_case: options.ignore_case,
            multi_line: options.null_data || options.multiline || options.crlf || looks_back,
            dotall: options.dotall,
            crlf: options.crlf,
            whole_line: false,
            one_line: !options.null_data && !options.multiline && !options.crlf && !looks_back,
            inside: false,
        };
        let chars = pcre::pattern_chars(display.as_bytes(), mode.bytes)
            .map_err(|err| StreamError::new(err.message))?;
        let refused = |err: pcre::PcreError| {
            let offset = if mode.bytes {
                err.offset
            } else {
                chars[..err.offset.min(chars.len())]
                    .iter()
                    .map(|ch| ch.len_utf8())
                    .sum()
            };
            StreamError::new(format!(
                "PCRE2: error compiling pattern at offset {offset}: {}",
                err.message
            ))
        };
        let compiled = Pcre::new(&chars, mode).map_err(refused)?;
        let pcre_groups = match options.capture_requirement {
            CaptureRequirement::All => compiled.group_count(),
            CaptureRequirement::WholeMatch => 1,
        };
        let required_terms = crate::utils::regex::perl_needles(
            &compiled.regular,
            options.ignore_case,
            options.unicode,
        )
        .and_then(|needles| {
            let texts: Vec<String> = needles
                .into_iter()
                .map(|needle| String::from_utf8(needle).ok().filter(|t| t.len() >= 3))
                .collect::<Option<_>>()?;
            (texts.len() <= 16).then_some(SearchHints {
                texts,
                whole_word: false,
                ignore_case: options.ignore_case,
            })
        });
        let counted = Counted::new(&compiled.hir, compiled.reading()).map(Box::new);
        let mut program = Self {
            nfa: NFA::never_match(),
            automata: None,
            counted,
            filters: LiteralFilters::default(),
            exact: None,
            backtracker: None,
            many_lines: false,
            selects_with_terminator: false,
            pcre: None,
            pcre_groups,
            multiline: options.multiline,
            cr_selects: false,
            lone_lf_selects: options.crlf && !options.multiline && !options.null_data,
            record_context: false,
            looks_back,
            required_terms,
            outer_ignore_case: None,
        };
        if compiled.exact && program.counted.is_some() {
            if pcre_groups > 1 {
                compiled.backtracks().map_err(refused)?;
            }
            program.search_for(&compiled.hir, &options);
        } else if compiled.exact {
            compiled.backtracks().map_err(refused)?;
        }
        program.pcre = Some(Box::new(compiled));
        Ok(program)
    }

    /// Give a -P pattern that is all in `hir` what a search for the default
    /// engine's patterns has, besides the counted search it has already.
    fn search_for(&mut self, hir: &Hir, options: &Options) {
        if self.pcre_groups == 1 {
            self.exact = Literal::new(hir).map(Box::new);
        }
        if self.exact.is_some() || !suits_automata(hir) {
            return;
        }
        let compile = |reverse| {
            thompson::Compiler::new()
                .configure(
                    thompson::Config::new()
                        .utf8(false)
                        .reverse(reverse)
                        .which_captures(WhichCaptures::None),
                )
                .build_from_hir(hir)
                .ok()
        };
        let (Some(nfa), Some(reverse)) = (compile(false), compile(true)) else {
            return;
        };
        self.filters = LiteralFilters::new(hir, usize::MAX, false);
        let prefixed = self.filters.prefix.is_some();
        self.automata = lazy_automata(&nfa, reverse, prefixed, true, options);
        self.nfa = nfa;
    }

    /// Where a search goes on after an empty match that ends at `end`: a
    /// character on for -P, and a byte on otherwise.
    fn past_empty(&self, haystack: &[u8], end: usize) -> usize {
        let width = self.pcre.as_ref().map(|pcre| pcre.unit_len(haystack, end));
        end + width.unwrap_or(1)
    }

    /// Whether -P backtracks to find a match, rather than to read its
    /// groups.
    fn backtracks(&self) -> Option<&Pcre> {
        self.pcre
            .as_deref()
            .filter(|pcre| !pcre.exact || self.counted.is_none())
    }

    pub(crate) fn capture_index(&self, name: &str) -> Option<usize> {
        match &self.pcre {
            Some(pcre) => pcre
                .capture_names()
                .find(|(each, _)| *each == name)
                .map(|(_, index)| index),
            None => self.nfa.group_info().to_index(PatternID::ZERO, name),
        }
    }

    pub(crate) fn is_multiline(&self) -> bool {
        self.multiline
    }

    /// Whether PCRE2 searches: -P, or --engine auto past a refusal.
    pub(crate) fn runs_pcre(&self) -> bool {
        self.pcre.is_some()
    }

    pub(crate) fn uses_record_context(&self) -> bool {
        self.record_context
    }

    /// Whether the matches of a line can hang on the byte before it. A line
    /// is selected on its own, while its matches are then found with the line
    /// before it in view, where `\A`, and `^` past a NUL, no longer hold
    /// (ripgrep 14.1.1).
    pub(crate) fn looks_back(&self) -> bool {
        self.looks_back
    }

    /// Whether a line's final CR can select it although no rendered match
    /// reaches it, as the upstream line search keeps the CRLF it trims when
    /// printing.
    pub(crate) fn cr_selects(&self) -> bool {
        self.cr_selects
    }

    /// Whether a line that ends in a lone `\n` is selected with it in view:
    /// under -P --crlf the line search strips only a whole CRLF, while the
    /// printer strips either.
    pub(crate) fn lone_lf_selects(&self) -> bool {
        self.lone_lf_selects
    }

    /// Whether a matched line that ends in `\r` before its terminator is
    /// searched again with the terminator in view to be selected.
    pub(crate) fn selects_with_terminator(&self) -> bool {
        self.selects_with_terminator
    }

    pub(crate) fn capture_names(&self) -> Box<dyn Iterator<Item = (&str, usize)> + '_> {
        match &self.pcre {
            Some(pcre) => Box::new(pcre.capture_names()),
            None => Box::new(
                self.nfa
                    .group_info()
                    .pattern_names(PatternID::ZERO)
                    .enumerate()
                    .filter_map(|(index, name)| name.map(|name| (name, index))),
            ),
        }
    }

    pub(crate) fn start(&self, haystack: Vec<u8>, all: bool) -> Search {
        Search::new(self, haystack, all)
    }

    /// Whether `next_line` finds the first of many lines with a match.
    pub(crate) fn searches_many_lines(&self) -> bool {
        self.many_lines
    }

    /// No match at all, for a line that `next_line` found holds one where
    /// the output needs no more than that it does.
    pub(crate) fn no_matches(&self) -> Matches {
        Matches {
            rows: Vec::new(),
            captures: Vec::new(),
            group_count: self.nfa.group_info().group_len(PatternID::ZERO),
        }
    }

    pub(crate) fn line_finder(&self) -> LineFinder {
        LineFinder {
            forward: self
                .automata
                .as_ref()
                .filter(|_| self.exact.is_none())
                .map(|(forward, _)| (forward.clone(), forward.create_cache())),
            reverse: self
                .automata
                .as_ref()
                .filter(|_| self.filters.required_ends && !self.selects_with_terminator)
                .map(|(_, reverse)| Box::new((reverse.clone(), reverse.create_cache()))),
        }
    }

    /// The first line of `lines` that may hold a match, as grep-searcher's
    /// fast line search finds it: the exact literal's searcher, or the
    /// required literals and the forward automaton, read the lines
    /// together. Where every match ends with a required literal, each one
    /// found is settled by reading back from its end, as regex-automata's
    /// reverse suffix search does, so a line is not read again from its
    /// start. A line the required literals find with its terminator in
    /// view where the program `selects_with_terminator`, and the line they
    /// stop on is the caller's to search alone. `lines` holds whole lines,
    /// each ended by `terminator` but perhaps the last, at the end of the
    /// input, so an empty match past the last terminator starts no line.
    /// Only for a program that `searches_many_lines`.
    pub(crate) fn next_line(
        &self,
        finder: &mut LineFinder,
        lines: &[u8],
        terminator: u8,
        budget: &mut usize,
    ) -> NextLine {
        debug_assert!(self.many_lines);
        if let Some(exact) = self.exact.as_ref().and_then(|literal| literal.plain()) {
            let found = exact.find(lines);
            *budget =
                budget.saturating_sub(found.map_or(lines.len(), |at| at + exact.needle().len()));
            return found.map_or(NextLine::None, NextLine::Match);
        }
        let mut cursor = 0;
        let mut floor = 0;
        loop {
            let (from, to) = match &self.filters.required {
                Some(filter) => match scan_literals(filter, lines, cursor, budget, false) {
                    Scan::Hit(at, end) => {
                        if let Some(reverse) = finder.reverse.as_deref_mut() {
                            match self.read_backward(reverse, lines, floor, end, budget) {
                                Walked::Done(Some(_)) => return NextLine::Match(at),
                                Walked::Done(None) => {
                                    cursor = at + 1;
                                    continue;
                                }
                                Walked::GaveUp => finder.reverse = None,
                                _ => {}
                            }
                        }
                        (
                            line_start(lines, at, terminator),
                            memchr::memchr(terminator, &lines[at..])
                                .map_or(lines.len(), |i| at + i),
                        )
                    }
                    Scan::Exhausted => return NextLine::None,
                    Scan::Continue(at) => return NextLine::Paused(at),
                    Scan::UseExact => return NextLine::Paused(cursor),
                },
                None => (cursor, lines.len()),
            };
            let Some(automaton) = finder.forward.as_mut() else {
                return NextLine::Candidate(from);
            };
            let seen = (to + usize::from(self.selects_with_terminator)).min(lines.len());
            let (walked, at) = self.read_forward(automaton, &lines[..seen], from, budget);
            match walked {
                Walked::Done(Some(end))
                    if end == lines.len() && lines.last() == Some(&terminator) =>
                {
                    return NextLine::None;
                }
                Walked::Done(Some(end)) => return NextLine::Match(end),
                Walked::Done(None) if self.filters.required.is_some() && to < lines.len() => {
                    cursor = to + 1;
                    floor = cursor;
                }
                Walked::Done(None) => return NextLine::None,
                Walked::Paused | Walked::Idle(_) => return NextLine::Paused(at),
                Walked::Quit => return NextLine::Candidate(at),
                Walked::GaveUp => {
                    finder.forward = None;
                    return NextLine::Candidate(at);
                }
            }
        }
    }

    /// Read `hay` backwards from `end`, a required literal's end, no
    /// further than `from`, to where a match ending there starts, as
    /// `read_forward` charges the budget. A line search's match never
    /// spans a terminator, so the read stops on the line holding `end`.
    fn read_backward(
        &self,
        automaton: &mut (dfa::DFA, dfa::Cache),
        hay: &[u8],
        from: usize,
        end: usize,
        budget: &mut usize,
    ) -> Walked {
        let (refills, held) = (automaton.1.clear_count(), automaton.1.memory_usage());
        let mut walk = Walk::new(end);
        automaton.1.search_start(end);
        let walked = walk.backward(automaton, hay, from, end, budget);
        automaton.1.search_finish(walk.at);
        let built = if automaton.1.clear_count() == refills {
            automaton.1.memory_usage().saturating_sub(held)
        } else {
            usize::MAX
        };
        *budget = budget.saturating_sub(built);
        walked
    }

    /// Read `hay` forwards from `from` to where the leftmost match ends,
    /// the prefix scan taking over each time the automaton goes back to a
    /// start state, with where the read stopped: where it found a match
    /// end, else the byte it read last. The states it builds count against
    /// the budget by the bytes they take, as `Search::locate` counts them.
    fn read_forward(
        &self,
        automaton: &mut (dfa::DFA, dfa::Cache),
        hay: &[u8],
        from: usize,
        budget: &mut usize,
    ) -> (Walked, usize) {
        let prefix = self
            .filters
            .prefix
            .as_ref()
            .filter(|_| !self.nfa.is_always_start_anchored());
        let mut at = from;
        loop {
            if let Some(filter) = prefix {
                match scan_literals(filter, hay, at, budget, true) {
                    Scan::Hit(found, _) => at = found,
                    Scan::Exhausted => return (Walked::Done(None), hay.len()),
                    Scan::Continue(_) | Scan::UseExact => return (Walked::Paused, at),
                }
            }
            let (refills, held) = (automaton.1.clear_count(), automaton.1.memory_usage());
            let mut walk = Walk::new(at);
            automaton.1.search_start(at);
            let walked = walk.forward::<true>(automaton, hay, prefix.is_some(), budget);
            automaton.1.search_finish(walk.at);
            let built = if automaton.1.clear_count() == refills {
                automaton.1.memory_usage().saturating_sub(held)
            } else {
                usize::MAX
            };
            *budget = budget.saturating_sub(built);
            match walked {
                Walked::Idle(next) => at = next,
                walked => return (walked, walk.found.unwrap_or(walk.at)),
            }
        }
    }
}

/// The first of many lines that may hold a match, as `Program::next_line`
/// finds it.
#[derive(Clone, Copy)]
pub(crate) enum NextLine {
    /// The line holding this offset holds a match, and no line before it
    /// holds one.
    Match(usize),
    /// The line holding this offset may hold a match, and no line before
    /// it holds one.
    Candidate(usize),
    /// No line holds a match.
    None,
    /// The budget ran out first, and no line before the one holding this
    /// offset holds a match.
    Paused(usize),
}

/// The forward automaton `Program::next_line` reads lines with, and the
/// states it has built, kept from one read to the next. None once it gave
/// up, which leaves each line to a search of its own. With it, where every
/// match ends with a required literal, the reverse automaton that settles
/// a literal it finds by reading back from the literal's end, so a line
/// that matches is not read again from its start; None once it gave up,
/// and boxed, so a pattern that never reads back holds one pointer for it.
pub(crate) struct LineFinder {
    forward: Option<(dfa::DFA, dfa::Cache)>,
    reverse: Option<Box<(dfa::DFA, dfa::Cache)>>,
}

/// Where the line holding `at` starts.
pub(crate) fn line_start(lines: &[u8], at: usize, terminator: u8) -> usize {
    memchr::memrchr(terminator, &lines[..at]).map_or(0, |i| i + 1)
}

/// The forward and reverse automata of a pattern, each building its states
/// as a search reaches them, or None when `AUTOMATON_STATES` cannot hold
/// them. A Unicode word boundary makes them quit at a byte past ASCII, and
/// a counted search takes that haystack. With `prefixed` the forward one
/// marks its start states, where the prefix scan takes over. With `counted`
/// they give up as soon as a counted search is the faster.
fn lazy_automata(
    nfa: &NFA,
    reverse: NFA,
    prefixed: bool,
    counted: bool,
    options: &Options,
) -> Option<(dfa::DFA, dfa::DFA)> {
    let capacity = options
        .dfa_size_limit
        .map_or(AUTOMATON_STATES, |limit| limit.min(AUTOMATON_STATES));
    let (refills, bytes) = if counted {
        (0, AUTOMATON_BYTES_PER_STATE)
    } else {
        (LAST_REFILLS, LAST_BYTES_PER_STATE)
    };
    let config = dfa::Config::new()
        .unicode_word_boundary(true)
        .cache_capacity(capacity)
        .minimum_cache_clear_count(Some(refills))
        .minimum_bytes_per_state(Some(bytes));
    let forward = dfa::DFA::builder()
        .configure(
            config
                .clone()
                .match_kind(MatchKind::LeftmostFirst)
                .specialize_start_states(prefixed),
        )
        .build_from_nfa(nfa.clone())
        .ok()?;
    let reverse = dfa::DFA::builder()
        .configure(config.match_kind(MatchKind::All))
        .build_from_nfa(reverse)
        .ok()?;
    Some((forward, reverse))
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) struct Match {
    pub(crate) start: usize,
    pub(crate) end: usize,
}

type Capture = Option<(usize, usize)>;

/// Whether a -P pattern may look at the byte before a line: by a look-behind,
/// an anchor that holds at the very start only, or under --null-data any `^`.
fn pcre_looks_back(patterns: &[String], options: &Options) -> bool {
    let behind = |pattern: &String| {
        ["\\A", "\\G", "(*"].iter().any(|at| pattern.contains(at))
            || pattern.split("(?").skip(1).any(|group| {
                let flags = group.trim_start_matches(|c: char| c.is_ascii_alphabetic());
                flags.starts_with(['-', '^']) || group.starts_with("<=") || group.starts_with("<!")
            })
            || options.null_data && pattern.contains('^')
    };
    options.null_data && options.line_regexp || patterns.iter().any(behind)
}

/// A line's matches. `captures` holds every group of each match only when
/// the pattern has groups past the whole match; otherwise group 0 is the
/// row itself, so a line of many short matches keeps one span each.
pub(crate) struct Matches {
    rows: Vec<Match>,
    captures: Vec<Capture>,
    group_count: usize,
}

impl Matches {
    /// Count every place from `by` bytes on.
    pub(crate) fn skip(&mut self, by: usize) {
        for row in &mut self.rows {
            row.start = row.start.saturating_sub(by);
            row.end = row.end.saturating_sub(by);
        }
        for (start, end) in self.captures.iter_mut().flatten() {
            *start = start.saturating_sub(by);
            *end = end.saturating_sub(by);
        }
    }

    pub(crate) fn capture(&self, index: usize, group: usize) -> Capture {
        if group >= self.group_count {
            return None;
        }
        if self.group_count == 1 {
            let row = self.rows[index];
            return Some((row.start, row.end));
        }
        self.captures[index * self.group_count + group]
    }

    pub(crate) fn pop(&mut self) -> Option<Match> {
        self.rows.pop()
    }

    pub(crate) fn clear(&mut self) {
        self.rows.clear();
        self.captures.clear();
    }
}

impl Deref for Matches {
    type Target = [Match];

    fn deref(&self) -> &Self::Target {
        &self.rows
    }
}

struct Growing<T: Copy> {
    values: Vec<T>,
    previous: Option<Vec<T>>,
}

impl<T: Copy> Growing<T> {
    fn new() -> Self {
        Self {
            values: Vec::new(),
            previous: None,
        }
    }

    fn push(&mut self, value: T) -> bool {
        if let Some(previous) = &self.previous {
            if self.values.len() < previous.len() {
                self.values.push(previous[self.values.len()]);
            } else {
                self.previous = None;
            }
            return false;
        }
        if self.values.len() == self.values.capacity() {
            let capacity = self.values.len().saturating_mul(2).max(64);
            self.previous = Some(std::mem::replace(
                &mut self.values,
                Vec::with_capacity(capacity),
            ));
            return false;
        }
        self.values.push(value);
        true
    }

    fn clear(&mut self) {
        self.values.clear();
        self.previous = None;
    }

    fn take(&mut self) -> Vec<T> {
        debug_assert!(self.previous.is_none());
        std::mem::take(&mut self.values)
    }
}

struct States {
    ids: Vec<StateID>,
    seen: Vec<u64>,
    rows: Vec<Vec<Option<usize>>>,
    generation: u64,
}

impl States {
    fn new() -> Self {
        Self {
            ids: Vec::new(),
            seen: Vec::new(),
            rows: Vec::new(),
            generation: 1,
        }
    }

    fn reserve(&mut self, len: usize) {
        self.ids.reserve_exact(len);
        self.seen.reserve_exact(len);
        self.rows.reserve_exact(len);
    }

    fn initialize_one(&mut self) {
        self.seen.push(0);
        self.rows.push(Vec::new());
    }

    fn visit(&mut self, id: StateID) -> bool {
        let seen = &mut self.seen[id.as_usize()];
        if *seen == self.generation {
            return false;
        }
        *seen = self.generation;
        true
    }

    fn clear(&mut self) {
        self.ids.clear();
        self.generation = self
            .generation
            .checked_add(1)
            .expect("a search cannot visit 2^64 byte positions");
    }
}

#[derive(Clone, Copy)]
enum Destination {
    Current,
    Next,
}

#[derive(Clone, Copy)]
enum Origin {
    Start,
    Current(StateID),
}

enum Frame {
    Explore(StateID),
    Alternatives { state: StateID, index: usize },
    Restore { slot: usize, value: Option<usize> },
}

#[derive(Clone, Copy)]
enum Return {
    Threads(usize),
}

struct Closure {
    destination: Destination,
    origin: Origin,
    at: usize,
    stack: Vec<Frame>,
    copying: Option<(StateID, usize)>,
    resume: Return,
}

#[derive(Clone, Copy)]
enum Phase {
    Reject { cursor: usize },
    Forward,
    Reverse { end: usize },
    Count,
    InitializeStates,
    InitializeSlots,
    Byte,
    Closure,
    Threads(usize),
    Candidate { state: StateID, slot: usize },
    ByteDone,
    Emit { group: usize },
    Restart,
    Done,
}

enum Scan {
    Hit(usize, usize),
    Continue(usize),
    Exhausted,
    UseExact,
}

fn scan_literals(
    filter: &Prefilter,
    haystack: &[u8],
    cursor: usize,
    budget: &mut usize,
    prefix: bool,
) -> Scan {
    let longest = filter.max_needle_len();
    if *budget < longest {
        return Scan::UseExact;
    }
    let end = haystack.len().min(cursor.saturating_add(*budget));
    let found = filter.find(haystack, Span::from(cursor..end));
    let safe_end = if end == haystack.len() {
        end
    } else {
        end - (longest - 1)
    };
    if let Some(found) =
        found.filter(|found| !prefix || end == haystack.len() || found.start < safe_end)
    {
        *budget -= end.min(found.start.saturating_add(longest)) - cursor;
        return Scan::Hit(found.start, found.end);
    }
    *budget -= end - cursor;
    if end == haystack.len() {
        Scan::Exhausted
    } else {
        Scan::Continue(safe_end)
    }
}

/// A search's own copy of the program's automata, each with the states it
/// has built.
struct Automata {
    forward: (dfa::DFA, dfa::Cache),
    reverse: (dfa::DFA, dfa::Cache),
}

/// What an automaton's walk comes back with.
enum Walked {
    /// Out of budget; the same walk goes on.
    Paused,
    /// The span is read or no match can follow: where the match ends, read
    /// forwards, or starts, read backwards.
    Done(Option<usize>),
    /// Read forwards, the automaton is back in a start state with nothing
    /// found: a match that reaches past `at` ends where one starting at or
    /// after `at` does.
    Idle(usize),
    /// The automaton quit at a byte it does not read.
    Quit,
    /// The automaton built states faster than it read bytes.
    GaveUp,
}

/// One automaton's walk over a haystack, a byte a step: the state it is in,
/// the next byte it reads, and the last place it saw a match.
struct Walk {
    state: Option<LazyStateID>,
    at: usize,
    found: Option<usize>,
}

impl Walk {
    fn new(at: usize) -> Self {
        Self {
            state: None,
            at,
            found: None,
        }
    }

    /// Read `hay` forwards from where the walk began, unanchored, to where
    /// the leftmost match ends. With `idles` the walk hands back each time
    /// it returns to a start state. With `TIGHT` it reads on in a tight
    /// loop while its states stay known and untagged, for a read of many
    /// lines; a walk to the end of one match is over before that loop pays
    /// for itself.
    #[inline(always)]
    fn forward<const TIGHT: bool>(
        &mut self,
        (dfa, cache): &mut (dfa::DFA, dfa::Cache),
        hay: &[u8],
        idles: bool,
        budget: &mut usize,
    ) -> Walked {
        let mut state = match self.state {
            Some(state) => state,
            None => {
                let input = Input::new(hay).span(self.at..hay.len());
                match dfa.start_state_forward(cache, &input) {
                    Ok(state) => state,
                    Err(err) if matches!(err.kind(), MatchErrorKind::Quit { .. }) => {
                        return Walked::Quit;
                    }
                    Err(_) => return Walked::GaveUp,
                }
            }
        };
        let begin = self.at;
        let stop = hay.len().min(begin.saturating_add(*budget));
        while self.at < stop {
            let mut known = None;
            if TIGHT && !state.is_tagged() {
                let rest = &hay[self.at..stop];
                let read = rest
                    .iter()
                    .position(|&byte| {
                        let next = dfa.next_state_untagged(cache, state, byte);
                        if next.is_tagged() {
                            known = Some(next).filter(|next| !next.is_unknown());
                            return true;
                        }
                        state = next;
                        false
                    })
                    .unwrap_or(rest.len());
                self.at += read;
                if self.at == stop {
                    break;
                }
            }
            state = match known.map_or_else(|| dfa.next_state(cache, state, hay[self.at]), Ok) {
                Ok(state) => state,
                Err(_) => {
                    *budget -= self.at - begin;
                    return Walked::GaveUp;
                }
            };
            if state.is_tagged() {
                // A match state comes one byte late: the match ended before
                // the byte just read.
                if state.is_match() {
                    self.found = Some(self.at);
                } else if state.is_dead() {
                    *budget -= self.at + 1 - begin;
                    return Walked::Done(self.found);
                } else if state.is_quit() {
                    *budget -= self.at + 1 - begin;
                    return Walked::Quit;
                } else if idles && state.is_start() && self.found.is_none() {
                    *budget -= self.at + 1 - begin;
                    return Walked::Idle(self.at + 1);
                }
            }
            self.at += 1;
        }
        *budget -= self.at - begin;
        if self.at < hay.len() || *budget == 0 {
            self.state = Some(state);
            return Walked::Paused;
        }
        *budget -= 1;
        match dfa.next_eoi_state(cache, state) {
            Ok(state) if state.is_quit() => Walked::Quit,
            Ok(state) => {
                if state.is_match() {
                    self.found = Some(hay.len());
                }
                Walked::Done(self.found)
            }
            Err(_) => Walked::GaveUp,
        }
    }

    /// Read `hay[from..end]` backwards from `end`, where a match ends, to
    /// the leftmost place a match ending there starts.
    #[inline(always)]
    fn backward(
        &mut self,
        (dfa, cache): &mut (dfa::DFA, dfa::Cache),
        hay: &[u8],
        from: usize,
        end: usize,
        budget: &mut usize,
    ) -> Walked {
        let mut state = match self.state {
            Some(state) => state,
            None => {
                let input = Input::new(hay).span(from..end).anchored(Anchored::Yes);
                match dfa.start_state_reverse(cache, &input) {
                    Ok(state) => state,
                    Err(err) if matches!(err.kind(), MatchErrorKind::Quit { .. }) => {
                        return Walked::Quit;
                    }
                    Err(_) => return Walked::GaveUp,
                }
            }
        };
        let begin = self.at;
        let stop = from.max(begin.saturating_sub(*budget));
        while self.at > stop {
            state = match dfa.next_state(cache, state, hay[self.at - 1]) {
                Ok(state) => state,
                Err(_) => {
                    *budget -= begin - self.at;
                    return Walked::GaveUp;
                }
            };
            if state.is_tagged() {
                if state.is_match() {
                    self.found = Some(self.at);
                } else if state.is_dead() {
                    *budget -= begin + 1 - self.at;
                    return Walked::Done(self.found);
                } else if state.is_quit() {
                    *budget -= begin + 1 - self.at;
                    return Walked::Quit;
                }
            }
            self.at -= 1;
        }
        *budget -= begin - self.at;
        if self.at > from || *budget == 0 {
            self.state = Some(state);
            return Walked::Paused;
        }
        *budget -= 1;
        // What stands before the span decides the assertions at its start.
        let last = match from.checked_sub(1) {
            Some(before) => dfa.next_state(cache, state, hay[before]),
            None => dfa.next_eoi_state(cache, state),
        };
        match last {
            Ok(state) if state.is_quit() => Walked::Quit,
            Ok(state) => {
                if state.is_match() {
                    self.found = Some(from);
                }
                Walked::Done(self.found)
            }
            Err(_) => Walked::GaveUp,
        }
    }
}

pub(crate) struct Search {
    literal_at: Option<crate::utils::regex::literal::Cursor>,
    haystack: Vec<u8>,
    all: bool,
    phase: Phase,
    from: usize,
    at: usize,
    automata: Option<Box<Automata>>,
    /// The automaton at work and how far it has read.
    walk: Option<Walk>,
    /// An automaton quit on this haystack, which is searched without one.
    quit: bool,
    /// An automaton gave up, and the search goes on without one for good.
    gave_up: bool,
    counting: counted::Search,
    /// Where the match the automata found ends, while the NFA reads its
    /// groups from where it starts.
    match_end: Option<usize>,
    /// The backtracker's memory and the slots it fills, once it has read
    /// a match's groups.
    backtrack: Option<(backtrack::Cache, Vec<Option<NonMaxUsize>>)>,
    current: States,
    next: States,
    start_slots: Vec<Option<usize>>,
    closure: Option<Closure>,
    frames: Vec<Frame>,
    candidate: Vec<Option<usize>>,
    has_candidate: bool,
    last_end: Option<usize>,
    building: Option<Match>,
    group_count: usize,
    matches: Growing<Match>,
    captures: Growing<Capture>,
    /// Each group of the last -P match.
    groups: Vec<Option<(usize, usize)>>,
    /// The bytes handed to -P's backtracker so far.
    read: usize,
    /// A -P search gave up at the backtracking limit.
    exceeded: bool,
    /// What ends a line, where the next match is looked for past the line
    /// the last one ends on: `-U -v` asks only which lines hold a match.
    pub(crate) line_end: Option<u8>,
}

impl Search {
    fn new(program: &Program, haystack: Vec<u8>, all: bool) -> Self {
        Self {
            haystack,
            all,
            literal_at: None,
            phase: Phase::Reject { cursor: 0 },
            from: 0,
            at: 0,
            automata: None,
            walk: None,
            quit: false,
            gave_up: false,
            counting: counted::Search::default(),
            match_end: None,
            backtrack: None,
            current: States::new(),
            next: States::new(),
            start_slots: Vec::new(),
            closure: None,
            frames: Vec::new(),
            candidate: Vec::new(),
            has_candidate: false,
            last_end: None,
            building: None,
            group_count: if program.pcre.is_some() {
                program.pcre_groups
            } else {
                program.nfa.group_info().group_len(PatternID::ZERO)
            },
            matches: Growing::new(),
            captures: Growing::new(),
            groups: Vec::new(),
            read: 0,
            exceeded: false,
            line_end: None,
        }
    }

    /// Whether a -P search gave up at the backtracking limit, which ends
    /// the input with PCRE2's error.
    pub(crate) fn exceeded(&self) -> bool {
        self.exceeded
    }

    /// One -P search per step of `budget`: each match the record holds, as
    /// ripgrep iterates them (an empty match right where the last one
    /// ended is skipped, and after an empty match the search resumes one
    /// character on), or only the first unless `all`. Past a little text
    /// each search begins at the first place a match could start.
    fn step_pcre(&mut self, program: &Program, pcre: &Pcre, budget: &mut usize) -> bool {
        while *budget > 0 && !matches!(self.phase, Phase::Done) {
            *budget -= 1;
            if self.at > self.haystack.len() {
                self.phase = Phase::Done;
                break;
            }
            let mut from = self.at;
            let ahead = self.haystack.len() - from;
            if let Some(counted) = &program.counted
                && pcre.skips(self.read.saturating_add(ahead))
            {
                // The step this turn paid for is the search's first.
                let mut left = *budget as u64 + 1;
                let (counting, hay) = (&mut self.counting, &self.haystack);
                let found = counted.find(counting, hay, from, hay.len(), End::Any, &mut left);
                *budget = left as usize;
                match found {
                    Step::Paused => break,
                    Step::Done(None) => {
                        self.phase = Phase::Done;
                        break;
                    }
                    Step::Done(Some((start, _))) if self.steps_over(pcre, start) => {
                        self.at = start + 1;
                        continue;
                    }
                    Step::Done(Some((start, _))) => match self.tried(pcre, start) {
                        Some(next) => from = next,
                        None => {
                            self.phase = Phase::Done;
                            break;
                        }
                    },
                }
            }
            self.read = self.read.saturating_add(self.haystack.len() - from);
            let (found, steps) = if self.group_count > 1 {
                let (found, steps) = pcre.captures(&self.haystack, from, &mut self.groups);
                let found = found
                    .map(|found| found.then(|| self.groups[0].expect("a match spans group 0")));
                (found, steps)
            } else {
                pcre.find(&self.haystack, from)
            };
            *budget = budget.saturating_sub(steps / PCRE_STEPS_PER_UNIT);
            let (start, end) = match found {
                Ok(Some(span)) => span,
                Ok(None) => {
                    self.phase = Phase::Done;
                    break;
                }
                Err(pcre::Exceeded) => {
                    self.exceeded = true;
                    self.phase = Phase::Done;
                    break;
                }
            };
            if !pcre.keeps && self.steps_over(pcre, start) {
                self.at = start + 1;
                continue;
            }
            let from = self.at;
            self.at = self.resume(program, start, end);
            *budget = budget.saturating_sub(self.at.saturating_sub(from));
            if start == end && self.last_end == Some(end) {
                continue;
            }
            self.last_end = self.line_end.is_none().then_some(end);
            self.matches.values.push(Match { start, end });
            if self.group_count > 1 {
                self.captures.values.extend(self.groups.iter().copied());
            }
            if !self.all {
                self.phase = Phase::Done;
            }
        }
        matches!(self.phase, Phase::Done)
    }

    /// Where a -P search begun at `self.at` tries a match found to start at
    /// `start`, or the next place it tries; None where there is none.
    fn tried(&self, pcre: &Pcre, start: usize) -> Option<usize> {
        if start == self.at {
            return Some(start);
        }
        pcre.tried(&self.haystack, start)
    }

    /// Whether a -P search begun at `self.at` steps over `at`, which is inside
    /// a CRLF.
    fn steps_over(&self, pcre: &Pcre, at: usize) -> bool {
        pcre.whole_crlf && at > self.at && self.haystack[at - 1..].starts_with(b"\r\n")
    }

    /// Where the next match is looked for, after one from `start` to `end`.
    fn resume(&self, program: &Program, start: usize, end: usize) -> usize {
        match self.line_end {
            Some(line_end) if start == end || self.haystack[end - 1] != line_end => {
                let rest = memchr::memchr(line_end, &self.haystack[end..]);
                rest.map_or(self.haystack.len(), |at| end + at) + 1
            }
            None if start == end => program.past_empty(&self.haystack, end),
            _ => end,
        }
    }

    #[cfg(test)]
    pub(crate) fn matches(&self) -> &[Match] {
        &self.matches.values
    }
    pub(crate) fn take_matches(&mut self) -> Matches {
        Matches {
            rows: self.matches.take(),
            captures: self.captures.take(),
            group_count: self.group_count,
        }
    }
    pub(crate) fn recycle_matches(&mut self, mut matches: Matches, byte_limit: usize) {
        debug_assert!(self.matches.values.is_empty());
        debug_assert!(self.captures.values.is_empty());
        debug_assert!(self.matches.previous.is_none());
        debug_assert!(self.captures.previous.is_none());
        debug_assert_eq!(matches.group_count, self.group_count);
        let capacity = matches
            .rows
            .capacity()
            .checked_mul(std::mem::size_of::<Match>())
            .and_then(|rows| {
                matches
                    .captures
                    .capacity()
                    .checked_mul(std::mem::size_of::<Capture>())
                    .and_then(|captures| rows.checked_add(captures))
            });
        if capacity.is_some_and(|bytes| bytes <= byte_limit) {
            matches.clear();
            self.matches.values = matches.rows;
            self.captures.values = matches.captures;
        }
    }
    #[cfg(test)]
    pub(crate) fn haystack(&self) -> &[u8] {
        &self.haystack
    }
    pub(crate) fn take_haystack(&mut self) -> Vec<u8> {
        std::mem::take(&mut self.haystack)
    }

    pub(crate) fn reset(&mut self, haystack: Vec<u8>, all: bool) {
        self.haystack = haystack;
        self.literal_at = None;
        self.all = all;
        self.from = 0;
        self.at = 0;
        self.walk = None;
        self.quit = false;
        self.counting.reset();
        self.match_end = None;
        self.current.clear();
        self.next.clear();
        self.has_candidate = false;
        self.last_end = None;
        self.building = None;
        self.matches.clear();
        self.captures.clear();
        self.exceeded = false;
        self.phase = Phase::Reject { cursor: 0 };
    }

    /// `reset`, to search past the first byte of `haystack` alone, which is
    /// the one before the text.
    pub(crate) fn reset_behind(&mut self, haystack: Vec<u8>) {
        self.reset(haystack, true);
        self.from = 1;
        self.at = 1;
    }

    pub(crate) fn step(&mut self, program: &Program, budget: &mut usize) -> bool {
        if let Some(pcre) = program.backtracks() {
            return self.step_pcre(program, pcre, budget);
        }
        if let Some(finder) = &program.exact {
            while *budget > 0 && !matches!(self.phase, Phase::Done) {
                if matches!(self.phase, Phase::Emit { .. }) {
                    *budget -= 1;
                    self.one(program);
                    continue;
                }
                let mut left = *budget as u64;
                let found = finder.find(
                    &mut self.literal_at,
                    &self.haystack,
                    self.from,
                    self.haystack.len(),
                    &mut left,
                );
                *budget = left as usize;
                match found {
                    Step::Paused => return false,
                    Step::Done(None) => self.phase = Phase::Done,
                    Step::Done(Some((start, end))) => {
                        self.candidate.resize(2, None);
                        self.candidate[0] = Some(start);
                        self.candidate[1] = Some(end);
                        self.has_candidate = true;
                        self.finish_match(program);
                    }
                }
            }
            return matches!(self.phase, Phase::Done);
        }
        while *budget > 0 && !matches!(self.phase, Phase::Done) {
            *budget -= 1;
            if let Phase::Reject { cursor } = self.phase {
                self.phase = match program
                    .filters
                    .required
                    .as_ref()
                    .map(|filter| scan_literals(filter, &self.haystack, cursor, budget, false))
                {
                    Some(Scan::Exhausted) => Phase::Done,
                    Some(Scan::Continue(cursor)) => Phase::Reject { cursor },
                    _ => self.seek(program),
                };
                continue;
            }
            let starting = match self.phase {
                Phase::Forward => self.walk.is_none(),
                Phase::Byte => {
                    self.current.ids.is_empty() && !self.has_candidate && self.match_end.is_none()
                }
                _ => false,
            };
            let prefix = program.filters.prefix.as_ref().filter(|_| {
                starting
                    && !program.nfa.is_always_start_anchored()
                    && self.at <= self.haystack.len()
            });
            if let Some(filter) = prefix {
                match scan_literals(filter, &self.haystack, self.at, budget, true) {
                    Scan::Hit(at, _) => self.at = at,
                    Scan::Continue(at) => {
                        self.at = at;
                        continue;
                    }
                    Scan::Exhausted => {
                        self.phase = Phase::Done;
                        continue;
                    }
                    Scan::UseExact => {}
                }
            }
            // The step this turn paid for is the first of the search it runs.
            match self.phase {
                Phase::Forward | Phase::Reverse { .. } => {
                    *budget += 1;
                    self.locate(program, budget);
                }
                Phase::Count => {
                    *budget += 1;
                    self.count(program, budget);
                }
                _ => self.one(program),
            }
        }
        matches!(self.phase, Phase::Done)
    }

    /// Where the search for the next match starts: at the automata, or
    /// when the pattern has none, one quit on this haystack, or one gave up,
    /// at counting, or at the NFA where the pattern is not one for that.
    fn seek(&self, program: &Program) -> Phase {
        if program.automata.is_some() && !self.quit && !self.gave_up {
            Phase::Forward
        } else if program.counted.is_some() {
            Phase::Count
        } else {
            Phase::InitializeStates
        }
    }

    /// Go on with the counted search for the next match from `from` on.
    fn count(&mut self, program: &Program, budget: &mut usize) {
        let Some(counted) = &program.counted else {
            self.phase = Phase::InitializeStates;
            return;
        };
        let mut left = *budget as u64;
        let found = counted.find(
            &mut self.counting,
            &self.haystack,
            self.from,
            self.haystack.len(),
            End::First,
            &mut left,
        );
        *budget = left as usize;
        match found {
            Step::Paused => {}
            Step::Done(None) => self.phase = Phase::Done,
            Step::Done(Some((start, end))) => self.located(program, start, end, budget),
        }
    }

    /// Read on with the automaton at work, a byte a step of `budget` and a
    /// stretch a call: the forward one from `at` to where the next match
    /// ends, then the reverse one back to where it starts, no earlier than
    /// `from`. The states a stretch builds count against the budget by the
    /// bytes they take. An automaton that quits leaves this haystack to a
    /// search without one, and one that gives up leaves every later one too.
    /// That search starts over at `from`, since a walk that went idle may
    /// have left a match in progress behind `at`.
    fn locate(&mut self, program: &Program, budget: &mut usize) {
        let Some((forward, reverse)) = &program.automata else {
            self.phase = Phase::InitializeStates;
            return;
        };
        let automata = self.automata.get_or_insert_with(|| {
            Box::new(Automata {
                forward: (forward.clone(), forward.create_cache()),
                reverse: (reverse.clone(), reverse.create_cache()),
            })
        });
        let backwards = matches!(self.phase, Phase::Reverse { .. });
        let automaton = if backwards {
            &mut automata.reverse
        } else {
            &mut automata.forward
        };
        let (refills, held) = (automaton.1.clear_count(), automaton.1.memory_usage());
        let stretch = (*budget).min(STRETCH);
        let mut left = stretch;
        let walked = match self.phase {
            Phase::Reverse { end } => {
                let walk = self.walk.get_or_insert_with(|| Walk::new(end));
                automaton.1.search_start(walk.at);
                let walked = walk.backward(automaton, &self.haystack, self.from, end, &mut left);
                automaton.1.search_finish(walk.at);
                walked
            }
            _ => {
                let idles =
                    program.filters.prefix.is_some() && !program.nfa.is_always_start_anchored();
                let walk = self.walk.get_or_insert_with(|| Walk::new(self.at));
                automaton.1.search_start(walk.at);
                let walked = walk.forward::<false>(automaton, &self.haystack, idles, &mut left);
                automaton.1.search_finish(walk.at);
                walked
            }
        };
        let built = if automaton.1.clear_count() == refills {
            automaton.1.memory_usage().saturating_sub(held)
        } else {
            usize::MAX
        };
        *budget = (*budget - (stretch - left)).saturating_sub(built);
        match (walked, self.phase) {
            (Walked::Paused, _) => {}
            (Walked::Idle(at), _) => {
                self.walk = None;
                self.at = at;
            }
            (Walked::Done(None), Phase::Forward) => self.phase = Phase::Done,
            (Walked::Done(Some(end)), Phase::Forward) => {
                self.walk = None;
                self.phase = Phase::Reverse { end };
            }
            (Walked::Done(Some(start)), Phase::Reverse { end }) => {
                self.walk = None;
                self.located(program, start, end, budget);
            }
            (walked, _) => {
                if matches!(walked, Walked::GaveUp) {
                    self.gave_up = true;
                    self.automata = None;
                } else {
                    self.quit = true;
                }
                self.walk = None;
                self.at = self.from;
                self.phase = self.seek(program);
            }
        }
    }

    /// Take the match an automaton or a counted search found: as it stands
    /// when the pattern records no group past the whole match, else with the
    /// groups the backtracker reads, or the NFA from its start, no further
    /// than its end.
    fn located(&mut self, program: &Program, start: usize, end: usize, budget: &mut usize) {
        if let Some(pcre) = &program.pcre
            && start > self.from
        {
            match pcre.tried(&self.haystack, start) {
                None => {
                    self.phase = Phase::Done;
                    return;
                }
                Some(next) if next > start => {
                    self.from = next;
                    self.phase = Phase::Restart;
                    return;
                }
                Some(_) => {}
            }
        }
        if self.group_count > 1
            && let Some(pcre) = &program.pcre
        {
            let (found, steps) = pcre.captures(&self.haystack, start, &mut self.groups);
            *budget = budget.saturating_sub(steps / PCRE_STEPS_PER_UNIT);
            if found != Ok(true) {
                self.exceeded = true;
                self.phase = Phase::Done;
                return;
            }
        } else if self.group_count > 1 && !self.backtracked(program, start, end, budget) {
            self.from = start;
            self.at = start;
            self.match_end = Some(end);
            self.phase = Phase::InitializeStates;
            return;
        }
        if self.group_count == 1 || program.pcre.is_some() {
            self.candidate.resize(2, None);
            self.candidate[0] = Some(start);
            self.candidate[1] = Some(end);
        }
        self.has_candidate = true;
        self.finish_match(program);
    }

    /// Read the groups of the match at `start..end` in one step: the
    /// backtracker searches from its start, anchored, no further than its
    /// end, with the bytes around it in view, as the regex crate reads the
    /// groups of a match its automata found. False when the match is too
    /// long for the backtracker's bounded work, which leaves it to the NFA.
    fn backtracked(
        &mut self,
        program: &Program,
        start: usize,
        end: usize,
        budget: &mut usize,
    ) -> bool {
        let Some(backtracker) = &program.backtracker else {
            return false;
        };
        if end - start > backtracker.max_haystack_len() {
            return false;
        }
        let (cache, slots) = self.backtrack.get_or_insert_with(|| {
            (
                backtracker.create_cache(),
                vec![None; program.nfa.group_info().slot_len()],
            )
        });
        let input = Input::new(&self.haystack)
            .span(start..end)
            .anchored(Anchored::Yes);
        if !matches!(
            backtracker.try_search_slots(cache, &input, slots),
            Ok(Some(_))
        ) {
            return false;
        }
        *budget = budget.saturating_sub(end - start + 1);
        self.candidate.clear();
        self.candidate
            .extend(slots.iter().map(|slot| slot.map(NonMaxUsize::get)));
        true
    }

    fn states_mut(&mut self, destination: Destination) -> &mut States {
        match destination {
            Destination::Current => &mut self.current,
            Destination::Next => &mut self.next,
        }
    }

    fn origin_value(&self, origin: Origin, slot: usize) -> Option<usize> {
        match origin {
            Origin::Start => self.start_slots[slot],
            Origin::Current(id) => self.current.rows[id.as_usize()][slot],
        }
    }

    fn set_origin(&mut self, origin: Origin, slot: usize, value: Option<usize>) {
        match origin {
            Origin::Start => self.start_slots[slot] = value,
            Origin::Current(id) => self.current.rows[id.as_usize()][slot] = value,
        }
    }

    fn close(
        &mut self,
        destination: Destination,
        origin: Origin,
        at: usize,
        id: StateID,
        resume: Return,
    ) {
        let mut stack = std::mem::take(&mut self.frames);
        stack.push(Frame::Explore(id));
        self.closure = Some(Closure {
            destination,
            origin,
            at,
            stack,
            copying: None,
            resume,
        });
        self.phase = Phase::Closure;
    }

    fn finish_match(&mut self, program: &Program) {
        if !self.has_candidate {
            self.phase = Phase::Done;
            return;
        }
        let start = self.candidate[0].expect("a matched NFA records its start");
        let end = self.candidate[1].expect("a matched NFA records its end");
        if start == end && self.last_end == Some(end) {
            self.from = program.past_empty(&self.haystack, end);
            self.phase = Phase::Restart;
            return;
        }
        self.building = Some(Match { start, end });
        self.phase = Phase::Emit { group: 0 };
    }

    fn one(&mut self, program: &Program) {
        match self.phase {
            Phase::Reject { .. } | Phase::Forward | Phase::Reverse { .. } | Phase::Count => {
                unreachable!("literal rejection and the automata are byte-budgeted by step")
            }
            Phase::InitializeStates => {
                if self.current.rows.is_empty() {
                    let states = program.nfa.states().len();
                    self.current.reserve(states);
                    self.next.reserve(states);
                    let slots = program.nfa.group_info().slot_len();
                    self.start_slots.reserve_exact(slots);
                    self.candidate.reserve_exact(slots);
                    self.frames.reserve_exact(states.saturating_mul(2));
                }
                if self.current.rows.len() < program.nfa.states().len() {
                    self.current.initialize_one();
                    self.next.initialize_one();
                } else {
                    self.phase = Phase::InitializeSlots;
                }
            }
            Phase::InitializeSlots => {
                if self.start_slots.len() < program.nfa.group_info().slot_len() {
                    self.start_slots.push(None);
                } else if program.nfa.pattern_len() == 0 {
                    self.phase = Phase::Done;
                } else {
                    self.phase = Phase::Byte;
                }
            }
            Phase::Byte => {
                let anchored = program.nfa.is_always_start_anchored() || self.match_end.is_some();
                if self.at > self.haystack.len()
                    || self.match_end.is_some_and(|end| self.at > end)
                    || self.current.ids.is_empty()
                        && (self.has_candidate || anchored && self.at > self.from)
                {
                    self.finish_match(program);
                } else if !self.has_candidate && (!anchored || self.at == self.from) {
                    self.close(
                        Destination::Current,
                        Origin::Start,
                        self.at,
                        program.nfa.start_anchored(),
                        Return::Threads(0),
                    );
                } else {
                    self.phase = Phase::Threads(0);
                }
            }
            Phase::Closure => self.closure_one(program),
            Phase::Threads(index) => {
                let Some(&id) = self.current.ids.get(index) else {
                    self.phase = Phase::ByteDone;
                    return;
                };
                let target = match program.nfa.state(id) {
                    State::ByteRange { trans } if trans.matches(&self.haystack, self.at) => {
                        Some(trans.next)
                    }
                    State::Sparse(trans) => trans.matches(&self.haystack, self.at),
                    State::Dense(trans) => trans.matches(&self.haystack, self.at),
                    State::Match { .. } => {
                        self.phase = Phase::Candidate { state: id, slot: 0 };
                        return;
                    }
                    _ => None,
                };
                if let Some(next) = target {
                    self.close(
                        Destination::Next,
                        Origin::Current(id),
                        self.at + 1,
                        next,
                        Return::Threads(index + 1),
                    );
                } else {
                    self.phase = Phase::Threads(index + 1);
                }
            }
            Phase::Candidate { state, slot } => {
                if slot < self.start_slots.len() {
                    let value = self.current.rows[state.as_usize()][slot];
                    if slot < self.candidate.len() {
                        self.candidate[slot] = value;
                    } else {
                        self.candidate.push(value);
                    }
                    self.phase = Phase::Candidate {
                        state,
                        slot: slot + 1,
                    };
                } else {
                    self.has_candidate = true;
                    self.phase = Phase::ByteDone;
                }
            }
            Phase::ByteDone => {
                std::mem::swap(&mut self.current, &mut self.next);
                self.next.clear();
                self.at += 1;
                self.phase = Phase::Byte;
            }
            Phase::Emit { group } => {
                if self.group_count > 1 && group < self.group_count {
                    let capture = if program.pcre.is_some() {
                        self.groups[group]
                    } else {
                        let info = program.nfa.group_info();
                        let slot = info.slot(PatternID::ZERO, group).unwrap();
                        self.candidate[slot].zip(self.candidate[slot + 1])
                    };
                    if self.captures.push(capture) {
                        self.phase = Phase::Emit { group: group + 1 };
                    }
                } else {
                    let found = self.building.unwrap();
                    if !self.matches.push(found) {
                        return;
                    }
                    self.building = None;
                    self.last_end = self.line_end.is_none().then_some(found.end);
                    self.from = self.resume(program, found.start, found.end);
                    if self.all {
                        self.phase = Phase::Restart;
                    } else {
                        self.phase = Phase::Done;
                    }
                }
            }
            Phase::Restart => {
                if self.from > self.haystack.len() {
                    self.phase = Phase::Done;
                } else {
                    self.current.clear();
                    self.next.clear();
                    self.has_candidate = false;
                    self.match_end = None;
                    self.at = self.from;
                    self.phase = self.seek(program);
                }
            }
            Phase::Done => {}
        }
    }

    fn closure_one(&mut self, program: &Program) {
        let mut closure = self.closure.take().expect("closure phase owns its state");
        if let Some((id, slot)) = closure.copying {
            if slot < self.start_slots.len() {
                let value = self.origin_value(closure.origin, slot);
                let row = &mut self.states_mut(closure.destination).rows[id.as_usize()];
                if slot < row.len() {
                    row[slot] = value;
                } else {
                    row.push(value);
                }
                closure.copying = Some((id, slot + 1));
            } else {
                closure.copying = None;
            }
            self.closure = Some(closure);
            return;
        }
        let Some(frame) = closure.stack.pop() else {
            self.phase = match closure.resume {
                Return::Threads(index) => Phase::Threads(index),
            };
            self.frames = closure.stack;
            return;
        };
        match frame {
            Frame::Restore { slot, value } => self.set_origin(closure.origin, slot, value),
            Frame::Alternatives { state, index } => {
                if let State::Union { alternates } = program.nfa.state(state) {
                    if let Some(&next) = alternates.get(index) {
                        closure.stack.push(Frame::Alternatives {
                            state,
                            index: index + 1,
                        });
                        closure.stack.push(Frame::Explore(next));
                    }
                }
            }
            Frame::Explore(id) => {
                if self.states_mut(closure.destination).visit(id) {
                    match program.nfa.state(id) {
                        State::Fail => {}
                        State::Match { .. }
                        | State::ByteRange { .. }
                        | State::Sparse(_)
                        | State::Dense(_) => {
                            let states = self.states_mut(closure.destination);
                            states.ids.push(id);
                            let row = &mut states.rows[id.as_usize()];
                            if row.capacity() == 0 {
                                *row = Vec::with_capacity(program.nfa.group_info().slot_len());
                            }
                            closure.copying = Some((id, 0));
                        }
                        State::Look { look, next } => {
                            if program
                                .nfa
                                .look_matcher()
                                .matches(*look, &self.haystack, closure.at)
                            {
                                closure.stack.push(Frame::Explore(*next));
                            }
                        }
                        State::Union { alternates } => {
                            if let Some(&first) = alternates.first() {
                                closure.stack.push(Frame::Alternatives {
                                    state: id,
                                    index: 1,
                                });
                                closure.stack.push(Frame::Explore(first));
                            }
                        }
                        State::BinaryUnion { alt1, alt2 } => {
                            closure.stack.push(Frame::Explore(*alt2));
                            closure.stack.push(Frame::Explore(*alt1));
                        }
                        State::Capture { next, slot, .. } => {
                            let index = slot.as_usize();
                            let value = self.origin_value(closure.origin, index);
                            closure.stack.push(Frame::Restore { slot: index, value });
                            self.set_origin(closure.origin, index, Some(closure.at));
                            closure.stack.push(Frame::Explore(*next));
                        }
                    }
                }
            }
        }
        self.closure = Some(closure);
    }
}

#[cfg(test)]
mod tests {
    use crate::commands::builtin::rg_matcher;
    use crate::io::memory::within;
    use crate::utils::dice::Dice;
    use grep_matcher::{Captures, Matcher};
    use grep_regex::RegexMatcherBuilder;

    #[test]
    fn a_line_search_finds_lines_by_inner_literals_of_two_bytes_or_more() {
        let required = |pattern: &str, options: rg_matcher::Options| {
            rg_matcher::Program::with_options(&[pattern.to_owned()], options)
                .unwrap()
                .filters
                .required
                .is_some()
        };
        let lines = rg_matcher::Options::default();
        let whole = rg_matcher::Options {
            line_regexp: true,
            ..lines
        };
        let multiline = rg_matcher::Options {
            multiline: true,
            ..lines
        };
        assert!(required(".*ERROR.*user=alice.*", whole));
        assert!(required(r"\w+=zzz\w*", lines));
        assert!(!required(r"\w+=\w+", lines));
        assert!(!required(r"\w+=zzz\w*", multiline));
    }

    #[test]
    fn a_line_search_reads_back_from_literals_every_match_ends_with_alone() {
        let reads_back = |pattern: &str| {
            rg_matcher::Program::with_options(&[pattern.to_owned()], Default::default())
                .unwrap()
                .line_finder()
                .reverse
                .is_some()
        };
        assert!(reads_back("[0-9]{4}ms"));
        assert!(reads_back("[A-Z]{3}N"));
        assert!(reads_back("ERROR|WARN"));
        assert!(!reads_back("[a-z]+(xy|xyz)"));
        assert!(!reads_back("foo.*bar"));
        assert!(!reads_back(" 503 .*rollback"));
        assert!(!reads_back(r"\w+=\w+"));
    }

    #[test]
    fn returned_matches_keep_capture_shape_and_clear_previous_rows() {
        let program = rg_matcher::Program::with_options(
            &["(a)(b)?".to_owned()],
            rg_matcher::Options::default(),
        )
        .unwrap();
        let mut search = program.start(b"ab a".to_vec(), true);
        while !search.step(&program, &mut 7) {}
        let matches = search.take_matches();
        assert_eq!(matches.group_count, 3);
        assert_eq!(matches.len(), 2);
        assert_eq!(matches.capture(0, 2), Some((1, 2)));
        assert_eq!(matches.capture(1, 2), None);
        search.recycle_matches(matches, 96 * 1024);
        search.reset(b"a ab".to_vec(), true);
        while !search.step(&program, &mut 1) {}
        let matches = search.take_matches();
        assert_eq!(matches.group_count, 3);
        assert_eq!(matches.len(), 2);
        assert_eq!(matches.capture(0, 0), Some((0, 1)));
        assert_eq!(matches.capture(0, 1), Some((0, 1)));
        assert_eq!(matches.capture(0, 2), None);
        assert_eq!(matches.capture(1, 0), Some((2, 4)));
        assert_eq!(matches.capture(1, 1), Some((2, 3)));
        assert_eq!(matches.capture(1, 2), Some((3, 4)));
        search.recycle_matches(matches, 0);
        assert_eq!(search.matches.values.capacity(), 0);
        assert_eq!(search.captures.values.capacity(), 0);
        search.reset(b"z".to_vec(), true);
        while !search.step(&program, &mut 1) {}
        assert!(search.take_matches().is_empty());
    }

    #[test]
    fn returned_result_storage_uses_one_combined_capacity_limit() {
        let program =
            rg_matcher::Program::with_options(&["a".to_owned()], rg_matcher::Options::default())
                .unwrap();
        let mut search = program.start(b"a".to_vec(), false);
        while !search.step(&program, &mut 7) {}
        let mut matches = search.take_matches();
        matches.rows.reserve(4096);
        matches.captures.reserve(4096);
        let rows = matches.rows.capacity() * std::mem::size_of::<rg_matcher::Match>();
        let captures = matches.captures.capacity() * std::mem::size_of::<rg_matcher::Capture>();
        let limit = rows.max(captures);
        assert!(rows + captures > limit);
        search.recycle_matches(matches, limit);
        assert_eq!(search.matches.values.capacity(), 0);
        assert_eq!(search.captures.values.capacity(), 0);
    }

    #[test]
    fn capture_cleanup_has_no_per_match_destructor() {
        assert!(!std::mem::needs_drop::<rg_matcher::Match>());
    }

    fn builder(options: rg_matcher::Options) -> RegexMatcherBuilder {
        let mut builder = RegexMatcherBuilder::new();
        builder
            .multi_line(true)
            .unicode(options.unicode)
            .case_insensitive(options.ignore_case)
            .case_smart(options.smart_case)
            .fixed_strings(options.fixed)
            .word(options.whole_word)
            .whole_line(options.line_regexp);
        if options.multiline {
            builder.dot_matches_new_line(options.dotall);
            if options.crlf {
                builder.crlf(true).line_terminator(None);
            }
        } else {
            builder
                .line_terminator(Some(b'\n'))
                .dot_matches_new_line(false);
            if options.crlf {
                builder.crlf(true);
            }
            if options.null_data {
                builder.line_terminator(Some(0));
            }
        }
        if let Some(limit) = options.regex_size_limit {
            builder.size_limit(limit);
        }
        if let Some(limit) = options.dfa_size_limit {
            builder.dfa_size_limit(limit);
        }
        if options.ban_nul {
            builder.ban_byte(Some(0));
        }
        builder
    }

    /// The engine a search is left with first.
    #[derive(Clone, Copy, Debug)]
    enum Engine {
        Automata,
        Counted,
        Nfa,
    }

    impl Engine {
        fn alone(self, program: &mut rg_matcher::Program) {
            if !matches!(self, Engine::Automata) {
                program.automata = None;
            }
            if matches!(self, Engine::Nfa) {
                program.counted = None;
            }
        }
    }

    fn compare(patterns: &[&str], hay: &[u8], options: rg_matcher::Options, budget: usize) {
        let sources: Vec<String> = patterns.iter().map(|p| (*p).to_owned()).collect();
        let group_limit = match options.capture_requirement {
            rg_matcher::CaptureRequirement::WholeMatch => 1,
            rg_matcher::CaptureRequirement::All => usize::MAX,
        };
        let original = builder(options).build_many(patterns).unwrap();
        let mut captures = original.new_captures().unwrap();
        let mut expected = Vec::new();
        original
            .captures_iter(hay, &mut captures, |caps| {
                let found = caps.get(0).unwrap();
                expected.push((
                    rg_matcher::Match {
                        start: found.start(),
                        end: found.end(),
                    },
                    (0..caps.len().min(group_limit))
                        .map(|i| caps.get(i).map(|m| (m.start(), m.end())))
                        .collect::<Vec<_>>(),
                ));
                true
            })
            .unwrap();
        for (disabled, engine, backtracks) in [
            (false, Engine::Automata, true),
            (false, Engine::Automata, false),
            (true, Engine::Automata, true),
            (true, Engine::Automata, false),
            (false, Engine::Counted, true),
            (true, Engine::Counted, true),
            (true, Engine::Counted, false),
            (false, Engine::Nfa, false),
            (true, Engine::Nfa, false),
        ] {
            let mut program = rg_matcher::Program::with_options(&sources, options).unwrap();
            if disabled {
                program.filters = grep_regex::LiteralFilters::default();
                program.exact = None;
            }
            engine.alone(&mut program);
            if !backtracks {
                program.backtracker = None;
            }
            let mut search = program.start(hay.to_vec(), true);
            let mut steps = 0;
            while !search.step(&program, &mut { budget }) {
                steps += 1;
                assert!(
                    steps < 20_000_000,
                    "search stalled for {patterns:?}, {hay:?} on {engine:?}"
                );
            }
            assert_eq!(
                search.matches(),
                expected.iter().map(|&(found, _)| found).collect::<Vec<_>>(),
                "patterns={patterns:?}, hay={hay:?}, options={options:?}, engine={engine:?}"
            );
            let matches = search.take_matches();
            let actual = matches
                .iter()
                .enumerate()
                .map(|(index, &found)| {
                    (
                        found,
                        (0..matches.group_count)
                            .map(|group| matches.capture(index, group))
                            .collect::<Vec<_>>(),
                    )
                })
                .collect::<Vec<_>>();
            assert_eq!(actual, expected);
            assert_eq!(search.haystack(), hay);
            assert_eq!(search.take_haystack(), hay);
        }
    }

    /// Each match's groups, the whole match first, given `budget` steps at a
    /// time; None once the backtracker gives up.
    fn groups(
        program: &rg_matcher::Program,
        hay: &[u8],
        read: usize,
        budget: usize,
    ) -> Option<Vec<Vec<rg_matcher::Capture>>> {
        let mut search = program.start(hay.to_vec(), true);
        search.read = read;
        while !search.step(program, &mut { budget }) {}
        let matches = search.take_matches();
        (!search.exceeded()).then(|| {
            (0..matches.iter().len())
                .map(|index| {
                    (0..matches.group_count)
                        .map(|group| matches.capture(index, group))
                        .collect()
                })
                .collect()
        })
    }

    /// Whatever a -P pattern is made of, each engine finds the matches the
    /// backtracker does alone, with the same groups.
    #[test]
    fn any_perl_pattern_answers_as_the_backtracker_does() {
        let mut dice = Dice(2895);
        let (mut exact, mut found) = (0, 0);
        for round in 0..120 {
            let pattern = [dice.perl(2, round % 2 == 0)];
            let options = rg_matcher::Options {
                capture_requirement: dice.pick(&[
                    rg_matcher::CaptureRequirement::All,
                    rg_matcher::CaptureRequirement::WholeMatch,
                ]),
                ignore_case: dice.roll(3) == 0,
                unicode: dice.roll(3) > 0,
                multiline: dice.roll(3) == 0,
                dotall: dice.roll(3) == 0,
                crlf: dice.roll(3) == 0,
                whole_word: dice.roll(3) == 0,
                ..rg_matcher::Options::default()
            };
            let Ok(mut alone) = rg_matcher::Program::pcre(&pattern, options) else {
                continue;
            };
            exact += usize::from(alone.backtracks().is_none());
            alone.pcre.as_ref().unwrap().backtracks().unwrap();
            alone.counted = None;
            let engines = [Engine::Automata, Engine::Counted].map(|engine| {
                let mut program = rg_matcher::Program::pcre(&pattern, options).unwrap();
                engine.alone(&mut program);
                program
            });
            let mut units: Vec<&[u8]> =
                vec![b"a", b"b", "é".as_bytes(), b" ", "É".as_bytes(), b"1", b"-"];
            if options.multiline {
                units.extend([&b"\n"[..], b"\r\n"]);
            }
            // The backtracker stops at a byte that is no character's.
            if !options.unicode {
                units.push(b"\xff");
            }
            for _ in 0..4 {
                let hay = dice.text(&units, 12);
                let Some(want) = groups(&alone, &hay, 0, usize::MAX) else {
                    continue;
                };
                found += want.len();
                for program in &engines {
                    for budget in [1, 7, 16_384] {
                        // Past the text a search first leaves to the
                        // backtracker.
                        assert_eq!(
                            groups(program, &hay, usize::MAX / 2, budget).as_ref(),
                            Some(&want),
                            "{pattern:?} over {}, {budget} steps, {options:?}",
                            hay.escape_ascii()
                        );
                    }
                }
            }
        }
        assert!(exact > 50 && found > 300, "{exact} {found}");
    }

    #[test]
    fn literal_filters_preserve_exact_search_across_windows() {
        let haystacks = [
            b"xxxabcdef b\n".to_vec(),
            [vec![b'x'; 16_381], b"abcdef b".to_vec()].concat(),
            b"event=123 user=user_0042 status=fail\nevent=456 status=ok\n".repeat(3),
            b"user=user_0001 status=fail\n".repeat(128),
            "needle é É K kneedle Kneedle\r\nfoo\r".as_bytes().to_vec(),
            b"\xffneedle\0needle\n".to_vec(),
            b"abababc ab ababc\n".to_vec(),
            Vec::new(),
        ];
        for pattern in [
            "abcdef|b",
            "(abcdef|b)(x)?",
            "(?:ab)*c",
            r"event=[0-9]+.*status=fail",
            r"user=(user_[0-9]+).*status=fail",
            r"status=fail[^\n]*\nevent=",
            r"\b(needle)\b",
            r"(?-u:\xFF)needle",
            r"(?i:K|k)needle",
            r"^foo(?:bar)?$",
            r"(?:needle|)",
            r"\r",
        ] {
            for hay in &haystacks {
                for budget in [1, 7, 17, 16_384] {
                    compare(
                        &[pattern],
                        hay,
                        rg_matcher::Options {
                            multiline: true,
                            crlf: true,
                            ..rg_matcher::Options::default()
                        },
                        budget,
                    );
                }
            }
        }
    }

    #[test]
    fn exact_literals_keep_overlapping_poll_boundaries_and_match_offsets() {
        for pattern in ["needle", "é界", "abab", "xxxxxxxx"] {
            let mut hay = vec![b'x'; 133];
            hay.extend_from_slice(pattern.as_bytes());
            hay.extend_from_slice(pattern.as_bytes());
            hay.extend_from_slice(b"tail");
            for budget in 1..=17 {
                compare(&[pattern], &hay, rg_matcher::Options::default(), budget);
            }
        }
    }

    #[test]
    fn counted_classes_around_a_literal_resume_at_the_next_candidate() {
        for pattern in [
            "[ab]{2}aba[cd]{2}",
            ".{2}aba.{2}",
            ".{2}aba",
            "aba.{2}",
            "(.{2})aba.{2}",
        ] {
            compare(
                &[pattern],
                "abababacc\nλλaba🐚🐚xxaba".as_bytes(),
                rg_matcher::Options::default(),
                1,
            );
        }
    }

    #[test]
    fn prefix_scan_defers_hits_in_the_overlap_fringe() {
        let filter = regex_automata::util::prefilter::Prefilter::new(
            regex_automata::MatchKind::LeftmostFirst,
            &["abcdef", "b"],
        )
        .unwrap();
        let mut cursor = 0;
        loop {
            let mut budget = 6;
            match rg_matcher::scan_literals(&filter, b"xxxabcdef", cursor, &mut budget, true) {
                rg_matcher::Scan::Continue(next) => {
                    assert!(next > cursor);
                    cursor = next;
                }
                rg_matcher::Scan::Hit(at, _) => {
                    assert_eq!(at, 3);
                    break;
                }
                _ => panic!("the full prefix must remain reachable"),
            }
        }
    }

    #[test]
    fn short_poll_keeps_prefix_scanning_available_to_later_polls() {
        for engine in [Engine::Automata, Engine::Counted, Engine::Nfa] {
            let mut program = rg_matcher::Program::with_options(
                &["needle".to_owned()],
                rg_matcher::Options::default(),
            )
            .unwrap();
            program.filters.exact = None;
            program.exact = None;
            engine.alone(&mut program);
            let mut haystack = vec![b'x'; 2 * 1024 * 1024];
            let start = haystack.len();
            haystack.extend_from_slice(b"needle");
            let mut search = program.start(haystack, true);
            let mut calls = 0;
            while !matches!(
                search.phase,
                rg_matcher::Phase::Byte | rg_matcher::Phase::Forward | rg_matcher::Phase::Count
            ) {
                assert!(!search.step(&program, &mut 1));
                calls += 1;
                assert!(calls < 100);
            }
            assert!(!search.step(&program, &mut 1));
            calls = 0;
            while !search.step(&program, &mut 16_384) {
                calls += 1;
                assert!(calls < 256, "later polls needed {calls} calls");
            }
            assert_eq!(
                search.matches(),
                [rg_matcher::Match {
                    start,
                    end: start + 6
                }]
            );
        }
    }

    #[test]
    fn required_scan_is_bounded_and_precedes_scratch_initialization() {
        let program = rg_matcher::Program::with_options(
            &[r"event=[0-9]+.*status=fail".to_owned()],
            rg_matcher::Options::default(),
        )
        .unwrap();
        let filter = program.filters.required.as_ref().unwrap();
        assert_eq!(filter.max_needle_len(), b"status=fail".len());
        assert!(
            filter
                .find(b"event=1 status=ok", regex_automata::Span::from(0..17))
                .is_none()
        );
        let mut search = program.start(vec![b'x'; 128 * 1024], true);
        let mut polls = 0;
        loop {
            let mut budget = 16_384;
            let complete = search.step(&program, &mut budget);
            polls += 1;
            assert!(polls < 20);
            assert!(search.current.rows.is_empty());
            assert_eq!(search.current.rows.capacity(), 0);
            if complete {
                assert!(search.matches().is_empty());
                assert!(search.step(&program, &mut 0));
                break;
            }
            assert_eq!(budget, 0);
        }
        assert!(polls > 1);
        search.reset(b"event=1 status=fail".to_vec(), true);
        let mut budget = 16_384;
        assert!(search.step(&program, &mut budget));
        assert!(budget > 0);
        assert_eq!(search.matches().len(), 1);
    }

    #[test]
    fn optional_filters_respect_remaining_compilation_memory() {
        let mut accepted = 0;
        for pattern in ["needle", "abcdef|b", "(a|aa)+b?", r"(?i:needle)", ".*"] {
            for limit in [128, 1024, 4096, 64 * 1024, 1024 * 1024] {
                let Ok(program) = rg_matcher::Program::with_options(
                    &[pattern.to_owned()],
                    rg_matcher::Options {
                        regex_size_limit: Some(limit),
                        ..rg_matcher::Options::default()
                    },
                ) else {
                    continue;
                };
                accepted += 1;
                let bytes: usize = [&program.filters.prefix, &program.filters.required]
                    .into_iter()
                    .flatten()
                    .map(|filter| filter.memory_usage())
                    .sum();
                assert!(bytes <= 64 * 1024);
                assert!(bytes <= limit.saturating_sub(program.nfa.memory_usage()));
            }
        }
        assert!(accepted > 5);
    }

    #[test]
    fn hard_exact_search_remains_cooperative_when_required_literals_occur() {
        for multiline in [false, true] {
            let mut alternatives = (1..=16).map(|len| "a".repeat(len)).collect::<Vec<_>>();
            if multiline {
                alternatives.push(r"\n".to_owned());
            }
            let pattern = format!("^({})+b?$", alternatives.join("|"));
            let mut program = rg_matcher::Program::with_options(
                &[pattern],
                rg_matcher::Options {
                    multiline,
                    ..rg_matcher::Options::default()
                },
            )
            .unwrap();
            Engine::Nfa.alone(&mut program);
            let haystack = [vec![b'a'; 4096], b"!\n".to_vec()].concat();
            let mut search = program.start(haystack, true);
            let mut budget = 16_384;
            assert!(!search.step(&program, &mut budget));
            assert_eq!(budget, 0);
            assert!(!search.current.rows.is_empty());
            while !search.step(&program, &mut 16_384) {}
            assert!(search.matches().is_empty());
        }
    }

    #[test]
    fn automata_read_a_byte_a_step_and_leave_the_nfa_unbuilt() {
        let program = rg_matcher::Program::with_options(
            &["a[a-z]*z!".to_owned()],
            rg_matcher::Options::default(),
        )
        .unwrap();
        let haystack = [vec![b'a'; 100_000], b"z! az!".to_vec()].concat();
        let mut search = program.start(haystack, true);
        let mut polls = 0;
        loop {
            let mut budget = 16_384;
            let complete = search.step(&program, &mut budget);
            polls += 1;
            if complete {
                break;
            }
            assert_eq!(budget, 0);
        }
        assert!(polls > 2 * 100_000 / 16_384);
        let found = |start, end| rg_matcher::Match { start, end };
        assert_eq!(
            search.matches(),
            [found(0, 100_002), found(100_003, 100_006)]
        );
        assert!(search.current.rows.is_empty());
    }

    #[test]
    fn an_automaton_that_builds_a_state_a_byte_gives_the_search_up() {
        let program = rg_matcher::Program::with_options(
            &["a[ab]{1999,2000}c".to_owned()],
            rg_matcher::Options::default(),
        )
        .unwrap();
        let mut state = 7_u32;
        let haystack: Vec<u8> = (0..20_000)
            .map(|_| {
                state = state.wrapping_mul(1664525).wrapping_add(1013904223);
                b"ab"[(state >> 16) as usize % 2]
            })
            .collect();
        let mut search = program.start(haystack, true);
        let mut polls = 0;
        while !search.gave_up {
            let mut budget = 16_384;
            assert!(!search.step(&program, &mut budget));
            assert_eq!(budget, 0);
            polls += 1;
            assert!(polls < 200);
        }
        assert!(search.automata.is_none());
        assert_eq!(search.at, search.from);
        assert!(search.matches().is_empty());
        let found = [vec![b'a'], vec![b'b'; 2000], b"c tail".to_vec()].concat();
        search.reset(found, true);
        while !search.step(&program, &mut 16_384) {}
        assert_eq!(
            search.matches(),
            [rg_matcher::Match {
                start: 0,
                end: 2002
            }]
        );
        assert!(search.automata.is_none());
    }

    /// A count takes no state of its own, so a wide one around a literal
    /// costs a few steps for each byte near one and one for any other.
    #[test]
    fn a_wide_count_costs_little_more_than_the_text_it_reads() {
        let words = "word ".repeat(40_000);
        let hay = format!("{words}NEEDLE {words}").into_bytes();
        let at = words.len();
        let found = rg_matcher::Match {
            start: at - 3000,
            end: at + 6 + 800,
        };
        for (pattern, pcre) in [
            (".{0,3000}NEEDLE.{0,800}", false),
            (".{0,3000}NEEDLE.{0,800}", true),
            (r".{0,3000}\bNEEDLE\b.{0,800}", true),
            (r"(?=.).{0,3000}NEEDLE.{0,800}", true),
        ] {
            let patterns = [pattern.to_owned()];
            let options = rg_matcher::Options::default();
            let program = if pcre {
                rg_matcher::Program::pcre(&patterns, options)
            } else {
                rg_matcher::Program::with_options(&patterns, options)
            }
            .unwrap();
            let mut search = program.start(hay.clone(), true);
            let mut polls = 1;
            while !search.step(&program, &mut 16_384) {
                polls += 1;
            }
            assert_eq!(search.matches(), [found], "{pattern}");
            assert!(
                polls < 8 * hay.len() / 16_384,
                "{pattern} took {polls} polls"
            );
        }
    }

    #[test]
    fn a_state_limit_below_the_automata_s_needs_leaves_a_counted_search() {
        let program = rg_matcher::Program::with_options(
            &["a.*z".to_owned()],
            rg_matcher::Options {
                dfa_size_limit: Some(1),
                ..rg_matcher::Options::default()
            },
        )
        .unwrap();
        assert!(program.automata.is_none());
        let mut search = program.start(b"an az".to_vec(), true);
        while !search.step(&program, &mut 7) {}
        assert_eq!(search.matches(), [rg_matcher::Match { start: 0, end: 5 }]);
    }

    #[test]
    fn a_word_boundary_past_ascii_hands_the_haystack_to_a_counted_search() {
        let program = rg_matcher::Program::with_options(
            &[r"\bn\w+".to_owned()],
            rg_matcher::Options::default(),
        )
        .unwrap();
        let mut search = program.start("nee én née".as_bytes().to_vec(), true);
        while !search.step(&program, &mut 3) {}
        let found = |start, end| rg_matcher::Match { start, end };
        assert_eq!(search.matches(), [found(0, 3), found(8, 12)]);
        assert!(search.quit);
        assert!(search.current.rows.is_empty());
        search.reset(b"no nee".to_vec(), true);
        while !search.step(&program, &mut 3) {}
        assert_eq!(search.matches(), [found(0, 2), found(3, 6)]);
        assert!(!search.quit);
    }

    #[test]
    fn an_automaton_that_quits_pays_for_the_bytes_it_read() {
        // A warm automaton builds no state on the way to the byte it quits
        // at, so the bytes it read are all the search after it must lose.
        let program = rg_matcher::Program::with_options(
            &[r"\b\w+q".to_owned()],
            rg_matcher::Options::default(),
        )
        .unwrap();
        let ahead = [vec![b'x'; 40], "é xq".as_bytes().to_vec()].concat();
        let mut search = program.start(ahead.clone(), true);
        while !search.step(&program, &mut 16_384) {}
        assert!(search.quit);
        assert_eq!(search.matches(), [rg_matcher::Match { start: 43, end: 45 }]);
        let behind = ["é".as_bytes().to_vec(), vec![b'x'; 40], b"q".to_vec()].concat();
        for (haystack, phase, read) in [
            (&ahead, rg_matcher::Phase::Forward, 41),
            (&behind, rg_matcher::Phase::Reverse { end: 43 }, 42),
        ] {
            for warm in [false, true] {
                search.reset(haystack.clone(), true);
                search.phase = phase;
                let mut budget = 1_000;
                search.locate(&program, &mut budget);
                assert!(search.quit);
                assert_eq!(search.at, search.from);
                if warm {
                    assert_eq!(budget, 1_000 - read);
                }
            }
        }
    }

    #[test]
    fn differential_priority_captures_empty_and_bytes() {
        let patterns = [
            "a|ab",
            "ab|a",
            "(a|ab)(b)?",
            "(?P<x>a+)(?P<y>b*)",
            "a*?",
            "a*",
            "b*",
            "(?:a?)*",
            "((a*)*)",
            "(a?)(b?)",
            "",
            "(?:)",
            "^|$",
            "(a+)?b",
            "(a|b)*",
            "(?:ab|a)*b",
            "a.*b",
            "a.*?b",
            "[a-z]+",
            r"\b\w+\b",
            r"(?-u:\xFF+)",
            r"(?-u:.)",
            r"(é|e)+",
            r"[\p{L}\p{N}]+",
        ];
        let haystacks: &[&[u8]] = &[
            b"",
            b"a",
            b"ab",
            b"ababba",
            b"zzzz",
            b"bbb",
            b"aabbb",
            b"\xffab\xff",
            "éé a É ı İ".as_bytes(),
            b"a\r\nb\n",
            b"ab\0b",
        ];
        for pattern in patterns {
            for hay in haystacks {
                for budget in [1, 7, 1_000] {
                    compare(&[pattern], hay, rg_matcher::Options::default(), budget);
                }
            }
        }
    }

    #[test]
    fn differential_modes() {
        let options = rg_matcher::Options::default();
        for variant in [
            rg_matcher::Options {
                ignore_case: true,
                ..options
            },
            rg_matcher::Options {
                smart_case: true,
                ..options
            },
            rg_matcher::Options {
                unicode: false,
                ignore_case: true,
                ..options
            },
            rg_matcher::Options {
                whole_word: true,
                ..options
            },
            rg_matcher::Options {
                line_regexp: true,
                ..options
            },
            rg_matcher::Options {
                crlf: true,
                ..options
            },
            rg_matcher::Options {
                null_data: true,
                ..options
            },
            rg_matcher::Options {
                multiline: true,
                ..options
            },
            rg_matcher::Options {
                multiline: true,
                dotall: true,
                crlf: true,
                ..options
            },
        ] {
            for pattern in [
                "i", "s|k|i", "a|ab", "a.*b", "a.*?b", "^a", "b$", r"\w+", "(?:)",
            ] {
                let haystack = ["ı İ I i ſ K a\r\nab\nb\0a".as_bytes(), b"\xff"].concat();
                compare(&[pattern], &haystack, variant, 1);
            }
        }
        compare(&["a", "ab", "b"], b"abc ab a b", options, 1);
        compare(
            &["a.b", "i"],
            "a.b ı I".as_bytes(),
            rg_matcher::Options {
                fixed: true,
                ignore_case: true,
                ..options
            },
            1,
        );
    }

    #[test]
    fn differential_whole_match_compilation_preserves_priority() {
        for pattern in [
            "(a|ab)",
            "((a*)*)",
            "(a+)?b",
            "(?<letter>a|ab)(b)?",
            "(a?)(b?)",
            "(a|b)*",
            "(é|e)+",
        ] {
            for haystack in [b"".as_slice(), b"aab ab bba", "ééa e".as_bytes()] {
                for budget in [1, 17] {
                    compare(
                        &[pattern],
                        haystack,
                        rg_matcher::Options {
                            capture_requirement: rg_matcher::CaptureRequirement::WholeMatch,
                            ..rg_matcher::Options::default()
                        },
                        budget,
                    );
                }
            }
        }
    }

    #[test]
    fn names_empty_program_and_short_circuit() {
        let program = rg_matcher::Program::with_options(
            &["(?P<word>a+)(b)?".to_owned()],
            rg_matcher::Options::default(),
        )
        .unwrap();
        assert_eq!(program.capture_index("word"), Some(1));
        assert_eq!(program.capture_names().collect::<Vec<_>>(), [("word", 1)]);
        let mut search = program.start(b"aa ab aa".to_vec(), false);
        while !search.step(&program, &mut 1) {}
        assert_eq!(search.matches().len(), 1);
        search.take_matches();
        search.take_haystack();
        search.reset(b"baaa".to_vec(), false);
        while !search.step(&program, &mut 1) {}
        assert_eq!((search.matches()[0].start, search.matches()[0].end), (1, 4));
        let empty = rg_matcher::Program::with_options(&[], rg_matcher::Options::default()).unwrap();
        let mut search = empty.start(b"anything".to_vec(), true);
        while !search.step(&empty, &mut 1) {}
        assert!(search.matches().is_empty());
    }

    fn substring_terms(pattern: &str, fold: bool) -> Vec<String> {
        let options = rg_matcher::Options {
            ignore_case: fold,
            ..Default::default()
        };
        let program = rg_matcher::Program::with_options(&[pattern.to_owned()], options).unwrap();
        let hints = program.required_terms.unwrap();
        assert!(!hints.whole_word);
        assert_eq!(hints.ignore_case, fold);
        hints.texts
    }

    #[test]
    fn backend_lookup_uses_only_a_literal_required_in_every_branch() {
        let required = "broad.*waterfall|waterfall.*ridge|name[ -_]waterfall";
        for fold in [false, true] {
            assert_eq!(substring_terms(required, fold), ["waterfall"]);
            for tail in ["(waterfall)?", "(waterfall|brook)", "(waterfall){0}"] {
                let pattern = format!("broad.*waterfall|waterfall.*ridge|name[ -_]{tail}");
                assert!(
                    substring_terms(&pattern, fold)
                        .iter()
                        .any(|t| "name brook".contains(t))
                );
            }
        }
        // The Unicode case fold of Kelvin sign also matches an ASCII k.
        let kelvin = "broad.*booklet|booklet.*ridge|name[ -_]booklet";
        let hints = substring_terms(kelvin, true);
        assert!(hints.iter().any(|t| "name booKlet".contains(t)));
    }

    #[test]
    fn backend_hints_are_conservative_and_keep_literal_word_searches() {
        for (pattern, options, expected) in [
            (
                "ada",
                rg_matcher::Options {
                    whole_word: true,
                    ..Default::default()
                },
                Some((vec!["ada"], true, false)),
            ),
            (
                "ada",
                rg_matcher::Options {
                    line_regexp: true,
                    ..Default::default()
                },
                Some((vec!["ada"], true, false)),
            ),
            (
                "ada",
                rg_matcher::Options {
                    whole_word: true,
                    line_regexp: true,
                    ..Default::default()
                },
                Some((vec!["ada"], true, false)),
            ),
            (
                "ada",
                rg_matcher::Options {
                    ignore_case: true,
                    ..Default::default()
                },
                Some((vec!["ada"], false, true)),
            ),
            (
                "ada.*lovelace",
                rg_matcher::Options {
                    whole_word: true,
                    ..Default::default()
                },
                Some((vec!["ada"], false, false)),
            ),
            (
                "alpha|bravo",
                rg_matcher::Options {
                    whole_word: true,
                    ..Default::default()
                },
                Some((vec!["alpha", "bravo"], true, false)),
            ),
            (
                "xy",
                rg_matcher::Options {
                    whole_word: true,
                    ..Default::default()
                },
                Some((vec!["xy"], true, false)),
            ),
            (
                "a|b",
                rg_matcher::Options {
                    line_regexp: true,
                    ..Default::default()
                },
                Some((vec!["a", "b"], true, false)),
            ),
            (
                "xy+",
                rg_matcher::Options {
                    whole_word: true,
                    ..Default::default()
                },
                None,
            ),
            ("xy", rg_matcher::Options::default(), None),
            (r"\p{Greek}+", rg_matcher::Options::default(), None),
        ] {
            let program =
                rg_matcher::Program::with_options(&[pattern.to_owned()], options).unwrap();
            let hints = program
                .required_terms
                .map(|hints| (hints.texts, hints.whole_word, hints.ignore_case));
            let expected = expected.map(|(texts, word, fold)| {
                (texts.into_iter().map(str::to_owned).collect(), word, fold)
            });
            assert_eq!(hints, expected, "{pattern}");
        }
        let program = rg_matcher::Program::with_options(
            &["a".repeat(101)],
            rg_matcher::Options {
                whole_word: true,
                ..Default::default()
            },
        )
        .unwrap();
        let hints = program.required_terms.unwrap();
        assert!(!hints.whole_word);
        assert!(hints.texts.iter().all(|text| text.len() <= 100));
        for pattern in ["fooa|barb", "foo[ab]+", "(?i:ada)", "^fooa$", "(?P<n>fooa)"] {
            let options = rg_matcher::Options::default();
            let program =
                rg_matcher::Program::with_options(&[pattern.to_owned()], options).unwrap();
            let mut search = program.start(b"fooa barb fooab ADA ada\n".to_vec(), true);
            while !search.step(&program, &mut 1) {}
            if let Some(hints) = &program.required_terms {
                for found in search.matches() {
                    let text = &search.haystack()[found.start..found.end];
                    assert!(
                        hints.texts.iter().any(|term| {
                            text.get(..term.len()).is_some_and(|prefix| {
                                if hints.ignore_case {
                                    prefix.eq_ignore_ascii_case(term.as_bytes())
                                } else {
                                    prefix == term.as_bytes()
                                }
                            })
                        }),
                        "{pattern}"
                    );
                }
            }
        }
    }

    #[test]
    fn every_match_contains_a_lookup_fragment() {
        let default = rg_matcher::Options::default();
        let caseless = rg_matcher::Options {
            ignore_case: true,
            ..default
        };
        for (pattern, input, options, count) in [
            ("no.show|needle.xy", "noXshow needleXxy", default, 2),
            ("no.show|needle.xy", "NoXſhow NEEDLEYxy", caseless, 2),
            ("(no.)?show", "show noXshow", default, 2),
            ("(?i:alphaΣ)", "ALPHAσ alphaς", default, 2),
            ("no.kitten", "noXKitten", caseless, 1),
            (
                "no.show|needle",
                "noXshow needle pre-noXshowbad",
                rg_matcher::Options {
                    whole_word: true,
                    ..default
                },
                2,
            ),
            (
                "no.show|needle",
                "noXshow\nneedle\nxnoYshow\n",
                rg_matcher::Options {
                    line_regexp: true,
                    ..default
                },
                2,
            ),
            (
                "no.show|needle",
                "noXshow\nneedle",
                rg_matcher::Options {
                    multiline: true,
                    ..default
                },
                2,
            ),
        ] {
            let program =
                rg_matcher::Program::with_options(&[pattern.to_owned()], options).unwrap();
            let hints = program.required_terms.clone().expect("fragment terms");
            assert!(!hints.whole_word);
            let mut search = program.start(input.as_bytes().to_vec(), true);
            while !search.step(&program, &mut 1) {}
            assert_eq!(search.matches().len(), count, "{pattern}: {input:?}");
            for found in search.matches() {
                let text = &search.haystack()[found.start..found.end];
                assert!(
                    hints.texts.iter().any(|term| {
                        text.windows(term.len()).any(|piece| {
                            if hints.ignore_case {
                                piece.eq_ignore_ascii_case(term.as_bytes())
                            } else {
                                piece == term.as_bytes()
                            }
                        })
                    }),
                    "{pattern}: no fragment in {:?}",
                    String::from_utf8_lossy(text)
                );
            }
        }
    }

    #[test]
    fn caseless_backend_hints_cut_at_s_and_k() {
        let options = rg_matcher::Options {
            ignore_case: true,
            ..Default::default()
        };
        let mut actual = Vec::new();
        for pattern in [
            "needle",
            "needles",
            "needled",
            "transcript|reconciliation",
            "kilo",
            "key",
            "test",
        ] {
            let program =
                rg_matcher::Program::with_options(&[pattern.to_owned()], options).unwrap();
            actual.push(program.required_terms.map(|hints| {
                assert!(!hints.whole_word);
                (hints.texts, hints.ignore_case)
            }));
        }
        let expected = [
            vec!["needle"],
            vec!["needle"],
            vec!["needled"],
            vec!["cript", "reconciliation"],
            vec!["ilo"],
            vec!["ey"],
            vec!["te"],
        ];
        assert_eq!(
            actual,
            expected.map(|texts| Some((texts.into_iter().map(str::to_owned).collect(), true)))
        );
    }

    #[test]
    fn a_cut_caseless_hint_keeps_its_alternatives_whole_words() {
        let program = rg_matcher::Program::with_options(
            &["key|x".to_owned()],
            rg_matcher::Options {
                ignore_case: true,
                whole_word: true,
                ..Default::default()
            },
        )
        .unwrap();
        let hints = program.required_terms.unwrap();
        assert!(hints.whole_word, "{:?}", hints.texts);
        assert!(!hints.texts.contains(&"ey".to_owned()), "{:?}", hints.texts);
    }

    #[test]
    fn caseless_backend_hints_collapse_before_the_query_limit() {
        for (pattern, options, expected) in [
            (
                "alpha",
                rg_matcher::Options {
                    ignore_case: true,
                    whole_word: true,
                    ..Default::default()
                },
                Some((vec!["alpha"], true)),
            ),
            (
                "alpha",
                rg_matcher::Options {
                    smart_case: true,
                    whole_word: true,
                    ..Default::default()
                },
                Some((vec!["alpha"], true)),
            ),
            (
                "(?i:alpha)",
                rg_matcher::Options {
                    whole_word: true,
                    ..Default::default()
                },
                Some((vec!["alpha"], true)),
            ),
            (
                "foobar",
                rg_matcher::Options {
                    ignore_case: true,
                    line_regexp: true,
                    ..Default::default()
                },
                Some((vec!["foobar"], true)),
            ),
            (
                "alpha.*bravo",
                rg_matcher::Options {
                    ignore_case: true,
                    whole_word: true,
                    ..Default::default()
                },
                Some((vec!["alpha"], false)),
            ),
            (
                "alpha|bravo",
                rg_matcher::Options {
                    ignore_case: true,
                    whole_word: true,
                    ..Default::default()
                },
                Some((vec!["alpha", "bravo"], true)),
            ),
            (
                "(?i:alpha)|bravo",
                rg_matcher::Options {
                    whole_word: true,
                    ..Default::default()
                },
                Some((vec!["alpha", "bravo"], true)),
            ),
            (
                "(?i:kilo)",
                rg_matcher::Options {
                    whole_word: true,
                    ..Default::default()
                },
                Some((vec!["ilo"], false)),
            ),
            (
                r"(?-u:needles)",
                rg_matcher::Options {
                    ignore_case: true,
                    ..Default::default()
                },
                Some((vec!["needles"], false)),
            ),
            (
                "[Tt]est",
                rg_matcher::Options {
                    whole_word: true,
                    ..Default::default()
                },
                Some((vec!["test"], true)),
            ),
            (
                "(?i:^alpha[bc].*$)",
                rg_matcher::Options::default(),
                Some((vec!["alpha"], false)),
            ),
            (
                "needled[0-9]",
                rg_matcher::Options {
                    ignore_case: true,
                    ..Default::default()
                },
                Some((vec!["needled"], false)),
            ),
            (
                "alphafoo|alphabar",
                rg_matcher::Options {
                    ignore_case: true,
                    whole_word: true,
                    ..Default::default()
                },
                Some((vec!["alphafoo", "alphabar"], true)),
            ),
            (
                "f00[0-2][0-5]",
                rg_matcher::Options {
                    ignore_case: true,
                    whole_word: true,
                    ..Default::default()
                },
                Some((vec!["f00"], false)),
            ),
            ("(?i:alpha|.*)", rg_matcher::Options::default(), None),
            (
                "(?i:alphaΣ)",
                rg_matcher::Options::default(),
                Some((vec!["alpha"], false)),
            ),
            (
                r"(?i-u:alpha\xFF)",
                rg_matcher::Options::default(),
                Some((vec!["alph"], false)),
            ),
            ("(?i:s{5})", rg_matcher::Options::default(), None),
            (
                "(?i:needleds{5})",
                rg_matcher::Options::default(),
                Some((vec!["needled"], false)),
            ),
        ] {
            let program =
                rg_matcher::Program::with_options(&[pattern.to_owned()], options).unwrap();
            let hints = program
                .required_terms
                .map(|hints| (hints.texts, hints.whole_word, hints.ignore_case));
            let expected = expected
                .map(|(texts, word)| (texts.into_iter().map(str::to_owned).collect(), word, true));
            assert_eq!(hints, expected, "{pattern}");
        }
        let program = rg_matcher::Program::with_options(
            &["a".repeat(101)],
            rg_matcher::Options {
                ignore_case: true,
                whole_word: true,
                ..Default::default()
            },
        )
        .unwrap();
        let hints = program.required_terms.unwrap();
        assert!(!hints.whole_word);
        assert!(hints.ignore_case);
        assert!(hints.texts.iter().all(|text| text.len() < 101));
        // Past the term limit, the prefixes give way to the fragments that fit.
        let program =
            rg_matcher::Program::with_options(&["[ab]{5}".to_owned()], Default::default()).unwrap();
        let hints = program.required_terms.unwrap();
        assert_eq!(hints.texts.len(), 16);
        assert!(hints.texts.iter().all(|text| text.len() == 4));
        assert!(!hints.whole_word && !hints.ignore_case);
    }

    #[test]
    fn limits_and_refusals() {
        let options = rg_matcher::Options {
            regex_size_limit: Some(1),
            ..rg_matcher::Options::default()
        };
        let error = rg_matcher::Program::with_options(&["(a|b)*c".to_owned()], options)
            .err()
            .unwrap();
        assert_eq!(error.message, "compiled regex exceeds size limit of 1");
        compare(&["foo"], b"foo foobar", options, 1);
        // A fifth of what the host allows, whatever was asked for.
        for asked in [None, Some(1 << 30)] {
            let options = rg_matcher::Options {
                regex_size_limit: asked,
                ..rg_matcher::Options::default()
            };
            let compile = |pattern: &str| {
                within(40 << 20, || {
                    rg_matcher::Program::with_options(&[pattern.to_owned()], options)
                })
            };
            let error = compile(r"\w{2000}").err().unwrap();
            assert_eq!(
                error.message,
                "compiled regex exceeds size limit of 8388608"
            );
            assert!(compile(r"\w{100}").is_ok());
            let error = compile(&r"\w\pL".repeat(1100)).err().unwrap();
            assert_eq!(error.message, "memory exhausted");
            let options = rg_matcher::Options {
                fixed: true,
                ..options
            };
            let text = [r"\w\pL".repeat(1100)];
            assert!(
                within(40 << 20, || rg_matcher::Program::with_options(
                    &text, options
                ))
                .is_ok()
            );
        }
        let options = rg_matcher::Options {
            ban_nul: true,
            ..rg_matcher::Options::default()
        };
        let error = rg_matcher::Program::with_options(&[r"\x00".to_owned()], options)
            .err()
            .unwrap();
        assert!(error.message.contains("--text"));
        let error =
            rg_matcher::Program::with_options(&[r"\n".to_owned()], rg_matcher::Options::default())
                .err()
                .unwrap();
        assert!(error.message.contains("--multiline"));
    }

    #[test]
    fn differential_generated_repetitions_and_alternations() {
        let atoms = [
            "a", "b", ".", "é", "[ab]", "(?:)", "(a?)", "(?:a|ab)", "(?:ab|a)", "(?-u:.)", r"\b",
            "^", "$",
        ];
        let suffixes = ["", "?", "*", "+", "??", "*?", "+?", "{0,2}"];
        let mut state = 93_u32;
        let mut random = || {
            state = state.wrapping_mul(1664525).wrapping_add(1013904223);
            state as usize
        };
        for _ in 0..160 {
            let left = format!(
                "(?:{}{})",
                atoms[random() % atoms.len()],
                suffixes[random() % suffixes.len()]
            );
            let right = format!(
                "(?:{}{})",
                atoms[random() % atoms.len()],
                suffixes[random() % suffixes.len()]
            );
            for pattern in [
                format!("({left})({right})"),
                format!("{left}|{right}"),
                format!("({left}|{right})*?"),
            ] {
                for haystack in [
                    b"aababb".as_slice(),
                    b"\xffaba\x80",
                    "éab é".as_bytes(),
                    b"a\r\nb",
                ] {
                    compare(&[&pattern], haystack, rg_matcher::Options::default(), 3);
                }
            }
        }
    }

    #[test]
    fn many_empty_matches_assemble_in_order() {
        compare(
            &["(?:)"],
            &vec![b'a'; 2048],
            rg_matcher::Options::default(),
            7,
        );
    }

    #[test]
    fn flat_storage_growth_copies_one_value_per_step() {
        let mut storage = rg_matcher::Growing::new();
        for value in 0..1_000_000 {
            loop {
                let copying = storage.previous.is_some();
                let before = storage.values.len();
                if storage.push(value) {
                    assert!(!copying);
                    break;
                }
                if copying {
                    assert!(storage.values.len() - before <= 1);
                }
            }
        }
        assert_eq!(storage.take(), (0..1_000_000).collect::<Vec<_>>());
    }

    #[test]
    fn millions_of_empty_matches_keep_cleanup_flat() {
        assert!(!std::mem::needs_drop::<rg_matcher::Match>());
        assert!(!std::mem::needs_drop::<rg_matcher::Capture>());
        let program = rg_matcher::Program::with_options(
            &["(?<empty>)".to_owned()],
            rg_matcher::Options::default(),
        )
        .unwrap();
        let mut search = program.start(vec![b'a'; 1_000_000], true);
        while !search.step(&program, &mut 4096) {}
        let mut matches = search.take_matches();
        assert_eq!(matches.len(), 1_000_001);
        assert_eq!(matches.captures.len(), 2_000_002);
        for index in [0, 500_000, 1_000_000] {
            assert_eq!(matches.capture(index, 0), Some((index, index)));
            assert_eq!(matches.capture(index, 1), Some((index, index)));
            assert_eq!(matches.capture(index, 2), None);
        }
        assert_eq!(matches.pop().unwrap().start, 1_000_000);
        drop(matches);
        search.reset(vec![b'a'; 1_000_000], true);
        while search
            .matches
            .previous
            .as_ref()
            .map_or(0, |values| values.len())
            < 524_288
        {
            assert!(!search.step(&program, &mut 4096));
        }
        search.reset(b"x".to_vec(), true);
        while !search.step(&program, &mut 4096) {}
        assert_eq!(search.take_matches().len(), 2);
    }

    #[test]
    fn multiline_strategy_uses_upstream_non_matching_bytes() {
        let options = rg_matcher::Options {
            multiline: true,
            ..rg_matcher::Options::default()
        };
        let line = rg_matcher::Program::with_options(&["a".to_owned()], options).unwrap();
        assert!(!line.is_multiline());
        let spanning = rg_matcher::Program::with_options(&["a\\nb".to_owned()], options).unwrap();
        assert!(spanning.is_multiline());
        let anchored = rg_matcher::Program::with_options(&[r"\Afoo".to_owned()], options).unwrap();
        assert!(anchored.is_multiline());
    }

    #[test]
    fn crlf_line_search_selects_through_the_cr_it_trims() {
        let crlf = rg_matcher::Options {
            multiline: true,
            crlf: true,
            ..rg_matcher::Options::default()
        };
        let program = |pattern: &str, options| {
            rg_matcher::Program::with_options(&[pattern.to_owned()], options).unwrap()
        };
        assert!(program(r"\r", crlf).cr_selects());
        assert!(program(r"a\r", crlf).cr_selects());
        assert!(!program("a", crlf).cr_selects());
        assert!(!program(r"a\r?\nb", crlf).cr_selects());
        let plain = rg_matcher::Options {
            multiline: true,
            ..rg_matcher::Options::default()
        };
        assert!(!program(r"\r", plain).cr_selects());
    }

    #[test]
    fn the_backtracker_reads_a_short_matchs_groups_and_leaves_a_long_ones_to_the_nfa() {
        let mut program = rg_matcher::Program::with_options(
            &[r"user=(\w+)".to_owned()],
            rg_matcher::Options::default(),
        )
        .unwrap();
        let long = [b"x user=".to_vec(), vec![b'a'; 100_000]].concat();
        for (hay, backtracks, group) in [
            (b"x user=alice y".to_vec(), true, (7, 12)),
            (long.clone(), false, (7, long.len())),
        ] {
            let search_all = |program: &rg_matcher::Program| {
                let mut search = program.start(hay.clone(), true);
                let mut steps = 0;
                while !search.step(program, &mut 64) {
                    steps += 1;
                }
                (steps, search.backtrack.is_some(), search.take_matches())
            };
            let (read, backtracked, matches) = search_all(&program);
            assert_eq!(backtracked, backtracks);
            assert_eq!(matches.capture(0, 1), Some(group));
            let backtracker = program.backtracker.take();
            let (by_the_nfa, _, matches) = search_all(&program);
            program.backtracker = backtracker;
            assert_eq!(matches.capture(0, 1), Some(group));
            if backtracks {
                assert!(read * 4 < by_the_nfa, "{read} steps against {by_the_nfa}");
            }
        }
    }

    #[test]
    fn large_capture_rows_pause_one_slot_at_a_time() {
        let pattern = "(a?)".repeat(400);
        let mut program =
            rg_matcher::Program::with_options(&[pattern], rg_matcher::Options::default()).unwrap();
        program.backtracker = None;
        let mut search = program.start(b"a".to_vec(), false);
        let mut calls = 0;
        while !search.step(&program, &mut 1) {
            calls += 1;
            assert!(calls < 5_000_000);
        }
        assert!(calls > 400 * 400);
        assert_eq!(search.take_matches().group_count, 401);
    }

    #[test]
    fn whole_match_search_discards_ten_thousand_explicit_capture_slots() {
        let program = rg_matcher::Program::with_options(
            &["(a)".repeat(10_000)],
            rg_matcher::Options {
                capture_requirement: rg_matcher::CaptureRequirement::WholeMatch,
                ..rg_matcher::Options::default()
            },
        )
        .unwrap();
        assert_eq!(program.nfa.group_info().slot_len(), 2);
        assert!(
            rg_matcher::SearchMemoryLimit::required_bytes(
                program.nfa.states().len(),
                program.nfa.states().len(),
                program.nfa.group_info().slot_len(),
            )
            .unwrap()
                < 4 * 1024 * 1024
        );
    }

    #[test]
    fn capture_scratch_limit_checks_the_complete_product_before_searching() {
        let program = rg_matcher::Program::with_options(
            &["(a?)".repeat(400)],
            rg_matcher::Options::default(),
        )
        .unwrap();
        let states = program.nfa.states().len();
        let consuming = program
            .nfa
            .states()
            .iter()
            .filter(|state| {
                matches!(
                    state,
                    regex_automata::nfa::thompson::State::Match { .. }
                        | regex_automata::nfa::thompson::State::ByteRange { .. }
                        | regex_automata::nfa::thompson::State::Sparse(_)
                        | regex_automata::nfa::thompson::State::Dense(_)
                )
            })
            .count();
        let required = rg_matcher::SearchMemoryLimit::required_bytes(
            states,
            consuming,
            program.nfa.group_info().slot_len(),
        )
        .unwrap();
        assert!(
            rg_matcher::SearchMemoryLimit(required)
                .check(&program.nfa)
                .is_ok()
        );
        assert!(
            rg_matcher::SearchMemoryLimit(required - 1)
                .check(&program.nfa)
                .is_err()
        );
        assert!(rg_matcher::SearchMemoryLimit::required_bytes(usize::MAX, 1, 2).is_none());
        assert!(rg_matcher::SearchMemoryLimit::required_bytes(1, usize::MAX, 2).is_none());
        assert!(rg_matcher::SearchMemoryLimit::required_bytes(1, 1, usize::MAX).is_none());
        let error = rg_matcher::Program::with_options(
            &["(a)".repeat(10_000)],
            rg_matcher::Options::default(),
        )
        .err()
        .unwrap();
        assert!(error.message.contains("regex search working memory"));
    }
}
