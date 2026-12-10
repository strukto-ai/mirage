use std::cmp::Ordering;

use crate::limits::PATH_BYTES;
use crate::reason::Reason;

/// The archive's order of two root-relative paths: component by component,
/// each compared as UTF-8 bytes, a path before its descendants. So `a/b`
/// comes before `a-b`, though `/` sorts after `-` as a byte.
pub fn compare_paths(left: &str, right: &str) -> Ordering {
    left.split('/').cmp(right.split('/'))
}

/// Refuses a path that is empty, longer than [`PATH_BYTES`], holds a NUL,
/// or has an empty, `.` or `..` component (so no leading or trailing `/`).
pub(crate) fn check(path: &str) -> Result<(), Reason> {
    if path.is_empty() || path.len() > PATH_BYTES || path.contains('\0') {
        return Err(Reason::Path);
    }
    if path.split('/').any(|part| matches!(part, "" | "." | "..")) {
        return Err(Reason::Path);
    }
    Ok(())
}

/// Whether `path` lies below `ancestor`.
pub(crate) fn is_below(path: &str, ancestor: &str) -> bool {
    path.strip_prefix(ancestor)
        .is_some_and(|rest| rest.starts_with('/'))
}

/// The path's parent, `None` for a top-level entry.
pub(crate) fn parent(path: &str) -> Option<&str> {
    path.rsplit_once('/').map(|(parent, _)| parent)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn orders_by_component_before_byte() {
        assert_eq!(compare_paths("a/b", "a-b"), Ordering::Less);
        assert_eq!(compare_paths("a", "a/b"), Ordering::Less);
        assert_eq!(compare_paths("a/b", "a/b"), Ordering::Equal);
        assert_eq!(compare_paths("b", "a/z"), Ordering::Greater);
    }

    #[test]
    fn compares_utf8_bytes_not_utf16_units() {
        // U+FF61 is 0xEF 0xBD 0xA1 in UTF-8; U+1F600 is 0xF0 ...; UTF-16
        // would put the surrogate pair (0xD83D) first.
        assert_eq!(compare_paths("\u{ff61}", "\u{1f600}"), Ordering::Less);
    }

    #[test]
    fn refuses_unnormalized_paths() {
        for path in ["", "/a", "a/", "a//b", "./a", "a/..", "a\0b"] {
            assert_eq!(check(path), Err(Reason::Path), "{path:?}");
        }
        assert_eq!(check(&"a".repeat(PATH_BYTES + 1)), Err(Reason::Path));
        assert_eq!(check(&"a".repeat(PATH_BYTES)), Ok(()));
        assert_eq!(check("a/.b/c.."), Ok(()));
    }

    #[test]
    fn finds_ancestors_by_component() {
        assert!(is_below("a/b", "a"));
        assert!(!is_below("ab", "a"));
        assert!(!is_below("a", "a"));
        assert_eq!(parent("a/b/c"), Some("a/b"));
        assert_eq!(parent("a"), None);
    }
}
