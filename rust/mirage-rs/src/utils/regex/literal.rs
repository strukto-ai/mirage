use memchr::memmem;
use regex_syntax::hir::{Class, Hir, HirKind};

use super::Step;
use super::backtrack::{unit_at, unit_before};
use super::class::Members;
use super::parse::Unit;

/// A required literal with a fixed number of units on each side. Candidate
/// order is match order even when the units have different UTF-8 widths.
/// Checking the two runs directly avoids constructing a DFA state for
/// every possible alignment of a large counted class with the literal.
pub(crate) struct Literal {
    finder: memmem::Finder<'static>,
    left: Option<Run>,
    right: Option<Run>,
}

struct Run {
    units: Members,
    count: usize,
}

impl Run {
    fn new(hir: &Hir) -> Option<Self> {
        let (atom, count) = match hir.kind() {
            HirKind::Repetition(r) if r.max == Some(r.min) => (&*r.sub, r.min as usize),
            _ => (hir, 1),
        };
        let units = match atom.kind() {
            HirKind::Class(Class::Unicode(c)) => Members::Chars(c.clone()),
            HirKind::Class(Class::Bytes(c)) => Members::Bytes(c.clone()),
            _ => return None,
        };
        Some(Self { units, count })
    }
}

impl Literal {
    pub(crate) fn new(hir: &Hir) -> Option<Self> {
        let parts = match hir.kind() {
            HirKind::Concat(parts) => parts.as_slice(),
            _ => std::slice::from_ref(hir),
        };
        let at = parts
            .iter()
            .position(|part| matches!(part.kind(), HirKind::Literal(_)))?;
        let HirKind::Literal(bytes) = parts[at].kind() else {
            return None;
        };
        if bytes.0.is_empty() || at > 1 || parts.len() - at > 2 {
            return None;
        }
        let left = if at == 0 {
            None
        } else {
            Some(Run::new(&parts[0])?)
        };
        let right = if let Some(last) = parts.get(at + 1) {
            Some(Run::new(last)?)
        } else {
            None
        };
        Some(Self {
            finder: memmem::Finder::new(&bytes.0).into_owned(),
            left,
            right,
        })
    }

    pub(crate) fn plain(&self) -> Option<&memmem::Finder<'static>> {
        (self.left.is_none() && self.right.is_none()).then_some(&self.finder)
    }

    fn check(&self, hay: &[u8], from: usize, at: usize, to: usize) -> Option<(usize, usize)> {
        let mut start = at;
        let mut end = at + self.finder.needle().len();
        if let Some(run) = &self.left {
            let utf8 = matches!(run.units, Members::Chars(_));
            for _ in 0..run.count {
                let unit = unit_before(hay, from, start, utf8)?;
                if !run.units.contains(unit) {
                    return None;
                }
                start -= match unit {
                    Unit::Byte(_) => 1,
                    Unit::Char(c) => c.len_utf8(),
                };
            }
        }
        if let Some(run) = &self.right {
            let utf8 = matches!(run.units, Members::Chars(_));
            for _ in 0..run.count {
                let (unit, len) = unit_at(hay, end, to, utf8)?;
                if !run.units.contains(unit) {
                    return None;
                }
                end += len;
            }
        }
        Some((start, end))
    }

    pub(crate) fn find(
        &self,
        resume: &mut Option<usize>,
        hay: &[u8],
        from: usize,
        to: usize,
        budget: &mut u64,
    ) -> Step<Option<(usize, usize)>> {
        let mut pos = resume.take().unwrap_or(from);
        let overlap = self.finder.needle().len() - 1;
        while pos < to {
            if *budget == 0 {
                *resume = Some(pos);
                return Step::Paused;
            }
            let room = usize::try_from(*budget).unwrap_or(usize::MAX);
            let edge = to.min(pos.saturating_add(room).saturating_add(overlap));
            let Some(offset) = self.finder.find(&hay[pos..edge]) else {
                *budget = budget.saturating_sub((edge - pos) as u64);
                if edge == to {
                    break;
                }
                pos = edge - overlap;
                continue;
            };
            let at = pos + offset;
            let cost = offset
                + self.finder.needle().len()
                + self.left.as_ref().map_or(0, |r| r.count)
                + self.right.as_ref().map_or(0, |r| r.count);
            *budget = budget.saturating_sub(cost as u64);
            if let Some(span) = self.check(hay, from, at, to) {
                return Step::Done(Some(span));
            }
            pos = at + 1;
        }
        Step::Done(None)
    }
}
