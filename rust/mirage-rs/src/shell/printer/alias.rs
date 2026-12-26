use std::collections::{HashMap, HashSet, TryReserveError};
use std::ops::Range;

use crate::shell::parse::{Options, Tree, parse_with};

pub(super) struct Aliases<'a> {
    values: HashMap<&'a [u8], (usize, &'a [u8])>,
    options: Options,
}

impl<'a> Aliases<'a> {
    pub(super) fn new(pairs: &'a [(Vec<u8>, Vec<u8>)]) -> Self {
        let values = pairs
            .iter()
            .enumerate()
            .map(|(id, (name, value))| (name.as_slice(), (id, value.as_slice())))
            .collect();
        let options = Options {
            aliases: pairs.iter().map(|(name, _)| name.clone()).collect(),
            extglob: true,
        };
        Self { values, options }
    }

    pub(super) fn parse(&self, source: &[u8]) -> Tree {
        parse_with(source, &self.options)
    }

    pub(super) fn expand(
        &self,
        tree: &Tree,
        command: usize,
        owners: &Owners,
        guards: &mut Vec<Guard>,
    ) -> Result<Option<(Tree, Owners)>, TryReserveError> {
        if self.values.is_empty() {
            return Ok(None);
        }
        let Some(mut word) = tree
            .field(command, "name")
            .and_then(|name| tree.named_children(name).next())
        else {
            return Ok(None);
        };
        let mut seen = HashSet::new();
        let mut source = Vec::new();
        let mut expanded = Owners::default();
        let mut cursor = tree.span(command).start;
        let mut following = tree.children(command);
        while matches!(tree.kind(word), "word" | "number") {
            let Some(&(name, value)) = self.values.get(tree.text(word)) else {
                break;
            };
            let at = tree.span(word);
            let parent = owners.at(tree.offsets.at(at.start));
            if parent.is_some_and(|id| guards[id].contains(guards, name)) || !seen.insert(name) {
                break;
            }
            append_kept(&mut source, &mut expanded, tree, owners, cursor..at.start)?;
            let start = source.len();
            source.try_reserve(value.len())?;
            source.extend_from_slice(value);
            if !value.is_empty() {
                guards.try_reserve(1)?;
                let id = guards.len();
                guards.push(Guard { parent, name });
                expanded.add(start..source.len(), id)?;
            }
            cursor = at.end;
            if !matches!(value.last(), Some(b' ' | b'\t')) {
                break;
            }
            let Some(next) = following.find(|&next| tree.span(next).start >= cursor) else {
                break;
            };
            word = next;
        }
        if seen.is_empty() {
            return Ok(None);
        }
        append_kept(
            &mut source,
            &mut expanded,
            tree,
            owners,
            cursor..tree.span(command).end,
        )?;
        Ok(Some((self.parse(&source), expanded)))
    }
}

/// One shared guard for an inserted run, with indices into the active alias
/// contexts' arena. Ending a context releases its guards and their tree.
pub(super) struct Guard {
    parent: Option<usize>,
    name: usize,
}

impl Guard {
    fn contains(&self, guards: &[Self], name: usize) -> bool {
        let mut current = Some(self);
        while let Some(guard) = current {
            if guard.name == name {
                return true;
            }
            current = guard.parent.map(|id| &guards[id]);
        }
        false
    }
}

/// Guard runs in the input before the parser folds or moves any text.
#[derive(Default)]
pub(super) struct Owners(Vec<(Range<usize>, usize)>);

impl Owners {
    fn at(&self, index: usize) -> Option<usize> {
        let position = self.0.partition_point(|(range, _)| range.end <= index);
        self.0
            .get(position)
            .filter(|(range, _)| range.contains(&index))
            .map(|&(_, id)| id)
    }

    fn add(&mut self, range: Range<usize>, id: usize) -> Result<(), TryReserveError> {
        if let Some((last, old)) = self.0.last_mut() {
            if last.end == range.start && id == *old {
                last.end = range.end;
                return Ok(());
            }
        }
        self.0.try_reserve(1)?;
        self.0.push((range, id));
        Ok(())
    }
}

fn append_kept(
    source: &mut Vec<u8>,
    expanded: &mut Owners,
    tree: &Tree,
    owners: &Owners,
    range: Range<usize>,
) -> Result<(), TryReserveError> {
    if range.is_empty() {
        return Ok(());
    }
    let start = source.len();
    source.try_reserve(range.len())?;
    source.extend_from_slice(&tree.source[range.clone()]);
    if owners.0.is_empty() {
        return Ok(());
    }
    if tree.offsets.is_identity() {
        let first = owners
            .0
            .partition_point(|(owned, _)| owned.end <= range.start);
        for (owned, id) in &owners.0[first..] {
            if owned.start >= range.end {
                break;
            }
            let from = start + owned.start.saturating_sub(range.start);
            let to = start + (owned.end.min(range.end) - range.start);
            expanded.add(from..to, *id)?;
        }
        return Ok(());
    }
    for (offset, at) in range.enumerate() {
        if let Some(id) = owners.at(tree.offsets.at(at)) {
            let at = start + offset;
            expanded.add(at..at + 1, id)?;
        }
    }
    Ok(())
}
