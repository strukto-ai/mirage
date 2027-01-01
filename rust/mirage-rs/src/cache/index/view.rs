use crate::cache::index::ram::{Listed, RAMIndex, folder_of, under_path};
use crate::utils::path::{Text, rstrip_slash};

/// The terms a mount's view puts on reading its store: which keys the
/// mount owns, whether a listing may serve, and what its listing gate has
/// answered so far.
#[derive(Debug, Default)]
pub struct View<'a> {
    /// The mount's prefix, or None for a store read raw, which owns every
    /// key.
    pub prefix: Option<&'a [u8]>,
    /// The mount still owns its prefix: it is neither retiring nor
    /// replaced.
    pub owned: bool,
    /// The nested mounts' prefixes, which own every key below them.
    pub nested: &'a [&'a [u8]],
    /// A failed observation left the store unverified, so no listing
    /// serves until it is checked.
    pub unverified: bool,
    /// The mount's listing gate is asked before a listing serves.
    pub gated: bool,
    /// The gate's answers so far: each folder, the stamp of the listing
    /// it was asked about, and whether that listing may serve.
    pub served: &'a [(&'a [u8], u64, bool)],
    /// The reader is served no listing whose fetch began before this
    /// (`RAMIndex::outdate`).
    pub since: u64,
}

impl View<'_> {
    /// A view of a raw store: every key owned, every listing served.
    pub fn raw() -> Self {
        View {
            owned: true,
            ..View::default()
        }
    }

    /// Whether the mount owns `key`: under its prefix and under no nested
    /// mount.
    pub fn owns(&self, key: &[u8]) -> bool {
        match self.prefix {
            None => true,
            Some(prefix) => {
                self.owned
                    && under_path(key, prefix)
                    && !self.nested.iter().any(|nested| under_path(key, nested))
            }
        }
    }

    /// Whether the gate lets `folder`'s listing at `stamp` serve; None
    /// until that listing has been asked about.
    fn serves(&self, folder: &[u8], stamp: u64) -> Option<bool> {
        if !self.gated {
            return Some(true);
        }
        self.served
            .iter()
            .find(|(held, asked, _)| *held == folder && *asked == stamp)
            .map(|(_, _, serves)| *serves)
    }

    /// Whether `key` is a nested mount's root, which the mount's listing
    /// leaves to that mount.
    fn nests(&self, key: &[u8]) -> bool {
        self.nested
            .iter()
            .any(|nested| rstrip_slash(nested) == rstrip_slash(key))
    }
}

/// What the stored listings answer a stat with.
#[derive(Debug, PartialEq)]
pub enum Stored<'a, R> {
    /// The row the parent's listing holds.
    Row(&'a R),
    /// Nothing the listings prove: the backend answers.
    Pass,
    /// A complete, live listing of the folder leaves the path out: absent
    /// where that folder's listing proves a name absent.
    Absent,
    /// The gate must say whether the folder's listing, at the version it
    /// holds, may serve; the answer holds for the listing at this stamp.
    Ask(Text, Option<Text>, u64),
}

/// A gate question a read must have answered before it goes on: the
/// folder, the version its listing holds, and the listing's stamp.
pub struct Ask(pub Text, pub Option<Text>, pub u64);

/// A missing tree may need a backend read. A tree over budget must be
/// walked by level, without fetching the same subtree again.
pub enum Tree<'a, R> {
    Missing,
    Over,
    Rows(Vec<(Text, &'a R)>),
}

impl<R> RAMIndex<R> {
    /// A listing as the view serves it: owned, verified, with no child at
    /// a nested mount's root, and let through by the gate.
    fn view_list(
        &mut self,
        view: &View,
        path: &[u8],
        child: Option<&[u8]>,
        now: f64,
    ) -> Result<Listed, Ask> {
        if !view.owns(path) {
            return Ok(Listed::Missing);
        }
        if view.unverified {
            return Ok(Listed::Expired);
        }
        let mut listed = self.list_dir(path, child, now, view.since);
        if let Listed::Held {
            children,
            version,
            stamp,
            ..
        } = &mut listed
        {
            children.retain(|key| !view.nests(key) || view.owns(key));
            match view.serves(path, *stamp) {
                Some(true) => {}
                Some(false) => return Ok(Listed::Expired),
                None => return Err(Ask(path.to_vec(), version.clone(), *stamp)),
            }
        }
        Ok(listed)
    }

    /// A stat the stored listings answer: the row the parent's listing
    /// holds, an absence a complete listing proves, or nothing. A
    /// directory whose own listing is held answers with the row a subtree
    /// read kept for it.
    pub fn stored_stat(&mut self, view: &View, key: &[u8], now: f64) -> Stored<'_, R> {
        let folder = folder_of(key);
        let listing = match self.view_list(view, folder, Some(key), now) {
            Ok(listing) => listing,
            Err(Ask(folder, version, stamp)) => return Stored::Ask(folder, version, stamp),
        };
        if let Some(entries) = listing.entries() {
            if !entries.iter().any(|entry| &entry[..] == key) {
                return if listing.window() {
                    Stored::Pass
                } else {
                    Stored::Absent
                };
            }
        } else if !listing
            .partial_entries()
            .is_some_and(|named| named.iter().any(|entry| &entry[..] == key))
        {
            match self.view_list(view, key, Some(&[]), now) {
                Err(Ask(folder, version, stamp)) => return Stored::Ask(folder, version, stamp),
                Ok(own) if own.entries().is_none() => return Stored::Pass,
                Ok(_) => {}
            }
        }
        if !view.owns(key) {
            return Stored::Pass;
        }
        match self.get(key) {
            Some(row) => Stored::Row(&row.row),
            None => Stored::Pass,
        }
    }

    /// The rows the view owns among `keys`, each with its place there.
    pub fn stored_rows(&self, view: &View, keys: &[&[u8]]) -> Vec<(usize, &R)> {
        keys.iter()
            .enumerate()
            .filter(|(_, key)| view.owns(key))
            .filter_map(|(at, key)| Some((at, &self.get(key)?.row)))
            .collect()
    }

    /// A directory's listing as the view holds it, None when no complete,
    /// live listing is held; a window answers no glob.
    pub fn stored_listing(
        &mut self,
        view: &View,
        key: &[u8],
        glob: bool,
        now: f64,
    ) -> Result<Option<Vec<Text>>, Ask> {
        let listing = self.view_list(view, key, None, now)?;
        if glob && listing.window() {
            return Ok(None);
        }
        Ok(match listing {
            Listed::Held {
                children,
                partial: false,
                ..
            } => Some(children),
            _ => None,
        })
    }

    /// A bounded level for the walk's fallback. A nested mount or a gate
    /// needs the normal listing path to judge which children count.
    pub fn stored_level(&mut self, view: &View, key: &[u8], now: f64, cap: usize) -> Tree<'_, R> {
        if !view.owns(key) || view.unverified || view.gated || !view.nested.is_empty() {
            return Tree::Missing;
        }
        let Some(children) = self.ordered_level(key, now, view.since, cap) else {
            return Tree::Missing;
        };
        let mut rows = Vec::with_capacity(children.len());
        for child in children {
            let Some(entry) = self.get(&child) else {
                return Tree::Missing;
            };
            rows.push((child, &entry.row));
        }
        Tree::Rows(rows)
    }

    /// Every entry below a directory as its parent's listing holds it, in
    /// the order a walk finds them, with its row: Missing while a directory
    /// under it has no complete, live listing (a window is not one) or a
    /// listed child has no row.
    pub fn stored_tree(
        &mut self,
        view: &View,
        key: &[u8],
        now: f64,
        limit: Option<usize>,
    ) -> Result<Tree<'_, R>, Ask> {
        let mut found: Vec<Text> = Vec::new();
        let mut pending: Vec<Text> = vec![key.to_vec()];
        while let Some(dir) = pending.pop() {
            if !view.owns(&dir) || view.unverified {
                return Ok(Tree::Missing);
            }
            if limit.is_some_and(|cap| self.listing_over(&dir, now, view.since, cap - found.len()))
            {
                return Ok(Tree::Over);
            }
            let Some(children) = self.stored_listing(view, &dir, true, now)? else {
                return Ok(Tree::Missing);
            };
            if limit.is_some_and(|cap| children.len() > cap - found.len()) {
                return Ok(Tree::Over);
            }
            for child in children {
                let Some(dir) = self
                    .get(&child)
                    .filter(|_| view.owns(&child))
                    .map(|row| row.dir)
                else {
                    return Ok(Tree::Missing);
                };
                if dir {
                    pending.push(child.clone());
                }
                found.push(child);
            }
        }
        Ok(Tree::Rows(
            found
                .into_iter()
                .filter_map(|child| {
                    let row = &self.get(&child)?.row;
                    Some((child, row))
                })
                .collect(),
        ))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn store() -> RAMIndex<u32> {
        let mut store = RAMIndex::new(10.0);
        store.set_dir(
            b"/m",
            vec![
                (&b"d"[..], 1, true),
                (&b"f"[..], 2, false),
                (&b"n"[..], 3, true),
            ],
            None,
            false,
            true,
            &[],
            None,
            None,
            0.0,
        );
        store.set_dir(
            b"/m/d",
            vec![(&b"g"[..], 4, false)],
            None,
            false,
            true,
            &[],
            None,
            None,
            0.0,
        );
        store
    }

    fn mount<'a>(nested: &'a [&'a [u8]]) -> View<'a> {
        View {
            prefix: Some(b"/m/"),
            owned: true,
            nested,
            ..View::default()
        }
    }

    #[test]
    fn a_listed_child_stats_as_its_row_and_an_unlisted_one_as_absent() {
        let mut store = store();
        assert_eq!(
            store.stored_stat(&View::raw(), b"/m/f", 1.0),
            Stored::Row(&2)
        );
        assert_eq!(
            store.stored_stat(&View::raw(), b"/m/zz", 1.0),
            Stored::Absent
        );
        assert_eq!(store.stored_stat(&View::raw(), b"/m/f", 11.0), Stored::Pass);
    }

    #[test]
    fn a_mount_owns_no_key_below_a_nested_mount_nor_any_once_retired() {
        let mut store = store();
        let nested: [&[u8]; 1] = [b"/m/n"];
        let view = mount(&nested);
        assert_eq!(store.stored_stat(&view, b"/m/n", 1.0), Stored::Absent);
        assert_eq!(
            store
                .stored_listing(&view, b"/m", false, 1.0)
                .ok()
                .flatten()
                .unwrap()
                .len(),
            2
        );
        let gone = View {
            owned: false,
            ..mount(&[])
        };
        assert_eq!(store.stored_stat(&gone, b"/m/f", 1.0), Stored::Pass);
    }

    #[test]
    fn a_gated_listing_asks_once_and_then_serves_or_refuses() {
        let mut store = store();
        let ask = View {
            gated: true,
            ..mount(&[])
        };
        let Stored::Ask(folder, version, stamp) = store.stored_stat(&ask, b"/m/f", 1.0) else {
            panic!("a gated listing is asked about");
        };
        assert_eq!((folder.as_slice(), version), (&b"/m"[..], None));
        let served: [(&[u8], u64, bool); 1] = [(b"/m", stamp, true)];
        let yes = View {
            gated: true,
            served: &served,
            ..mount(&[])
        };
        assert_eq!(store.stored_stat(&yes, b"/m/f", 1.0), Stored::Row(&2));
        let refused: [(&[u8], u64, bool); 1] = [(b"/m", stamp, false)];
        let no = View {
            gated: true,
            served: &refused,
            ..mount(&[])
        };
        assert_eq!(store.stored_stat(&no, b"/m/f", 1.0), Stored::Pass);
    }

    #[test]
    fn a_verdict_holds_only_for_the_listing_it_was_given_about() {
        let mut store = store();
        let ask = View {
            gated: true,
            ..mount(&[])
        };
        let Stored::Ask(_, _, stamp) = store.stored_stat(&ask, b"/m/f", 1.0) else {
            panic!("a gated listing is asked about");
        };
        store.set_dir(
            b"/m",
            vec![(&b"g"[..], 5, false)],
            None,
            false,
            true,
            &[],
            None,
            None,
            1.0,
        );
        let served: [(&[u8], u64, bool); 1] = [(b"/m", stamp, true)];
        let stale = View {
            gated: true,
            served: &served,
            ..mount(&[])
        };
        assert!(matches!(
            store.stored_stat(&stale, b"/m/g", 1.0),
            Stored::Ask(_, _, fresh) if fresh != stamp
        ));
    }

    #[test]
    fn a_nested_root_leaves_its_parent_listing_however_it_is_spelled() {
        let mut store = store();
        let nested: [&[u8]; 1] = [b"/m/n/"];
        let listed = store
            .stored_listing(&mount(&nested), b"/m", false, 1.0)
            .ok()
            .flatten()
            .unwrap();
        assert_eq!(listed, [b"/m/d".to_vec(), b"/m/f".to_vec()]);
    }

    #[test]
    fn a_tree_reads_every_listed_entry_until_a_listing_is_missing() {
        let mut store = store();
        let level = store.stored_level(&View::raw(), b"/m", 1.0, 2);
        assert!(matches!(level, Tree::Rows(rows) if rows.len() == 2 && rows[1].0 == b"/m/f"));
        assert!(matches!(
            store.stored_level(&View::raw(), b"/m", 11.0, 2),
            Tree::Missing
        ));
        assert!(matches!(
            store.stored_tree(&View::raw(), b"/m", 1.0, None),
            Ok(Tree::Missing)
        ));
        store.set_dir(b"/m/n", vec![], None, false, true, &[], None, None, 0.0);
        for cap in [0, 2, 3] {
            assert!(matches!(
                store.stored_tree(&View::raw(), b"/m", 1.0, Some(cap)),
                Ok(Tree::Over)
            ));
        }
        let Ok(Tree::Rows(tree)) = store.stored_tree(&View::raw(), b"/m", 1.0, Some(4)) else {
            panic!("the whole tree fits");
        };
        let keys: Vec<&[u8]> = tree.iter().map(|(key, _)| &key[..]).collect();
        assert_eq!(keys, [&b"/m/d"[..], b"/m/f", b"/m/n", b"/m/d/g"]);
    }

    #[test]
    fn a_reader_is_served_no_listing_outdated_before_it_came() {
        let mut store = store();
        let after = View {
            since: store.outdate(),
            ..mount(&[])
        };
        let before = mount(&[]);
        assert_eq!(store.stored_stat(&before, b"/m/f", 1.0), Stored::Row(&2));
        assert_eq!(store.stored_stat(&after, b"/m/f", 1.0), Stored::Pass);
        for (view, held) in [(&before, true), (&after, false)] {
            let listing = store.stored_listing(view, b"/m", false, 1.0);
            assert_eq!(listing.ok().flatten().is_some(), held);
            for limit in [None, Some(1), Some(9)] {
                let tree = store.stored_tree(view, b"/m/d", 1.0, limit);
                assert_eq!(matches!(tree, Ok(Tree::Rows(_))), held);
            }
            let level = store.stored_level(view, b"/m", 1.0, 9);
            assert_eq!(matches!(level, Tree::Rows(_)), held);
        }
    }
}
