mod backtrack;
mod beginnings;
mod branches;
mod class;
pub(crate) mod counted;
pub(crate) mod hints;
mod hir;
pub(crate) mod literal;
pub(crate) mod parse;
pub(crate) mod posix;
mod search;
mod step;
pub(crate) mod stream;

use std::collections::HashSet;
use std::sync::OnceLock;

use regex_automata::nfa::thompson::{self, WhichCaptures};
use regex_automata::util::look::LookMatcher;
use regex_automata::{Anchored, Input, MatchKind, hybrid, meta};
use regex_syntax::hir::{Hir, Look};

use self::backtrack::splits_char;
use self::backtrack::{Program, Scratch, Shape};
pub(crate) use self::backtrack::{unit_at, unit_before};
pub(crate) use self::class::unicode_set;
use self::class::word_char;
use self::counted::{End, Reading};
use self::hints::SearchHints;
use self::hir::{Lower, in_each_line, unique_end};
pub(crate) use self::parse::Unit;
use self::parse::has_raw_byte;
use self::parse::{Ast, Dialect, TOO_BIG};
pub(crate) use self::search::{RecordScan, suits_automata};
pub(crate) use self::step::{STEPS, Step};
use crate::io::memory::memory_spent;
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

/// What grep says of a -P list of more than one pattern.
const PERL_SINGLE: &str = "the -P option only supports a single pattern";

#[derive(Clone, Copy)]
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
    /// git's -P for what is left of a line past a match: `^` holds nowhere.
    pub(crate) inside: bool,
}

/// What finds the matches of patterns without back-references.
enum Automata {
    Literal(Box<literal::Literal>, Option<literal::Cursor>),
    /// An engine that searches a short text in one go, and what searches a
    /// longer one a part at a time.
    Regex(Box<Short>, Option<Box<search::Automata>>),
    /// Patterns whose counts would keep that engine at one text for long.
    Wide(Box<search::Automata>),
}

struct Short {
    first: (meta::Regex, meta::Cache),
    longest: Option<(hybrid::dfa::DFA, hybrid::dfa::Cache)>,
    hir: Hir,
    reading: Reading,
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
    /// A pattern that needs no backtracker, searched for in many lines at
    /// once as grep's own are.
    lines: Option<Box<search::Automata>>,
    /// What searches one record for `compiled.hir`: the matches of a pattern
    /// it is all of, and otherwise where a match could start. Made once a
    /// search needs it; None for a pattern too large for one.
    scan: OnceLock<Option<Box<search::Automata>>>,
    /// The bytes handed to the backtracker so far.
    read: usize,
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

/// What grep says of a list it refuses, a message for each pattern it cannot
/// take, with the pattern's place in the list where it has one.
#[derive(Debug)]
pub(crate) struct Refused(Vec<(Option<usize>, String)>);

impl Refused {
    /// The lines grep writes, less the first one's `grep: `. A pattern read
    /// from a file goes by its `origins` entry, `FILE:LINE`.
    pub(crate) fn words(&self, origins: &[Vec<u8>]) -> Vec<u8> {
        let line = |(place, message): &(Option<usize>, String)| {
            let origin = place.and_then(|place| origins.get(place));
            match origin.filter(|origin| !origin.is_empty()) {
                Some(origin) => [origin, b": ".as_slice(), message.as_bytes()].concat(),
                None => message.as_bytes().to_vec(),
            }
        };
        let lines: Vec<_> = self.0.iter().map(line).collect();
        lines.join(b"\ngrep: ".as_slice())
    }
}

impl From<String> for Refused {
    fn from(message: String) -> Self {
        Self(vec![(None, message)])
    }
}

impl From<&'static str> for Refused {
    fn from(message: &'static str) -> Self {
        message.to_string().into()
    }
}

#[derive(Clone, Copy, Default, PartialEq, Eq, serde::Deserialize)]
#[serde(rename_all = "lowercase")]
pub(crate) enum Lookup {
    #[default]
    None,
    Containing,
    Grouped,
}

impl Automata {
    fn new(hirs: Vec<Hir>, reading: Reading, extents: bool) -> Result<Automata, &'static str> {
        // Lowering has already applied folding, the record terminator
        // and any assertions.
        if let [hir] = hirs.as_slice()
            && let Some(literal) = literal::Literal::new(hir)
        {
            return Ok(Automata::Literal(Box::new(literal), None));
        }
        if search::wide(&hirs) || hirs.iter().any(|hir| search::reads_words(hir, reading)) {
            let scan = search::Automata::new(Hir::alternation(hirs), reading)?;
            return Ok(Automata::Wide(Box::new(scan)));
        }
        Short::new(hirs, reading, extents).map(|short| Automata::Regex(Box::new(short), None))
    }

    fn reset(&mut self) {
        match self {
            Automata::Literal(_, resume) => *resume = None,
            Automata::Regex(_, scan) => {
                if let Some(scan) = scan {
                    scan.reset();
                }
            }
            Automata::Wide(scan) => scan.reset(),
        }
    }

    fn search(
        &mut self,
        hay: &[u8],
        from: usize,
        to: usize,
        longest: bool,
        budget: &mut u64,
    ) -> Step<Option<(usize, usize)>> {
        let end = if longest { End::Longest } else { End::Any };
        let (short, scan) = match self {
            Automata::Literal(literal, resume) => {
                return literal.find(resume, hay, from, to, budget);
            }
            Automata::Wide(scan) => return scan.find(hay, from, to, end, budget),
            Automata::Regex(short, scan) => (short, scan),
        };
        // A short match may have searched the entire remaining suffix.
        // Charge that span before taking another fast path. Allow up to
        // a quarter of a fresh budget before building a second engine,
        // and never switch engines halfway through a paused search.
        let span = to.saturating_sub(from) as u64;
        if scan.is_none() && span > (*budget).min(STEPS / 4) {
            *scan = search::Automata::new(short.hir.clone(), short.reading)
                .ok()
                .map(Box::new);
        }
        if let Some(scan) = scan {
            return scan.find(hay, from, to, end, budget);
        }
        *budget = budget.saturating_sub(span);
        Step::Done(short.find(hay, from, to, longest))
    }
}

impl Short {
    fn new(hirs: Vec<Hir>, reading: Reading, extents: bool) -> Result<Short, &'static str> {
        let first = meta::Builder::new()
            .configure(
                meta::Config::new()
                    .match_kind(MatchKind::LeftmostFirst)
                    .utf8_empty(false)
                    .line_terminator(reading.terminator)
                    .which_captures(WhichCaptures::Implicit),
            )
            .build_many_from_hir(&hirs)
            .map_err(|_| TOO_BIG)?;
        let longest = if extents && !matches!(hirs.as_slice(), [hir] if unique_end(hir)) {
            let mut looks = LookMatcher::new();
            looks.set_line_terminator(reading.terminator);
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
        let cache = first.create_cache();
        Ok(Short {
            first: (first, cache),
            longest,
            hir: Hir::alternation(hirs),
            reading,
        })
    }

    /// The leftmost match in `hay[from..to]`, never an empty one inside a
    /// character, its end the longest where that is asked for.
    fn find(
        &mut self,
        hay: &[u8],
        mut from: usize,
        to: usize,
        longest: bool,
    ) -> Option<(usize, usize)> {
        let (regex, cache) = &mut self.first;
        let found = loop {
            let found = regex.search_with(cache, &Input::new(hay).span(from..to))?;
            if !(self.reading.text && found.is_empty() && splits_char(hay, found.start())) {
                break found;
            }
            from = found.start() + 1;
        };
        let end = if longest {
            self.longest_end(hay, found.start(), to)
                .map_or(found.end(), |end| end.max(found.end()))
        } else {
            found.end()
        };
        Some((found.start(), end))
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
        unicode_words: options.utf8,
    }
}

/// How the automata read grep's records.
fn reading(options: &Options) -> Reading {
    Reading {
        terminator: options.terminator,
        text: options.utf8,
        word: options.utf8.then_some(word_char),
        preferred: false,
    }
}

/// Whether a pattern runs on the backtracker.
fn backtracked(ast: &Ast, options: &Options) -> bool {
    ast.has_backref() || (options.utf8 && has_raw_byte(ast))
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
        .map(|ast| lower.wrap(lower.superset(ast), false, options.line))
        .collect();
    Automata::new(hirs, reading(options), false).ok()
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
            if memory_spent() {
                return Err("memory exhausted");
            }
            if backtracked(ast, options) {
                programs.push(Program::new(ast, word, options.line, shape)?);
            } else {
                hirs.push(lower.pattern(ast, word, options.line));
            }
        }
        let automata = if hirs.is_empty() {
            None
        } else {
            Some(Automata::new(hirs, reading(options), extents)?)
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

    fn find(
        &mut self,
        hay: &[u8],
        from: usize,
        to: usize,
        scratch: &mut Scratch,
        budget: &mut u64,
    ) -> Step<Option<usize>> {
        let Step::Done((first, mut best)) =
            self.resumed(|automata| automata.search(hay, from, to, false, budget))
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
        scratch: &mut Scratch,
        budget: &mut u64,
    ) -> Step<bool> {
        let first = match self.resumed(|automata| automata.search(hay, from, to, false, budget)) {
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
        scratch: &mut Scratch,
        budget: &mut u64,
    ) -> Step<Option<(usize, usize)>> {
        let Step::Done((first, mut best)) =
            self.resumed(|automata| automata.search(hay, at, to, true, budget))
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
    pub(crate) fn compile(patterns: &[Vec<u8>], options: &Options) -> Result<Compiled, Refused> {
        Self::compile_lines(patterns, options, Dialect::Grep, Lookup::None)
    }

    pub(crate) fn compile_search(
        patterns: &[Vec<u8>],
        options: &Options,
        lookup: Lookup,
    ) -> Result<Compiled, Refused> {
        Self::compile_lines(patterns, options, Dialect::Grep, lookup)
    }

    fn compile_lines(
        patterns: &[Vec<u8>],
        options: &Options,
        dialect: Dialect,
        lookup: Lookup,
    ) -> Result<Compiled, Refused> {
        if options.syntax == Syntax::Perl && !patterns.is_empty() {
            return Ok(Self::perl(patterns, options, dialect, lookup)?);
        }
        let mut selects = Vec::new();
        let mut extents = Vec::new();
        let mut warnings = Vec::new();
        let mut refused = Vec::new();
        let mut seen = HashSet::new();
        let mut colon_class = false;
        for (place, pattern) in patterns.iter().enumerate() {
            match options.syntax {
                Syntax::Fixed => {
                    selects.push(parse::literal(pattern, options.utf8));
                    extents.push(None);
                }
                syntax => {
                    match parse::parse(pattern, syntax == Syntax::Extended, options.utf8, dialect) {
                        Ok(parsed) => {
                            warnings.extend(parsed.warnings);
                            selects.push(parsed.ast);
                            extents.push(parsed.extents);
                        }
                        Err(message) if dialect != Dialect::Grep => return Err(message.into()),
                        // grep comes to this complaint only in a list with
                        // nothing else wrong, and names no pattern in it.
                        Err(parse::COLON_CLASS) => colon_class = true,
                        Err(message) if seen.insert(pattern) => {
                            refused.push((Some(place), message.to_string()));
                        }
                        Err(_) => {}
                    }
                }
            }
        }
        if !refused.is_empty() {
            return Err(Refused(refused));
        }
        if colon_class {
            return Err(parse::COLON_CLASS.into());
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
    /// git's reads its classes as Unicode's under UTF-8 (2.50.1).
    fn perl(
        patterns: &[Vec<u8>],
        options: &Options,
        dialect: Dialect,
        lookup: Lookup,
    ) -> Result<Compiled, String> {
        let pattern = &patterns[0];
        if patterns.iter().any(|other| other != pattern) {
            return Err(PERL_SINGLE.to_string());
        }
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
            unicode: dialect == Dialect::Posix && !bytes,
            ignore_case: options.ignore_case,
            whole_line: options.line,
            one_line: options.terminator == b'\n',
            inside: options.inside,
            ..pcre::Mode::default()
        };
        let compiled = Pcre::new(&chars, mode).map_err(|err| err.message)?;
        let lines = (compiled.exact && mode.one_line)
            .then(|| in_each_line(&compiled.hir))
            .flatten()
            .and_then(|hir| perl_scan(&compiled, hir));
        let scan = OnceLock::new();
        if compiled.exact
            && lines.is_none()
            && scan
                .get_or_init(|| perl_scan(&compiled, compiled.hir.clone()))
                .is_none()
        {
            compiled.backtracks().map_err(|err| err.message)?;
        }
        let needles = (lookup != Lookup::None)
            .then(|| perl_needles(&compiled.regular, options.ignore_case, options.utf8))
            .flatten();
        Ok(Compiled {
            regex: Regex {
                matcher: Matcher::Perl(Box::new(Perl {
                    compiled,
                    lines,
                    scan,
                    read: 0,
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
                .search(hay, from, to, false, budget)
                .map(|found| found.map(|(start, _)| start));
        }
        Step::Done(Some(from))
    }

    /// Whether one search may span many records: a backtracker takes one at
    /// a time.
    pub(crate) fn spans_records(&self) -> bool {
        match &self.matcher {
            Matcher::Posix(posix) => posix.select.programs.is_empty(),
            Matcher::Perl(perl) => perl.lines.is_some(),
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
                select.find(hay, from, to, scratch, budget)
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
                select.any(hay, from, at, to, scratch, budget)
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
                engine.extent(hay, begin, at, to, scratch, budget)
            }
            Matcher::Perl(pcre) => {
                perl_extent(pcre, &mut self.exceeded, hay, begin, at, to, budget)
            }
        }
    }

    /// Whether where the text starts, or what comes before a place in it, can
    /// decide if a match starts there.
    pub(crate) fn looks_back(&self) -> bool {
        match &self.matcher {
            Matcher::Posix(_) => true,
            Matcher::Perl(perl) => {
                let looks = perl.compiled.hir.properties().look_set();
                !perl.compiled.exact || looks.contains_word() || looks.contains(Look::Start)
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
            let scan = perl.scan.get_mut().and_then(Option::as_mut);
            for scan in perl.lines.iter_mut().chain(scan) {
                scan.reset();
            }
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

/// What searches for `hir`, a reading of a -P pattern; None for one too large.
fn perl_scan(compiled: &Pcre, hir: Hir) -> Option<Box<search::Automata>> {
    search::Automata::new(hir, compiled.reading())
        .ok()
        .map(Box::new)
}

/// A -P pattern's leftmost match in the record `hay[begin..to]` at or after
/// `at`. A pattern without lookarounds or back-references is searched as
/// grep's own are. For any other, a search charges `budget` the
/// backtracking steps it can have taken; one that gives up at the
/// backtracking limit sets `exceeded` and finds nothing.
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
    let Perl {
        compiled,
        lines,
        scan,
        read,
    } = perl;
    if let Some(lines) = lines {
        return lines.find(hay, at, to, End::First, budget);
    }
    let record = &hay[begin..to];
    let mut from = at - begin;
    if compiled.exact || compiled.skips(read.saturating_add(record.len() - from)) {
        scan.get_or_init(|| perl_scan(compiled, compiled.hir.clone()));
        if let Some(Some(scan)) = scan.get_mut() {
            let end = if compiled.exact { End::First } else { End::Any };
            match scan.find(record, from, record.len(), end, budget) {
                Step::Paused => return Step::Paused,
                Step::Done(Some((start, _))) if !compiled.exact => from = start,
                Step::Done(found) => {
                    return Step::Done(found.map(|(start, end)| (begin + start, begin + end)));
                }
            }
        }
    }
    *read = read.saturating_add(record.len() - from);
    let (found, steps) = compiled.find(record, from);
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
    use crate::utils::dice::Dice;

    fn options(syntax: Syntax, flags: &str) -> Options {
        Options {
            syntax,
            ignore_case: flags.contains('i'),
            utf8: flags.contains('u'),
            word: flags.contains('w'),
            line: flags.contains('x'),
            terminator: b'\n',
            extents: true,
            inside: false,
        }
    }

    fn compile(patterns: &[&str], syntax: Syntax, flags: &str) -> Regex {
        let patterns: Vec<Vec<u8>> = patterns.iter().map(|p| p.as_bytes().to_vec()).collect();
        Regex::compile(&patterns, &options(syntax, flags))
            .expect("compiles")
            .regex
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

    /// What a search takes from the backtracker, and what it leaves to it.
    #[test]
    fn regular_perl_patterns_need_no_backtracker() {
        for (pattern, exact) in [
            (".{0,3000}X", true),
            ("(?:a|ab)(?:c|bcd)??|X+?b", true),
            (r"\bX\b|\Bb\B", true),
            (r"^.|X$|\Aa|b\z", true),
            ("[[:<:]]a|b[[:>:]]", true),
            (r"(?<!\w)[aα](?!\w)", true),
            (r"(?:\w|b)*X|(?:a?){3}", true),
            ("(?=a).X", false),
            (r"(a|b)\1", false),
            (r"(?>a+)b|a++X", false),
            (r"a\Kb", false),
            (r"\Ga", false),
            // PCRE2 leaves a loop at a turn that takes nothing.
            ("(?:a??)*b", false),
            (r"(?!(?!a)\w)b", false),
        ] {
            for flags in ["", "u"] {
                let mut regex = compile(&[pattern], Syntax::Perl, flags);
                assert_eq!(perl(&mut regex).compiled.exact, exact, "{pattern} -{flags}");
                assert_eq!(regex.spans_records(), exact, "{pattern} -{flags}");
            }
        }
    }

    fn perl(regex: &mut Regex) -> &mut Perl {
        match &mut regex.matcher {
            Matcher::Perl(perl) => perl,
            Matcher::Posix(_) => unreachable!("a -P pattern"),
        }
    }

    /// Whatever a -P pattern is made of, a search answers as the backtracker
    /// does alone: in place of it for a regular one, and from the first
    /// place a match could start at for any other.
    #[test]
    fn any_perl_pattern_answers_as_the_backtracker_does() {
        let mut dice = Dice(2895);
        let (mut exact, mut matched) = (0, 0);
        for round in 0..300 {
            let pattern = dice.perl(2, round % 2 == 0);
            let flags = dice.pick(&["", "u", "u", "ui", "i", "w", "uw", "x", "ux"]);
            let options = options(Syntax::Perl, flags);
            let Ok(compiled) = Regex::compile(&[pattern.as_bytes().to_vec()], &options) else {
                continue;
            };
            let mut regex = compiled.regex;
            let alone = perl(&mut regex);
            alone.compiled.backtracks().unwrap();
            // Past the text a search first leaves to the backtracker.
            alone.read = usize::MAX / 2;
            exact += usize::from(alone.compiled.exact);
            // The backtracker stops at a byte that is no character's.
            let stray: &[u8] = if options.utf8 { b"-" } else { b"\xff" };
            let units = [
                b"a",
                b"b",
                "é".as_bytes(),
                b" ",
                "É".as_bytes(),
                b"1",
                stray,
            ];
            let lines: Vec<Vec<u8>> = (0..4).map(|_| dice.text(&units, 9)).collect();
            let hay = lines.join(&b'\n');
            let mut first = None;
            let mut begin = 0;
            for line in &lines {
                let to = begin + line.len();
                for at in 0..=line.len() {
                    if options.utf8 && splits_char(line, at) {
                        continue;
                    }
                    let Ok(want) = perl(&mut regex).compiled.find(line, at).0 else {
                        continue;
                    };
                    let want = want.map(|(start, end)| (begin + start, begin + end));
                    if at == 0 && first.is_none() {
                        first = want;
                    }
                    matched += usize::from(want.is_some());
                    for steps in [1, u64::MAX] {
                        let mut answer = Step::Paused;
                        while answer == Step::Paused {
                            answer = regex.extent(&hay, begin, begin + at, to, &mut { steps });
                        }
                        let line = line.escape_ascii();
                        assert_eq!(answer, Step::Done(want), "{pattern} -{flags} {line} {at}");
                    }
                }
                begin = to + 1;
            }
            if regex.spans_records() {
                let found = done(regex.find(&hay, 0, hay.len(), &mut unlimited()));
                let first = first.map(|(start, _)| start);
                assert_eq!(found, first, "{pattern} -{flags} {}", hay.escape_ascii());
            }
        }
        assert!(exact > 150 && matched > 1000, "{exact} {matched}");
    }

    /// A count takes no room of its own, so none is refused, and none holds
    /// one call for long.
    #[test]
    fn wide_counts_are_searched_a_part_at_a_time() {
        let words = "word ".repeat(4000);
        let line = format!("{words}NEEDLE {words}");
        let at = words.len();
        for (syntax, pattern, span) in [
            (
                Syntax::Extended,
                r"[a-z ]{0,3000}NEEDLE.{0,600}",
                (at - 3000, at + 606),
            ),
            (
                Syntax::Extended,
                r"\w{0,250}NEEDLE( \w{1,9}){0,250}",
                (at, at + 6 + 250 * 5),
            ),
            (
                Syntax::Basic,
                r"\(.\{0,3000\}\)NEEDLE\>",
                (at - 3000, at + 6),
            ),
            (Syntax::Perl, r".{0,3000}NEEDLE", (at - 3000, at + 6)),
            (
                Syntax::Perl,
                r".{0,30}\bNEEDLE\b.{0,30}?",
                (at - 30, at + 6),
            ),
            (
                Syntax::Perl,
                r"(?<=d) .{0,3000}?(N)EEDLE",
                (at - 3001, at + 6),
            ),
        ] {
            for flags in ["", "u", "ui"] {
                let mut regex = compile(&[pattern], syntax, flags);
                let mut calls = 1;
                let found = loop {
                    match regex.extent(line.as_bytes(), 0, 0, line.len(), &mut { STEPS }) {
                        Step::Done(found) => break found,
                        Step::Paused => calls += 1,
                    }
                };
                assert_eq!(found, Some(span), "{pattern} -{flags}");
                assert!(calls < 30, "{pattern} -{flags} took {calls} calls");
            }
        }
    }

    /// A -P pattern too large for PCRE2 is refused in its words, and one the
    /// search ahead of the backtracker does not take is left to that.
    #[test]
    fn a_perl_pattern_past_every_limit_is_refused() {
        for terminator in [b'\n', 0] {
            let options = Options {
                terminator,
                ..options(Syntax::Perl, "u")
            };
            for pattern in ["(?:ab|cd){0,60000}", r"(?=(?:ab|cd){0,60000}x)(a)\1"] {
                let refused = Regex::compile(&[pattern.into()], &options).err();
                assert_eq!(
                    refused.unwrap().words(&[]),
                    b"regular expression is too large"
                );
            }
            let pattern = r"(\w)\1".into();
            let mut regex = Regex::compile(&[pattern], &options).unwrap().regex;
            let perl = perl(&mut regex);
            perl.read = usize::MAX / 2;
            perl.scan = OnceLock::from(None);
            assert_eq!(matches(&mut regex, "ab cdxx"), ["xx"]);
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
            inside: false,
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
            inside: false,
        };
        let deep = |n: usize| format!("{}a{}", "(".repeat(n), ")".repeat(n)).into_bytes();
        assert!(Regex::compile(&[deep(100)], &options).is_ok());
        assert_eq!(
            Regex::compile(&[deep(20000)], &options)
                .err()
                .unwrap()
                .words(&[]),
            parse::STACK_OVERFLOW.as_bytes()
        );
        let stars = format!("a{}", "*".repeat(100_000)).into_bytes();
        assert_eq!(
            Regex::compile(&[stars], &options).err().unwrap().words(&[]),
            parse::STACK_OVERFLOW.as_bytes()
        );
    }
}
