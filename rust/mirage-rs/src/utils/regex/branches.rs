use std::collections::BTreeMap;

use regex_syntax::hir::{Class, Hir};

use super::hir::unique_end;

/// The most units a class may hold and still be told from others by them:
/// as many as case folding makes of one letter.
const FEW: usize = 4;

/// How many of a node's last ways an alternative is compared with, to share
/// one of them.
const PASSED: usize = 16;

/// One unit, or any of a few, by their ordinals.
#[derive(Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
pub(super) struct Few {
    units: [u32; FEW],
    len: usize,
}

impl Few {
    pub(super) fn one(unit: u32) -> Few {
        let mut units = [0; FEW];
        units[0] = unit;
        Few { units, len: 1 }
    }

    /// The units of a class; None for one of more than a few, or of none.
    pub(super) fn of(class: &Class) -> Option<Few> {
        let mut few = Few {
            units: [0; FEW],
            len: 0,
        };
        let mut add = |from: u32, to: u32| {
            for unit in from..=to {
                *few.units.get_mut(few.len)? = unit;
                few.len += 1;
            }
            Some(())
        };
        match class {
            Class::Unicode(class) => class
                .ranges()
                .iter()
                .try_for_each(|range| add(range.start().into(), range.end().into()))?,
            Class::Bytes(class) => class
                .ranges()
                .iter()
                .try_for_each(|range| add(range.start().into(), range.end().into()))?,
        }
        (few.len > 0).then_some(few)
    }

    pub(super) fn units(&self) -> &[u32] {
        &self.units[..self.len]
    }
}

/// What an alternative is the sequence of.
#[derive(Clone, Copy, PartialEq)]
pub(super) enum Part<'a> {
    Unit(Few),
    Other(&'a Hir),
}

impl Part<'_> {
    /// Whether alternatives that begin with it can share it and stay in
    /// their order: from one place it reaches one other.
    fn keeps_order(&self) -> bool {
        match self {
            Part::Unit(_) => true,
            Part::Other(hir) => unique_end(hir),
        }
    }
}

/// A unit that leads to a node, and the few it is one of.
pub(super) struct Edge {
    pub(super) unit: u32,
    few: Few,
    pub(super) to: usize,
}

/// One way on from a node.
pub(super) enum Way<Edges = Vec<Edge>> {
    /// Past the alternation.
    End,
    /// To the node the next unit tells, the units in order.
    Units(Edges),
    To(usize),
}

/// Alternatives that begin alike: what all of them begin with, and the ways
/// they go on from there, the preferred first.
pub(super) struct Node<'a> {
    pub(super) shared: &'a [Part<'a>],
    pub(super) ways: Vec<Way>,
}

/// How many parts all of `group` begin with, and share with `strict` only
/// where that keeps their order.
fn alike(group: &[&[Part<'_>]], strict: bool) -> usize {
    let (first, rest) = group.split_first().expect("a node has an alternative");
    rest.iter().fold(first.len(), |len, each| {
        let same = first[..len].iter().zip(each.iter());
        same.take_while(|(one, other)| one == other && (!strict || one.keeps_order()))
            .count()
    })
}

/// The node that `few` leads to among `edges`, which is `fresh` where none
/// of its units leads anywhere yet; None where only some of them do.
fn join(edges: &mut BTreeMap<u32, Edge>, few: Few, fresh: usize) -> Option<usize> {
    if let Some(edge) = edges.get(&few.units[0])
        && edge.few == few
    {
        return Some(edge.to);
    }
    if few.units().iter().any(|unit| edges.contains_key(unit)) {
        return None;
    }
    let to = fresh;
    edges.extend(
        few.units()
            .iter()
            .map(|&unit| (unit, Edge { unit, few, to })),
    );
    Some(fresh)
}

/// The alternatives as a tree that parts where they do, so a search is at
/// one place for all that begin alike and one unit tells it which are left.
/// The first node is the root, and each comes before those it leads to.
///
/// Alternatives that begin with different units never both match, so they
/// are free to change places. With `strict` no others do, and which of two
/// matches is preferred stays as it was. Without it more of them share how
/// they begin; the answer then tells whether any others changed places.
pub(super) fn tree<'a>(alternatives: Vec<&'a [Part<'a>]>, strict: bool) -> (Vec<Node<'a>>, bool) {
    let mut groups = vec![alternatives];
    let mut nodes = Vec::new();
    let mut moved = false;
    while nodes.len() < groups.len() {
        let group = std::mem::take(&mut groups[nodes.len()]);
        let shared = &group[0][..alike(&group, strict)];
        moved |= group.len() > 1 && !shared.iter().all(Part::keeps_order);
        let mut ways: Vec<Way<BTreeMap<u32, Edge>>> = Vec::new();
        let mut ended = false;
        for alternative in group {
            let left = &alternative[shared.len()..];
            let Some(&part) = left.first() else {
                if !std::mem::replace(&mut ended, true) {
                    ways.push(Way::End);
                }
                continue;
            };
            let fresh = groups.len();
            let mut found = None;
            for (passed, way) in ways.iter_mut().rev().take(PASSED).enumerate() {
                let to = match (way, part) {
                    (Way::End, _) => break,
                    (Way::Units(edges), Part::Unit(few)) => join(edges, few, fresh),
                    (&mut Way::To(to), Part::Other(_)) if groups[to][0][0] == part => Some(to),
                    _ => None,
                };
                let keeps = passed == 0 && part.keeps_order();
                if let Some(to) = to.filter(|_| keeps || !strict) {
                    moved |= !keeps;
                    found = Some(to);
                    break;
                }
                if strict {
                    break;
                }
            }
            let to = found.unwrap_or_else(|| {
                ways.push(match part {
                    Part::Unit(few) => {
                        let mut edges = BTreeMap::new();
                        join(&mut edges, few, fresh);
                        Way::Units(edges)
                    }
                    Part::Other(_) => Way::To(fresh),
                });
                fresh
            });
            if to == fresh {
                groups.push(Vec::new());
            }
            groups[to].push(match part {
                Part::Unit(_) => &left[1..],
                Part::Other(_) => left,
            });
        }
        let ways = ways.into_iter().map(|way| match way {
            Way::End => Way::End,
            Way::Units(edges) => Way::Units(edges.into_values().collect()),
            Way::To(to) => Way::To(to),
        });
        let ways = ways.collect();
        nodes.push(Node { shared, ways });
    }
    (nodes, moved)
}
