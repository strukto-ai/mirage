//! The rules that hold between entries: path form, strict order, nothing
//! below a non-directory, a hydrate's parents present, and the limits.

use std::cmp::Ordering;

use crate::header::{Entry, Purpose};
use crate::limits::{ENTRY_LIMIT, MAX_INT};
use crate::path::{self, compare_paths};
use crate::reason::Reason;

/// What one archive's entries so far require of the next.
pub(crate) struct Order {
    purpose: Purpose,
    previous: Option<String>,
    /// The entries the last one lies below, outermost first, and whether
    /// each is a directory.
    parents: Vec<(String, bool)>,
    entries: u64,
    bytes: u64,
}

impl Order {
    pub(crate) fn new(purpose: Purpose) -> Self {
        Self {
            purpose,
            previous: None,
            parents: Vec::new(),
            entries: 0,
            bytes: 0,
        }
    }

    pub(crate) fn entries(&self) -> u64 {
        self.entries
    }

    pub(crate) fn bytes(&self) -> u64 {
        self.bytes
    }

    /// Admits the next entry, in this order: its path's form, its place
    /// after the one before, what lies above it, the entry limit, and the
    /// body total.
    pub(crate) fn admit(&mut self, entry: &Entry) -> Result<(), Reason> {
        let path = entry.path();
        path::check(path)?;
        if self
            .previous
            .as_deref()
            .is_some_and(|previous| compare_paths(path, previous) != Ordering::Greater)
        {
            return Err(Reason::Order);
        }
        while self
            .parents
            .last()
            .is_some_and(|(parent, _)| !path::is_below(path, parent))
        {
            self.parents.pop();
        }
        if self.parents.last().is_some_and(|(_, directory)| !directory) {
            return Err(Reason::Contradiction);
        }
        if self.purpose == Purpose::Hydrate {
            let parented = match path::parent(path) {
                None => true,
                Some(parent) => self.parents.last().is_some_and(|(last, _)| last == parent),
            };
            if matches!(entry, Entry::Remove(_)) || !parented {
                return Err(Reason::Contradiction);
            }
        }
        if self.entries >= ENTRY_LIMIT {
            return Err(Reason::Limit);
        }
        let bytes = match entry {
            Entry::File(file) => self.bytes.saturating_add(file.size),
            _ => self.bytes,
        };
        if bytes > MAX_INT {
            return Err(Reason::Limit);
        }
        self.previous = Some(path.to_owned());
        self.parents
            .push((path.to_owned(), matches!(entry, Entry::Directory(_))));
        self.entries += 1;
        self.bytes = bytes;
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::header::{Digest, File};

    #[test]
    fn refuses_body_totals_past_max_int_as_a_limit() {
        let file = |path: &str| {
            Entry::File(File {
                path: path.to_owned(),
                mode: 0o644,
                mtime_ns: 0,
                size: 1 << 52,
                sha256: Digest([0; 32]),
            })
        };
        let mut order = Order::new(Purpose::Apply);
        order.admit(&file("a")).unwrap();
        assert_eq!(order.admit(&file("b")), Err(Reason::Limit));
        assert_eq!((order.entries(), order.bytes()), (1, 1 << 52));
    }
}
