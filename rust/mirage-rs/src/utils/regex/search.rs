use regex_automata::hybrid::{LazyStateID, dfa};
use regex_automata::nfa::thompson::{self, WhichCaptures};
use regex_automata::util::look::LookMatcher;
use regex_automata::util::prefilter::Prefilter;
use regex_automata::{Anchored, Input, MatchKind, Span};
use regex_syntax::hir::{Hir, literal};

use regex_automata::hybrid;

use super::literal::{Cursor, Literal};
use super::step::{STEPS, Step};
use super::{parse::TOO_BIG, splits_char};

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

pub(super) struct Automata {
    fixed: Option<Box<(Literal, Option<Cursor>)>>,
    first: (dfa::DFA, dfa::Cache),
    skip: Option<Skip>,
    reverse: (dfa::DFA, dfa::Cache),
    pub(super) longest: Option<(dfa::DFA, dfa::Cache)>,
    nonempty: bool,
    cursor: Option<Search>,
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
            return self.advance(automaton, input, reverse, earliest, prefilter, budget);
        }
        loop {
            let held = automaton.1.memory_usage();
            let clears = automaton.1.clear_count();
            let room = (*budget).min(STRETCH);
            let mut left = room;
            let result = self.advance(automaton, input, reverse, earliest, prefilter, &mut left);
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

impl Automata {
    pub(super) fn new(hir: &Hir, terminator: u8) -> Result<Automata, &'static str> {
        let mut looks = LookMatcher::new();
        looks.set_line_terminator(terminator);
        let config = thompson::Config::new()
            .utf8(false)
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
        let first = dfa::DFA::builder()
            .configure(
                dfa::Config::new()
                    .match_kind(MatchKind::LeftmostFirst)
                    .prefilter(prefilter.clone()),
            )
            .build_from_nfa(nfa.clone())
            .map_err(|_| TOO_BIG)?;
        let skip = prefilter.map(|prefilter| Skip {
            prefilter,
            universal: nfa.look_set_prefix_any().is_empty(),
        });
        let longest = dfa::DFA::builder()
            .configure(dfa::Config::new().match_kind(MatchKind::All))
            .build_from_nfa(nfa)
            .map_err(|_| TOO_BIG)?;
        let reverse_nfa = thompson::Compiler::new()
            .configure(config.reverse(true))
            .build_from_hir(hir)
            .map_err(|_| TOO_BIG)?;
        let reverse = dfa::DFA::builder()
            .configure(dfa::Config::new().match_kind(MatchKind::All))
            .build_from_nfa(reverse_nfa)
            .map_err(|_| TOO_BIG)?;
        Ok(Automata {
            fixed: Literal::new(hir)
                .filter(|literal| literal.plain().is_none())
                .map(|literal| Box::new((literal, None))),
            first: {
                let cache = first.create_cache();
                (first, cache)
            },
            skip,
            reverse: {
                let cache = reverse.create_cache();
                (reverse, cache)
            },
            longest: Some({
                let cache = longest.create_cache();
                (longest, cache)
            }),
            nonempty: hir.properties().minimum_len().is_some_and(|n| n > 0),
            cursor: None,
        })
    }

    pub(super) fn reset(&mut self) {
        self.cursor = None;
        if let Some(fixed) = &mut self.fixed {
            fixed.1 = None;
        }
    }

    /// Whether every match consumes at least one byte.
    pub(super) fn nonempty(&self) -> bool {
        self.nonempty
    }

    /// Whether the pattern matches anywhere in `hay`: one forward walk
    /// that stops where the first match ends, with no search for where
    /// it starts or how far it reaches.
    pub(super) fn test(&mut self, hay: &[u8], budget: &mut u64) -> Result<Step<bool>, ()> {
        if let Some(fixed) = &mut self.fixed {
            return Ok(fixed
                .0
                .find(&mut fixed.1, hay, 0, hay.len(), budget)
                .map(|found| found.is_some()));
        }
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

    pub(super) fn record_scanner(&self) -> Option<RecordScan> {
        if !self.nonempty {
            return None;
        }
        let dfa = self.longest.as_ref()?.0.clone();
        let cache = dfa.create_cache();
        Some(RecordScan {
            dfa,
            cache,
            state: None,
            at: 0,
            anchored: false,
        })
    }

    pub(super) fn anchored(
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
        let answer = scan.run(
            self.longest.as_mut().ok_or(())?,
            &input,
            false,
            false,
            None,
            budget,
        )?;
        if answer == Step::Paused {
            self.cursor = Some(Search {
                phase: Phase::Longest { start: at, end: at },
                scan,
                from: at,
            });
        }
        Ok(answer)
    }

    pub(super) fn find(
        &mut self,
        hay: &[u8],
        from: usize,
        utf8: bool,
        budget: &mut u64,
    ) -> Result<Step<Option<(usize, usize)>>, ()> {
        self.find_in(hay, from, hay.len(), utf8, true, budget)
    }

    pub(super) fn find_in(
        &mut self,
        hay: &[u8],
        from: usize,
        to: usize,
        utf8: bool,
        longest: bool,
        budget: &mut u64,
    ) -> Result<Step<Option<(usize, usize)>>, ()> {
        if from > to {
            return Ok(Step::Done(None));
        }
        if let Some(fixed) = &mut self.fixed {
            return Ok(fixed.0.find(&mut fixed.1, hay, from, to, budget));
        }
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
                    self.longest.as_mut().ok_or(())?,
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
                    if utf8 && start == end && splits_char(hay, start) {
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
