use regex_automata::hybrid::{LazyStateID, dfa};
use regex_automata::nfa::thompson::{self, WhichCaptures};
use regex_automata::util::look::LookMatcher;
use regex_automata::util::prefilter::Prefilter;
use regex_automata::{Anchored, Input, MatchKind, Span};
use regex_syntax::hir::{Class, Hir, HirKind, literal};

use regex_automata::hybrid;

use super::counted::{self, Counted, End, Reading};
use super::literal::{Cursor, Literal};
use super::step::{STEPS, Step};
use super::{parse::TOO_BIG, splits_char};

/// The states past which a pattern is searched by counting first: automata
/// take longer to build than most texts take to search.
const WIDE: usize = 512;

/// The states past which automata are never built.
const WIDEST: usize = 1 << 14;

/// The steps of a counted search that cost what a state of the automata
/// takes to build.
const STEPS_PER_STATE: u64 = 256;

/// The bytes an automaton must read for each state it makes, once its cache
/// has filled up, for making them to be worth it.
const BYTES_PER_STATE: usize = 64;

/// The most bytes the states a pattern compiles to may take, far past what
/// the cache of an automaton that runs them has room for.
const NFA_BYTES: usize = 10 << 20;

/// About how many states an automaton over bytes takes for `hir`, which it
/// holds a copy of for each count.
pub(super) fn weight(hir: &Hir) -> usize {
    let sum = |parts: &[Hir]| {
        parts
            .iter()
            .fold(0usize, |sum, part| sum.saturating_add(weight(part)))
    };
    match hir.kind() {
        HirKind::Empty | HirKind::Look(_) | HirKind::Class(Class::Bytes(_)) => 1,
        HirKind::Literal(literal) => literal.0.len(),
        HirKind::Class(Class::Unicode(class)) if class.is_ascii() => 1,
        HirKind::Class(Class::Unicode(class)) => 8 + class.ranges().len() / 2,
        HirKind::Capture(capture) => weight(&capture.sub),
        HirKind::Concat(parts) | HirKind::Alternation(parts) => sum(parts),
        HirKind::Repetition(repetition) => {
            let count = repetition.max.unwrap_or(repetition.min).max(1);
            weight(&repetition.sub).saturating_mul(count as usize)
        }
    }
}

/// Whether a pattern's counts make automata cost more than they save on
/// most texts.
pub(super) fn wide(hirs: &[Hir]) -> bool {
    hirs.iter()
        .fold(0usize, |sum, hir| sum.saturating_add(weight(hir)))
        > WIDE
}

/// What lets a forward walk skip to where a match could start: the
/// literals every match begins with, and whether the start state holds
/// wherever the walk skips to, since no look-behind begins the pattern.
/// It is kept only for up to three single bytes, which memchr finds, or
/// for literals of more than one byte: a class of many single bytes, such
/// as the digits, is common enough in text that stopping to skip at each
/// gap costs more than the automaton spends walking it.
struct Skip {
    prefilter: Prefilter,
    universal: bool,
}

/// Whether `hir` asks where a word's edge is and a word is the locale's:
/// automata do not read that, and a search by counting does.
pub(super) fn reads_words(hir: &Hir, reading: Reading) -> bool {
    reading.word.is_some() && hir.properties().look_set().contains_word_unicode()
}

/// Whether automata over bytes are worth building for `hir`.
pub(crate) fn suits_automata(hir: &Hir) -> bool {
    weight(hir) <= WIDEST
}

/// The start state of a forward walk that skipped to `at`.
fn restart(
    dfa: &dfa::DFA,
    cache: &mut dfa::Cache,
    input: &Input<'_>,
    at: usize,
) -> Result<LazyStateID, ()> {
    let mut input = input.clone();
    input.set_start(at);
    dfa.start_state_forward(cache, &input).map_err(|_| ())
}

/// Automata over bytes that make their states as a search reaches them. An
/// error means that they make states faster than they read, or meet a byte
/// they do not read.
pub(super) struct Lazy {
    first: (dfa::DFA, dfa::Cache),
    skip: Option<Skip>,
    reverse: (dfa::DFA, dfa::Cache),
    pub(super) longest: (dfa::DFA, dfa::Cache),
    text: bool,
    cursor: Option<Search>,
}

enum Engine {
    Lazy(Box<Lazy>),
    Counted(Box<(Counted, counted::Search)>),
}

/// The search for a pattern without back-references, which can stop at any
/// byte and go on later: by automata, which read a byte fastest, or by
/// counting, which a wide count costs nothing.
pub(super) struct Automata {
    fixed: Option<Box<(Literal, Option<Cursor>)>>,
    /// None until a fixed pattern first needs it.
    engine: Option<Engine>,
    hir: Hir,
    reading: Reading,
    /// The steps the counted search may still take before the automata are
    /// built; None once it is there to stay.
    patience: Option<u64>,
    nonempty: bool,
}

#[derive(Clone, Copy)]
enum Phase {
    First,
    Reverse { end: usize },
    Longest { start: usize, end: usize },
}

struct Search {
    phase: Phase,
    scan: Scan,
    from: usize,
}

struct Scan {
    state: Option<LazyStateID>,
    at: usize,
    found: Option<usize>,
}

impl Scan {
    fn new(at: usize) -> Scan {
        Scan {
            state: None,
            at,
            found: None,
        }
    }

    /// Charge new lazy states as well as input bytes. A transition in a
    /// large counted expression can visit thousands of NFA states. Check
    /// the cache in short stretches so that work also yields to the host.
    fn run(
        &mut self,
        automaton: &mut (dfa::DFA, dfa::Cache),
        input: &Input<'_>,
        reverse: bool,
        earliest: bool,
        prefilter: Option<&Skip>,
        budget: &mut u64,
    ) -> Result<Step<Option<usize>>, ()> {
        const STRETCH: u64 = 256;
        if automaton.0.get_nfa().states().len() <= STRETCH as usize {
            automaton.1.search_start(self.at);
            let result = self.advance(automaton, input, reverse, earliest, prefilter, budget);
            automaton.1.search_finish(self.at);
            return result;
        }
        loop {
            let held = automaton.1.memory_usage();
            let clears = automaton.1.clear_count();
            let room = (*budget).min(STRETCH);
            let mut left = room;
            automaton.1.search_start(self.at);
            let result = self.advance(automaton, input, reverse, earliest, prefilter, &mut left);
            automaton.1.search_finish(self.at);
            let built = if automaton.1.clear_count() == clears {
                automaton.1.memory_usage().saturating_sub(held) as u64
            } else {
                STEPS
            };
            *budget = (*budget - (room - left)).saturating_sub(built);
            if *budget == 0 || !matches!(result, Ok(Step::Paused)) {
                return result;
            }
        }
    }

    /// Walk the automaton from where the scan stands to the edge of
    /// `input` or a dead state, a step for each byte and one for the edge,
    /// keeping where the last match ended; `earliest` stops at the first.
    /// At the edge it reads the byte beyond, which the look-arounds see,
    /// and the end of the text only where the text ends.
    /// Bytes go through a tight loop that notes where each match ends, and
    /// only a dead, quit or start state, the first match when `earliest`,
    /// or the edge leave it.
    ///
    /// A forward walk with a `prefilter` skips, while it is in a start
    /// state and has no match pending, to the next place a match could
    /// start, a step for each place passed over, reading no further than
    /// its steps reach.
    fn advance(
        &mut self,
        automaton: &mut (dfa::DFA, dfa::Cache),
        input: &Input<'_>,
        reverse: bool,
        earliest: bool,
        prefilter: Option<&Skip>,
        budget: &mut u64,
    ) -> Result<Step<Option<usize>>, ()> {
        let (dfa, cache) = automaton;
        let hay = input.haystack();
        let mut state = match self.state {
            Some(state) => state,
            None => if reverse {
                dfa.start_state_reverse(cache, input)
            } else {
                dfa.start_state_forward(cache, input)
            }
            .map_err(|_| ())?,
        };
        loop {
            let room = usize::try_from(*budget).unwrap_or(usize::MAX);
            if let Some(skip) = prefilter
                && !reverse
                && self.found.is_none()
                && state.is_start()
                && room > skip.prefilter.max_needle_len()
            {
                let longest = skip.prefilter.max_needle_len();
                let limit = input.end().min(self.at.saturating_add(room - longest));
                let reach = input.end().min(limit.saturating_add(longest));
                let candidate = skip
                    .prefilter
                    .find(hay, Span::from(self.at..reach))
                    .map(|span| span.start);
                match candidate {
                    Some(start) if start == self.at => {}
                    Some(start) if start <= limit => {
                        *budget -= (start - self.at) as u64;
                        self.at = start;
                        if !skip.universal {
                            state = restart(dfa, cache, input, self.at)?;
                        }
                        continue;
                    }
                    None if reach == input.end() => {
                        *budget -= (reach - self.at).min(room) as u64;
                        return Ok(Step::Done(None));
                    }
                    _ => {
                        *budget -= (limit - self.at) as u64;
                        self.at = limit;
                        if !skip.universal {
                            state = restart(dfa, cache, input, self.at)?;
                        }
                        if *budget == 0 {
                            self.state = Some(state);
                            return Ok(Step::Paused);
                        }
                        continue;
                    }
                }
            }
            let from = self.at;
            let mut tagged = None;
            let mut failed = false;
            if reverse {
                let floor = input.start().max(self.at.saturating_sub(room));
                while self.at > floor {
                    let Ok(next) = dfa.next_state(cache, state, hay[self.at - 1]) else {
                        failed = true;
                        break;
                    };
                    if next.is_tagged() {
                        if earliest || !next.is_match() || next.is_start() {
                            tagged = Some(next);
                            break;
                        }
                        self.found = Some(self.at);
                    }
                    state = next;
                    self.at -= 1;
                }
            } else {
                let ceiling = input.end().min(self.at.saturating_add(room));
                while self.at < ceiling {
                    let Ok(next) = dfa.next_state(cache, state, hay[self.at]) else {
                        failed = true;
                        break;
                    };
                    if next.is_tagged() {
                        if earliest || !next.is_match() || next.is_start() {
                            tagged = Some(next);
                            break;
                        }
                        self.found = Some(self.at);
                    }
                    state = next;
                    self.at += 1;
                }
            }
            *budget -= from.abs_diff(self.at) as u64 + u64::from(failed);
            if failed {
                return Err(());
            }
            if *budget == 0 {
                self.state = Some(state);
                return Ok(Step::Paused);
            }
            *budget -= 1;
            let edge = tagged.is_none();
            let beyond = if reverse {
                self.at.checked_sub(1).map(|at| hay[at])
            } else {
                hay.get(self.at).copied()
            };
            state = match (tagged, beyond) {
                (Some(next), _) => next,
                (None, Some(byte)) => dfa.next_state(cache, state, byte).map_err(|_| ())?,
                (None, None) => dfa.next_eoi_state(cache, state).map_err(|_| ())?,
            };
            if state.is_quit() {
                return Err(());
            }
            if state.is_match() {
                self.found = Some(self.at);
                if earliest {
                    return Ok(Step::Done(self.found));
                }
            }
            if edge || state.is_dead() {
                return Ok(Step::Done(self.found));
            }
            if reverse {
                self.at -= 1;
            } else {
                self.at += 1;
            }
        }
    }
}

impl Lazy {
    /// The automata for `hir`. They `yield_early` where a counted search can
    /// take over: once their states fill the cache and are read too little.
    fn new(hir: &Hir, reading: Reading, yield_early: bool) -> Result<Lazy, &'static str> {
        let mut looks = LookMatcher::new();
        looks.set_line_terminator(reading.terminator);
        let config = thompson::Config::new()
            .utf8(false)
            .nfa_size_limit(Some(NFA_BYTES))
            .which_captures(WhichCaptures::None)
            .look_matcher(looks);
        let nfa = thompson::Compiler::new()
            .configure(config.clone())
            .build_from_hir(hir)
            .map_err(|_| TOO_BIG)?;
        let mut prefixes = literal::Extractor::new()
            .kind(literal::ExtractKind::Prefix)
            .extract(hir);
        prefixes.optimize_for_prefix_by_preference();
        let prefilter = prefixes
            .literals()
            .filter(|literals| {
                literals.len() <= 3 || literals.iter().any(|literal| literal.len() > 1)
            })
            .and_then(|literals| Prefilter::new(MatchKind::LeftmostFirst, literals))
            .filter(Prefilter::is_fast);
        let automaton = |nfa: thompson::NFA, kind, prefilter: Option<Prefilter>| {
            let mut config = dfa::Config::new().match_kind(kind).prefilter(prefilter);
            if yield_early {
                config = config
                    .minimum_cache_clear_count(Some(0))
                    .minimum_bytes_per_state(Some(BYTES_PER_STATE));
            }
            let dfa = dfa::DFA::builder()
                .configure(config)
                .build_from_nfa(nfa)
                .map_err(|_| TOO_BIG)?;
            let cache = dfa.create_cache();
            Ok::<_, &'static str>((dfa, cache))
        };
        let skip = prefilter.clone().map(|prefilter| Skip {
            prefilter,
            universal: nfa.look_set_prefix_any().is_empty(),
        });
        let backwards = thompson::Compiler::new()
            .configure(config.reverse(true))
            .build_from_hir(hir)
            .map_err(|_| TOO_BIG)?;
        Ok(Lazy {
            first: automaton(nfa.clone(), MatchKind::LeftmostFirst, prefilter)?,
            skip,
            reverse: automaton(backwards, MatchKind::All, None)?,
            longest: automaton(nfa, MatchKind::All, None)?,
            text: reading.text,
            cursor: None,
        })
    }

    /// Whether the pattern matches anywhere in `hay`: one forward walk
    /// that stops where the first match ends, with no search for where
    /// it starts or how far it reaches.
    fn test(&mut self, hay: &[u8], budget: &mut u64) -> Result<Step<bool>, ()> {
        let mut search = self.cursor.take().unwrap_or(Search {
            phase: Phase::First,
            scan: Scan::new(0),
            from: 0,
        });
        match search.scan.run(
            &mut self.first,
            &Input::new(hay),
            false,
            true,
            self.skip.as_ref(),
            budget,
        )? {
            Step::Paused => {
                self.cursor = Some(search);
                Ok(Step::Paused)
            }
            Step::Done(found) => Ok(Step::Done(found.is_some())),
        }
    }

    fn anchored(
        &mut self,
        hay: &[u8],
        at: usize,
        budget: &mut u64,
    ) -> Result<Step<Option<usize>>, ()> {
        let mut scan = self
            .cursor
            .take()
            .map_or_else(|| Scan::new(at), |search| search.scan);
        let input = Input::new(hay).span(at..hay.len()).anchored(Anchored::Yes);
        let answer = scan.run(&mut self.longest, &input, false, false, None, budget)?;
        if answer == Step::Paused {
            self.cursor = Some(Search {
                phase: Phase::Longest { start: at, end: at },
                scan,
                from: at,
            });
        }
        Ok(answer)
    }

    fn find_in(
        &mut self,
        hay: &[u8],
        from: usize,
        to: usize,
        longest: bool,
        budget: &mut u64,
    ) -> Result<Step<Option<(usize, usize)>>, ()> {
        let mut search = self.cursor.take().unwrap_or(Search {
            phase: Phase::First,
            scan: Scan::new(from),
            from,
        });
        loop {
            let (automaton, input, reverse) = match search.phase {
                Phase::First => (
                    &mut self.first,
                    Input::new(hay).span(search.from..to),
                    false,
                ),
                Phase::Reverse { end } => (
                    &mut self.reverse,
                    Input::new(hay)
                        .span(search.from..end)
                        .anchored(Anchored::Yes),
                    true,
                ),
                Phase::Longest { start, .. } => (
                    &mut self.longest,
                    Input::new(hay).span(start..to).anchored(Anchored::Yes),
                    false,
                ),
            };
            let skip = match search.phase {
                Phase::First => self.skip.as_ref(),
                Phase::Reverse { .. } | Phase::Longest { .. } => None,
            };
            let found = match search
                .scan
                .run(automaton, &input, reverse, false, skip, budget)?
            {
                Step::Paused => {
                    self.cursor = Some(search);
                    return Ok(Step::Paused);
                }
                Step::Done(found) => found,
            };
            match search.phase {
                Phase::First => {
                    let Some(end) = found else {
                        return Ok(Step::Done(None));
                    };
                    search.phase = Phase::Reverse { end };
                    search.scan = Scan::new(end);
                }
                Phase::Reverse { end } => {
                    let start = found.ok_or(())?;
                    if self.text && start == end && splits_char(hay, start) {
                        search.from = start + 1;
                        search.phase = Phase::First;
                        search.scan = Scan::new(search.from);
                    } else if !longest {
                        return Ok(Step::Done(Some((start, end))));
                    } else {
                        search.phase = Phase::Longest { start, end };
                        search.scan = Scan::new(start);
                    }
                }
                Phase::Longest { start, end } => {
                    return Ok(Step::Done(Some((start, found.unwrap_or(end).max(end)))));
                }
            }
        }
    }
}

impl Engine {
    /// The engine a search of `hir` begins with: automata from the start for
    /// a pattern that is not wide. Only one too large for either is refused.
    fn new(hir: &Hir, reading: Reading) -> Result<Engine, &'static str> {
        if !wide(std::slice::from_ref(hir)) && !reads_words(hir, reading) {
            return Lazy::new(hir, reading, true).map(|lazy| Engine::Lazy(Box::new(lazy)));
        }
        Engine::counted(hir, reading)
    }

    /// A search by counting, or where the pattern is not one for it, by
    /// automata that never yield.
    fn counted(hir: &Hir, reading: Reading) -> Result<Engine, &'static str> {
        match Counted::new(hir, reading) {
            Some(counted) => Ok(Engine::Counted(Box::new((counted, Default::default())))),
            None => Lazy::new(hir, reading, false).map(|lazy| Engine::Lazy(Box::new(lazy))),
        }
    }
}

impl Automata {
    pub(super) fn new(hir: Hir, reading: Reading) -> Result<Automata, &'static str> {
        let fixed = Literal::new(&hir)
            .filter(|literal| literal.plain().is_none())
            .map(|literal| Box::new((literal, None)));
        let states = weight(&hir);
        Ok(Automata {
            engine: match fixed {
                Some(_) => None,
                None => Some(Engine::new(&hir, reading)?),
            },
            fixed,
            reading,
            patience: (suits_automata(&hir) && !reads_words(&hir, reading))
                .then_some(states as u64 * STEPS_PER_STATE),
            nonempty: hir.properties().minimum_len().is_some_and(|n| n > 0),
            hir,
        })
    }

    pub(super) fn reset(&mut self) {
        match &mut self.engine {
            Some(Engine::Lazy(lazy)) => lazy.cursor = None,
            Some(Engine::Counted(counted)) => counted.1.reset(),
            None => {}
        }
        if let Some(fixed) = &mut self.fixed {
            fixed.1 = None;
        }
    }

    /// Gives back what a search grew past a small reserve.
    pub(super) fn release(&mut self) {
        self.reset();
        if let Some(Engine::Counted(counted)) = &mut self.engine {
            counted.1.release();
        }
    }

    /// Whether every match consumes at least one byte.
    pub(super) fn nonempty(&self) -> bool {
        self.nonempty
    }

    /// The automaton that finds how far a match reaches, where one is built.
    pub(super) fn longest(&mut self) -> Option<&mut (dfa::DFA, dfa::Cache)> {
        match &mut self.engine {
            Some(Engine::Lazy(lazy)) => Some(&mut lazy.longest),
            _ => None,
        }
    }

    /// Go on with the search on the engine at work. Automata that yield
    /// leave it to counting from its start on, for good; a counted search
    /// that has taken long enough leaves the next one to automata.
    fn run<T>(
        &mut self,
        lazy: impl Fn(&mut Lazy, &mut u64) -> Result<Step<T>, ()>,
        counted: impl Fn(&Counted, &mut counted::Search, &mut u64) -> Step<T>,
        budget: &mut u64,
    ) -> Step<T> {
        let built = "a pattern searched before has an engine";
        loop {
            let engine = self
                .engine
                .get_or_insert_with(|| Engine::new(&self.hir, self.reading).expect(built));
            match engine {
                Engine::Lazy(automata) => {
                    if let Ok(step) = lazy(automata, budget) {
                        return step;
                    }
                    self.engine = Some(Engine::counted(&self.hir, self.reading).expect(built));
                    self.patience = None;
                }
                Engine::Counted(engine) => {
                    let (program, search) = engine.as_mut();
                    let step = counted(program, search, budget);
                    let Some(patience) = &mut self.patience else {
                        return step;
                    };
                    *patience = patience.saturating_sub(search.taken());
                    if *patience == 0 && matches!(step, Step::Done(_)) {
                        self.patience = None;
                        if let Ok(lazy) = Lazy::new(&self.hir, self.reading, true) {
                            self.engine = Some(Engine::Lazy(Box::new(lazy)));
                            *budget = 0;
                        }
                    }
                    return step;
                }
            }
        }
    }

    /// Whether the pattern matches anywhere in `hay`.
    pub(super) fn test(&mut self, hay: &[u8], budget: &mut u64) -> Step<bool> {
        if let Some(fixed) = &mut self.fixed {
            return fixed
                .0
                .find(&mut fixed.1, hay, 0, hay.len(), budget)
                .map(|found| found.is_some());
        }
        self.run(
            |lazy, budget| lazy.test(hay, budget),
            |counted, search, budget| counted.test(search, hay, 0, hay.len(), budget),
            budget,
        )
    }

    pub(super) fn record_scanner(&self) -> Option<RecordScan> {
        let Some(Engine::Lazy(lazy)) = &self.engine else {
            return None;
        };
        if !self.nonempty {
            return None;
        }
        let dfa = lazy.longest.0.clone();
        let cache = dfa.create_cache();
        Some(RecordScan {
            dfa,
            cache,
            state: None,
            at: 0,
            anchored: false,
        })
    }

    /// Where the longest match that starts at `at` ends.
    pub(super) fn anchored(
        &mut self,
        hay: &[u8],
        at: usize,
        budget: &mut u64,
    ) -> Step<Option<usize>> {
        self.run(
            |lazy, budget| lazy.anchored(hay, at, budget),
            |counted, search, budget| counted.longest_at(search, hay, at, hay.len(), budget),
            budget,
        )
    }

    /// The leftmost match in `hay[from..to]`, its end the one `end` asks
    /// for.
    pub(super) fn find(
        &mut self,
        hay: &[u8],
        from: usize,
        to: usize,
        end: End,
        budget: &mut u64,
    ) -> Step<Option<(usize, usize)>> {
        if from > to {
            return Step::Done(None);
        }
        if let Some(fixed) = &mut self.fixed {
            return fixed.0.find(&mut fixed.1, hay, from, to, budget);
        }
        self.run(
            |lazy, budget| lazy.find_in(hay, from, to, end == End::Longest, budget),
            |counted, search, budget| counted.find(search, hay, from, to, end, budget),
            budget,
        )
    }
}

/// Incremental separator detection; exact POSIX extent selection remains with Posix.
pub(crate) struct RecordScan {
    dfa: hybrid::dfa::DFA,
    cache: hybrid::dfa::Cache,
    state: Option<hybrid::LazyStateID>,
    at: usize,
    anchored: bool,
}

impl RecordScan {
    pub(crate) fn reset(&mut self, at: usize, anchored: bool) {
        self.state = None;
        self.at = at;
        self.anchored = anchored;
    }
    pub(crate) fn scan(
        &mut self,
        bytes: &[u8],
        last: bool,
        budget: &mut u64,
    ) -> Result<Step<bool>, ()> {
        let mut state = match self.state {
            Some(state) => state,
            None => self
                .dfa
                .start_state_forward(
                    &mut self.cache,
                    &Input::new(bytes)
                        .span(self.at..bytes.len())
                        .anchored(if self.anchored {
                            Anchored::Yes
                        } else {
                            Anchored::No
                        }),
                )
                .map_err(|_| ())?,
        };
        while self.at < bytes.len() {
            if *budget == 0 {
                self.state = Some(state);
                return Ok(Step::Paused);
            }
            *budget -= 1;
            state = self
                .dfa
                .next_state(&mut self.cache, state, bytes[self.at])
                .map_err(|_| ())?;
            self.at += 1;
            if state.is_quit() {
                return Err(());
            }
            let settled = if self.anchored && state.is_match() {
                let clears = self.cache.clear_count();
                let eoi = self
                    .dfa
                    .next_eoi_state(&mut self.cache, state)
                    .map_err(|_| ())?;
                if self.cache.clear_count() != clears {
                    return Err(());
                }
                !eoi.is_match()
            } else {
                false
            };
            if if self.anchored {
                state.is_dead() || settled
            } else {
                state.is_match()
            } {
                self.state = Some(state);
                return Ok(Step::Done(true));
            }
        }
        self.state = Some(state);
        if last {
            return Ok(Step::Done(true));
        }
        Ok(Step::Done(false))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::utils::dice::Dice;

    const READING: Reading = Reading {
        terminator: b'\n',
        text: true,
        word: None,
        preferred: true,
    };

    fn automata(pattern: &str) -> Automata {
        let hir = regex_syntax::parse(pattern).unwrap();
        Automata::new(hir, READING).unwrap()
    }

    /// Every match `end` asks for in `hay`, and the calls that took.
    fn every(search: &mut Automata, hay: &[u8], end: End) -> (Vec<(usize, usize)>, usize) {
        let (mut found, mut at, mut calls) = (Vec::new(), 0, 0);
        loop {
            calls += 1;
            match search.find(hay, at, hay.len(), end, &mut { STEPS }) {
                Step::Paused => {}
                Step::Done(None) => return (found, calls),
                Step::Done(Some(span)) => {
                    at = span.1;
                    found.push(span);
                }
            }
        }
    }

    /// Automata that make a state for about every byte leave a pattern to
    /// counting for good, with the same answers.
    #[test]
    fn automata_that_only_make_states_leave_the_search_to_counting() {
        let mut dice = Dice(1);
        let hay = dice.text(&[b"a", b"b", b"c", b"d ", b"e"], 1 << 17);
        for end in [End::First, End::Longest] {
            let mut search = automata("[a-z ]{0,200}(abc|cba)[a-z ]{0,200}");
            assert!(matches!(search.engine, Some(Engine::Lazy(_))));
            let (found, calls) = every(&mut search, &hay, end);
            assert!(matches!(search.engine, Some(Engine::Counted(_))));
            assert!(search.patience.is_none());
            assert!(found.len() > 50 && calls < found.len() + 40, "{calls}");
            let mut counted = automata("[a-z ]{0,200}(abc|cba)[a-z ]{0,200}");
            counted.engine = Some(Engine::counted(&counted.hir, READING).unwrap());
            assert_eq!(every(&mut counted, &hay, end).0, found);
        }
    }

    /// A wide pattern is searched for by counting until that took about as
    /// long as making its automata does.
    #[test]
    fn a_wide_pattern_gets_automata_once_they_pay() {
        let text = format!("{}NEEDLE", "word ".repeat(100));
        let mut search = automata("[a-z ]{0,600}NEEDLE");
        let mut turns = 0;
        while matches!(search.engine, Some(Engine::Counted(_))) {
            let found = every(&mut search, text.as_bytes(), End::Longest).0;
            assert_eq!(found, [(0, text.len())]);
            turns += 1;
            assert!(turns < 1000);
        }
        assert!(turns > 10);
        let found = every(&mut search, text.as_bytes(), End::Longest).0;
        assert_eq!(found, [(0, text.len())]);
        let search = automata(r"\w{0,3000}NEEDLE");
        assert!(search.patience.is_none());
    }
}
