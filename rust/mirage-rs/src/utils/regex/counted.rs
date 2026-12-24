use std::cmp::Reverse;
use std::collections::VecDeque;

use regex_automata::util::look::{self, LookMatcher};
use regex_automata::util::prefilter::Prefilter;
use regex_automata::{MatchKind, Span};
use regex_syntax::hir::literal::Extractor;
use regex_syntax::hir::{Class, Hir, HirKind, Look, Repetition};

use super::backtrack::{splits_char, unit_at, unit_before};
use super::parse::Unit;
use super::step::Step;
use crate::utils::width::in_ranges;

/// The most instructions a pattern may take.
const SIZE_LIMIT: usize = 1 << 18;

/// The most matches in progress the counts of a pattern may hold together:
/// two words each, in queues that double as they grow, no more than 64 MiB.
const COUNTED: usize = 1 << 21;

/// What stands for a byte that is no part of a character, which no pattern
/// that reads characters matches.
const STRAY: u32 = u32::MAX;

/// A count with no bound.
const ENDLESS: usize = usize::MAX;

/// The elements a buffer keeps between searches.
const KEPT: usize = 1 << 12;

/// How a search reads its subject.
#[derive(Clone, Copy)]
pub(crate) struct Reading {
    /// The byte a line ends at, for `^` and `$` at each line's edges.
    pub(crate) terminator: u8,
    /// The subject is UTF-8 text: no match starts or ends inside a
    /// character.
    pub(crate) text: bool,
    /// What a Unicode word is made of, where that is not what UTS#18 says.
    pub(crate) word: Option<fn(char) -> bool>,
}

/// The units a class matches: a bit for each ordinal below 256, and the
/// ranges past them.
#[derive(PartialEq, Eq)]
struct Set {
    low: [u64; 4],
    high: Vec<(u32, u32)>,
}

impl Set {
    fn new(ranges: impl Iterator<Item = (u32, u32)>) -> Set {
        let mut set = Set {
            low: [0; 4],
            high: Vec::new(),
        };
        for (from, to) in ranges {
            for unit in from..=to.min(0xFF) {
                set.low[unit as usize / 64] |= 1 << (unit % 64);
            }
            if to > 0xFF {
                set.high.push((from.max(0x100), to));
            }
        }
        set
    }

    #[inline(always)]
    fn holds(&self, unit: u32) -> bool {
        match self.low.get(unit as usize / 64) {
            Some(word) => word >> (unit % 64) & 1 != 0,
            None => in_ranges(unit, &self.high),
        }
    }
}

#[derive(Clone, Copy)]
enum Inst {
    /// One unit, by its ordinal, then the instruction to go on at.
    Unit(u32, u32),
    /// One unit of a set.
    Set(u32, u32),
    /// `min` to `max` units of a set, more of them first when `greedy`.
    Run {
        set: u32,
        run: u32,
        min: usize,
        max: usize,
        greedy: bool,
        next: u32,
    },
    Look(Look, u32),
    /// Either way, the first preferred.
    Split(u32, u32),
    Match,
}

/// Literals one of which every match holds, and the most bytes a match can
/// have before the first of them; None when there is no bound.
struct Needed {
    literals: Prefilter,
    before: Option<usize>,
}

/// A pattern as instructions over units, the characters of a UTF-8 subject
/// or its bytes, where a set repeated counts its units rather than being
/// written out once for each. An automaton takes a state for each count, so
/// a wide one (`.{0,3000}`) needs more of them than a cache holds. Here a
/// unit costs one step for each place in the pattern that a match in
/// progress can be at, however wide its counts, and a search can stop
/// between any two units and go on later.
pub(crate) struct Counted {
    insts: Vec<Inst>,
    sets: Vec<Set>,
    /// How many repeated sets count.
    runs: usize,
    start: u32,
    /// Units are characters.
    chars: bool,
    /// Whether an empty match is possible.
    nullable: bool,
    needed: Option<Needed>,
    looks: LookMatcher,
    reading: Reading,
}

/// Which match a search answers with, of those that start leftmost.
#[derive(Clone, Copy, PartialEq, Eq)]
pub(crate) enum End {
    /// Only its start is asked for.
    Any,
    /// The longest, as POSIX has it.
    Longest,
    /// The one the pattern prefers, as Perl has it.
    First,
}

struct Compiler {
    insts: Vec<Inst>,
    sets: Vec<Set>,
    runs: usize,
    /// The matches in progress the runs so far may count for.
    counted: usize,
    chars: bool,
}

/// Whether a class of `hir` holds a character past ASCII: the subject is
/// then read by its characters.
fn reads_chars(hir: &Hir) -> bool {
    match hir.kind() {
        HirKind::Class(Class::Unicode(class)) => !class.is_ascii(),
        HirKind::Repetition(repetition) => reads_chars(&repetition.sub),
        HirKind::Capture(capture) => reads_chars(&capture.sub),
        HirKind::Concat(parts) | HirKind::Alternation(parts) => parts.iter().any(reads_chars),
        HirKind::Empty
        | HirKind::Literal(_)
        | HirKind::Class(Class::Bytes(_))
        | HirKind::Look(_) => false,
    }
}

impl Compiler {
    fn push(&mut self, inst: Inst) -> Option<u32> {
        if self.insts.len() >= SIZE_LIMIT {
            return None;
        }
        self.insts.push(inst);
        u32::try_from(self.insts.len() - 1).ok()
    }

    /// The set a class matches, one it has already where it can. None for a
    /// byte past ASCII where characters are read.
    fn set(&mut self, class: &Class) -> Option<u32> {
        let set = match class {
            Class::Unicode(class) => Set::new(
                class
                    .ranges()
                    .iter()
                    .map(|range| (u32::from(range.start()), u32::from(range.end()))),
            ),
            Class::Bytes(class) if self.chars && !class.is_ascii() => return None,
            Class::Bytes(class) => Set::new(
                class
                    .ranges()
                    .iter()
                    .map(|range| (u32::from(range.start()), u32::from(range.end()))),
            ),
        };
        let recent = self.sets.len().saturating_sub(16);
        if let Some(at) = self.sets[recent..].iter().position(|each| *each == set) {
            return u32::try_from(recent + at).ok();
        }
        self.sets.push(set);
        u32::try_from(self.sets.len() - 1).ok()
    }

    /// The ordinals of the units a literal spells. None where characters are
    /// read and a byte is no part of one.
    fn units(&self, literal: &[u8]) -> Option<Vec<u32>> {
        if !self.chars {
            return Some(literal.iter().map(|&byte| u32::from(byte)).collect());
        }
        let text = std::str::from_utf8(literal).ok()?;
        Some(text.chars().map(u32::from).collect())
    }

    /// The set of an expression that reads one unit, its groups aside.
    fn single(&mut self, hir: &Hir) -> Option<Option<u32>> {
        match hir.kind() {
            HirKind::Capture(capture) => self.single(&capture.sub),
            HirKind::Class(class) => self.set(class).map(Some),
            HirKind::Literal(literal) => {
                let units = self.units(&literal.0)?;
                let [unit] = units.as_slice() else {
                    return Some(None);
                };
                let set = Set::new(std::iter::once((*unit, *unit)));
                self.sets.push(set);
                Some(u32::try_from(self.sets.len() - 1).ok())
            }
            _ => Some(None),
        }
    }

    /// Compile `hir` to go on at `next`: the instruction it begins at.
    fn emit(&mut self, hir: &Hir, next: u32) -> Option<u32> {
        match hir.kind() {
            HirKind::Empty => Some(next),
            HirKind::Literal(literal) => self
                .units(&literal.0)?
                .into_iter()
                .rev()
                .try_fold(next, |next, unit| self.push(Inst::Unit(unit, next))),
            HirKind::Class(class) => {
                let set = self.set(class)?;
                self.push(Inst::Set(set, next))
            }
            HirKind::Look(look) => self.push(Inst::Look(*look, next)),
            HirKind::Capture(capture) => self.emit(&capture.sub, next),
            HirKind::Concat(parts) => parts
                .iter()
                .rev()
                .try_fold(next, |next, part| self.emit(part, next)),
            HirKind::Alternation(parts) => {
                let mut ways = parts.iter().rev();
                let last = self.emit(ways.next()?, next)?;
                ways.try_fold(last, |rest, part| {
                    let way = self.emit(part, next)?;
                    self.push(Inst::Split(way, rest))
                })
            }
            HirKind::Repetition(repetition) => self.repeat(repetition, next),
        }
    }

    fn split(&mut self, greedy: bool, more: u32, next: u32) -> Inst {
        if greedy {
            Inst::Split(more, next)
        } else {
            Inst::Split(next, more)
        }
    }

    fn repeat(&mut self, repetition: &Repetition, next: u32) -> Option<u32> {
        let Repetition {
            min,
            max,
            greedy,
            sub,
        } = repetition;
        if *max != Some(1)
            && let Some(set) = self.single(sub)?
        {
            let run = u32::try_from(self.runs).ok()?;
            self.runs += 1;
            self.counted = self.counted.saturating_add(max.unwrap_or(*min) as usize);
            if self.counted > COUNTED {
                return None;
            }
            return self.push(Inst::Run {
                set,
                run,
                min: *min as usize,
                max: max.map_or(ENDLESS, |max| max as usize),
                greedy: *greedy,
                next,
            });
        }
        let mut entry = match max {
            Some(max) => {
                let mut entry = next;
                for _ in *min..*max {
                    let more = self.emit(sub, entry)?;
                    let split = self.split(*greedy, more, next);
                    entry = self.push(split)?;
                }
                entry
            }
            None => {
                // A loop over what can match nothing is taken at least once
                // or not at all, so the way it prefers stays first.
                let loops = self.push(Inst::Match)?;
                let more = self.emit(sub, loops)?;
                self.insts[loops as usize] = self.split(*greedy, more, next);
                match min {
                    0 if sub.properties().minimum_len().is_some_and(|len| len > 0) => loops,
                    0 => {
                        let split = self.split(*greedy, more, next);
                        self.push(split)?
                    }
                    _ => more,
                }
            }
        };
        let copies = if max.is_none() {
            min.saturating_sub(1)
        } else {
            *min
        };
        for _ in 0..copies {
            entry = self.emit(sub, entry)?;
        }
        Some(entry)
    }
}

/// The parts an expression is the sequence of, its groups aside.
fn parts<'a>(hir: &'a Hir, out: &mut Vec<&'a Hir>) {
    match hir.kind() {
        HirKind::Concat(items) => items.iter().for_each(|item| parts(item, out)),
        HirKind::Capture(capture) => parts(&capture.sub, out),
        _ => out.push(hir),
    }
}

impl Needed {
    /// The most telling literals a part of `hir` starts with, the longest
    /// and then the fewest, where a fast search finds them.
    fn of(hir: &Hir) -> Option<Needed> {
        let mut sequence = Vec::new();
        parts(hir, &mut sequence);
        let mut before = Some(0usize);
        let mut best = None;
        for part in sequence {
            let mut literals = Extractor::new().extract(part);
            literals.optimize_for_prefix_by_preference();
            if let Some(literals) = literals.literals() {
                let shortest = literals.iter().map(|each| each.len()).min().unwrap_or(0);
                let rank = (shortest, before.is_some(), Reverse(literals.len()));
                if shortest > 0
                    && best.as_ref().is_none_or(|(held, _)| rank > *held)
                    && let Some(literals) = Prefilter::new(MatchKind::LeftmostFirst, literals)
                    && literals.is_fast()
                {
                    best = Some((rank, Needed { literals, before }));
                }
            }
            before = before
                .zip(part.properties().maximum_len())
                .and_then(|(before, len)| before.checked_add(len));
        }
        best.map(|(_, needed)| needed)
    }
}

impl Counted {
    /// None for a pattern this engine does not run: one too large, or one
    /// that reads characters in one place and a byte past ASCII in another.
    pub(crate) fn new(hir: &Hir, reading: Reading) -> Option<Counted> {
        let chars = reads_chars(hir);
        let mut compiler = Compiler {
            insts: vec![Inst::Match],
            sets: Vec::new(),
            runs: 0,
            counted: 0,
            chars,
        };
        let start = compiler.emit(hir, 0)?;
        let mut looks = LookMatcher::new();
        looks.set_line_terminator(reading.terminator);
        Some(Counted {
            insts: compiler.insts,
            sets: compiler.sets,
            runs: compiler.runs,
            start,
            chars,
            nullable: hir.properties().minimum_len() == Some(0),
            needed: Needed::of(hir),
            looks,
            reading,
        })
    }

    /// The ordinal of the unit at `at`, and its width in bytes.
    #[inline(always)]
    fn unit(&self, hay: &[u8], at: usize, to: usize) -> (u32, usize) {
        let byte = hay[at];
        if byte.is_ascii() || !self.chars {
            return (u32::from(byte), 1);
        }
        match unit_at(hay, at, to, true) {
            Some((Unit::Char(c), width)) => (u32::from(c), width),
            _ => (STRAY, 1),
        }
    }

    fn look(&self, look: Look, hay: &[u8], at: usize) -> bool {
        let plain = || {
            // Both crates give a look-around the same number.
            look::Look::from_repr(look.as_repr())
                .is_some_and(|look| self.looks.matches(look, hay, at))
        };
        let Some(word) = self.reading.word else {
            return plain();
        };
        let holds = |unit| matches!(unit, Some(Unit::Char(c)) if word(c));
        let before = || holds(unit_before(hay, 0, at, true));
        let after = || holds(unit_at(hay, at, hay.len(), true).map(|(unit, _)| unit));
        match look {
            Look::WordUnicode => before() != after(),
            Look::WordUnicodeNegate => before() == after(),
            Look::WordStartUnicode => !before() && after(),
            Look::WordEndUnicode => before() && !after(),
            Look::WordStartHalfUnicode => !before(),
            Look::WordEndHalfUnicode => !after(),
            _ => plain(),
        }
    }

    /// Whether a match could start at `at`: in text, not inside a character.
    fn starts(&self, hay: &[u8], at: usize) -> bool {
        !self.reading.text || hay.get(at).is_none_or(|b| b & 0xC0 != 0x80) || !splits_char(hay, at)
    }

    /// The leftmost match in `hay[from..to]`, its end the one `end` asks
    /// for. Each place a unit is taken at costs a step of `budget`; out of
    /// steps the search is kept in `search`, and the same call goes on.
    pub(crate) fn find(
        &self,
        search: &mut Search,
        hay: &[u8],
        from: usize,
        to: usize,
        end: End,
        budget: &mut u64,
    ) -> Step<Option<(usize, usize)>> {
        if !search.going {
            search.begin(self, from, end == End::Longest);
        }
        if !search.ordered {
            if search.leftmost(self, hay, to, false, budget) == Step::Paused {
                return Step::Paused;
            }
            let Some((start, _)) = search.found.filter(|_| end == End::First) else {
                search.going = false;
                return Step::Done(search.found);
            };
            search.order(self, hay, start);
        }
        if search.preferred(self, hay, to, budget) == Step::Paused {
            return Step::Paused;
        }
        search.going = false;
        Step::Done(search.found)
    }

    /// Whether `hay[from..to]` holds a match: `find`, stopped at the first
    /// match any start leads to.
    pub(crate) fn test(
        &self,
        search: &mut Search,
        hay: &[u8],
        from: usize,
        to: usize,
        budget: &mut u64,
    ) -> Step<bool> {
        if !search.going {
            search.begin(self, from, false);
        }
        if search.leftmost(self, hay, to, true, budget) == Step::Paused {
            return Step::Paused;
        }
        search.going = false;
        Step::Done(search.found.is_some())
    }

    /// Where the longest match that starts at `at` ends.
    pub(crate) fn longest_at(
        &self,
        search: &mut Search,
        hay: &[u8],
        at: usize,
        to: usize,
        budget: &mut u64,
    ) -> Step<Option<usize>> {
        if !search.going {
            search.begin(self, at, true);
            search.only = Some(at);
        }
        if search.leftmost(self, hay, to, false, budget) == Step::Paused {
            return Step::Paused;
        }
        search.going = false;
        Step::Done(search.found.map(|(_, end)| end))
    }
}

/// The matches in progress that a run counts for, each as how many units the
/// search had read when it entered and where it started. Of two, the one
/// that entered later can go on for longer, so one that also started later
/// is all that a run has to keep beside it.
#[derive(Default)]
struct Ages {
    /// Those with fewer units than the run's least, the oldest first.
    young: VecDeque<(usize, usize)>,
    /// Those the run may end for, the oldest first, their starts rising.
    ripe: VecDeque<(usize, usize)>,
}

impl Ages {
    fn is_empty(&self) -> bool {
        self.young.is_empty() && self.ripe.is_empty()
    }

    fn clear(&mut self) {
        self.young.clear();
        self.ripe.clear();
    }

    fn ripen(&mut self, entered: usize, start: usize, endless: bool) -> bool {
        if endless && self.ripe.back().is_some_and(|last| last.1 <= start) {
            return false;
        }
        while self.ripe.back().is_some_and(|last| last.1 >= start) {
            self.ripe.pop_back();
        }
        self.ripe.push_back((entered, start));
        true
    }

    /// Count for a match that started at `start`, with `units` read so far:
    /// false when one the run counts for already does all it could.
    fn enter(&mut self, units: usize, start: usize, min: usize, endless: bool) -> bool {
        if endless && self.ripe.back().is_some_and(|last| last.1 <= start) {
            return false;
        }
        let ages = if min == 0 {
            &mut self.ripe
        } else {
            &mut self.young
        };
        if let Some(last) = ages.back_mut().filter(|last| last.0 == units) {
            if last.1 <= start {
                return false;
            }
            if min > 0 {
                last.1 = start;
                return true;
            }
        }
        if min == 0 {
            return self.ripen(units, start, endless);
        }
        self.young.push_back((units, start));
        true
    }

    /// Take one more unit, `units` read with it.
    fn grow(&mut self, units: usize, min: usize, max: usize) {
        while self.ripe.front().is_some_and(|first| units - first.0 > max) {
            self.ripe.pop_front();
        }
        while let Some(&(entered, start)) = self.young.front() {
            if units - entered < min {
                break;
            }
            self.young.pop_front();
            self.ripen(entered, start, max == ENDLESS);
        }
    }

    /// Drop the matches that started at or after `limit`.
    fn forget(&mut self, limit: usize) {
        self.young.retain(|each| each.1 < limit);
        while self.ripe.back().is_some_and(|last| last.1 >= limit) {
            self.ripe.pop_back();
        }
    }
}

/// The instructions a match in progress is at, each with the leftmost start
/// of one there.
#[derive(Default)]
struct Places {
    units: Vec<u32>,
    runs: Vec<u32>,
    start: Vec<usize>,
    /// The turn each instruction was last reached in.
    reached: Vec<u64>,
    turn: u64,
}

impl Places {
    fn fit(&mut self, insts: usize) {
        self.start.resize(insts, 0);
        self.reached.resize(insts, 0);
    }

    fn clear(&mut self) {
        self.units.clear();
        self.runs.clear();
        self.turn += 1;
    }

    fn is_empty(&self) -> bool {
        self.units.is_empty() && self.runs.is_empty()
    }
}

/// A match in progress of the search that follows what the pattern prefers:
/// its instruction and, in a run, how many units were read when it entered.
type Thread = (u32, usize);

/// What is left to do for a thread, the most preferred last.
enum Visit {
    Go(u32),
    Keep(Thread),
}

/// The matches in progress in the order the pattern prefers them, all from
/// one start.
#[derive(Default)]
struct Order {
    now: Vec<Thread>,
    next: Vec<Thread>,
    visits: Vec<Visit>,
    /// The latest to enter each run of those it may end for, and the turn
    /// that was seen in: it does all that a less preferred one that entered
    /// before it could.
    ripest: Vec<(u64, usize)>,
}

/// A search of one subject by a `Counted`, and the memory it keeps for the
/// next.
#[derive(Default)]
pub(crate) struct Search {
    /// The search ran out of steps, and its next call goes on.
    going: bool,
    /// The leftmost start is known, and its preferred end is looked for.
    ordered: bool,
    longest: bool,
    /// The one place a match may start at.
    only: Option<usize>,
    at: usize,
    /// The units read so far.
    units: usize,
    /// The first place at or after which a match may start, and the last
    /// that is known for, by the next literal every match needs.
    starts: (usize, usize),
    /// Only a match that starts before this is still of use.
    limit: usize,
    found: Option<(usize, usize)>,
    now: Places,
    next: Places,
    runs: Vec<Ages>,
    stack: Vec<u32>,
    order: Order,
    /// The instructions passed since the last pause was considered.
    steps: u64,
    /// The steps taken since `taken` was last asked.
    taken: u64,
}

impl Search {
    /// Forgets a search left paused.
    pub(crate) fn reset(&mut self) {
        self.going = false;
    }

    /// The steps taken since the last call.
    pub(crate) fn taken(&mut self) -> u64 {
        std::mem::take(&mut self.taken)
    }

    /// Charge the instructions passed since the last call.
    fn charge(&mut self, budget: &mut u64) {
        let steps = std::mem::take(&mut self.steps);
        *budget = budget.saturating_sub(steps);
        self.taken += steps;
    }

    /// Gives back what a search grew past a small reserve.
    pub(crate) fn release(&mut self) {
        self.reset();
        for ages in &mut self.runs {
            for ages in [&mut ages.young, &mut ages.ripe] {
                if ages.capacity() > KEPT {
                    *ages = VecDeque::new();
                }
            }
        }
    }

    fn begin(&mut self, program: &Counted, from: usize, longest: bool) {
        let insts = program.insts.len();
        for places in [&mut self.now, &mut self.next] {
            places.fit(insts);
            places.clear();
        }
        self.runs.resize_with(program.runs, Ages::default);
        self.runs.iter_mut().for_each(Ages::clear);
        self.going = true;
        self.ordered = false;
        self.longest = longest;
        self.only = None;
        self.at = from;
        self.units = 0;
        self.starts = match program.needed {
            Some(_) => (from, 0),
            None => (from, ENDLESS),
        };
        self.limit = ENDLESS;
        self.found = None;
        self.steps = 0;
    }

    /// Follow a match that started at `start` from `inst` to each
    /// instruction that reads a unit at `at`.
    #[inline(always)]
    fn reach(&mut self, program: &Counted, hay: &[u8], inst: u32, start: usize, at: usize) {
        if start >= self.limit {
            return;
        }
        self.stack.push(inst);
        while let Some(id) = self.stack.pop() {
            self.steps += 1;
            let index = id as usize;
            let seen = self.next.reached[index] == self.next.turn;
            match program.insts[index] {
                Inst::Match => {
                    self.found = Some((start, at));
                    let limit = if self.longest { start + 1 } else { start };
                    if limit < self.limit {
                        self.limit = limit;
                        self.runs.iter_mut().for_each(|ages| ages.forget(limit));
                    }
                    if !self.longest {
                        self.stack.clear();
                    }
                }
                Inst::Run {
                    run,
                    min,
                    max,
                    next,
                    ..
                } => {
                    if self.runs[run as usize].enter(self.units, start, min, max == ENDLESS) {
                        if !seen {
                            self.next.reached[index] = self.next.turn;
                            self.next.runs.push(id);
                        }
                        if min == 0 {
                            self.stack.push(next);
                        }
                    }
                }
                _ if seen && self.next.start[index] <= start => {}
                inst => {
                    self.next.reached[index] = self.next.turn;
                    self.next.start[index] = start;
                    match inst {
                        Inst::Look(look, next) => {
                            if program.look(look, hay, at) {
                                self.stack.push(next);
                            }
                        }
                        Inst::Split(first, second) => {
                            self.stack.push(second);
                            self.stack.push(first);
                        }
                        _ if !seen => self.next.units.push(id),
                        _ => {}
                    }
                }
            }
        }
    }

    /// Take the first empty match inside the character at `at`, `width` bytes
    /// long, where a search over bytes finds one and no unit begins.
    fn empty_inside(&mut self, program: &Counted, hay: &[u8], width: usize) {
        for at in self.at + 1..self.at + width {
            let mut seen = vec![false; program.insts.len()];
            let mut stack = vec![program.start];
            while let Some(id) = stack.pop() {
                if std::mem::replace(&mut seen[id as usize], true) {
                    continue;
                }
                self.steps += 1;
                match program.insts[id as usize] {
                    Inst::Match => {
                        self.found = Some((at, at));
                        self.limit = at + usize::from(self.longest);
                        return;
                    }
                    Inst::Run { min: 0, next, .. } => stack.push(next),
                    Inst::Look(look, next) if program.look(look, hay, at) => stack.push(next),
                    Inst::Split(first, second) => stack.extend([second, first]),
                    _ => {}
                }
            }
        }
    }

    /// Let a match start at `at`, where the next literal every match needs
    /// is near enough. Looking for it costs a step a byte.
    fn start(&mut self, program: &Counted, hay: &[u8], to: usize, budget: &mut u64) {
        let at = self.at;
        if let Some(only) = self.only {
            if at == only {
                self.reach(program, hay, program.start, at, at);
            }
            return;
        }
        if at > self.starts.1 || self.starts.1 == 0 {
            let Some(needed) = &program.needed else {
                return;
            };
            let room = usize::try_from(*budget).unwrap_or(usize::MAX);
            let longest = needed.literals.max_needle_len();
            let edge = to.min(at.saturating_add(room).saturating_add(longest));
            let found = needed.literals.find(hay, Span::from(at..edge));
            let literal = match found {
                Some(found) => found.start,
                None if edge == to => ENDLESS,
                None => edge - longest,
            };
            *budget = budget.saturating_sub((literal.min(edge) - at) as u64);
            let first = match needed.before {
                _ if literal == ENDLESS => ENDLESS,
                Some(before) => {
                    // Back to where the character there begins.
                    let first = literal.saturating_sub(before).max(at);
                    let inside = |first: usize| first > at && hay[first] & 0xC0 == 0x80;
                    (0..3).fold(first, |first, _| first - usize::from(inside(first)))
                }
                None => at,
            };
            self.starts = (first, literal);
        }
        if at >= self.starts.0 && program.starts(hay, at) {
            self.reach(program, hay, program.start, at, at);
        }
    }

    /// Read on to where the leftmost match is known, or with `any` a match
    /// at all.
    fn leftmost(
        &mut self,
        program: &Counted,
        hay: &[u8],
        to: usize,
        any: bool,
        budget: &mut u64,
    ) -> Step<()> {
        loop {
            self.charge(budget);
            if *budget == 0 {
                return Step::Paused;
            }
            if self.found.is_none() {
                self.start(program, hay, to, budget);
            }
            std::mem::swap(&mut self.now, &mut self.next);
            self.next.clear();
            if self.at >= to || (any && self.found.is_some()) {
                return Step::Done(());
            }
            if self.now.is_empty() {
                let first = self.starts.0;
                if self.found.is_some() || self.only.is_some() || first == ENDLESS {
                    return Step::Done(());
                }
                if first > self.at {
                    self.at = first;
                    continue;
                }
            }
            let (unit, width) = program.unit(hay, self.at, to);
            if width > 1 && program.nullable && !program.reading.text && self.found.is_none() {
                self.empty_inside(program, hay, width);
            }
            self.units += 1;
            self.at += width;
            self.take(program, hay, unit);
        }
    }

    /// Take one unit, which ends at `at`, at every place.
    #[inline(always)]
    fn take(&mut self, program: &Counted, hay: &[u8], unit: u32) {
        let at = self.at;
        self.steps += 1;
        for index in 0..self.now.runs.len() {
            let Inst::Run {
                set, run, min, max, ..
            } = program.insts[self.now.runs[index] as usize]
            else {
                continue;
            };
            let ages = &mut self.runs[run as usize];
            if program.sets[set as usize].holds(unit) {
                ages.grow(self.units, min, max);
            } else {
                ages.clear();
            }
        }
        for index in 0..self.now.units.len() {
            let id = self.now.units[index];
            self.steps += 1;
            let next = match program.insts[id as usize] {
                Inst::Unit(want, next) if want == unit => next,
                Inst::Set(set, next) if program.sets[set as usize].holds(unit) => next,
                _ => continue,
            };
            let start = self.now.start[id as usize];
            self.reach(program, hay, next, start, at);
        }
        for index in 0..self.now.runs.len() {
            let id = self.now.runs[index];
            let Inst::Run { run, next, .. } = program.insts[id as usize] else {
                continue;
            };
            let ages = &self.runs[run as usize];
            if ages.is_empty() {
                continue;
            }
            if self.next.reached[id as usize] != self.next.turn {
                self.next.reached[id as usize] = self.next.turn;
                self.next.runs.push(id);
            }
            if let Some(&(_, start)) = ages.ripe.front() {
                self.reach(program, hay, next, start, at);
            }
        }
    }

    /// Set out to find the end the pattern prefers for a match at `start`.
    fn order(&mut self, program: &Counted, hay: &[u8], start: usize) {
        self.ordered = true;
        self.at = start;
        self.units = 0;
        self.next.clear();
        self.order.now.clear();
        self.order.next.clear();
        self.order.ripest.clear();
        self.order.ripest.resize(program.runs, (0, 0));
        self.order.visits.push(Visit::Go(program.start));
        self.found = None;
        self.follow(program, hay, start);
    }

    /// Follow the visits to each instruction that reads a unit, in order:
    /// true once one is a match, which the rest are less preferred than.
    fn follow(&mut self, program: &Counted, hay: &[u8], start: usize) -> bool {
        let turn = self.next.turn;
        while let Some(visit) = self.order.visits.pop() {
            self.steps += 1;
            let id = match visit {
                Visit::Go(id) => id,
                Visit::Keep(thread) => {
                    self.keep(program, thread);
                    continue;
                }
            };
            if std::mem::replace(&mut self.next.reached[id as usize], turn) == turn {
                continue;
            }
            match program.insts[id as usize] {
                Inst::Match => {
                    self.found = Some((start, self.at));
                    self.order.visits.clear();
                    return true;
                }
                Inst::Unit(..) | Inst::Set(..) => self.order.next.push((id, 0)),
                Inst::Look(look, next) => {
                    if program.look(look, hay, self.at) {
                        self.order.visits.push(Visit::Go(next));
                    }
                }
                Inst::Split(first, second) => {
                    self.order.visits.push(Visit::Go(second));
                    self.order.visits.push(Visit::Go(first));
                }
                Inst::Run {
                    min,
                    max,
                    greedy,
                    next,
                    ..
                } => self.count((id, self.units), min, max, greedy, next),
            }
        }
        false
    }

    /// Go on with a thread in a run: with more units, past it, or both, in
    /// the order the run prefers.
    fn count(&mut self, thread: Thread, min: usize, max: usize, greedy: bool, next: u32) {
        let units = self.units - thread.1;
        let more = (units < max).then_some(Visit::Keep(thread));
        let past = (units >= min).then_some(Visit::Go(next));
        let (first, second) = if greedy { (more, past) } else { (past, more) };
        self.order.visits.extend(second);
        self.order.visits.extend(first);
    }

    fn keep(&mut self, program: &Counted, thread: Thread) {
        let Inst::Run { run, min, max, .. } = program.insts[thread.0 as usize] else {
            return;
        };
        let turn = self.next.turn;
        let ripest = &mut self.order.ripest[run as usize];
        if ripest.0 == turn && (max == ENDLESS || ripest.1 >= thread.1) {
            return;
        }
        if self.units - thread.1 >= min {
            *ripest = (turn, thread.1);
        }
        self.order.next.push(thread);
    }

    /// Read on from the leftmost start to the end the pattern prefers.
    fn preferred(
        &mut self,
        program: &Counted,
        hay: &[u8],
        to: usize,
        budget: &mut u64,
    ) -> Step<()> {
        let start = self.limit;
        loop {
            self.charge(budget);
            if self.order.next.is_empty() || self.at >= to {
                return Step::Done(());
            }
            if *budget == 0 {
                return Step::Paused;
            }
            std::mem::swap(&mut self.order.now, &mut self.order.next);
            self.order.next.clear();
            self.next.clear();
            let (unit, width) = program.unit(hay, self.at, to);
            self.at += width;
            self.units += 1;
            for index in 0..self.order.now.len() {
                let thread = self.order.now[index];
                self.steps += 1;
                match program.insts[thread.0 as usize] {
                    Inst::Unit(want, next) if want == unit => {
                        self.order.visits.push(Visit::Go(next));
                    }
                    Inst::Set(set, next) if program.sets[set as usize].holds(unit) => {
                        self.order.visits.push(Visit::Go(next));
                    }
                    Inst::Run {
                        set,
                        min,
                        max,
                        greedy,
                        next,
                        ..
                    } if program.sets[set as usize].holds(unit) => {
                        if min == 0 && max == ENDLESS {
                            // Any count is the same place as none.
                            self.order.visits.push(Visit::Go(thread.0));
                        } else {
                            self.count(thread, min, max, greedy, next);
                        }
                    }
                    _ => continue,
                }
                if self.follow(program, hay, start) {
                    break;
                }
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use regex_automata::nfa::thompson;
    use regex_automata::util::syntax;
    use regex_automata::{Anchored, Input, hybrid, meta};

    use super::*;
    use crate::utils::dice::Dice;

    const BYTES: Reading = Reading {
        terminator: b'\n',
        text: false,
        word: None,
    };

    /// The locale's words, which hold what UTS#18's do of the characters
    /// here.
    const TEXT: Reading = Reading {
        terminator: b'\n',
        text: true,
        word: Some(|c| c == '_' || c.is_alphanumeric()),
    };

    fn pattern(dice: &mut Dice, depth: usize) -> String {
        let mut out = String::new();
        for _ in 0..1 + dice.roll(3) {
            let atom = match dice.roll(8) {
                0 if depth > 0 => {
                    let (one, other) = (pattern(dice, depth - 1), pattern(dice, depth - 1));
                    format!("({one}|{other})")
                }
                1 if depth > 0 => format!("(?:{})", pattern(dice, depth - 1)),
                2 => {
                    out.push_str(dice.pick(&[
                        r"\b",
                        "^",
                        "$",
                        r"\B",
                        r"\b{start}",
                        r"\b{end-half}",
                    ]));
                    continue;
                }
                _ => dice
                    .pick(&["a", "b", "[ab]", ".", "é", "[aé]", "ab", "[^a]"])
                    .to_owned(),
            };
            let count = dice.pick(&[
                "", "", "{0,3}", "{2,5}", "{2,}", "*", "+", "?", "{3}", "{0,9}",
            ]);
            let lazy = dice.pick(&["", "", "?"]);
            out.push_str(&atom);
            out.push_str(count);
            out.push_str(if count.is_empty() { "" } else { lazy });
        }
        out
    }

    fn parse(pattern: &str) -> Hir {
        regex_syntax::ParserBuilder::new()
            .utf8(false)
            .multi_line(true)
            .build()
            .parse(pattern)
            .unwrap()
    }

    /// What `call` answers, given `steps` at a time.
    fn stepped<T>(steps: u64, mut call: impl FnMut(&mut u64) -> Step<T>) -> T {
        loop {
            if let Step::Done(answer) = call(&mut { steps }) {
                return answer;
            }
        }
    }

    #[test]
    fn a_search_answers_as_the_regular_engine_does() {
        let mut dice = Dice(2895);
        for round in 0..300 {
            let reading = if round % 2 == 0 { BYTES } else { TEXT };
            let pattern = pattern(&mut dice, 2);
            let hir = parse(&pattern);
            let counted = Counted::new(&hir, reading).unwrap();
            let regular = meta::Regex::builder()
                .configure(meta::Config::new().utf8_empty(reading.text))
                .syntax(syntax::Config::new().utf8(false).multi_line(true))
                .build(&pattern)
                .unwrap();
            let nfa = thompson::Compiler::new()
                .configure(thompson::Config::new().utf8(false))
                .build_from_hir(&hir)
                .unwrap();
            let longest = hybrid::dfa::DFA::builder()
                .configure(
                    hybrid::dfa::Config::new()
                        .match_kind(MatchKind::All)
                        .unicode_word_boundary(true),
                )
                .build_from_nfa(nfa)
                .unwrap();
            let mut cache = longest.create_cache();
            let mut search = Search::default();
            for _ in 0..8 {
                let units: &[&[u8]] = &[
                    b"a",
                    b"b",
                    "é".as_bytes(),
                    b" ",
                    b"a",
                    "🍐".as_bytes(),
                    b"\n",
                    b"\xff",
                ];
                let hay = dice.text(&units[..units.len() - usize::from(reading.text)], 13);
                let from = dice.roll(hay.len() + 1);
                let from = (from..).find(|&at| !reading.text || !splits_char(&hay, at));
                let from = from.unwrap();
                let to = hay.len();
                let want = regular
                    .find(Input::new(&hay).range(from..))
                    .map(|found| (found.start(), found.end()));
                let reach = want.map(|(start, _)| {
                    let input = Input::new(&hay).range(start..).anchored(Anchored::Yes);
                    let end = longest.try_search_fwd(&mut cache, &input);
                    // It gives up at a byte past ASCII beside a word's edge.
                    end.ok().map(|end| (start, end.unwrap().offset()))
                });
                for steps in [1, 7, u64::MAX] {
                    let told = format!(
                        "{pattern} over {} from {from}, {steps} steps",
                        hay.escape_ascii()
                    );
                    let mut find = |end| {
                        stepped(steps, |budget| {
                            counted.find(&mut search, &hay, from, to, end, budget)
                        })
                    };
                    assert_eq!(find(End::First), want, "{told}");
                    let start = want.map(|found| found.0);
                    assert_eq!(find(End::Any).map(|found| found.0), start, "{told}");
                    let far = find(End::Longest);
                    match reach {
                        None => assert_eq!(far, None, "{told}"),
                        Some(Some(reach)) => assert_eq!(far, Some(reach), "{told}"),
                        Some(None) => assert_eq!(far.map(|found| found.0), start, "{told}"),
                    }
                    let held = stepped(steps, |budget| {
                        counted.test(&mut search, &hay, from, to, budget)
                    });
                    assert_eq!(held, want.is_some(), "{told}");
                    if let Some((start, _)) = want {
                        let end = stepped(steps, |budget| {
                            counted.longest_at(&mut search, &hay, start, to, budget)
                        });
                        assert_eq!(end, far.map(|found| found.1), "{told}");
                    }
                }
            }
        }
    }

    /// A count costs what one place in the pattern does, however wide.
    #[test]
    fn a_wide_count_costs_no_more_than_a_narrow_one() {
        let text = format!("{}NEEDLE{}", "word ".repeat(2000), " more".repeat(2000));
        let spent = |pattern: &str, end| {
            let counted = Counted::new(&parse(pattern), TEXT).unwrap();
            let mut left = u64::MAX;
            let to = text.len();
            let mut search = Search::default();
            let found = counted.find(&mut search, text.as_bytes(), 0, to, end, &mut left);
            assert!(matches!(found, Step::Done(Some(_))), "{pattern}");
            u64::MAX - left
        };
        for end in [End::First, End::Longest] {
            let narrow = spent(r"[\w ]{0,9}(NEEDLE|other)[\w ]{0,9}", end);
            let wide = spent(r"[\w ]{0,9000}(NEEDLE|other)[\w ]{0,9000}", end);
            assert!(narrow < text.len() as u64 * 2, "{narrow}");
            assert!(wide < text.len() as u64 * 16, "{wide}");
        }
    }

    #[test]
    fn a_pattern_past_the_limit_or_of_two_minds_is_left_to_another_engine() {
        assert!(Counted::new(&parse("(ab|cd){0,60000}"), BYTES).is_none());
        assert!(Counted::new(&parse("(a{0,32767}b){200}"), BYTES).is_none());
        assert!(Counted::new(&parse("(a{0,32767}b){60}"), BYTES).is_some());
        assert!(Counted::new(&parse(r"[aé](?-u:\xff)"), BYTES).is_none());
        assert!(Counted::new(&parse(r"a(?-u:\xff)"), BYTES).is_some());
    }
}
