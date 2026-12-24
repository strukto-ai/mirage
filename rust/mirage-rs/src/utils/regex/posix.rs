use memchr::memmem::Finder;
use regex_automata::{Anchored, Input};
use regex_syntax::hir::{Class as HirClass, Hir, HirKind};

use super::backtrack::{Program, Scratch, Shape, unit_at};
use super::class::word_char;
use super::counted::{End, Reading};
use super::hir::Lower;
use super::parse::{self, Ast, Dialect, Unit};
use super::search::Automata;
use super::{Step, has_raw_byte};

pub(crate) struct Options {
    pub(crate) extended: bool,
    pub(crate) dialect: Dialect,
    pub(crate) ignore_case: bool,
    pub(crate) utf8: bool,
    /// sed's `M`: `^` and `$` match at each line's edges, and neither `.`
    /// nor a negated set matches a newline.
    pub(crate) multiline: bool,
    /// git grep's -w: no word character on either side of the match.
    pub(crate) word: bool,
}

/// Where a match and each of its groups lie, the whole match first; None
/// for a group that took no part in it.
pub(crate) type Spans = Vec<Option<(usize, usize)>>;

/// A call that ran out of steps: the same call again goes on where it
/// stopped, and any other starts over.
#[derive(Clone, Copy, PartialEq, Eq)]
enum Pause {
    /// The match at or after `at` in a subject of `len` bytes.
    Extent { at: usize, len: usize },
    /// The groups of the match `start..stop` a search from `at` found.
    Groups {
        at: usize,
        len: usize,
        start: usize,
        stop: usize,
    },
    /// Whether a subject of `len` bytes matches.
    Test { len: usize },
    /// tac's backward search, at `place`.
    Latest { place: usize },
}

/// Where a walk over a subject's matches stands: where the next search
/// starts and where the last match ended.
#[derive(Default)]
pub(crate) struct Walk {
    at: usize,
    previous: Option<usize>,
    ended: bool,
}

/// Where a pickaxe count stands: the matches so far, where the next
/// search starts and the line it is in.
#[derive(Default)]
pub(crate) struct Tally {
    count: usize,
    start: usize,
    begin: usize,
}

/// One POSIX expression over a whole subject, as regexec answers it: the
/// leftmost match and the longest there, its groups placed by the first
/// way of matching that text, trying a repetition's longer counts and an
/// alternation's earlier branches first, and never an iteration of `*`,
/// `+` or `{m,}` that consumes nothing. An optional iteration of `{m,n}`
/// may consume nothing, where regexec takes one through an empty branch
/// but not one that ends on an anchor (`(a|b|$){1,3}` against `ab`).
///
/// Each search spends a `budget` of backtracking steps. Out of them it
/// answers `Step::Paused`, and the same call with the same subject goes
/// on where it stopped, so a host can yield between the calls of a search
/// that back-references make run for long.
pub(crate) struct Posix {
    /// The text a pattern of literal units alone spells, found by a
    /// substring search: a long fixed interval (`a\{32767\}`) makes an
    /// automaton too large to run fast.
    literal: Option<Literal>,
    /// The set of bytes a pattern that is one set repeated matches, found
    /// in one pass: the automata walk such a match three times.
    run: Option<Box<Run>>,
    automata: Option<Automata>,
    program: Program,
    /// The program `test` runs when it reads the pattern otherwise: a
    /// search that asks for no groups lets each `$` read a newline the
    /// match consumes, in a pattern with groups too, unless a
    /// back-reference needs them.
    tester: Option<Program>,
    backrefs: bool,
    groups: usize,
    scratch: Scratch,
    utf8: bool,
    /// The bytes a match can start with, which a backward search alone
    /// tries; found on its first call.
    starts: Option<[bool; 256]>,
    /// The call that ran out of steps.
    paused: Option<Pause>,
}

impl Posix {
    pub(crate) fn compile(pattern: &[u8], options: &Options) -> Result<Posix, &'static str> {
        let parsed = parse::parse(pattern, options.extended, options.utf8, options.dialect)?;
        Self::build(&parsed.ast, parsed.groups, options, false)
    }

    /// `compile` for sed -z, whose lines end at a NUL: under multi-line
    /// matching `^` and `$` hold at a NUL alone, and neither `.` nor a
    /// negated set matches a NUL or a newline.
    pub(crate) fn compile_null_data(
        pattern: &[u8],
        options: &Options,
    ) -> Result<Posix, &'static str> {
        let parsed = parse::parse(pattern, options.extended, options.utf8, options.dialect)?;
        Self::build(&parsed.ast, parsed.groups, options, true)
    }

    fn build(
        ast: &Ast,
        groups: usize,
        options: &Options,
        nul_lines: bool,
    ) -> Result<Posix, &'static str> {
        let unicode_words = options.utf8 && options.dialect != Dialect::Grep;
        let shape = Shape {
            ignore_case: options.ignore_case,
            utf8: options.utf8,
            multiline: options.multiline,
            nul_lines,
            unicode_words,
            // awk's anchors hold at the subject's edges alone.
            consumed_newlines: !matches!(options.dialect, Dialect::Grep | Dialect::Awk)
                && !options.multiline,
            dot_skips_nul: options.dialect == Dialect::Posix,
        };
        // Placing groups, regexec holds every `$` of a pattern that has
        // any to the end of the subject: `b$.` matches across a line,
        // `(b$.)` and `b$.(a)` do not, unless only a yes or no is asked
        // and no back-reference reads a group (`(b)$.\1` never does).
        let backrefs = ast.has_backref();
        let crossing = groups > 0 && shape.consumed_newlines && !ast.anchors_at_edges();
        let held = crossing.then(|| ast.held_ends()).filter(|held| held != ast);
        let program = Program::new(held.as_ref().unwrap_or(ast), options.word, false, shape)?;
        let tester = match held {
            Some(_) if !backrefs => Some(Program::new(ast, options.word, false, shape)?),
            _ => None,
        };
        // The automata match a stray byte inside a character, and read an
        // anchor by the subject alone.
        let (automata, run) = if backrefs
            || (options.utf8 && has_raw_byte(ast))
            || (shape.consumed_newlines && !ast.anchors_at_edges())
        {
            (None, None)
        } else {
            let lower = Lower {
                ignore_case: options.ignore_case,
                utf8: options.utf8,
                terminator: None,
                multiline: options.multiline,
                nul_lines,
                dot_skips_nul: shape.dot_skips_nul,
                unicode_words,
            };
            let hir = lower.pattern(ast, options.word, false);
            let run = Run::of(&hir, options.utf8);
            (
                Some(Automata::new(
                    hir,
                    Reading {
                        terminator: if nul_lines { 0 } else { b'\n' },
                        text: options.utf8,
                        word: unicode_words.then_some(word_char),
                        preferred: false,
                    },
                )?),
                run,
            )
        };
        // A raw byte under UTF-8 could be found inside a character, where
        // the matcher never looks.
        let literal = if options.ignore_case || options.word || (options.utf8 && has_raw_byte(ast))
        {
            None
        } else {
            fixed_text(ast)
                .filter(|text| !text.is_empty())
                .map(|text| Literal::new(&text))
        };
        Ok(Posix {
            literal,
            run,
            automata,
            program,
            tester,
            backrefs,
            groups,
            scratch: Scratch::default(),
            utf8: options.utf8,
            starts: None,
            paused: None,
        })
    }

    pub(crate) fn groups(&self) -> usize {
        self.groups
    }

    /// Gives back what the last search grew past a small reserve, and
    /// forgets a search left paused.
    pub(crate) fn release(&mut self) {
        self.paused = None;
        self.scratch.forget();
        self.scratch.trim();
        if let Some(automata) = &mut self.automata {
            automata.release();
        }
    }

    /// Whether `call` is the one that ran out of steps; any other starts
    /// over, so the backtracker forgets where that one stopped.
    fn resumes(&mut self, call: Pause) -> bool {
        if self.paused.take() == Some(call) {
            return true;
        }
        self.scratch.forget();
        if let Some(automata) = &mut self.automata {
            automata.reset();
        }
        false
    }

    /// Where the leftmost-longest match at or after `at` lies.
    fn extent(&mut self, hay: &[u8], at: usize, budget: &mut u64) -> Step<Option<(usize, usize)>> {
        let call = Pause::Extent { at, len: hay.len() };
        let resumed = self.resumes(call);
        let end = hay.len();
        if let Some(literal) = &mut self.literal {
            if !resumed {
                literal.start(at);
            }
            let found = literal.find(hay, budget);
            if found == Step::Paused {
                self.paused = Some(call);
            }
            return found;
        }
        if let Some(run) = &mut self.run {
            if !resumed {
                run.start(at);
            }
            let found = run.find(hay, budget);
            if found == Step::Paused {
                self.paused = Some(call);
            }
            return found;
        }
        if let Some(automata) = &mut self.automata {
            let found = automata.find(hay, at, end, End::Longest, budget);
            if found == Step::Paused {
                self.paused = Some(call);
            }
            return found;
        }
        let found = self
            .program
            .find(hay, 0, end, at, true, &mut self.scratch, budget);
        if found == Step::Paused {
            self.paused = Some(call);
        }
        found
    }

    /// The leftmost-longest match at or after `at`, a unit boundary.
    pub(crate) fn search(
        &mut self,
        hay: &[u8],
        at: usize,
        budget: &mut u64,
    ) -> Step<Option<Spans>> {
        let len = hay.len();
        let placing = match self.paused {
            Some(Pause::Groups {
                at: from,
                len: size,
                start,
                stop,
            }) if from == at && size == len => {
                self.paused = None;
                Some((start, stop))
            }
            _ => None,
        };
        let (start, stop) = match placing {
            Some(found) => found,
            None => match self.extent(hay, at, budget) {
                Step::Done(Some(found)) => found,
                Step::Done(None) => return Step::Done(None),
                Step::Paused => return Step::Paused,
            },
        };
        if self.groups == 0 {
            return Step::Done(Some(vec![Some((start, stop))]));
        }
        let registers = match self.program.captures(
            hay,
            0,
            len,
            start,
            stop,
            self.backrefs,
            &mut self.scratch,
            budget,
            placing.is_some(),
        ) {
            Step::Done(registers) => registers,
            Step::Paused => {
                self.paused = Some(Pause::Groups {
                    at,
                    len,
                    start,
                    stop,
                });
                return Step::Paused;
            }
        };
        let mut spans: Spans = vec![None; self.groups + 1];
        spans[0] = Some((start, stop));
        if let Some(registers) = registers {
            for (group, span) in spans.iter_mut().enumerate().skip(1) {
                if let (Some(from), Some(to)) = (
                    registers.get(2 * group).copied().flatten(),
                    registers.get(2 * group + 1).copied().flatten(),
                ) {
                    *span = Some((from, to.max(from)));
                }
            }
        }
        Step::Done(Some(spans))
    }

    pub(crate) fn record_scanner(&self) -> Option<super::RecordScan> {
        self.automata.as_ref()?.record_scanner()
    }

    /// Where the leftmost-longest match at or after `at` lies, its groups
    /// left unplaced.
    pub(crate) fn find(
        &mut self,
        hay: &[u8],
        at: usize,
        budget: &mut u64,
    ) -> Step<Option<(usize, usize)>> {
        self.extent(hay, at, budget)
    }

    /// The latest place in `from..to` a match starts, tried from `to`
    /// down, and where the longest match there ends, `hay` being the
    /// whole subject: tac's backward search. Each place tried and each
    /// step of a backtracked attempt spends `budget`; out of it, `Err`
    /// holds the place below which none has been, and an attempt cut short
    /// goes on where it stopped on the next call.
    pub(crate) fn latest(
        &mut self,
        hay: &[u8],
        from: usize,
        to: usize,
        budget: &mut u64,
    ) -> Result<Option<(usize, usize)>, usize> {
        if from >= to {
            return Ok(None);
        }
        let room = usize::try_from(*budget).unwrap_or(usize::MAX);
        let floor = from.max(to.saturating_sub(room));
        if floor == to {
            return Err(to);
        }
        if let Some(literal) = &self.literal {
            let literal = literal.finder.needle();
            let stop = (to + literal.len() - 1).min(hay.len());
            if let Some(offset) = memchr::memmem::rfind(&hay[floor..stop], literal) {
                let at = floor + offset;
                *budget -= (to - at) as u64;
                return Ok(Some((at, at + literal.len())));
            }
            *budget -= (to - floor) as u64;
            return if floor > from { Err(floor) } else { Ok(None) };
        }
        let starts = *self
            .starts
            .get_or_insert_with(|| first_bytes(&mut self.automata));
        let mut below = to;
        while below > from {
            if *budget == 0 {
                return Err(below);
            }
            let room = usize::try_from(*budget).unwrap_or(usize::MAX);
            let floor = from.max(below.saturating_sub(room));
            let Some(offset) = hay[floor..below]
                .iter()
                .rposition(|&b| starts[usize::from(b)])
            else {
                *budget -= (below - floor) as u64;
                below = floor;
                continue;
            };
            let place = floor + offset;
            let resume = self.resumes(Pause::Latest { place });
            if !resume {
                *budget -= (below - place) as u64;
            }
            if self.utf8 && super::splits_char(hay, place) {
                below = place;
                continue;
            }
            match self.anchored(hay, place, resume, budget) {
                Step::Paused => {
                    self.paused = Some(Pause::Latest { place });
                    return Err(place + 1);
                }
                Step::Done(Some(stop)) => return Ok(Some((place, stop))),
                Step::Done(None) => below = place,
            }
        }
        Ok(None)
    }

    /// Where the longest match that starts at `at` ends.
    fn anchored(
        &mut self,
        hay: &[u8],
        at: usize,
        resume: bool,
        budget: &mut u64,
    ) -> Step<Option<usize>> {
        if let Some(automata) = &mut self.automata {
            return automata.anchored(hay, at, budget);
        }
        self.program
            .longest_from(hay, at, resume, &mut self.scratch, budget)
    }

    /// Whether the pattern matches anywhere in `hay`, as sed's addresses
    /// and awk's `/re/` ask. A fixed text is looked for as one, and the
    /// automata stop where the first match ends, unless an empty match
    /// could fall inside a character, which the full search passes over.
    pub(crate) fn test(&mut self, hay: &[u8], budget: &mut u64) -> Step<bool> {
        let call = Pause::Test { len: hay.len() };
        if self.tester.is_none() {
            let walks = self
                .automata
                .as_ref()
                .is_some_and(|automata| !self.utf8 || automata.nonempty());
            if self.literal.is_none() && !walks {
                return self.extent(hay, 0, budget).map(|found| found.is_some());
            }
            let resumed = self.resumes(call);
            let found = match (&mut self.literal, &mut self.automata) {
                (Some(literal), _) => {
                    if !resumed {
                        literal.start(0);
                    }
                    literal.find(hay, budget).map(|found| found.is_some())
                }
                (None, Some(automata)) => automata.test(hay, budget),
                (None, None) => {
                    return self.extent(hay, 0, budget).map(|found| found.is_some());
                }
            };
            if found == Step::Paused {
                self.paused = Some(call);
            }
            return found;
        }
        self.resumes(call);
        let found = match &self.tester {
            Some(tester) => tester.find(hay, 0, hay.len(), 0, false, &mut self.scratch, budget),
            None => Step::Done(None),
        };
        if found == Step::Paused {
            self.paused = Some(call);
        }
        found.map(|found| found.is_some())
    }

    /// The next match a global substitution replaces, as sed walks them:
    /// each search starts where the last match ended, an empty match right
    /// where one ended is passed over, and past an empty match the next
    /// search starts one unit on. None once the walk is over.
    pub(crate) fn next(
        &mut self,
        hay: &[u8],
        walk: &mut Walk,
        budget: &mut u64,
    ) -> Step<Option<Spans>> {
        while !walk.ended && walk.at <= hay.len() {
            let found = match self.search(hay, walk.at, budget) {
                Step::Done(Some(found)) => found,
                Step::Done(None) => break,
                Step::Paused => return Step::Paused,
            };
            let Some((start, stop)) = found[0] else {
                break;
            };
            if start == stop && walk.previous == Some(start) {
                match unit_at(hay, start, hay.len(), self.utf8) {
                    Some((_, len)) => {
                        walk.at = start + len;
                        continue;
                    }
                    None => break,
                }
            }
            walk.previous = Some(stop);
            if stop > start {
                walk.at = stop;
            } else {
                match unit_at(hay, stop, hay.len(), self.utf8) {
                    Some((_, len)) => walk.at = stop + len,
                    None => walk.ended = true,
                }
            }
            return Step::Done(Some(found));
        }
        walk.ended = true;
        Step::Done(None)
    }

    /// How many times the pattern matches `hay` as git counts under
    /// `--pickaxe-regex` with REG_NEWLINE: a match stays in its line, each
    /// search resumes where the last match ended (a unit further after an
    /// empty one), and `^` never holds where it resumes. Each line is
    /// searched in place, so the count takes time in proportion to the
    /// text however many matches it holds. `tally` keeps where the count
    /// stands when it pauses.
    pub(crate) fn contains(
        &mut self,
        hay: &[u8],
        tally: &mut Tally,
        budget: &mut u64,
    ) -> Step<usize> {
        let len = hay.len();
        // A line a search resumes at the start of, behind a NUL, where `^`
        // does not hold.
        let mut behind = Vec::new();
        while tally.start < len && tally.begin <= len {
            let begin = tally.begin;
            let end = memchr::memchr(b'\n', &hay[begin..]).map_or(len, |at| begin + at);
            let line = &hay[begin..end];
            while tally.start <= end && tally.start < len {
                let found = if tally.count > 0 && tally.start == begin {
                    behind.clear();
                    behind.push(0);
                    behind.extend_from_slice(line);
                    self.extent(&behind, 1, budget).map(|found| {
                        found.map(|(first, last)| (first + begin - 1, last + begin - 1))
                    })
                } else {
                    self.extent(line, tally.start.saturating_sub(begin), budget)
                        .map(|found| found.map(|(first, last)| (first + begin, last + begin)))
                };
                let (first, stop) = match found {
                    Step::Done(Some(found)) => found,
                    Step::Done(None) => break,
                    Step::Paused => return Step::Paused,
                };
                tally.count += 1;
                tally.start = stop;
                if first == stop && stop < len {
                    tally.start += unit_at(hay, stop, len, self.utf8).map_or(1, |(_, width)| width);
                }
            }
            tally.begin = end + 1;
        }
        Step::Done(tally.count)
    }
}

/// A fixed text and where a search for it stands: the next byte it reads
/// and how much of the text the bytes before that one spell.
struct Literal {
    finder: Finder<'static>,
    /// For each length of the text spelled so far, the longest shorter
    /// start of the text that also ends there.
    failure: Vec<usize>,
    at: usize,
    matched: usize,
}

impl Literal {
    fn new(text: &[u8]) -> Literal {
        let mut failure = vec![0; text.len()];
        let mut prefix = 0;
        for at in 1..text.len() {
            while prefix > 0 && text[at] != text[prefix] {
                prefix = failure[prefix - 1];
            }
            if text[at] == text[prefix] {
                prefix += 1;
            }
            failure[at] = prefix;
        }
        Literal {
            finder: Finder::new(text).into_owned(),
            failure,
            at: 0,
            matched: 0,
        }
    }

    fn start(&mut self, at: usize) {
        self.at = at;
        self.matched = 0;
    }

    /// The first place at or after where the search started that the text
    /// occurs in `hay`, a step for each byte read. With steps for twice the
    /// text, a substring search reads a window as long as the steps left,
    /// which moves the search on by more than half of it; with fewer, it
    /// compares a byte at a time, a step for each comparison, keeping how
    /// much of the text the last bytes spell, so a text longer than a
    /// call's steps still moves on. Out of steps, the search goes on where
    /// it stopped.
    fn find(&mut self, hay: &[u8], budget: &mut u64) -> Step<Option<(usize, usize)>> {
        let text = self.finder.needle();
        let width = text.len();
        loop {
            let from = self.at - self.matched;
            if hay.len().saturating_sub(from) < width {
                return Step::Done(None);
            }
            if *budget == 0 {
                return Step::Paused;
            }
            let room = usize::try_from(*budget).unwrap_or(usize::MAX);
            if room / 2 >= width {
                let window = (hay.len() - from).min(room);
                self.matched = 0;
                if let Some(found) = self.finder.find(&hay[from..from + window]) {
                    *budget -= (found + width) as u64;
                    return Step::Done(Some((from + found, from + found + width)));
                }
                *budget -= window as u64;
                self.at = from + window - width + 1;
                continue;
            }
            *budget -= 1;
            if hay[self.at] == text[self.matched] {
                self.at += 1;
                self.matched += 1;
                if self.matched == width {
                    return Step::Done(Some((self.at - width, self.at)));
                }
            } else if self.matched > 0 {
                self.matched = self.failure[self.matched - 1];
            } else {
                self.at += 1;
            }
        }
    }
}

/// One set of bytes repeated `min` to `max` times, and where a search for
/// it stands: the leftmost match starts the first run of members at least
/// `min` long, and the longest there takes that run up to `max`.
struct Run {
    members: [bool; 256],
    min: usize,
    max: Option<usize>,
    /// The next byte the search reads.
    at: usize,
    /// Where the run of members the search is in began.
    start: Option<usize>,
}

impl Run {
    /// The run an expression lowered to `hir` is, when it is one set or
    /// byte repeated. Under UTF-8 the set must hold ASCII alone, which is
    /// a whole character wherever it stands, and must not match nothing,
    /// which could fall inside a character.
    fn of(hir: &Hir, utf8: bool) -> Option<Box<Run>> {
        let (sub, min, max) = match hir.kind() {
            HirKind::Repetition(repetition) => (&*repetition.sub, repetition.min, repetition.max),
            _ => (hir, 1, Some(1)),
        };
        let mut members = [false; 256];
        match sub.kind() {
            HirKind::Literal(literal)
                if literal.0.len() == 1 && (!utf8 || literal.0[0].is_ascii()) =>
            {
                members[usize::from(literal.0[0])] = true;
            }
            HirKind::Class(HirClass::Bytes(class)) if !utf8 => {
                for range in class.ranges() {
                    members[usize::from(range.start())..=usize::from(range.end())].fill(true);
                }
            }
            HirKind::Class(HirClass::Unicode(class)) if utf8 => {
                for range in class.ranges() {
                    let (Ok(low), Ok(high)) =
                        (u8::try_from(range.start()), u8::try_from(range.end()))
                    else {
                        return None;
                    };
                    if !high.is_ascii() {
                        return None;
                    }
                    members[usize::from(low)..=usize::from(high)].fill(true);
                }
            }
            _ => return None,
        }
        if utf8 && min == 0 {
            return None;
        }
        Some(Box::new(Run {
            members,
            min: usize::try_from(min).ok()?,
            max: max.map(|max| usize::try_from(max).unwrap_or(usize::MAX)),
            at: 0,
            start: None,
        }))
    }

    fn start(&mut self, at: usize) {
        self.at = at;
        self.start = (self.min == 0).then_some(at);
    }

    /// The leftmost-longest match at or after where the search started, a
    /// step for each byte read. Out of steps, the search goes on where it
    /// stopped.
    fn find(&mut self, hay: &[u8], budget: &mut u64) -> Step<Option<(usize, usize)>> {
        loop {
            let room = usize::try_from(*budget).unwrap_or(usize::MAX);
            match self.start {
                None => {
                    let limit = hay.len().min(self.at.saturating_add(room));
                    let found = hay[self.at..limit]
                        .iter()
                        .position(|&byte| self.members[usize::from(byte)]);
                    let Some(offset) = found else {
                        *budget -= (limit - self.at) as u64;
                        self.at = limit;
                        return if limit == hay.len() {
                            Step::Done(None)
                        } else {
                            Step::Paused
                        };
                    };
                    *budget -= offset as u64 + 1;
                    self.start = Some(self.at + offset);
                    self.at += offset + 1;
                }
                Some(start) => {
                    let end = self
                        .max
                        .map_or(hay.len(), |max| hay.len().min(start.saturating_add(max)));
                    let limit = end.min(self.at.saturating_add(room));
                    let found = hay[self.at..limit]
                        .iter()
                        .position(|&byte| !self.members[usize::from(byte)]);
                    let Some(offset) = found else {
                        *budget -= (limit - self.at) as u64;
                        self.at = limit;
                        return match (limit == end, limit - start >= self.min) {
                            (true, true) => Step::Done(Some((start, limit))),
                            (true, false) => Step::Done(None),
                            (false, _) => Step::Paused,
                        };
                    };
                    *budget -= offset as u64 + 1;
                    let stop = self.at + offset;
                    if stop - start >= self.min {
                        return Step::Done(Some((start, stop)));
                    }
                    self.start = None;
                    self.at = stop + 1;
                }
            }
        }
    }
}

/// The most bytes a fixed text is spelled out to.
const FIXED_LIMIT: usize = 1 << 20;

/// The bytes an expression of literal units, groups and fixed counts
/// matches, when that is all it is.
fn fixed_text(ast: &Ast) -> Option<Vec<u8>> {
    let mut out = Vec::new();
    spell(ast, &mut out).then_some(out)
}

fn spell(ast: &Ast, out: &mut Vec<u8>) -> bool {
    match ast {
        Ast::Empty => true,
        Ast::Unit(Unit::Char(c)) => {
            out.extend_from_slice(c.encode_utf8(&mut [0; 4]).as_bytes());
            true
        }
        Ast::Unit(Unit::Byte(b)) => {
            out.push(*b);
            true
        }
        Ast::Group(_, inner) => spell(inner, out),
        Ast::Concat(items) => items.iter().all(|item| spell(item, out)),
        Ast::Repeat(inner, min, Some(max)) if min == max => {
            let mut once = Vec::new();
            if !spell(inner, &mut once) {
                return false;
            }
            let count = usize::try_from(*min).unwrap_or(usize::MAX);
            if once.len().saturating_mul(count) + out.len() > FIXED_LIMIT {
                return false;
            }
            for _ in 0..count {
                out.extend_from_slice(&once);
            }
            true
        }
        _ => false,
    }
}

/// What every match of an expression consumes: `literal` when the text is
/// fixed, the literal text it always starts and ends with, and `needles`,
/// one of which it always contains (none known when empty).
#[derive(Clone, Debug, PartialEq, Eq)]
struct Required {
    literal: Option<Vec<u8>>,
    prefix: Vec<u8>,
    suffix: Vec<u8>,
    needles: Vec<Vec<u8>>,
}

/// The most needles an alternation keeps before it knows none.
const NEEDLE_LIMIT: usize = 64;

fn strength(needles: &[Vec<u8>]) -> usize {
    needles.iter().map(Vec::len).min().unwrap_or(0)
}

impl Required {
    fn unknown() -> Required {
        Required {
            literal: None,
            prefix: Vec::new(),
            suffix: Vec::new(),
            needles: Vec::new(),
        }
    }

    fn literal(text: Vec<u8>) -> Required {
        let needles = if text.is_empty() {
            Vec::new()
        } else {
            vec![text.clone()]
        };
        Required {
            prefix: text.clone(),
            suffix: text.clone(),
            literal: Some(text),
            needles,
        }
    }

    /// `self` then `next`: the literal text across where they meet is a
    /// needle as well as either side's.
    fn then(self, next: Required) -> Required {
        if let (Some(left), Some(right)) = (&self.literal, &next.literal) {
            return Required::literal([left.as_slice(), right.as_slice()].concat());
        }
        let joined = [self.suffix.as_slice(), next.prefix.as_slice()].concat();
        let mut needles = self.needles;
        if strength(&next.needles) > strength(&needles) {
            needles = next.needles;
        }
        if !joined.is_empty() && joined.len() > strength(&needles) {
            needles = vec![joined];
        }
        let prefix = match &self.literal {
            Some(left) => [left.as_slice(), next.prefix.as_slice()].concat(),
            None => self.prefix,
        };
        let suffix = match &next.literal {
            Some(right) => [self.suffix.as_slice(), right.as_slice()].concat(),
            None => next.suffix,
        };
        Required {
            literal: None,
            prefix,
            suffix,
            needles,
        }
    }

    fn or(self, other: Required) -> Required {
        if self.literal.is_some() && self.literal == other.literal {
            return self;
        }
        if self.needles.is_empty() || other.needles.is_empty() {
            return Required::unknown();
        }
        let mut needles = self.needles;
        for needle in other.needles {
            if !needles.contains(&needle) {
                needles.push(needle);
            }
        }
        if needles.len() > NEEDLE_LIMIT {
            return Required::unknown();
        }
        Required {
            needles,
            ..Required::unknown()
        }
    }
}

fn required(ast: &Ast, fold: bool) -> Required {
    match ast {
        Ast::Empty | Ast::Look(_) => Required::literal(Vec::new()),
        Ast::Unit(unit) => match unit.ascii() {
            Some(b) => Required::literal(vec![if fold { b.to_ascii_lowercase() } else { b }]),
            None => Required::unknown(),
        },
        Ast::Any | Ast::Set(_) | Ast::Backref(_) => Required::unknown(),
        Ast::Group(_, inner) => required(inner, fold),
        Ast::Repeat(inner, min, max) => {
            if *min == 1 && *max == Some(1) {
                required(inner, fold)
            } else if *min >= 1 {
                let inner = required(inner, fold);
                Required {
                    literal: None,
                    prefix: inner.prefix,
                    suffix: inner.suffix,
                    needles: inner.needles,
                }
            } else {
                Required::unknown()
            }
        }
        Ast::Concat(items) => items
            .iter()
            .map(|item| required(item, fold))
            .reduce(Required::then)
            .unwrap_or_else(|| Required::literal(Vec::new())),
        Ast::Alternate(items) => items
            .iter()
            .map(|item| required(item, fold))
            .reduce(Required::or)
            .unwrap_or_else(Required::unknown),
    }
}

/// Whether every unit of the expression is printable ASCII, the only text
/// a mount's search is asked for.
fn printable(ast: &Ast) -> bool {
    !ast.any_unit(&|unit| !unit.ascii().is_some_and(|b| (b' '..=b'~').contains(&b)))
}

/// The bytes the forward automaton takes a first step on, after the
/// subject's start, a newline, a word byte or another byte: every one
/// when there is no automaton or it gives up.
fn first_bytes(automata: &mut Option<Automata>) -> [bool; 256] {
    let mut set = [true; 256];
    let Some((dfa, cache)) = automata.as_mut().and_then(Automata::longest) else {
        return set;
    };
    for byte in 0..=u8::MAX {
        set[usize::from(byte)] = [&b""[..], b"\n", b"a", b" "].iter().any(|before| {
            let hay = [before, &[byte][..]].concat();
            let input = Input::new(&hay)
                .span(before.len()..hay.len())
                .anchored(Anchored::Yes);
            let start = dfa.start_state_forward(cache, &input).ok();
            let next = start.and_then(|state| dfa.next_state(cache, state, byte).ok());
            next.is_none_or(|state| !state.is_dead())
        });
    }
    set
}

/// Printable ASCII texts one of which every line any of `asts` matches
/// holds, lowercase under `fold`; None when no such set is known, or when
/// a pattern spells any other unit. Under a UTF-8 locale's case folding a
/// non-ASCII letter matches `k` (the Kelvin sign) or `s` (`ſ`), so a
/// needle holding `i`, `k` or `s` gives none.
pub(crate) fn needles(asts: &[&Ast], fold: bool, utf8: bool) -> Option<Vec<Vec<u8>>> {
    if !asts.iter().all(|ast| printable(ast)) {
        return None;
    }
    let found = asts
        .iter()
        .map(|ast| required(ast, fold))
        .reduce(Required::or)?
        .needles;
    if found.is_empty() {
        return None;
    }
    if fold
        && utf8
        && found
            .iter()
            .any(|needle| needle.iter().any(|b| matches!(b, b'i' | b'k' | b's')))
    {
        return None;
    }
    Some(found)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::utils::dice::Dice;
    use crate::utils::regex::{splits_char, unbounded};

    fn compile(pattern: &str, extended: bool, flags: &str) -> Posix {
        let options = Options {
            extended,
            dialect: Dialect::Sed,
            ignore_case: flags.contains('i'),
            utf8: flags.contains('u'),
            multiline: flags.contains('m'),
            word: flags.contains('w'),
        };
        Posix::compile(pattern.as_bytes(), &options).expect("compiles")
    }

    fn search(regex: &mut Posix, hay: &[u8], at: usize) -> Option<Spans> {
        unbounded(|budget| regex.search(hay, at, budget))
    }

    fn test(regex: &mut Posix, hay: &[u8]) -> bool {
        unbounded(|budget| regex.test(hay, budget))
    }

    fn all(regex: &mut Posix, hay: &[u8]) -> Vec<Spans> {
        let mut walk = Walk::default();
        std::iter::from_fn(|| unbounded(|budget| regex.next(hay, &mut walk, budget))).collect()
    }

    fn contains(regex: &mut Posix, hay: &[u8]) -> usize {
        unbounded(|budget| regex.contains(hay, &mut Tally::default(), budget))
    }

    /// The match and its groups as text, `-` for a group with no part.
    fn groups(pattern: &str, subject: &str) -> Vec<String> {
        let mut regex = compile(pattern, true, "");
        let spans = search(&mut regex, subject.as_bytes(), 0).expect("matches");
        spans
            .iter()
            .map(|span| span.map_or("-".to_owned(), |(a, b)| subject[a..b].to_owned()))
            .collect()
    }

    // The fast searches find what the backtracker finds from every start
    // and walk the same global matches at every budget, so an anchor or a
    // word edge holds only where the text before a start allows it. A test
    // asks only whether `find` would find something, so it answers the
    // same, a literal's overlapping starts and a match that could be empty
    // included. A fixed text longer than a call's steps spends a step for
    // each byte it reads, even where it matches at once, and one about as
    // long as a call's steps still moves on by about a call's steps.
    #[test]
    fn fast_searches_resume_at_every_state_and_preserve_leftmost_longest() {
        let patterns = [
            "a",
            "abab",
            "aab",
            "ba",
            "a+",
            "a.*z|b",
            "b|a.*z",
            "a*",
            "^a|b$",
            "^a*b|b",
            "(ab|a)*",
            "[ab]+",
            "a?b*",
            "[[:alpha:]]*",
            "\\bb",
            "\\Bb",
            "[ab]",
            "a{2,3}",
            "[^a]+",
            "b{0,2}",
            ".",
            ".+",
            "a{2,}",
            "[ab]{2}",
            "(a)+",
            "A+",
        ];
        for (flags, pattern) in ["", "i", "m", "u"]
            .into_iter()
            .flat_map(|flags| patterns.map(|pattern| (flags, pattern)))
        {
            for size in 0..=5 {
                for bits in 0..3usize.pow(size) {
                    let mut bits = bits;
                    let subject: Vec<u8> = (0..size)
                        .map(|_| {
                            let byte = b"ab\n"[bits % 3];
                            bits /= 3;
                            byte
                        })
                        .collect();
                    let mut reference = compile(pattern, true, flags);
                    reference.automata = None;
                    reference.literal = None;
                    reference.run = None;
                    let expected: Vec<_> = (0..=subject.len())
                        .map(|from| unbounded(|work| reference.find(&subject, from, work)))
                        .collect();
                    let walk = all(&mut reference, &subject);
                    for quantum in [1, 7] {
                        let mut regex = compile(pattern, true, flags);
                        for (from, expected) in expected.iter().enumerate() {
                            let found = loop {
                                let mut work = quantum;
                                match regex.find(&subject, from, &mut work) {
                                    Step::Paused => assert_eq!(work, 0),
                                    Step::Done(found) => break found,
                                }
                            };
                            assert_eq!(
                                found, *expected,
                                "{pattern:?} {flags:?} over {subject:?} from {from}, budget {quantum}"
                            );
                        }
                        let mut walked = Vec::new();
                        let mut state = Walk::default();
                        loop {
                            let mut work = quantum;
                            match regex.next(&subject, &mut state, &mut work) {
                                Step::Paused => assert_eq!(work, 0),
                                Step::Done(Some(found)) => walked.push(found),
                                Step::Done(None) => break,
                            }
                        }
                        assert_eq!(
                            walked, walk,
                            "walk {pattern:?} {flags:?} over {subject:?}, budget {quantum}"
                        );
                        let tested = loop {
                            let mut work = quantum;
                            match regex.test(&subject, &mut work) {
                                Step::Paused => assert_eq!(work, 0),
                                Step::Done(found) => break found,
                            }
                        };
                        assert_eq!(
                            tested,
                            expected[0].is_some(),
                            "test {pattern:?} {flags:?} over {subject:?}, budget {quantum}"
                        );
                    }
                }
            }
        }
        let long = format!("{}b{}z", "a".repeat(131073), "a".repeat(131073));
        let prefix = &long[..50_000];
        for pattern in ["ab", "a.*z|b", "b|a.*z", "z+", "no-match", prefix] {
            let mut regex = compile(pattern, true, "");
            let mut turns = 0;
            let found = loop {
                let mut work = 4096;
                turns += 1;
                match regex.find(long.as_bytes(), 0, &mut work) {
                    Step::Paused => assert_eq!(work, 0),
                    Step::Done(found) => break found,
                }
            };
            assert!(turns > 10, "{pattern}");
            let mut turns = 0;
            let tested = loop {
                let mut work = 4096;
                turns += 1;
                match regex.test(long.as_bytes(), &mut work) {
                    Step::Paused => assert_eq!(work, 0),
                    Step::Done(found) => break found,
                }
            };
            assert_eq!(tested, pattern != "no-match", "test {pattern}");
            if matches!(pattern, "z+" | "no-match") || pattern == prefix {
                assert!(turns > 10, "test {pattern}");
            }
            let expected = match pattern {
                "ab" => Some((131072, 131074)),
                "a.*z|b" | "b|a.*z" => Some((0, long.len())),
                "z+" => Some((long.len() - 1, long.len())),
                _ if pattern == prefix => Some((0, prefix.len())),
                _ => None,
            };
            assert_eq!(found, expected);
        }
        let near = format!("{}b", "a".repeat(1023));
        let mut regex = compile(&near, true, "");
        let subject = "a".repeat(1 << 18);
        let mut turns = 0;
        let found = loop {
            let mut work = 1024;
            turns += 1;
            match regex.find(subject.as_bytes(), 0, &mut work) {
                Step::Paused => assert_eq!(work, 0),
                Step::Done(found) => break found,
            }
        };
        assert_eq!(found, None);
        assert!(turns < 2000, "{turns} turns");
    }

    /// Whatever a pattern is made of, a search answers as the backtracker
    /// does alone, with one step at a time as with all at once.
    #[test]
    fn any_pattern_answers_as_the_backtracker_does() {
        let mut dice = Dice(2895);
        let (mut automata, mut found) = (0, 0);
        for _ in 0..200 {
            let pattern = dice.extended(2);
            let flags = dice.pick(&["", "u", "u", "ui", "i", "w", "uw", "m", "um"]);
            let options = Options {
                extended: true,
                dialect: dice.pick(&[Dialect::Sed, Dialect::Posix, Dialect::Awk]),
                ignore_case: flags.contains('i'),
                utf8: flags.contains('u'),
                multiline: flags.contains('m'),
                word: flags.contains('w'),
            };
            let mut regex = Posix::compile(pattern.as_bytes(), &options).unwrap();
            automata += usize::from(regex.automata.is_some());
            let mut alone = Posix::compile(pattern.as_bytes(), &options).unwrap();
            alone.automata = None;
            alone.literal = None;
            alone.run = None;
            let units: &[&[u8]] = &[
                b"a",
                b"b",
                "é".as_bytes(),
                b" ",
                b"a",
                "É".as_bytes(),
                b"\n",
                b"-",
                b"\xff",
            ];
            for _ in 0..3 {
                let hay = dice.text(units, 9);
                let told = format!("{pattern} -{flags} over {}", hay.escape_ascii());
                for at in 0..=hay.len() {
                    if options.utf8 && splits_char(&hay, at) {
                        continue;
                    }
                    let want = search(&mut alone, &hay, at);
                    found += usize::from(want.is_some());
                    let (got, _) = stepped(|budget| regex.search(&hay, at, budget));
                    assert_eq!(got, want, "{told} from {at}");
                    assert_eq!(search(&mut regex, &hay, at), want, "{told} from {at}");
                }
                let want = test(&mut alone, &hay);
                let (got, _) = stepped(|budget| regex.test(&hay, budget));
                assert_eq!(got, want, "test {told}");
                let mut walk = Walk::default();
                let mut got = Vec::new();
                while let (Some(spans), _) = stepped(|budget| regex.next(&hay, &mut walk, budget)) {
                    got.push(spans);
                }
                assert_eq!(got, all(&mut alone, &hay), "every match, {told}");
            }
        }
        assert!(automata > 150 && found > 1000, "{automata} {found}");
    }

    #[test]
    fn a_search_without_automata_takes_time_in_proportion_to_the_text() {
        // A byte that is no character's turns the automata off under UTF-8;
        // every split of the `a`s into `a` and `aa` reaches the same states.
        let options = Options {
            extended: true,
            dialect: Dialect::Sed,
            ignore_case: false,
            utf8: true,
            multiline: false,
            word: false,
        };
        let mut regex = Posix::compile(b"(a|aa)*\xff?", &options).unwrap();
        assert!(regex.automata.is_none());
        let subject = format!("{}!", "a".repeat(5000));
        let spans = search(&mut regex, subject.as_bytes(), 0).expect("matches");
        assert_eq!(spans[0], Some((0, 5000)));
    }

    #[test]
    fn contains_counts_as_git_pickaxe_does() {
        let count =
            |pattern: &str, text: &str| contains(&mut compile(pattern, true, "m"), text.as_bytes());
        assert_eq!(count("^$", "a\n\nb\n"), 2);
        assert_eq!(count("^$", "a\n\n\n\nc\n"), 3);
        assert_eq!(count("b*", "a\n\n\nc\n"), 6);
        assert_eq!(count("^", "ab\nab\nab"), 3);
        assert_eq!(count("a", &"a".repeat(1 << 16)), 1 << 16);
        let mut regex = compile("x*", true, "um");
        assert_eq!(contains(&mut regex, "😀😀".as_bytes()), 2);
    }

    #[test]
    fn groups_take_the_first_way_to_the_longest_match() {
        assert_eq!(groups("(a|ab)(bc|c)", "abc"), ["abc", "a", "bc"]);
        assert_eq!(groups("(ab|a)(bc|c)", "abc"), ["abc", "ab", "c"]);
        assert_eq!(groups("(a?)((ab)?)", "ab"), ["ab", "", "ab", "ab"]);
        assert_eq!(groups("(a|ab)*", "abab"), ["abab", "ab"]);
        assert_eq!(groups("(a*)(ab)*(b*)", "aabab"), ["aabab", "a", "ab", ""]);
        assert_eq!(groups("x*(a|xa)*", "xaxa"), ["xaxa", "xa"]);
    }

    #[test]
    fn an_iteration_that_consumes_nothing_is_never_taken() {
        assert_eq!(groups("(a*)+", "aa"), ["aa", "aa"]);
        assert_eq!(groups("(a?)*", "aa"), ["aa", "a"]);
        assert_eq!(groups("(|a)+", "aa"), ["aa", "a"]);
        assert_eq!(groups("(a*)+", "b"), ["", ""]);
        assert_eq!(groups("((a)|b)*", "ab"), ["ab", "b", "a"]);
    }

    #[test]
    fn a_global_walk_passes_over_an_empty_match_where_one_ended() {
        let mut regex = compile("a*", true, "");
        let starts: Vec<_> = all(&mut regex, b"baaac")
            .iter()
            .map(|spans| spans[0].unwrap())
            .collect();
        assert_eq!(starts, [(0, 0), (1, 4), (5, 5)]);
        let mut regex = compile("b*", true, "");
        assert_eq!(all(&mut regex, b"abc").len(), 3);
    }

    #[test]
    fn a_dollar_reads_a_newline_unless_groups_are_placed() {
        let found = |pattern: &str| search(&mut compile(pattern, true, ""), b"b\na", 0);
        assert_eq!(found("b$.").unwrap()[0], Some((0, 2)));
        for pattern in ["(b$.)", "b$.(a)", "(b)$.", "(b$|x)."] {
            assert_eq!(found(pattern), None, "{pattern}");
            assert!(test(&mut compile(pattern, true, ""), b"b\na"), "{pattern}");
        }
        assert!(!test(&mut compile("(b$)a", true, ""), b"b\na"));
        assert!(!test(&mut compile("(b)$.\\1", true, ""), b"b\nb"));
        assert!(!test(&mut compile("(a|b)$.\\1", true, ""), b"b\nb"));
    }

    #[test]
    fn a_class_that_takes_a_newline_finds_no_match_that_is_not_there() {
        let mut regex = compile("\\w[^x]*[ab][a-]", true, "");
        assert_eq!(search(&mut regex, b"aaxcx", 0), None);
        assert_eq!(groups("\\w[^x]*[ab][a-]", "xaab-"), ["xaab-"]);
    }

    #[test]
    fn multiline_anchors_and_newlines() {
        let mut regex = compile("^b", false, "");
        assert!(search(&mut regex, b"a\nb", 0).is_none());
        let mut regex = compile("^b", false, "m");
        assert_eq!(search(&mut regex, b"a\nb", 0).unwrap()[0], Some((2, 3)));
        let mut regex = compile("a.b", false, "");
        assert!(search(&mut regex, b"a\nb", 0).is_some());
        let mut regex = compile("a.b", false, "m");
        assert!(search(&mut regex, b"a\nb", 0).is_none());
        let mut regex = compile("\\`b", false, "m");
        assert!(search(&mut regex, b"a\nb", 0).is_none());
    }

    #[test]
    fn words_need_no_word_character_beside_the_match() {
        let mut regex = compile("ab|abc", true, "w");
        assert_eq!(search(&mut regex, b"abcd abc", 0).unwrap()[0], Some((5, 8)));
        let mut regex = compile("é", false, "uw");
        assert_eq!(
            search(&mut regex, "aé é".as_bytes(), 0).unwrap()[0],
            Some((4, 6))
        );
    }

    #[test]
    fn back_references_and_case() {
        let mut regex = compile("\\(a*\\)b\\1", false, "");
        assert_eq!(search(&mut regex, b"xaabaa", 0).unwrap()[0], Some((1, 6)));
        let mut regex = compile("é", false, "ui");
        assert!(search(&mut regex, "É".as_bytes(), 0).is_some());
        let mut regex = compile("\\(é\\)\\1", false, "ui");
        assert!(search(&mut regex, "éÉ".as_bytes(), 0).is_some());
        let mut regex = compile("\\bé", false, "u");
        assert!(search(&mut regex, "aé é".as_bytes(), 0).unwrap()[0] == Some((4, 6)));
    }

    #[test]
    fn a_fixed_text_is_found_by_its_bytes() {
        let mut regex = compile("a\\{3\\}\\(b\\)", false, "");
        assert_eq!(
            search(&mut regex, b"xaaab", 0),
            Some(vec![Some((1, 5)), Some((4, 5))])
        );
        let long = "a".repeat(32767);
        let mut regex = compile("a\\{32767\\}", false, "");
        assert_eq!(
            search(&mut regex, long.as_bytes(), 0),
            Some(vec![Some((0, 32767))])
        );
    }

    #[test]
    fn needles_every_match_holds() {
        let needles_of = |pattern: &str, fold: bool| {
            let parsed = parse::parse(pattern.as_bytes(), true, false, Dialect::Grep).unwrap();
            needles(&[&parsed.ast], fold, false)
        };
        assert_eq!(needles_of("foo.*bar", false), Some(vec![b"foo".to_vec()]));
        assert_eq!(
            needles_of("(abc|xyz)1", false),
            Some(vec![b"abc".to_vec(), b"xyz".to_vec()])
        );
        assert_eq!(needles_of("a*", false), None);
        assert_eq!(needles_of("ABC", true), Some(vec![b"abc".to_vec()]));
        assert_eq!(
            needles_of("conn.*refused", false),
            Some(vec![b"refused".to_vec()])
        );
        assert_eq!(needles_of("ab+cd", false), Some(vec![b"bcd".to_vec()]));
        assert_eq!(needles_of("café", false), None);
    }

    /// What `call` answers given one step at a time, and how often it
    /// paused on the way.
    fn stepped<T>(mut call: impl FnMut(&mut u64) -> Step<T>) -> (T, usize) {
        let mut pauses = 0;
        loop {
            match call(&mut 1) {
                Step::Done(value) => return (value, pauses),
                Step::Paused => pauses += 1,
            }
        }
    }

    #[test]
    fn a_reverse_scan_can_pause_inside_a_skip_and_an_anchored_attempt() {
        let hay = b"zzzaaabxxxxxxxx";
        for (pattern, expected) in [
            ("aaab", Some((3, 7))),
            ("a+b", Some((5, 7))),
            ("a.*c", None),
            ("ab|abxx", Some((5, 9))),
        ] {
            let mut regex = compile(pattern, true, "");
            let mut to = hay.len();
            let mut pauses = 0;
            loop {
                match regex.latest(hay, 1, to, &mut 1) {
                    Ok(found) => {
                        assert_eq!(found, expected, "{pattern}");
                        assert!(pauses > 0);
                        break;
                    }
                    Err(below) => {
                        pauses += 1;
                        assert!(pauses < 128);
                        to = below;
                    }
                }
            }
        }
    }

    #[test]
    fn a_search_out_of_steps_goes_on_where_it_stopped() {
        let subject = b"xaabaab aaabaaa";
        let mut whole = compile("(a*)b\\1", true, "");
        let mut regex = compile("(a*)b\\1", true, "");
        let (found, pauses) = stepped(|budget| regex.search(subject, 0, budget));
        assert!(pauses > 0);
        assert_eq!(found, search(&mut whole, subject, 0));
        assert!(stepped(|budget| regex.test(subject, budget)).0);
        let mut walk = Walk::default();
        let mut walked = Vec::new();
        while let (Some(found), _) = stepped(|budget| regex.next(subject, &mut walk, budget)) {
            walked.push(found);
        }
        assert_eq!(walked, all(&mut whole, subject));
        let mut tally = Tally::default();
        let (count, _) = stepped(|budget| regex.contains(subject, &mut tally, budget));
        assert_eq!(count, contains(&mut whole, subject));
    }

    #[test]
    fn another_call_after_a_pause_starts_over() {
        let mut regex = compile("(a|aa)+\\1c", true, "");
        let long = format!("{}b", "a".repeat(30));
        assert_eq!(regex.search(long.as_bytes(), 0, &mut 1000), Step::Paused);
        let found = search(&mut regex, b"aac", 0).map(|spans| spans[0]);
        assert_eq!(found, Some(Some((0, 3))));
    }
}
