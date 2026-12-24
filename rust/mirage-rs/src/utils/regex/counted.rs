use std::cmp::Reverse;
use std::collections::{BTreeMap, HashSet, VecDeque};

use regex_automata::util::look::{self, LookMatcher};
use regex_automata::util::prefilter::Prefilter;
use regex_automata::{MatchKind, Span};
use regex_syntax::hir::literal::Extractor;
use regex_syntax::hir::{Class, Hir, HirKind, Look, Repetition};

use super::backtrack::{splits_char, unit_at, unit_before};
use super::beginnings::Beginnings;
use super::branches::{Edge, Few, Part, Way, tree};
use super::hir::parts;
use super::parse::Unit;
use super::step::Step;
use crate::utils::width::in_ranges;

/// The most instructions a pattern may take, and a search 32 bytes for each:
/// a list of some 29,000 UUIDs.
const SIZE_LIMIT: usize = 1 << 20;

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

/// How many of the last sets, and of the last ends of an alternation's
/// alternatives, one more is compared with, to share what is the same.
const RECENT: usize = 16;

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
    /// Which of two matches the pattern prefers is asked for (`End::First`).
    pub(crate) preferred: bool,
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
    /// One unit, and a table of where each goes on.
    Table(u32),
    Run(u32),
    Look(Look, u32),
    /// Either way, the first preferred.
    Split(u32, u32),
    Match,
}

/// `min` to `max` units of a set, more of them first when `greedy`, then the
/// instruction to go on at.
#[derive(Clone, Copy)]
struct Run {
    set: u32,
    min: usize,
    max: usize,
    greedy: bool,
    next: u32,
}

/// The instruction to go on at after each unit that begins an alternative: a
/// bit for each ordinal below 256 that does, their instructions in the same
/// order, and the ordinals past them with theirs.
struct Table {
    low: [u64; 4],
    next: Vec<u32>,
    high: Vec<(u32, u32)>,
}

impl Table {
    #[inline(always)]
    fn after(&self, unit: u32) -> Option<u32> {
        let index = unit as usize / 64;
        let Some(&word) = self.low.get(index) else {
            let at = self.high.binary_search_by_key(&unit, |each| each.0).ok()?;
            return Some(self.high[at].1);
        };
        let bit = 1u64 << (unit % 64);
        if word & bit == 0 {
            return None;
        }
        let below = self.low[..index].iter().map(|word| word.count_ones());
        let at = below.sum::<u32>() + (word & (bit - 1)).count_ones();
        Some(self.next[at as usize])
    }
}

/// What finds the next place that every match has to have one like.
enum Finder {
    Literals(Prefilter),
    Beginnings(Beginnings),
}

/// Literals one of which every match holds, or what every match begins one
/// part with, and the most bytes a match can have before that; None when
/// there is no bound.
struct Needed {
    finder: Finder,
    before: Option<usize>,
}

/// A pattern as instructions over units, the characters of a UTF-8 subject
/// or its bytes, where a set repeated counts its units rather than being
/// written out once for each. An automaton takes a state for each count, so
/// a wide one (`.{0,3000}`) needs more of them than a cache holds. Here a
/// unit costs one step for each place in the pattern that a match in
/// progress can be at, however wide its counts, and alternatives that begin
/// alike are at one place until they part, however many there are. A search
/// can stop between any two units and go on later.
pub(crate) struct Counted {
    insts: Vec<Inst>,
    sets: Vec<Set>,
    tables: Vec<Table>,
    runs: Vec<Run>,
    start: u32,
    /// Where a search for the match the pattern prefers starts: alternatives
    /// may have changed places on the way from `start`.
    preferred: u32,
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
    /// The sets of a few units, by those.
    few: BTreeMap<Few, u32>,
    tables: Vec<Table>,
    runs: Vec<Run>,
    /// The matches in progress the runs so far may count for.
    counted: usize,
    chars: bool,
    /// Alternatives keep the order they are preferred in.
    strict: bool,
    /// Some of them changed places.
    moved: bool,
}

/// An expression some alternative goes on with, where it goes on after it,
/// and the instruction it begins at.
type Tail<'a> = (&'a Hir, u32, u32);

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
        let recent = self.sets.len().saturating_sub(RECENT);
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
            HirKind::Alternation(alternatives) => self.branch(alternatives, next),
            HirKind::Repetition(repetition) => self.repeat(repetition, next),
        }
    }

    /// Compile alternatives, the preferred first, as the tree they make.
    fn branch(&mut self, alternatives: &[Hir], next: u32) -> Option<u32> {
        let mut parts = Vec::new();
        let mut ends = Vec::with_capacity(alternatives.len());
        for alternative in alternatives {
            self.flatten(alternative, &mut parts)?;
            ends.push(parts.len());
        }
        let mut at = 0;
        let ways = ends.into_iter().map(|end| {
            let from = std::mem::replace(&mut at, end);
            &parts[from..end]
        });
        let (nodes, moved) = tree(ways.collect(), self.strict);
        self.moved |= moved;
        let mut entries = vec![next; nodes.len()];
        let mut tails = Vec::new();
        for (index, node) in nodes.iter().enumerate().rev() {
            let ways = node.ways.iter().map(|way| match way {
                Way::End => Some(next),
                Way::Units(edges) => self.table(edges, &entries),
                Way::To(node) => Some(entries[*node]),
            });
            let mut ways = ways.collect::<Option<Vec<u32>>>()?;
            if ways.len() > 1 {
                let mut seen = HashSet::new();
                ways.retain(|way| seen.insert(*way));
            }
            let last = ways.pop()?;
            let entry = ways
                .iter()
                .rev()
                .try_fold(last, |rest, &way| self.push(Inst::Split(way, rest)))?;
            entries[index] = self.sequence(node.shared, entry, &mut tails)?;
        }
        entries.first().copied()
    }

    /// What `hir` is the sequence of, its groups aside.
    fn flatten<'a>(&self, hir: &'a Hir, out: &mut Vec<Part<'a>>) -> Option<()> {
        let mut items = Vec::new();
        parts(hir, &mut items);
        for item in items {
            match item.kind() {
                HirKind::Empty => {}
                HirKind::Literal(literal) => {
                    let units = self.units(&literal.0)?.into_iter();
                    out.extend(units.map(|unit| Part::Unit(Few::one(unit))));
                }
                HirKind::Class(Class::Bytes(class)) if self.chars && !class.is_ascii() => {
                    return None;
                }
                HirKind::Class(class) => {
                    out.push(Few::of(class).map_or(Part::Other(item), Part::Unit));
                }
                _ => out.push(Part::Other(item)),
            }
        }
        Some(())
    }

    /// The instruction that goes on where the next unit tells.
    fn table(&mut self, edges: &[Edge], entries: &[u32]) -> Option<u32> {
        if let [edge] = edges {
            return self.push(Inst::Unit(edge.unit, entries[edge.to]));
        }
        let mut table = Table {
            low: [0; 4],
            next: Vec::new(),
            high: Vec::new(),
        };
        for edge in edges {
            let next = entries[edge.to];
            match table.low.get_mut(edge.unit as usize / 64) {
                Some(word) => {
                    *word |= 1 << (edge.unit % 64);
                    table.next.push(next);
                }
                None => table.high.push((edge.unit, next)),
            }
        }
        self.tables.push(table);
        self.push(Inst::Table(u32::try_from(self.tables.len() - 1).ok()?))
    }

    /// Compile one part after another to go on at `next`. Alternatives often
    /// end alike, and `tails` lets those that do go on at one place.
    fn sequence<'a>(
        &mut self,
        parts: &[Part<'a>],
        next: u32,
        tails: &mut Vec<Tail<'a>>,
    ) -> Option<u32> {
        parts.iter().rev().try_fold(next, |next, part| match part {
            Part::Unit(few) => match few.units() {
                [unit] => self.push(Inst::Unit(*unit, next)),
                units => {
                    let set = match self.few.get(few) {
                        Some(set) => *set,
                        None => {
                            self.sets
                                .push(Set::new(units.iter().map(|unit| (*unit, *unit))));
                            let set = u32::try_from(self.sets.len() - 1).ok()?;
                            self.few.insert(*few, set);
                            set
                        }
                    };
                    self.push(Inst::Set(set, next))
                }
            },
            Part::Other(hir) => {
                let recent = tails.iter().rev().take(RECENT);
                for &(tail, after, entry) in recent {
                    if after == next && tail == *hir {
                        return Some(entry);
                    }
                }
                let entry = self.emit(hir, next)?;
                tails.push((hir, next, entry));
                Some(entry)
            }
        })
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
            self.counted = self.counted.saturating_add(max.unwrap_or(*min) as usize);
            if self.counted > COUNTED {
                return None;
            }
            self.runs.push(Run {
                set,
                min: *min as usize,
                max: max.map_or(ENDLESS, |max| max as usize),
                greedy: *greedy,
                next,
            });
            return self.push(Inst::Run(u32::try_from(self.runs.len() - 1).ok()?));
        }
        let mut entry = match max {
            Some(max) => {
                let mut entry = next;
                for left in (*min + 1..=*max).rev() {
                    let more = self.copy(sub, entry, left)?;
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
        for left in (1..=copies).rev() {
            entry = self.copy(sub, entry, left)?;
        }
        Some(entry)
    }

    /// Compile the first of `copies` left of an expression. All of them take
    /// as much room, so one tells whether they fit.
    fn copy(&mut self, hir: &Hir, next: u32, copies: u32) -> Option<u32> {
        let from = self.insts.len();
        let entry = self.emit(hir, next)?;
        let rest = (self.insts.len() - from).saturating_mul(copies as usize - 1);
        (self.insts.len().saturating_add(rest) <= SIZE_LIMIT).then_some(entry)
    }
}

impl Needed {
    /// The most telling literals a part of `hir` starts with, the longest
    /// and then the fewest, where a fast search finds them. For too many of
    /// them, what one of their alternation can begin with.
    fn of(hir: &Hir) -> Option<Needed> {
        let mut sequence = Vec::new();
        parts(hir, &mut sequence);
        let mut before = Some(0usize);
        let mut best = None;
        let mut many = Vec::new();
        for part in sequence {
            if matches!(part.kind(), HirKind::Alternation(_)) {
                many.push((part, before));
            }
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
                    let finder = Finder::Literals(literals);
                    best = Some((rank, Needed { finder, before }));
                }
            }
            before = before
                .zip(part.properties().maximum_len())
                .and_then(|(before, len)| before.checked_add(len));
        }
        best.map(|(_, needed)| needed).or_else(|| {
            many.into_iter().find_map(|(part, before)| {
                let finder = Finder::Beginnings(Beginnings::of(part)?);
                Some(Needed { finder, before })
            })
        })
    }

    /// The next place at or after `at`, or `ENDLESS` when there is none, or
    /// one it has read as far as when `room` bytes hold none.
    fn next(&self, hay: &[u8], at: usize, to: usize, room: usize) -> usize {
        let (found, edge) = match &self.finder {
            Finder::Literals(literals) => {
                let longest = literals.max_needle_len();
                let edge = to.min(at.saturating_add(room).saturating_add(longest));
                let found = literals.find(hay, Span::from(at..edge));
                // Past this a longer one may begin that the edge cuts off.
                let read = if edge == to { to } else { edge - longest };
                let found = found.map(|found| found.start);
                (found.filter(|found| *found <= read), read)
            }
            Finder::Beginnings(beginnings) => {
                let edge = to.min(at.saturating_add(room));
                (beginnings.find(hay, at, edge, to), edge)
            }
        };
        found.unwrap_or(if edge == to { ENDLESS } else { edge })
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
            few: BTreeMap::new(),
            tables: Vec::new(),
            runs: Vec::new(),
            counted: 0,
            chars,
            strict: false,
            moved: false,
        };
        let start = compiler.emit(hir, 0)?;
        let mut preferred = start;
        if compiler.moved && reading.preferred {
            compiler.strict = true;
            compiler.counted = 0;
            preferred = compiler.emit(hir, 0)?;
        }
        let mut looks = LookMatcher::new();
        looks.set_line_terminator(reading.terminator);
        Some(Counted {
            insts: compiler.insts,
            sets: compiler.sets,
            tables: compiler.tables,
            runs: compiler.runs,
            start,
            preferred,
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
        debug_assert!(self.reading.preferred || end != End::First);
        if !search.going {
            search.begin(self, from, end == End::Longest);
        }
        if !search.ordered {
            if search.leftmost(self, hay, to, false, budget) == Step::Paused {
                return Step::Paused;
            }
            match search.found {
                Some((start, _)) if end == End::First && search.rivals => {
                    search.order(self, hay, start);
                }
                found => {
                    search.going = false;
                    return Step::Done(found);
                }
            }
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

    /// Drop the matches that started at or after `limit`: whether one of
    /// them started there.
    fn forget(&mut self, limit: usize) -> bool {
        let mut there = false;
        let mut kept = |each: &(usize, usize)| {
            there |= each.1 == limit;
            each.1 < limit
        };
        self.young.retain(&mut kept);
        while self.ripe.back().is_some_and(|last| !kept(last)) {
            self.ripe.pop_back();
        }
        there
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
    /// Another match from the start of `found` was still in progress there:
    /// the pattern may prefer it.
    rivals: bool,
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
        for places in [&mut self.now, &mut self.next] {
            if places.start.len() > KEPT {
                *places = Places::default();
            }
        }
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
        self.runs.resize_with(program.runs.len(), Ages::default);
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
        self.rivals = false;
        self.steps = 0;
    }

    /// Follow a match that started at `start` from `inst` to each
    /// instruction that reads a unit at `at`.
    #[inline(always)]
    fn reach(&mut self, program: &Counted, hay: &[u8], inst: u32, start: usize, at: usize) {
        if start >= self.limit {
            self.rivals |= start == self.limit;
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
                    // What is left here is less preferred, unless ways on
                    // changed places.
                    let moved = program.preferred != program.start;
                    self.rivals = moved && !self.stack.is_empty();
                    let limit = if self.longest { start + 1 } else { start };
                    if limit < self.limit {
                        self.limit = limit;
                        for ages in &mut self.runs {
                            self.rivals |= ages.forget(limit);
                        }
                    }
                    if !self.longest {
                        self.stack.clear();
                    }
                }
                Inst::Run(run) => {
                    let Run { min, max, next, .. } = program.runs[run as usize];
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
                        self.rivals = true;
                        self.limit = at + usize::from(self.longest);
                        return;
                    }
                    Inst::Run(run) if program.runs[run as usize].min == 0 => {
                        stack.push(program.runs[run as usize].next);
                    }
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
            let place = needed.next(hay, at, to, room);
            *budget = budget.saturating_sub((place.min(to) - at) as u64);
            let first = match needed.before {
                _ if place == ENDLESS => ENDLESS,
                Some(before) => {
                    // Back to where the character there begins.
                    let first = place.saturating_sub(before).max(at);
                    let inside = |first: usize| first > at && hay[first] & 0xC0 == 0x80;
                    (0..3).fold(first, |first, _| first - usize::from(inside(first)))
                }
                None => at,
            };
            self.starts = (first, place);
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
            let Inst::Run(run) = program.insts[self.now.runs[index] as usize] else {
                continue;
            };
            let Run { set, min, max, .. } = program.runs[run as usize];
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
                Inst::Table(table) => match program.tables[table as usize].after(unit) {
                    Some(next) => next,
                    None => continue,
                },
                _ => continue,
            };
            let start = self.now.start[id as usize];
            self.reach(program, hay, next, start, at);
        }
        for index in 0..self.now.runs.len() {
            let id = self.now.runs[index];
            let Inst::Run(run) = program.insts[id as usize] else {
                continue;
            };
            let next = program.runs[run as usize].next;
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
        self.order.ripest.resize(program.runs.len(), (0, 0));
        self.order.visits.push(Visit::Go(program.preferred));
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
                Inst::Unit(..) | Inst::Set(..) | Inst::Table(_) => self.order.next.push((id, 0)),
                Inst::Look(look, next) => {
                    if program.look(look, hay, self.at) {
                        self.order.visits.push(Visit::Go(next));
                    }
                }
                Inst::Split(first, second) => {
                    self.order.visits.push(Visit::Go(second));
                    self.order.visits.push(Visit::Go(first));
                }
                Inst::Run(run) => self.count((id, self.units), program.runs[run as usize]),
            }
        }
        false
    }

    /// Go on with a thread in a run: with more units, past it, or both, in
    /// the order the run prefers.
    fn count(&mut self, thread: Thread, run: Run) {
        let units = self.units - thread.1;
        let more = (units < run.max).then_some(Visit::Keep(thread));
        let past = (units >= run.min).then_some(Visit::Go(run.next));
        let (first, second) = if run.greedy {
            (more, past)
        } else {
            (past, more)
        };
        self.order.visits.extend(second);
        self.order.visits.extend(first);
    }

    fn keep(&mut self, program: &Counted, thread: Thread) {
        let Inst::Run(run) = program.insts[thread.0 as usize] else {
            return;
        };
        let Run { min, max, .. } = program.runs[run as usize];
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
                    Inst::Table(table) => match program.tables[table as usize].after(unit) {
                        Some(next) => self.order.visits.push(Visit::Go(next)),
                        None => continue,
                    },
                    Inst::Run(run) => {
                        let run = program.runs[run as usize];
                        if !program.sets[run.set as usize].holds(unit) {
                            continue;
                        }
                        if run.min == 0 && run.max == ENDLESS {
                            // Any count is the same place as none.
                            self.order.visits.push(Visit::Go(thread.0));
                        } else {
                            self.count(thread, run);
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
        preferred: true,
    };

    /// The locale's words, which hold what UTS#18's do of the characters
    /// here.
    const TEXT: Reading = Reading {
        terminator: b'\n',
        text: true,
        word: Some(|c| c == '_' || c.is_alphanumeric()),
        preferred: true,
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

    /// Alternatives of which many begin or go on alike, and the two letters
    /// they are made of.
    fn list(dice: &mut Dice) -> (String, [&'static str; 2]) {
        let letters = dice.pick(&[["a", "b"], ["a", "b"], ["é", "a"], ["ж", "漢"]]);
        let [one, other] = letters;
        let edges = ["^", r"\b", "[ab]", ".?", "[^a]{2}"].map(String::from);
        let loops = [
            format!("{one}*"),
            format!("{other}?"),
            format!("({one}|{one}{other})"),
        ];
        let edges: Vec<&str> = edges.iter().chain(&loops).map(String::as_str).collect();
        let edges = ["", dice.pick(&edges), dice.pick(&edges)];
        let one = |dice: &mut Dice| {
            let mut word = |most: usize| -> String {
                let word = 0..dice.roll(most + 1);
                word.map(|_| dice.pick(&letters)).collect()
            };
            let words = [word(2), word(2), word(1)];
            let [begins, goes_on] = [dice.pick(&edges), dice.pick(&edges)];
            let ends = dice.pick(&["", "", "", ".*", r"\b", "$"]);
            format!(
                "{begins}{}{goes_on}{}{ends}{}",
                words[0], words[1], words[2]
            )
        };
        let mut ways: Vec<String> = (0..2 + dice.roll(9)).map(|_| one(dice)).collect();
        // Now and then more of them than a search for their literals takes.
        let more = dice.pick(&[0, 0, 300]);
        ways.extend((0..more).map(|other| format!("z{other}")));
        let case = dice.pick(&["", "", "?i:"]);
        let after = dice.pick(&["", "", "b", "{1,2}", "*"]);
        (format!("({case}{}){after}", ways.join("|")), letters)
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
        let mut moved = 0;
        for round in 0..600 {
            let reading = if round % 2 == 0 { BYTES } else { TEXT };
            let (pattern, letters) = if round % 4 < 2 {
                (pattern(&mut dice, 2), ["a", "b"])
            } else {
                list(&mut dice)
            };
            let [one, other] = letters.map(str::as_bytes);
            let hir = parse(&pattern);
            let counted = Counted::new(&hir, reading).unwrap();
            moved += usize::from(counted.preferred != counted.start);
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
                    one,
                    other,
                    "é".as_bytes(),
                    b" ",
                    one,
                    "🍐".as_bytes(),
                    b"\n",
                    "É".as_bytes(),
                    one,
                    other,
                    "A".as_bytes(),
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
        assert!((50..550).contains(&moved), "{moved}");
    }

    #[test]
    fn a_literal_found_as_the_steps_run_out_hides_no_longer_one() {
        let counted = Counted::new(&parse("xabcabcd|ca|^$"), BYTES).unwrap();
        let mut search = Search::default();
        for before in 0..24 {
            let hay = format!("{}xabcabcd", " ".repeat(before));
            for steps in 1..24 {
                let (hay, to) = (hay.as_bytes(), hay.len());
                let found = stepped(steps, |budget| {
                    counted.find(&mut search, hay, 0, to, End::First, budget)
                });
                assert_eq!(found, Some((before, to)), "{steps} steps");
            }
        }
    }

    /// In each of these one thing alone lets ways change places: one passed
    /// by, a beginning that can end in two places, and an end left behind.
    #[test]
    fn alternatives_that_change_places_are_preferred_in_their_order() {
        for (pattern, hay) in [("x|a+|ab", "ab"), ("xa?a|xa?b|c", "xab"), ("^ab|b|^", "b")] {
            let hir = parse(pattern);
            let counted = Counted::new(&hir, BYTES).unwrap();
            assert_ne!(counted.preferred, counted.start, "{pattern}");
            let regular = meta::Regex::new(pattern).unwrap();
            let want = regular.find(hay).map(|found| (found.start(), found.end()));
            let (mut search, mut left) = (Search::default(), u64::MAX);
            let (hay, to) = (hay.as_bytes(), hay.len());
            let found = counted.find(&mut search, hay, 0, to, End::First, &mut left);
            assert!(found == Step::Done(want), "{pattern}");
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

    /// So does a list, however long: whether or not a few bytes tell where
    /// one of it could begin, and however they go on.
    #[test]
    fn a_long_list_costs_no_more_than_a_short_one() {
        let mut dice = Dice(20_000);
        let mut word = || {
            let letter = |_| char::from(b'a' + dice.roll(26) as u8);
            (0..8).map(letter).collect::<String>()
        };
        let words: Vec<String> = (0..5000).map(|_| word()).collect();
        let mut text: Vec<String> = (0..2000).map(|_| word()).collect();
        text[1000] = words[25].clone();
        let text = text.join(" ");
        let spent = |count: usize, around: [&str; 3], end| {
            let [before, after, other] = around;
            let list: Vec<String> = words[..count]
                .iter()
                .map(|word| format!("{before}{word}{after}"))
                .collect();
            let counted = Counted::new(&parse(&format!("{}{other}", list.join("|"))), TEXT);
            let mut left = u64::MAX;
            let (mut search, counted) = (Search::default(), counted.unwrap());
            let hay = text.as_bytes();
            let found = counted.find(&mut search, hay, 0, hay.len(), end, &mut left);
            assert!(matches!(found, Step::Done(Some((8999.., _)))), "{around:?}");
            let steps = u64::MAX - left;
            // What a search that takes room for each word gives back, the
            // next one takes again.
            search.release();
            assert!(search.now.start.len() <= KEPT && search.next.start.len() <= KEPT);
            let again = counted.find(&mut search, hay, 0, hay.len(), end, &mut left);
            assert!(again == found, "{around:?}");
            steps
        };
        for end in [End::First, End::Longest] {
            for around in [
                ["", "", ""],
                [r"\b", r"\b", ""],
                ["", "[a-z]*", ""],
                ["(?i:", ")", ""],
                ["", "", "|[0-9]+x"],
                ["(?i:", ")", "|[0-9]+x"],
                ["", "", "|^77|8x"],
                ["^77|", "", ""],
                [".?", "", ""],
            ] {
                let (few, many) = (spent(50, around, end), spent(5000, around, end));
                assert!(many < few * 4, "{around:?}: {few} steps, then {many}");
                assert!(many < 9000 * 10, "{around:?}: {many}");
            }
        }
    }

    #[test]
    fn a_pattern_past_the_limit_or_of_two_minds_is_left_to_another_engine() {
        assert!(Counted::new(&parse("(abcdefg|hijklmn|opqrstu){0,60000}"), BYTES).is_none());
        assert!(Counted::new(&parse("(a{0,32767}b){200}"), BYTES).is_none());
        assert!(Counted::new(&parse("(a{0,32767}b){60}"), BYTES).is_some());
        assert!(Counted::new(&parse(r"[aé](?-u:\xff)"), BYTES).is_none());
        assert!(Counted::new(&parse(r"a(?-u:\xff)"), BYTES).is_some());
    }
}
