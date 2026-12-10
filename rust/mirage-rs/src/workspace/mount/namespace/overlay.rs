use crate::utils::path::Text;
use crate::workspace::mount::namespace::{Node, Owner};

/// What the namespace sets on a stat row a store answered, each field only
/// where it changes it, and the device the row is on.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct Patch {
    pub name: Option<Text>,
    pub mode: Option<i64>,
    pub uid: Option<Owner>,
    pub gid: Option<Owner>,
    pub atime: Option<Text>,
    /// The modified time as epoch seconds, which the host writes as its
    /// stamp.
    pub modified: Option<f64>,
    pub nlink: Option<u64>,
    pub dev: u64,
}

/// Lay the attributes `node` holds over a row: its mode, owner, group and
/// access time where set, and for anything but a link its modified time,
/// or else, where the row carries none (`dated` false), the time mirage
/// last wrote it, so `find -mtime` and `ls -l` see that write on a store
/// that keeps no times. Backends with no slot for an attribute keep it
/// here, and every stat surface merges through this, so none disagree.
pub fn overlay(node: Option<&Node>, dated: bool, patch: &mut Patch) {
    let Some(node) = node else {
        return;
    };
    if let Some(mode) = node.mode() {
        patch.mode = Some(mode);
    }
    if node.has_rare() {
        if let Some(uid) = node.uid() {
            patch.uid = Some(uid.clone());
        }
        if let Some(gid) = node.gid() {
            patch.gid = Some(gid.clone());
        }
        if let Some(atime) = node.atime() {
            patch.atime = Some(atime.to_vec());
        }
    }
    if node.target().is_some() {
        return;
    }
    if let Some(mtime) = node.mtime() {
        patch.modified = Some(mtime);
    } else if let Some(observed) = node.observed_mtime().filter(|_| !dated) {
        patch.modified = Some(observed);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::workspace::mount::namespace::{Namespace, NodeMeta};

    fn table(path: &str, meta: NodeMeta) -> Namespace {
        let mut table = Namespace::new();
        table.load(vec![(path.as_bytes().to_vec(), meta)], false, 0.0);
        table
    }

    fn laid(table: &Namespace, path: &str, dated: bool) -> Patch {
        let mut patch = Patch::default();
        overlay(table.node(path.as_bytes()), dated, &mut patch);
        patch
    }

    #[test]
    fn a_set_time_wins_and_an_observed_one_only_fills_a_gap() {
        let set = table(
            "/f",
            NodeMeta {
                mtime: Some(5.0),
                observed_mtime: Some(9.0),
                ..NodeMeta::default()
            },
        );
        assert_eq!(laid(&set, "/f", true).modified, Some(5.0));
        let observed = table(
            "/f",
            NodeMeta {
                observed_mtime: Some(9.0),
                ..NodeMeta::default()
            },
        );
        assert_eq!(laid(&observed, "/f", true).modified, None);
        assert_eq!(laid(&observed, "/f", false).modified, Some(9.0));
    }

    #[test]
    fn a_link_keeps_its_own_time() {
        let link = table(
            "/l",
            NodeMeta {
                target: Some(b"/f".to_vec()),
                mtime: Some(5.0),
                mode: Some(0o777),
                uid: Some(Owner::Id(7)),
                ..NodeMeta::default()
            },
        );
        let patch = laid(&link, "/l", false);
        assert_eq!(patch.modified, None);
        assert_eq!(patch.mode, Some(0o777));
        assert_eq!(patch.uid, Some(Owner::Id(7)));
    }

    #[test]
    fn no_node_sets_nothing() {
        assert_eq!(laid(&Namespace::new(), "/f", false), Patch::default());
    }
}
