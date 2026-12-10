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
        self.previous = Some(path.to_owned());
        self.parents
            .push((path.to_owned(), matches!(entry, Entry::Directory(_))));
        self.entries += 1;
        if self.entries > ENTRY_LIMIT {
            return Err(Reason::Limit);
        }
        if let Entry::File(file) = entry {
            self.bytes += file.size;
            if self.bytes > MAX_INT {
                return Err(Reason::Size);
            }
        }
        Ok(())
    }
}
