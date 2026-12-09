use std::collections::BTreeSet;

use crate::policy::VisibilityMatcher;
use crate::utils::path::{Text, norm_dir, points, rstrip_slash, trace_symlinks};
use crate::workspace::mount::namespace::{Namespace, Node};

const SLASH: u8 = b'/';

/// Whether the link at `path` shows: visible itself and not leading where
/// the session cannot see.
fn link_visible(vis: Option<&VisibilityMatcher>, table: &Namespace, path: &[u8]) -> bool {
    vis.is_none_or(|vis| {
        vis.path_visible(&points(path))
            && !vis.link_trace_hidden(&trace_symlinks(path, |held| {
                table.node(held).and_then(Node::target)
            }))
    })
}

/// The child segments of `parent` that some visible path in `paths` runs
/// through. The full path is tested, never the segment: a hide holds its
/// whole subtree, so a segment can only be withheld by this, and testing
/// the segment would name an ancestor whose only mount or link is hidden.
fn visible_child_segments<'a>(
    vis: Option<&VisibilityMatcher>,
    paths: impl IntoIterator<Item = &'a [u8]>,
    parent: &[u8],
) -> BTreeSet<Text> {
    let norm = norm_dir(parent);
    let mut out = BTreeSet::new();
    for path in paths {
        let Some(rest) = path.strip_prefix(norm.as_slice()) else {
            continue;
        };
        let name = rest.split(|c| *c == SLASH).next().unwrap_or_default();
        if name.is_empty()
            || out.contains(name)
            || vis.is_some_and(|vis| !vis.path_visible(&points(path)))
        {
            continue;
        }
        out.insert(name.to_vec());
    }
    out
}

/// The names of the mounts strictly under `parent`, one segment below it,
/// each shown only where a mount through it is visible. `prefixes` are in
/// directory form.
fn child_mount_names(
    vis: Option<&VisibilityMatcher>,
    prefixes: &[&[u8]],
    parent: &[u8],
) -> BTreeSet<Text> {
    let norm = norm_dir(parent);
    let below = prefixes
        .iter()
        .filter(|prefix| **prefix != norm.as_slice() && prefix.starts_with(&norm))
        .map(|prefix| rstrip_slash(prefix));
    visible_child_segments(vis, below, parent)
}

/// The child segments of `parent` owed to links at or below it, derived
/// from every link path, as mount prefixes are: a link below a chain no
/// backend serves needs its ancestors to be reachable. A link that leads
/// where the session cannot see is hidden with its target.
fn link_names(vis: Option<&VisibilityMatcher>, table: &Namespace, parent: &[u8]) -> BTreeSet<Text> {
    if !table.holds_links() {
        return BTreeSet::new();
    }
    let below = norm_dir(parent);
    let shown: Vec<&[u8]> = table
        .link_paths()
        .filter(|path| path.starts_with(&below) && link_visible(vis, table, path))
        .collect();
    visible_child_segments(vis, shown, parent)
}

/// Every child segment the namespace owes `parent`: its mounts and links.
fn namespace_names(
    vis: Option<&VisibilityMatcher>,
    prefixes: &[&[u8]],
    table: &Namespace,
    parent: &[u8],
) -> BTreeSet<Text> {
    let mut names = child_mount_names(vis, prefixes, parent);
    names.extend(link_names(vis, table, parent));
    names
}

/// The folders the namespace adds to a directory: each mount below it and
/// each folder above a deeper link, a link of its own being no folder.
/// Each is one more link to the directory, as a mount point is on Linux.
pub fn namespace_folders(
    vis: Option<&VisibilityMatcher>,
    prefixes: &[&[u8]],
    table: &Namespace,
    path: &[u8],
) -> BTreeSet<Text> {
    let base = norm_dir(path);
    let mut folders = child_mount_names(vis, prefixes, path);
    for segment in link_names(vis, table, path) {
        let mut own = base.clone();
        own.extend_from_slice(&segment);
        if !table.is_link(&own) {
            folders.insert(segment);
        }
    }
    folders
}

/// The directory a path that exists only as namespace structure stats as,
/// its name and link count: a mount or a link below it makes it one, so
/// the stat agrees with the listing. Its link count is 2 and one per
/// folder it holds. None where the namespace holds nothing below it.
pub fn namespace_stat(
    vis: Option<&VisibilityMatcher>,
    prefixes: &[&[u8]],
    table: &Namespace,
    path: &[u8],
) -> Option<(Text, u64)> {
    if namespace_names(vis, prefixes, table, path).is_empty() {
        return None;
    }
    let trimmed = rstrip_slash(path);
    let name = trimmed
        .rsplit(|c| *c == SLASH)
        .next()
        .filter(|name| !name.is_empty())
        .unwrap_or(b"/");
    let folders = namespace_folders(vis, prefixes, table, path);
    Some((name.to_vec(), 2 + folders.len() as u64))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::policy::stream::visibility_matcher;
    use crate::workspace::mount::namespace::NodeMeta;

    fn table(links: &[(&str, &str)]) -> Namespace {
        let mut table = Namespace::new();
        let entries = links
            .iter()
            .map(|(path, target)| {
                (
                    path.as_bytes().to_vec(),
                    NodeMeta {
                        target: Some(target.as_bytes().to_vec()),
                        ..NodeMeta::default()
                    },
                )
            })
            .collect();
        table.load(entries, false, 0.0);
        table
    }

    fn names(set: &BTreeSet<Text>) -> Vec<&str> {
        set.iter()
            .map(|name| std::str::from_utf8(name).unwrap())
            .collect()
    }

    #[test]
    fn a_mount_below_makes_a_directory_with_a_link_per_folder() {
        let table = table(&[]);
        let prefixes: [&[u8]; 3] = [b"/", b"/data/a/", b"/data/b/c/"];
        assert_eq!(
            namespace_stat(None, &prefixes, &table, b"/data"),
            Some((b"data".to_vec(), 4))
        );
        assert_eq!(
            namespace_stat(None, &prefixes, &table, b"/"),
            Some((b"/".to_vec(), 3))
        );
        assert_eq!(namespace_stat(None, &prefixes, &table, b"/data/a"), None);
    }

    #[test]
    fn a_link_of_its_own_is_no_folder_but_one_above_a_deeper_link_is() {
        let table = table(&[("/t/l", "/x"), ("/t/d/l", "/x")]);
        assert_eq!(
            names(&namespace_folders(None, &[], &table, b"/t")),
            vec!["d"]
        );
        assert_eq!(
            namespace_stat(None, &[], &table, b"/t"),
            Some((b"t".to_vec(), 3))
        );
    }

    #[test]
    fn a_hidden_mount_names_no_folder() {
        let table = table(&[]);
        let prefixes: [&[u8]; 2] = [b"/data/a/", b"/data/b/"];
        let vis = visibility_matcher(
            br#"{"visibility": {"hidden": {"paths": [[47,100,97,116,97,47,97]]}}}"#,
        )
        .unwrap();
        assert_eq!(
            names(&namespace_folders(Some(&vis), &prefixes, &table, b"/data")),
            vec!["b"]
        );
    }
}
