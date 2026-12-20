use std::ops::Range;

use memchr::{memchr2, memmem};
use regex_syntax::hir::{Class, Hir, HirKind};

use super::backtrack::{unit_at, unit_before};
use super::class::Members;
use super::parse::Unit;
use super::step::{STEPS, Step};

/// A mandatory substring and fixed runs around it. Checking outwards from
/// a candidate avoids building a DFA state for every possible alignment.
/// Each run consumes a fixed number of units, so candidate order is match
/// order even when the UTF-8 byte widths differ.
pub(crate) struct Literal {
    anchor: Anchor,
    left: Vec<Run>,
    right: Vec<Run>,
}

enum Anchor {
    Text(Box<memmem::Finder<'static>>),
    Pair(u8, u8),
}

enum Run {
    Text(Box<[u8]>),
    Units(Members, usize),
}

impl Run {
    fn new(hir: &Hir) -> Option<Self> {
        let (atom, count) = match hir.kind() {
            HirKind::Literal(text) => return Some(Self::Text(text.0.clone())),
            HirKind::Repetition(r) if r.max == Some(r.min) => (&*r.sub, r.min as usize),
            _ => (hir, 1),
        };
        let units = match atom.kind() {
            HirKind::Class(Class::Unicode(c)) => Members::Chars(c.clone()),
            HirKind::Class(Class::Bytes(c)) => Members::Bytes(c.clone()),
            _ => return None,
        };
        Some(Self::Units(units, count))
    }

    fn cost(&self) -> usize {
        match self {
            Self::Text(text) => text.len(),
            Self::Units(_, count) => *count,
        }
    }
}

impl Anchor {
    fn choose(parts: &[Hir]) -> Option<(usize, Self)> {
        if let Some((at, bytes)) = parts
            .iter()
            .enumerate()
            .filter_map(|(at, part)| match part.kind() {
                HirKind::Literal(text) if !text.0.is_empty() => Some((at, &text.0)),
                _ => None,
            })
            .max_by_key(|(_, text)| text.len())
        {
            let finder = memmem::Finder::new(bytes).into_owned();
            return Some((at, Self::Text(Box::new(finder))));
        }
        // Folding can turn every letter of a literal into a two-way class.
        // Only use a pair when it covers the entire class in a single byte.
        parts.iter().enumerate().find_map(|(at, part)| {
            let (a, b) = match part.kind() {
                HirKind::Class(Class::Unicode(c)) => {
                    let [a, b] = c.ranges() else { return None };
                    if a.start() != a.end() || b.start() != b.end() || !b.end().is_ascii() {
                        return None;
                    }
                    (a.start() as u8, b.start() as u8)
                }
                HirKind::Class(Class::Bytes(c)) => {
                    let [a, b] = c.ranges() else { return None };
                    if a.start() != a.end() || b.start() != b.end() {
                        return None;
                    }
                    (a.start(), b.start())
                }
                _ => return None,
            };
            Some((at, Self::Pair(a, b)))
        })
    }

    fn len(&self) -> usize {
        match self {
            Self::Text(finder) => finder.needle().len(),
            Self::Pair(_, _) => 1,
        }
    }

    fn find(&self, hay: &[u8]) -> Option<usize> {
        match self {
            Self::Text(finder) => finder.find(hay),
            Self::Pair(a, b) => memchr2(*a, *b, hay),
        }
    }
}

impl Literal {
    pub(crate) fn perl(compiled: &crate::utils::pcre::Pcre) -> Option<Box<Self>> {
        let literal = Self::new(&compiled.counted_hir()?)?;
        literal.plain().is_none().then(|| Box::new(literal))
    }

    pub(crate) fn new(hir: &Hir) -> Option<Self> {
        let parts = match hir.kind() {
            HirKind::Literal(_) => std::slice::from_ref(hir),
            HirKind::Concat(parts)
                if parts
                    .iter()
                    .any(|p| matches!(p.kind(), HirKind::Repetition(_))) =>
            {
                parts.as_slice()
            }
            _ => return None,
        };
        let (at, anchor) = Anchor::choose(parts)?;
        let left = parts[..at]
            .iter()
            .rev()
            .map(Run::new)
            .collect::<Option<Vec<_>>>()?;
        let right = parts[at + 1..]
            .iter()
            .map(Run::new)
            .collect::<Option<Vec<_>>>()?;
        let cost = left
            .iter()
            .chain(&right)
            .try_fold(anchor.len(), |n, r| n.checked_add(r.cost()))?;
        // Keep the scratch space bounded even for large expressions.
        if cost > STEPS as usize {
            return None;
        }
        Some(Self {
            anchor,
            left,
            right,
        })
    }

    pub(crate) fn plain(&self) -> Option<&memmem::Finder<'static>> {
        match &self.anchor {
            Anchor::Text(finder) if self.left.is_empty() && self.right.is_empty() => Some(finder),
            _ => None,
        }
    }

    pub(crate) fn find(
        &self,
        resume: &mut Option<Cursor>,
        hay: &[u8],
        from: usize,
        to: usize,
        budget: &mut u64,
    ) -> Step<Option<(usize, usize)>> {
        let mut cursor = resume.take().unwrap_or(Cursor {
            pos: from,
            ..Cursor::default()
        });
        let overlap = self.anchor.len() - 1;
        while cursor.pos < to {
            if *budget == 0 {
                *resume = Some(cursor);
                return Step::Paused;
            }
            if cursor.span.is_empty() {
                let pos = cursor.pos;
                let room = usize::try_from(*budget).unwrap_or(usize::MAX);
                let edge = to.min(pos.saturating_add(room).saturating_add(overlap));
                let Some(offset) = self.anchor.find(&hay[pos..edge]) else {
                    *budget = budget.saturating_sub((edge - pos) as u64);
                    if edge == to {
                        break;
                    }
                    cursor.pos = edge - overlap;
                    continue;
                };
                *budget = budget.saturating_sub((offset + self.anchor.len()) as u64);
                cursor.pos += offset;
                cursor.span = cursor.pos..cursor.pos + self.anchor.len();
                cursor.run = 0;
                cursor
                    .windows
                    .resize_with(self.left.len() + self.right.len(), Window::default);
            }
            while cursor.run < cursor.windows.len() {
                let i = cursor.run;
                let left = i < self.left.len();
                let (run, edge) = if left {
                    (&self.left[i], &mut cursor.span.start)
                } else {
                    (&self.right[i - self.left.len()], &mut cursor.span.end)
                };
                match cursor.windows[i].check(run, left, *edge, hay, from..to, budget) {
                    Step::Paused => {
                        *resume = Some(cursor);
                        return Step::Paused;
                    }
                    Step::Done(None) => break,
                    Step::Done(Some(next)) => *edge = next,
                }
                cursor.run += 1;
            }
            if cursor.run == cursor.windows.len() {
                return Step::Done(Some((cursor.span.start, cursor.span.end)));
            }
            cursor.span = 0..0;
            cursor.pos += 1;
        }
        Step::Done(None)
    }
}

#[derive(Default)]
pub(crate) struct Cursor {
    pos: usize,
    span: Range<usize>,
    run: usize,
    windows: Vec<Window>,
}

/// A contiguous stretch already verified against one class. Slide it by
/// whole units as the anchor moves, retaining overlaps even across polls.
/// Only offsets and a count are needed, including for variable-width UTF-8.
#[derive(Default)]
struct Window {
    start: usize,
    end: usize,
    len: usize,
}

impl Window {
    fn check(
        &mut self,
        run: &Run,
        left: bool,
        edge: usize,
        hay: &[u8],
        bounds: Range<usize>,
        budget: &mut u64,
    ) -> Step<Option<usize>> {
        let (units, count) = match run {
            Run::Text(text) => {
                if *budget == 0 {
                    return Step::Paused;
                }
                *budget = budget.saturating_sub(text.len() as u64);
                return Step::Done(if left {
                    hay[bounds.start..edge]
                        .ends_with(text)
                        .then(|| edge - text.len())
                } else {
                    hay[edge..bounds.end]
                        .starts_with(text)
                        .then(|| edge + text.len())
                });
            }
            Run::Units(units, count) => (units, *count),
        };
        let utf8 = matches!(units, Members::Chars(_));
        if self.len == 0
            || edge < self.start
            || (!left && edge >= self.end)
            || (left && (edge < self.end || edge - self.end > count))
        {
            *self = Self {
                start: edge,
                end: edge,
                len: 0,
            };
        }
        // Bring the end of a prefix up to the new anchor. If the gap
        // contains a mismatch, only the suffix after it can still match.
        while left && self.end < edge {
            if *budget == 0 {
                return Step::Paused;
            }
            *budget -= 1;
            let (unit, width) = unit_at(hay, self.end, edge, utf8).unwrap();
            self.end += width;
            if units.contains(unit) {
                self.len += 1;
            } else {
                self.start = self.end;
                self.len = 0;
            }
        }
        while (left && self.len > count) || (!left && self.start < edge) {
            if *budget == 0 {
                return Step::Paused;
            }
            *budget -= 1;
            let (_, width) = unit_at(hay, self.start, self.end, utf8).unwrap();
            self.start += width;
            self.len -= 1;
        }
        if !left && self.start != edge {
            return Step::Done(None);
        }
        while self.len < count {
            if *budget == 0 {
                return Step::Paused;
            }
            *budget -= 1;
            if left {
                let Some(unit) = unit_before(hay, bounds.start, self.start, utf8) else {
                    return Step::Done(None);
                };
                if !units.contains(unit) {
                    return Step::Done(None);
                }
                self.start -= match unit {
                    Unit::Byte(_) => 1,
                    Unit::Char(c) => c.len_utf8(),
                };
            } else {
                let Some((unit, width)) = unit_at(hay, self.end, bounds.end, utf8) else {
                    return Step::Done(None);
                };
                if !units.contains(unit) {
                    return Step::Done(None);
                }
                self.end += width;
            }
            self.len += 1;
        }
        Step::Done(Some(if left { self.start } else { self.end }))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn overlapping_candidates_share_verified_units_and_charge_only_work_done() {
        for (pattern, text) in [
            ("[ab]{10000}a[cd]", "a".repeat(60_000)),
            ("[cd]a[ab]{10000}", "a".repeat(60_000)),
            ("b[ab]{30000}", "bc".repeat(30_000)),
            ("[aé]{1200}a[cd]", "aé".repeat(20_000)),
        ] {
            let hir = regex_syntax::parse(pattern).unwrap();
            let literal = Literal::new(&hir).unwrap();
            let hay = text.as_bytes();
            let mut cursor = None;
            let mut budget = 6 * hay.len() as u64;
            assert_eq!(
                literal.find(&mut cursor, hay, 0, hay.len(), &mut budget),
                Step::Done(None),
                "{pattern}"
            );
        }
    }

    #[test]
    fn every_unit_can_pause_even_inside_a_successful_run() {
        for (pattern, text) in [
            ("a[ab]{2000}c", format!("{}c", "a".repeat(2048))),
            ("[aé]{3}a[éab]{2}az", "éaaaéaaéaaz".into()),
            ("[αb]{2}b[αb]{3}z", "αbαbbαbbz".into()),
            ("(?i).{2}xy.{2}", "αxYxY🐚xY🙂xY".into()),
        ] {
            let hay = text.as_bytes();
            let literal = Literal::new(&regex_syntax::parse(pattern).unwrap()).unwrap();
            let expected = regex_automata::meta::Regex::new(pattern)
                .unwrap()
                .find(hay)
                .map(|m| (m.start(), m.end()));
            assert!(expected.is_some(), "{pattern}");
            let mut cursor = None;
            let mut pauses = 0;
            loop {
                match literal.find(&mut cursor, hay, 0, hay.len(), &mut 1) {
                    Step::Paused => {
                        pauses += 1;
                        assert!(pauses < hay.len() * 10);
                    }
                    Step::Done(found) => {
                        assert_eq!(found, expected, "{pattern}");
                        assert!(pauses > 0 && cursor.is_none());
                        break;
                    }
                }
            }
        }
    }

    #[test]
    fn sliding_runs_agree_with_the_regular_engine_on_subranges() {
        for pattern in [
            "[aé]{2}a[éa]{2}",
            ".{2}a[ab]{2}b",
            "(?i)[ab]{2}ab",
            "a[ab]{2}b[éa]{2}",
        ] {
            let literal = Literal::new(&regex_syntax::parse(pattern).unwrap()).unwrap();
            let reference = regex_automata::meta::Regex::new(pattern).unwrap();
            for mut index in 0..2187 {
                let mut subject = String::from("a");
                for _ in 0..7 {
                    subject.push(['a', 'é', 'b'][index % 3]);
                    index /= 3;
                }
                subject.push('b');
                let bytes = subject.as_bytes();
                let end = bytes.len() - 1;
                let expected = reference
                    .find(regex_automata::Input::new(bytes).span(1..end))
                    .map(|m| (m.start(), m.end()));
                let mut cursor = None;
                let mut result = Step::Paused;
                for _ in 0..64 {
                    result = literal.find(&mut cursor, bytes, 1, end, &mut 2);
                    if result != Step::Paused {
                        break;
                    }
                }
                assert_eq!(result, Step::Done(expected), "{pattern} {subject}");
            }
        }
    }
}
