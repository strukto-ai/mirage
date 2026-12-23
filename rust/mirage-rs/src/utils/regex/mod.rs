mod backtrack;
mod class;
pub(crate) mod hints;
mod hir;
pub(crate) mod literal;
pub(crate) mod parse;
pub(crate) mod posix;
mod search;
mod step;
pub(crate) mod stream;

use regex_automata::nfa::thompson::{self, WhichCaptures};
use regex_automata::util::look::LookMatcher;
use regex_automata::{Anchored, Input, MatchKind, hybrid, meta};
use regex_syntax::hir::{Hir, HirKind};

use self::backtrack::splits_char;
pub(crate) use self::backtrack::unit_at;
use self::backtrack::{Program, Scratch, Shape};
pub(crate) use self::class::unicode_set;
use self::hints::SearchHints;
use self::hir::{Lower, wrap};
use self::parse::has_raw_byte;
use self::parse::{Ast, Dialect, TOO_BIG};
pub(crate) use self::search::RecordScan;
pub(crate) use self::step::{STEPS, Step};
use crate::utils::pcre::{self, Pcre};

/// What a search given every step it asks for finds: it never pauses.
#[cfg(test)]
pub(crate) fn unbounded<T>(search: impl FnOnce(&mut u64) -> Step<T>) -> T {
    let mut budget = u64::MAX;
    match search(&mut budget) {
        Step::Done(value) => value,
        Step::Paused => unreachable!("an unlimited search paused"),
    }
}

#[derive(Clone, Copy, PartialEq, Eq, Debug, serde::Deserialize)]
#[serde(rename_all = "lowercase")]
pub(crate) enum Syntax {
    Basic,
    Extended,
    Fixed,
    /// -P: one PCRE2 pattern.
    Perl,
}

/// What grep says of a -P pattern list longer than one.
const PERL_SINGLE: &str = "the -P option only supports a single pattern";

pub(crate) struct Options {
    pub(crate) syntax: Syntax,
    pub(crate) ignore_case: bool,
    pub(crate) utf8: bool,
    /// -w; -x outranks it.
    pub(crate) word: bool,
    pub(crate) line: bool,
    pub(crate) terminator: u8,
    /// The caller asks where matches end (-o), which takes a second
    /// automaton.
    pub(crate) extents: bool,
}

enum First {
    Literal(Box<literal::Literal>, Option<literal::Cursor>),
    Regex(Box<(meta::Regex, meta::Cache)>),
}

pub(crate) struct Automata {
    first: First,
    longest: Option<(hybrid::dfa::DFA, hybrid::dfa::Cache)>,
    large: Option<Box<Large>>,
}

struct Large {
    hir: Hir,
    terminator: u8,
    scan: Option<search::Automata>,
}

/// The automata for the patterns they run and the backtracker for the
/// rest.
struct Engine {
    automata: Option<Automata>,
    programs: Vec<Program>,
    /// A search that ran out of steps: the program it stopped in, and the
    /// best match before it.
    resume: Option<(usize, Option<(usize, usize)>)>,
}

/// GNU grep's words for a -P search that gave up at PCRE2's match limit.
pub(crate) const EXCEEDED: &str = "exceeded PCRE's backtracking limit";

/// grep's basic, extended and fixed-string patterns, matched over records
/// of bytes or, under UTF-8, of characters. A record matches when any
/// pattern of the list does; where a match lies, for -o, is the leftmost
/// one and the longest there, across the whole list. A -P pattern is
/// PCRE2's, its matches leftmost-first.
pub(crate) struct Regex {
    matcher: Matcher,
    utf8: bool,
    /// A -P search gave up at the backtracking limit.
    exceeded: bool,
}

enum Matcher {
    Posix(Box<Engines>),
    Perl(Box<Perl>),
}

struct Perl {
    compiled: Pcre,
    fixed: Option<Box<literal::Literal>>,
    resume: Option<literal::Cursor>,
}

/// The automata and backtracker grep's own dialects run on.
struct Engines {
    select: Engine,
    /// Where -o reads matches when that differs from selecting lines.
    extent: Option<Engine>,
    scratch: Scratch,
    /// What a record must match for a backtracked pattern to match in it
    /// (`gate`), so the backtracker tests only the records it finds.
    gate: Option<Automata>,
}

pub(crate) struct Compiled {
    pub(crate) regex: Regex,
    /// What GNU grep warns about the list, in order.
    pub(crate) warnings: Vec<&'static str>,
    pub(crate) needles: Option<Vec<Vec<u8>>>,
    pub(crate) grouped: Option<SearchHints>,
}

#[derive(Clone, Copy, Default, PartialEq, Eq, serde::Deserialize)]
#[serde(rename_all = "lowercase")]
pub(crate) enum Lookup {
    #[default]
    None,
    Containing,
    Grouped,
}

/// At a given start each atom consumes exactly one sequence of bytes.
/// A Unicode class can vary in byte width but has just one end on this
/// input. Only a choice or a variable repetition can need a longer match.
fn unique_end(hir: &Hir) -> bool {
    match hir.kind() {
        HirKind::Alternation(_) => false,
        HirKind::Repetition(rep) => rep.max == Some(rep.min) && unique_end(&rep.sub),
        HirKind::Capture(cap) => unique_end(&cap.sub),
        HirKind::Concat(parts) => parts.iter().all(unique_end),
        HirKind::Empty | HirKind::Literal(_) | HirKind::Class(_) | HirKind::Look(_) => true,
    }
}

impl Automata {
    pub(crate) fn new(
        hirs: Vec<Hir>,
        terminator: u8,
        extents: bool,
    ) -> Result<Automata, &'static str> {
        let first = meta::Builder::new()
            .configure(
                meta::Config::new()
                    .match_kind(MatchKind::LeftmostFirst)
                    .utf8_empty(false)
                    .line_terminator(terminator)
                    .which_captures(WhichCaptures::Implicit),
            )
            .build_many_from_hir(&hirs)
            .map_err(|_| TOO_BIG)?;
        let longest = if extents && !matches!(hirs.as_slice(), [hir] if unique_end(hir)) {
            let mut looks = LookMatcher::new();
            looks.set_line_terminator(terminator);
            let nfa = thompson::Compiler::new()
                .configure(
                    thompson::Config::new()
                        .utf8(false)
                        .which_captures(WhichCaptures::None)
                        .look_matcher(looks),
                )
                .build_many_from_hir(&hirs)
                .map_err(|_| TOO_BIG)?;
            let dfa = hybrid::dfa::DFA::builder()
                .configure(hybrid::dfa::Config::new().match_kind(MatchKind::All))
                .build_from_nfa(nfa)
                .map_err(|_| TOO_BIG)?;
            let cache = dfa.create_cache();
            Some((dfa, cache))
        } else {
            None
        };
        // Lowering has already applied folding, the record terminator
        // and any assertions. Keep the compiler's size checks above.
        if let [hir] = hirs.as_slice()
            && let Some(literal) = literal::Literal::new(hir)
        {
            return Ok(Automata {
                first: First::Literal(Box::new(literal), None),
                longest: None,
                large: None,
            });
        }
        let cache = first.create_cache();
        Ok(Automata {
            first: First::Regex(Box::new((first, cache))),
            longest,
            large: Some(Box::new(Large {
                hir: Hir::alternation(hirs),
                terminator,
                scan: None,
            })),
        })
    }

    fn reset(&mut self) {
        if let First::Literal(_, resume) = &mut self.first {
            *resume = None;
        }
        if let Some(large) = &mut self.large
            && let Some(scan) = &mut large.scan
        {
            scan.reset();
        }
    }

    fn search(
        &mut self,
        hay: &[u8],
        from: usize,
        to: usize,
        utf8: bool,
        longest: bool,
        budget: &mut u64,
    ) -> Step<Option<(usize, usize)>> {
        if let First::Literal(literal, resume) = &mut self.first {
            return literal.find(resume, hay, from, to, budget);
        }
        // A short match may have searched the entire remaining suffix.
        // Charge that span before taking another fast path. Allow up to
        // a quarter of a fresh budget before building a second engine,
        // and never switch engines halfway through a paused search.
        let span = to.saturating_sub(from) as u64;
        if let Some(large) = &mut self.large
            && (large.scan.is_some() || span > (*budget).min(STEPS / 4))
        {
            if large.scan.is_none() {
                large.scan = search::Automata::new(&large.hir, large.terminator).ok();
            }
            if let Some(scan) = &mut large.scan
                && let Ok(step) = scan.find_in(hay, from, to, utf8, longest, budget)
            {
                return step;
            }
            self.large = None;
        }
        *budget = budget.saturating_sub(span);
        Step::Done(self.first(hay, from, to, utf8).map(|(start, end)| {
            (
                start,
                if longest {
                    self.longest(hay, start, to, end)
                } else {
                    end
                },
            )
        }))
    }

    /// The leftmost match in `hay[from..to]`, never an empty one inside a
    /// character.
    fn first(
        &mut self,
        hay: &[u8],
        mut from: usize,
        to: usize,
        utf8: bool,
    ) -> Option<(usize, usize)> {
        let First::Regex(pair) = &mut self.first else {
            unreachable!("literal search already handled")
        };
        let (regex, cache) = pair.as_mut();
        loop {
            let found = regex.search_with(cache, &Input::new(hay).span(from..to))?;
            if !(utf8 && found.is_empty() && splits_char(hay, found.start())) {
                return Some((found.start(), found.end()));
            }
            from = found.start() + 1;
        }
    }

    /// Where the longest match starting at `start` ends.
    fn longest(&mut self, hay: &[u8], start: usize, to: usize, first_end: usize) -> usize {
        self.longest_end(hay, start, to)
            .map_or(first_end, |end| end.max(first_end))
    }

    /// Where the longest match starting at `start` ends, or None when the
    /// automaton gave up.
    fn longest_end(&mut self, hay: &[u8], start: usize, to: usize) -> Option<usize> {
        let (dfa, cache) = self.longest.as_mut()?;
        let input = Input::new(hay).span(start..to).anchored(Anchored::Yes);
        match dfa.try_search_fwd(cache, &input) {
            Ok(Some(end)) => Some(end.offset()),
            _ => None,
        }
    }
}

/// How grep's patterns lower for the automata.
fn lower(options: &Options, dialect: Dialect) -> Lower {
    Lower {
        ignore_case: options.ignore_case,
        utf8: options.utf8,
        terminator: Some(options.terminator),
        multiline: false,
        nul_lines: false,
        dot_skips_nul: dialect == Dialect::Posix,
    }
}

/// Whether a pattern runs on the backtracker. Under UTF-8 a word is made
/// of the locale's letters and digits, which the automata's word checks do
/// not read: -w and the word anchors go to the backtracker, as they do for
/// sed.
fn backtracked(ast: &Ast, options: &Options) -> bool {
    let word = options.word && !options.line;
    ast.has_backref() || (options.utf8 && (has_raw_byte(ast) || word || ast.has_word_look()))
}

/// The automaton a record must match for one of `asts` to match in it,
/// each pattern read as its superset. None when no pattern needs the
/// backtracker, or one holds a byte no character owns, which the automata
/// do not read under UTF-8.
fn gate(asts: &[&Ast], options: &Options, dialect: Dialect) -> Option<Automata> {
    if !asts.iter().any(|ast| backtracked(ast, options))
        || (options.utf8 && asts.iter().any(|ast| has_raw_byte(ast)))
    {
        return None;
    }
    let lower = lower(options, dialect);
    let hirs: Vec<Hir> = asts
        .iter()
        .map(|ast| wrap(lower.superset(ast), false, options.line))
        .collect();
    Automata::new(hirs, options.terminator, false).ok()
}

impl Engine {
    fn new(
        asts: &[&Ast],
        options: &Options,
        extents: bool,
        dialect: Dialect,
    ) -> Result<Engine, &'static str> {
        let word = options.word && !options.line;
        let lower = lower(options, dialect);
        let shape = Shape {
            ignore_case: options.ignore_case,
            utf8: options.utf8,
            multiline: false,
            nul_lines: false,
            unicode_words: options.utf8,
            consumed_newlines: false,
            dot_skips_nul: dialect == Dialect::Posix,
        };
        let mut hirs = Vec::new();
        let mut programs = Vec::new();
        for &ast in asts {
            if backtracked(ast, options) {
                programs.push(Program::new(ast, word, options.line, shape)?);
            } else {
                hirs.push(lower.pattern(ast, word, options.line));
            }
        }
        let automata = if hirs.is_empty() {
            None
        } else {
            Some(Automata::new(hirs, options.terminator, extents)?)
        };
        Ok(Engine {
            automata,
            programs,
            resume: None,
        })
    }

    /// Where the backtracked programs start, after the automata's answer:
    /// the first program and the best match so far, or where a paused
    /// search left off.
    fn resumed(
        &mut self,
        automata: impl FnOnce(&mut Automata) -> Step<Option<(usize, usize)>>,
    ) -> Step<(usize, Option<(usize, usize)>)> {
        if let Some(resume) = self.resume.take() {
            return Step::Done(resume);
        }
        match &mut self.automata {
            Some(engine) => automata(engine).map(|best| (0, best)),
            None => Step::Done((0, None)),
        }
    }

    #[allow(clippy::too_many_arguments)]
    fn find(
        &mut self,
        hay: &[u8],
        from: usize,
        to: usize,
        utf8: bool,
        scratch: &mut Scratch,
        budget: &mut u64,
    ) -> Step<Option<usize>> {
        let Step::Done((first, mut best)) =
            self.resumed(|automata| automata.search(hay, from, to, utf8, false, budget))
        else {
            return Step::Paused;
        };
        for (index, program) in self.programs.iter().enumerate().skip(first) {
            match program.find(hay, from, to, from, false, scratch, budget) {
                Step::Paused => {
                    self.resume = Some((index, best));
                    return Step::Paused;
                }
                Step::Done(Some(found)) => {
                    if best.is_none_or(|(start, _)| found.0 < start) {
                        best = Some(found);
                    }
                }
                Step::Done(None) => {}
            }
        }
        Step::Done(best.map(|(start, _)| start))
    }

    /// Whether the record `hay[from..to]` holds a match: the first pattern
    /// that matches answers, so a slow one need not run.
    #[allow(clippy::too_many_arguments)]
    fn any(
        &mut self,
        hay: &[u8],
        from: usize,
        at: usize,
        to: usize,
        utf8: bool,
        scratch: &mut Scratch,
        budget: &mut u64,
    ) -> Step<bool> {
        let first =
            match self.resumed(|automata| automata.search(hay, from, to, utf8, false, budget)) {
                Step::Paused => return Step::Paused,
                Step::Done((_, Some(_))) => return Step::Done(true),
                Step::Done((index, None)) => index,
            };
        for (index, program) in self.programs.iter().enumerate().skip(first) {
            match program.find(hay, from, to, at, false, scratch, budget) {
                Step::Paused => {
                    self.resume = Some((index, None));
                    return Step::Paused;
                }
                Step::Done(Some(_)) => return Step::Done(true),
                Step::Done(None) => {}
            }
        }
        Step::Done(false)
    }

    #[allow(clippy::too_many_arguments)]
    fn extent(
        &mut self,
        hay: &[u8],
        begin: usize,
        at: usize,
        to: usize,
        utf8: bool,
        scratch: &mut Scratch,
        budget: &mut u64,
    ) -> Step<Option<(usize, usize)>> {
        let Step::Done((first, mut best)) =
            self.resumed(|automata| automata.search(hay, at, to, utf8, true, budget))
        else {
            return Step::Paused;
        };
        for (index, program) in self.programs.iter().enumerate().skip(first) {
            let (start, end) = match program.find(hay, begin, to, at, true, scratch, budget) {
                Step::Paused => {
                    self.resume = Some((index, best));
                    return Step::Paused;
                }
                Step::Done(Some(found)) => found,
                Step::Done(None) => continue,
            };
            best = match best {
                Some((first, last)) if first < start => Some((first, last)),
                Some((first, last)) if first == start => Some((first, last.max(end))),
                _ => Some((start, end)),
            };
        }
        Step::Done(best)
    }
}

impl Regex {
    pub(crate) fn compile(patterns: &[Vec<u8>], options: &Options) -> Result<Compiled, String> {
        Self::compile_lines(patterns, options, Dialect::Grep, Lookup::None)
    }

    pub(crate) fn compile_search(
        patterns: &[Vec<u8>],
        options: &Options,
        lookup: Lookup,
    ) -> Result<Compiled, String> {
        Self::compile_lines(patterns, options, Dialect::Grep, lookup)
    }

    fn compile_lines(
        patterns: &[Vec<u8>],
        options: &Options,
        dialect: Dialect,
        lookup: Lookup,
    ) -> Result<Compiled, String> {
        if options.syntax == Syntax::Perl && !patterns.is_empty() {
            return Self::perl(patterns, options, lookup);
        }
        let mut selects = Vec::new();
        let mut extents = Vec::new();
        let mut warnings = Vec::new();
        for pattern in patterns {
            match options.syntax {
                Syntax::Fixed => {
                    selects.push(parse::literal(pattern, options.utf8));
                    extents.push(None);
                }
                syntax => {
                    let parsed =
                        parse::parse(pattern, syntax == Syntax::Extended, options.utf8, dialect)?;
                    warnings.extend(parsed.warnings);
                    selects.push(parsed.ast);
                    extents.push(parsed.extents);
                }
            }
        }
        let differs = options.extents && extents.iter().any(Option::is_some);
        let select_asts: Vec<&Ast> = selects.iter().collect();
        let select = Engine::new(&select_asts, options, options.extents && !differs, dialect)?;
        let needles = (lookup != Lookup::None)
            .then(|| posix::needles(&select_asts, options.ignore_case, options.utf8))
            .flatten();
        let grouped = if lookup == Lookup::Grouped && options.ignore_case && options.utf8 {
            hints::caseless_grep_literals(&selects, options.word || options.line)
        } else {
            None
        };
        let extent = if differs {
            let asts: Vec<&Ast> = selects
                .iter()
                .zip(&extents)
                .map(|(select, extent)| extent.as_ref().unwrap_or(select))
                .collect();
            Some(Engine::new(&asts, options, true, dialect)?)
        } else {
            None
        };
        Ok(Compiled {
            regex: Regex {
                matcher: Matcher::Posix(Box::new(Engines {
                    select,
                    extent,
                    scratch: Scratch::default(),
                    gate: gate(&select_asts, options, dialect),
                })),
                utf8: options.utf8,
                exceeded: false,
            },
            warnings,
            needles,
            grouped,
        })
    }

    /// grep -P's one pattern, wrapped for -w as GNU grep wraps it (so a
    /// refusal's offset counts the wrapper), and spanning the record for -x.
    fn perl(patterns: &[Vec<u8>], options: &Options, lookup: Lookup) -> Result<Compiled, String> {
        let [pattern] = patterns else {
            return Err(PERL_SINGLE.to_string());
        };
        let bytes = !options.utf8;
        let mut chars = pcre::pattern_chars(pattern, bytes).map_err(|err| err.message)?;
        if options.word && !options.line {
            chars = "(?<!\\w)(?:"
                .chars()
                .chain(chars)
                .chain(")(?!\\w)".chars())
                .collect();
        }
        let mode = pcre::Mode {
            bytes,
            ignore_case: options.ignore_case,
            whole_line: options.line,
            ..pcre::Mode::default()
        };
        let compiled = Pcre::new(&chars, mode).map_err(|err| err.message)?;
        let needles = (lookup != Lookup::None)
            .then(|| perl_needles(&compiled.regular, options.ignore_case, options.utf8))
            .flatten();
        Ok(Compiled {
            regex: Regex {
                matcher: Matcher::Perl(Box::new(Perl {
                    fixed: literal::Literal::perl(&compiled),
                    compiled,
                    resume: None,
                })),
                utf8: options.utf8,
                exceeded: false,
            },
            warnings: Vec::new(),
            needles,
            grouped: None,
        })
    }

    /// Where the first record of `hay[from..to]` that may match holds the
    /// gate's match, so the records before it hold none and need no test
    /// one at a time; None when no record there may match. Without a gate,
    /// as for a -P pattern, whose search gives up in PCRE2's own places,
    /// every record may.
    pub(crate) fn passes(
        &mut self,
        hay: &[u8],
        from: usize,
        to: usize,
        budget: &mut u64,
    ) -> Step<Option<usize>> {
        if let Matcher::Posix(posix) = &mut self.matcher
            && let Some(gate) = &mut posix.gate
        {
            return gate
                .search(hay, from, to, self.utf8, false, budget)
                .map(|found| found.map(|(start, _)| start));
        }
        Step::Done(Some(from))
    }

    /// Whether one search may span many records: the backtracker and a -P
    /// pattern take one at a time.
    pub(crate) fn spans_records(&self) -> bool {
        match &self.matcher {
            Matcher::Posix(posix) => posix.select.programs.is_empty(),
            Matcher::Perl(_) => false,
        }
    }

    /// Where the leftmost match in `hay[from..to]` starts; `hay[to]` is the
    /// terminator of the last record searched, and `from` starts a record.
    /// With a backtracked pattern the span is one record, and the search
    /// spends `budget`; out of it, the same call again resumes.
    pub(crate) fn find(
        &mut self,
        hay: &[u8],
        from: usize,
        to: usize,
        budget: &mut u64,
    ) -> Step<Option<usize>> {
        match &mut self.matcher {
            Matcher::Posix(posix) => {
                let Engines {
                    select, scratch, ..
                } = posix.as_mut();
                select.find(hay, from, to, self.utf8, scratch, budget)
            }
            Matcher::Perl(pcre) => {
                match perl_extent(pcre, &mut self.exceeded, hay, from, from, to, budget) {
                    Step::Done(found) => Step::Done(found.map(|(start, _)| start)),
                    Step::Paused => Step::Paused,
                }
            }
        }
    }

    /// Whether the one record `hay[from..to]` matches, spending `budget`
    /// as `find` does.
    pub(crate) fn matches(
        &mut self,
        hay: &[u8],
        from: usize,
        to: usize,
        budget: &mut u64,
    ) -> Step<bool> {
        self.matches_from(hay, from, from, to, budget)
    }

    /// Whether the one record `hay[from..to]` holds a match that starts at
    /// or after `at`, where `passes` puts the first that can.
    pub(crate) fn matches_from(
        &mut self,
        hay: &[u8],
        from: usize,
        at: usize,
        to: usize,
        budget: &mut u64,
    ) -> Step<bool> {
        match &mut self.matcher {
            Matcher::Posix(posix) => {
                let Engines {
                    select, scratch, ..
                } = posix.as_mut();
                select.any(hay, from, at, to, self.utf8, scratch, budget)
            }
            Matcher::Perl(pcre) => {
                match perl_extent(pcre, &mut self.exceeded, hay, from, at, to, budget) {
                    Step::Done(found) => Step::Done(found.is_some()),
                    Step::Paused => Step::Paused,
                }
            }
        }
    }

    /// The leftmost-longest match in the record `hay[begin..to]` that
    /// starts at or after `at`, spending `budget` as `find` does; a -P
    /// pattern's is the leftmost-first, its start past any `\K`.
    pub(crate) fn extent(
        &mut self,
        hay: &[u8],
        begin: usize,
        at: usize,
        to: usize,
        budget: &mut u64,
    ) -> Step<Option<(usize, usize)>> {
        match &mut self.matcher {
            Matcher::Posix(posix) => {
                let Engines {
                    select,
                    extent,
                    scratch,
                    ..
                } = posix.as_mut();
                let engine = extent.as_mut().unwrap_or(select);
                engine.extent(hay, begin, at, to, self.utf8, scratch, budget)
            }
            Matcher::Perl(pcre) => {
                perl_extent(pcre, &mut self.exceeded, hay, begin, at, to, budget)
            }
        }
    }

    /// Whether a -P search gave up at the backtracking limit since the
    /// last call; the input ends there, as GNU grep's does.
    pub(crate) fn exceeded(&mut self) -> bool {
        std::mem::take(&mut self.exceeded)
    }

    /// Forgets a search left paused, so the next one starts over.
    pub(crate) fn forget(&mut self) {
        if let Matcher::Perl(perl) = &mut self.matcher {
            perl.resume = None;
        }
        if let Matcher::Posix(posix) = &mut self.matcher {
            if let Some(gate) = &mut posix.gate {
                gate.reset();
            }
            posix.select.resume = None;
            if let Some(engine) = &mut posix.select.automata {
                engine.reset();
            }
            if let Some(extent) = &mut posix.extent {
                extent.resume = None;
                if let Some(engine) = &mut extent.automata {
                    engine.reset();
                }
            }
            posix.scratch.forget();
        }
    }

    /// The length of the unit at `pos`, for stepping past an empty match.
    pub(crate) fn unit_len(&self, hay: &[u8], pos: usize, to: usize) -> usize {
        match &self.matcher {
            Matcher::Perl(perl) => perl.compiled.unit_len(&hay[..to], pos),
            Matcher::Posix(_) => unit_at(hay, pos, to, self.utf8).map_or(1, |(_, len)| len),
        }
    }
}

/// A -P pattern's needles, from the extended expression every match of it
/// also matches.
pub(crate) fn perl_needles(regular: &str, ignore_case: bool, utf8: bool) -> Option<Vec<Vec<u8>>> {
    let parsed = parse::parse(regular.as_bytes(), true, utf8, Dialect::Grep).ok()?;
    posix::needles(&[&parsed.ast], ignore_case, utf8)
}

/// A -P pattern's leftmost match in the record `hay[begin..to]` at or after
/// `at`. A search charges `budget` the backtracking steps it can have
/// taken; one that gives up at the backtracking limit sets `exceeded` and
/// finds nothing.
fn perl_extent(
    perl: &mut Perl,
    exceeded: &mut bool,
    hay: &[u8],
    begin: usize,
    at: usize,
    to: usize,
    budget: &mut u64,
) -> Step<Option<(usize, usize)>> {
    if *budget == 0 {
        return Step::Paused;
    }
    if let Some(fixed) = &perl.fixed {
        return fixed.find(&mut perl.resume, hay, at, to, budget);
    }
    let (found, steps) = perl.compiled.find(&hay[begin..to], at - begin);
    *budget = budget.saturating_sub(u64::try_from(steps).unwrap_or(u64::MAX));
    match found {
        Ok(found) => Step::Done(found.map(|(start, end)| (begin + start, begin + end))),
        Err(pcre::Exceeded) => {
            *exceeded = true;
            Step::Done(None)
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn compile(patterns: &[&str], syntax: Syntax, flags: &str) -> Regex {
        let options = Options {
            syntax,
            ignore_case: flags.contains('i'),
            utf8: flags.contains('u'),
            word: flags.contains('w'),
            line: flags.contains('x'),
            terminator: b'\n',
            extents: true,
        };
        let patterns: Vec<Vec<u8>> = patterns.iter().map(|p| p.as_bytes().to_vec()).collect();
        Regex::compile(&patterns, &options).expect("compiles").regex
    }

    fn unlimited() -> u64 {
        u64::MAX
    }

    fn done<T>(step: Step<T>) -> T {
        match step {
            Step::Done(value) => value,
            Step::Paused => panic!("an unlimited search paused"),
        }
    }

    /// Every match -o prints in `line`.
    fn matches(regex: &mut Regex, line: &str) -> Vec<String> {
        let hay = format!("{line}\n").into_bytes();
        let to = hay.len() - 1;
        let mut at = 0;
        let mut out = Vec::new();
        while at <= to {
            let Some((start, end)) = done(regex.extent(&hay, 0, at, to, &mut unlimited())) else {
                break;
            };
            if end > start {
                out.push(String::from_utf8_lossy(&hay[start..end]).into_owned());
                at = end;
            } else {
                at = start + regex.unit_len(&hay, start, to);
            }
        }
        out
    }

    #[test]
    fn counted_perl_searches_use_only_exact_translations() {
        for flags in ["", "u", "ui"] {
            for pattern in [
                ".{2}X.{2}",
                "[ab]{2}X[ab]{2}",
                "(.{2})X.{2}",
                "(?=a).{2}X.{2}",
            ] {
                let regex = compile(&[pattern], Syntax::Perl, flags);
                let Matcher::Perl(perl) = regex.matcher else {
                    unreachable!()
                };
                if pattern.starts_with('(') {
                    assert!(perl.fixed.is_none());
                    continue;
                }
                let literal = perl.fixed.unwrap();
                for hay in ["aaxbbXbb", "α🐚Xαx", "xxXaaXb", "aaa\nXbb", "abbXaa"] {
                    let bytes = hay.as_bytes();
                    let expected = perl.compiled.find(bytes, 0).0.unwrap();
                    assert_eq!(
                        done(literal.find(&mut None, bytes, 0, bytes.len(), &mut unlimited())),
                        expected,
                        "{pattern} {flags} {hay}"
                    );
                }
            }
        }
    }

    #[test]
    fn matches_are_leftmost_then_longest() {
        let mut regex = compile(&["ab|abcd"], Syntax::Extended, "");
        assert_eq!(matches(&mut regex, "abcd"), ["abcd"]);
        let mut regex = compile(&["(a|ab)(c|bcd)"], Syntax::Extended, "");
        assert_eq!(matches(&mut regex, "abcd"), ["abcd"]);
        let mut regex = compile(&["b", "abc"], Syntax::Basic, "");
        assert_eq!(matches(&mut regex, "xabc b"), ["abc", "b"]);
    }

    #[test]
    fn back_references_take_the_longest_match() {
        let mut regex = compile(&["\\(a*\\)\\1"], Syntax::Basic, "");
        assert_eq!(matches(&mut regex, "aaaa"), ["aaaa"]);
        let mut regex = compile(&["(a)(b|\\1)"], Syntax::Extended, "");
        assert_eq!(matches(&mut regex, "aa ab"), ["aa", "ab"]);
        let mut regex = compile(&["(A)\\1"], Syntax::Extended, "i");
        assert_eq!(matches(&mut regex, "aA"), ["aA"]);
    }

    #[test]
    fn a_search_spans_records_without_crossing_them() {
        let mut regex = compile(&["b$"], Syntax::Basic, "");
        let hay = b"ab\nb\nc\n";
        assert_eq!(done(regex.find(hay, 0, 6, &mut unlimited())), Some(1));
        assert_eq!(done(regex.find(hay, 3, 6, &mut unlimited())), Some(3));
        let mut regex = compile(&["a[^x]b"], Syntax::Basic, "");
        assert_eq!(done(regex.find(b"a\nb\n", 0, 3, &mut unlimited())), None);
        let mut regex = compile(&["^$"], Syntax::Basic, "");
        assert_eq!(done(regex.find(b"a\nb\n", 0, 3, &mut unlimited())), None);
    }

    #[test]
    fn words_need_no_word_character_beside_the_match() {
        let mut regex = compile(&["@"], Syntax::Extended, "w");
        assert_eq!(matches(&mut regex, " @ "), ["@"]);
        assert!(matches(&mut regex, "a@b").is_empty());
        let mut regex = compile(&["ab|abcd"], Syntax::Extended, "w");
        assert_eq!(matches(&mut regex, "abcd x"), ["abcd"]);
    }

    #[test]
    fn utf8_matches_characters_and_never_a_stray_byte() {
        let mut regex = compile(&["x.y"], Syntax::Extended, "u");
        assert_eq!(matches(&mut regex, "xéy"), ["xéy"]);
        let mut regex = compile(&["a.b"], Syntax::Extended, "u");
        let hay = b"a\xffb\n";
        assert_eq!(done(regex.find(hay, 0, 3, &mut unlimited())), None);
        let mut regex = compile(&["a.b"], Syntax::Extended, "");
        assert_eq!(done(regex.find(hay, 0, 3, &mut unlimited())), Some(0));
        // Case folds by Unicode, as GNU does in C.UTF-8.
        let mut regex = compile(&["É"], Syntax::Extended, "ui");
        assert_eq!(matches(&mut regex, "é"), ["é"]);
        let mut regex = compile(&["[[:alpha:]]"], Syntax::Extended, "u");
        assert_eq!(matches(&mut regex, "-é-"), ["é"]);
    }

    #[test]
    fn a_stray_byte_in_the_pattern_matches_only_itself() {
        let options = Options {
            syntax: Syntax::Fixed,
            ignore_case: false,
            utf8: true,
            word: false,
            line: false,
            terminator: b'\n',
            extents: true,
        };
        let mut regex = Regex::compile(&[vec![0xA9]], &options)
            .expect("compiles")
            .regex;
        assert_eq!(
            done(regex.find("é\n".as_bytes(), 0, 2, &mut unlimited())),
            None
        );
        assert_eq!(
            done(regex.find(b"a\xa9\n", 0, 2, &mut unlimited())),
            Some(1)
        );
    }

    #[test]
    fn backtracked_patterns_keep_grep_semantics() {
        // `\w` takes the underscore in the C locale too.
        let mut regex = compile(&["^(\\w)\\1$"], Syntax::Extended, "");
        assert_eq!(matches(&mut regex, "__"), ["__"]);
        // An empty iteration ends the loop and keeps its capture.
        let mut regex = compile(&["^(a?)*\\1b$"], Syntax::Extended, "");
        for line in ["b", "ab", "aab"] {
            assert_eq!(matches(&mut regex, line), [line]);
        }
        // A body that compiles to nothing is not written out again.
        compile(&["a{0}{32767}{32767}{32767}(b)\\1"], Syntax::Extended, "");
    }

    #[test]
    fn a_gated_search_answers_each_line_as_a_whole_search_does() {
        // A back-reference reads as a copy of its group, and under UTF-8
        // the word anchors and -w are left out; -x keeps its anchors.
        let lines = [
            "",
            "aa",
            "abab",
            "ab ab",
            "ab",
            "the the",
            "foo bar",
            "Aa",
            "éé",
            "foo-foo",
            "foo-bar",
            "abcb",
            "aaaa",
            "x the the",
        ];
        for (patterns, syntax, flags) in [
            (&["(a|b)\\1"][..], Syntax::Extended, ""),
            (&["\\b([a-z]+) \\1\\b"][..], Syntax::Extended, ""),
            (&["^(.*)\\1$"][..], Syntax::Extended, ""),
            (&["([[:alpha:]])\\1"][..], Syntax::Extended, "i"),
            (&["(é)\\1"][..], Syntax::Extended, "ui"),
            (&["(\\w+)-\\1"][..], Syntax::Extended, "uw"),
            (&["\\<foo\\>"][..], Syntax::Extended, "u"),
            (&["a(b)c\\1"][..], Syntax::Extended, "x"),
            (&["((a)\\2)\\1"][..], Syntax::Extended, ""),
            (&["(^a)\\1"][..], Syntax::Extended, ""),
            (&["(\\ba)\\1"][..], Syntax::Extended, ""),
            (&["\\(ab\\)\\1", "x"][..], Syntax::Basic, ""),
        ] {
            let mut regex = compile(patterns, syntax, flags);
            for line in lines {
                let hay = format!("{line}\n").into_bytes();
                let to = hay.len() - 1;
                let whole = done(regex.matches(&hay, 0, to, &mut unlimited()));
                let gated = done(regex.passes(&hay, 0, to, &mut unlimited()))
                    .is_some_and(|at| done(regex.matches_from(&hay, 0, at, to, &mut unlimited())));
                assert_eq!(gated, whole, "{patterns:?} -{flags} {line:?}");
            }
        }
    }

    #[test]
    fn a_gate_passes_over_the_lines_no_match_can_hold() {
        let mut regex = compile(&["\\b([a-z]+) \\1\\b"], Syntax::Extended, "");
        assert_eq!(
            done(regex.passes(b"ab\nxy\nthe the\n", 0, 13, &mut unlimited())),
            Some(6)
        );
        assert_eq!(
            done(regex.passes(b"ab\nxy\n", 0, 5, &mut unlimited())),
            None
        );
        let mut automata = compile(&["ab"], Syntax::Extended, "");
        assert_eq!(
            done(automata.passes(b"xy\nab\n", 3, 5, &mut unlimited())),
            Some(3)
        );
    }

    #[test]
    fn copies_past_their_room_read_as_any_text() {
        let pattern = format!("({})\\1\\1", "a".repeat(5000));
        let mut regex = compile(&[pattern.as_str()], Syntax::Extended, "");
        let hay = format!("{}\n", "a".repeat(15000)).into_bytes();
        let to = hay.len() - 1;
        assert!(done(regex.matches(&hay, 0, to, &mut unlimited())));
        assert_eq!(done(regex.passes(&hay, 0, to, &mut unlimited())), Some(0));
    }

    #[test]
    fn nesting_is_refused_past_the_limit() {
        let options = Options {
            syntax: Syntax::Extended,
            ignore_case: false,
            utf8: false,
            word: false,
            line: false,
            terminator: b'\n',
            extents: true,
        };
        let deep = |n: usize| format!("{}a{}", "(".repeat(n), ")".repeat(n)).into_bytes();
        assert!(Regex::compile(&[deep(100)], &options).is_ok());
        assert_eq!(
            Regex::compile(&[deep(20000)], &options).err(),
            Some(parse::STACK_OVERFLOW.to_string())
        );
        let stars = format!("a{}", "*".repeat(100_000)).into_bytes();
        assert_eq!(
            Regex::compile(&[stars], &options).err(),
            Some(parse::STACK_OVERFLOW.to_string())
        );
    }
}
