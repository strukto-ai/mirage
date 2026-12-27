use serde::Serialize;

use crate::utils::glob::CompiledGlob;

use super::{LinkCandidate, LinkState, LinkStep, Mode, PathScope, Text, VarScope, Visibility};

const SLASH: u32 = 47;

pub fn is_glob(entry: &[u32]) -> bool {
    entry.iter().any(|unit| matches!(unit, 42 | 63 | 91))
}

pub fn anchor_depth(entry: &[u32]) -> usize {
    trimmed(entry)
        .split(|unit| *unit == SLASH)
        .take_while(|part| !part.is_empty() && !is_glob(part))
        .count()
}

pub fn classify_paths(entries: &[Text]) -> PathScope {
    let (patterns, paths) = entries.iter().cloned().partition(|entry| is_glob(entry));
    PathScope { paths, patterns }
}

pub fn classify_vars(entries: &[Text]) -> VarScope {
    let (patterns, names) = entries.iter().cloned().partition(|entry| is_glob(entry));
    VarScope { names, patterns }
}

fn trimmed(path: &[u32]) -> &[u32] {
    let start = path
        .iter()
        .position(|unit| *unit != SLASH)
        .unwrap_or(path.len());
    let end = path
        .iter()
        .rposition(|unit| *unit != SLASH)
        .map_or(start, |i| i + 1);
    &path[start..end]
}

pub(crate) fn norm_abs(path: &[u32]) -> Text {
    let mut normalized = vec![SLASH];
    normalized.extend_from_slice(trimmed(path));
    normalized
}

pub(crate) fn under(path: &[u32], root: &[u32]) -> bool {
    root == [SLASH]
        || path == root
        || (path.starts_with(root) && path.get(root.len()) == Some(&SLASH))
}

fn strict_under(path: &[u32], root: &[u32]) -> bool {
    path != root && under(path, root)
}

fn parts(norm: &[u32]) -> Vec<&[u32]> {
    norm.split(|unit| *unit == SLASH)
        .filter(|part| !part.is_empty())
        .collect()
}

/// What every path in a folder starts with.
fn inside(folder: &[u32]) -> Text {
    let mut path = folder.to_vec();
    if path.last() != Some(&SLASH) {
        path.push(SLASH);
    }
    path
}

/// The path of a name in a folder, an empty name the folder's own.
pub(crate) fn child(folder: &[u32], name: &[u32]) -> Text {
    if name.is_empty() {
        folder.to_vec()
    } else {
        [&inside(folder), name].concat()
    }
}

fn pattern_head(pattern: &[u32]) -> Text {
    let norm = norm_abs(pattern);
    let fixed: Vec<&[u32]> = norm
        .split(|unit| *unit == SLASH)
        .take_while(|part| !is_glob(part))
        .collect();
    norm_abs(&fixed.join(&SLASH))
}

pub fn show_head(entry: &[u32]) -> Text {
    if is_glob(entry) {
        pattern_head(entry)
    } else {
        norm_abs(entry)
    }
}

struct Exact {
    path: Text,
    depth: usize,
}

struct Pattern {
    head: Option<Text>,
    depth: usize,
    matcher: CompiledGlob,
}

impl Pattern {
    fn new(pattern: &[u32]) -> Self {
        let anchored = pattern.contains(&SLASH);
        Self {
            head: anchored.then(|| pattern_head(pattern)),
            depth: if anchored { anchor_depth(pattern) } else { 0 },
            matcher: CompiledGlob::new(if anchored {
                norm_abs(pattern)
            } else {
                pattern.to_vec()
            }),
        }
    }

    fn matches(&self, parts: &[&[u32]]) -> bool {
        if self.head.is_none() {
            return parts.iter().any(|part| self.matcher.matches(part));
        }
        let mut prefix = Vec::new();
        parts.iter().any(|part| {
            prefix.push(SLASH);
            prefix.extend_from_slice(part);
            self.matcher.matches(&prefix)
        })
    }

    /// Whether the pattern could cover a name below one of two paths and
    /// not the same name below the other, neither covered itself.
    fn tells_apart(&self, src: &[u32], dst: &[u32]) -> bool {
        // One with no slash goes by a name alone, so it follows it anywhere.
        self.head.is_some() && {
            let old = self.matcher.reached(&inside(src));
            old.is_none() || old != self.matcher.reached(&inside(dst))
        }
    }
}

/// What a folder's move does to names in it the session sees: the first
/// it would not see where that lands, and, by index, those with something
/// below them that could go the same way.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize)]
pub struct Landed {
    pub hidden: Option<usize>,
    pub below: Vec<usize>,
}

struct Shown {
    path: Text,
    head: Text,
    depth: usize,
    mode: Option<Mode>,
    pattern: Option<Pattern>,
}

impl Shown {
    fn matches(&self, norm: &[u32], parts: &[&[u32]]) -> bool {
        match &self.pattern {
            Some(pattern) => pattern.head.is_some() && pattern.matches(parts),
            None => under(norm, &self.head),
        }
    }
}

pub struct VisibilityMatcher {
    exact: Vec<Exact>,
    patterns: Vec<Pattern>,
    shown: Vec<Shown>,
    names: Vec<Text>,
    vars: Vec<CompiledGlob>,
}

impl VisibilityMatcher {
    pub fn new(spec: Visibility) -> Self {
        Self {
            exact: spec
                .hidden
                .paths
                .iter()
                .map(|path| Exact {
                    path: norm_abs(path),
                    depth: anchor_depth(path),
                })
                .collect(),
            patterns: spec
                .hidden
                .patterns
                .iter()
                .map(|path| Pattern::new(path))
                .collect(),
            shown: spec
                .shown
                .into_iter()
                .map(|entry| Shown {
                    head: show_head(&entry.path),
                    depth: anchor_depth(&entry.path),
                    mode: entry.mode,
                    pattern: is_glob(&entry.path).then(|| Pattern::new(&entry.path)),
                    path: entry.path,
                })
                .collect(),
            names: spec.vars.names,
            vars: spec
                .vars
                .patterns
                .into_iter()
                .map(CompiledGlob::new)
                .collect(),
        }
    }

    pub fn hide_depth(&self, path: &[u32]) -> Option<usize> {
        let norm = norm_abs(path);
        let parts = parts(&norm);
        self.exact
            .iter()
            .filter(|entry| under(&norm, &entry.path))
            .map(|entry| entry.depth)
            .chain(
                self.patterns
                    .iter()
                    .filter(|pattern| pattern.matches(&parts))
                    .map(|pattern| pattern.depth),
            )
            .max()
    }

    pub fn show_depth(&self, path: &[u32]) -> Option<usize> {
        let norm = norm_abs(path);
        let parts = parts(&norm);
        self.shown
            .iter()
            .filter(|entry| entry.matches(&norm, &parts))
            .map(|entry| entry.depth)
            .max()
    }

    pub fn path_visible(&self, path: &[u32]) -> bool {
        let Some(hidden) = self.hide_depth(path) else {
            return true;
        };
        if self.show_depth(path).is_some_and(|depth| depth > hidden) {
            return true;
        }
        let norm = norm_abs(path);
        for entry in &self.shown {
            if entry.head == norm {
                if entry.head != entry.path && entry.depth > hidden {
                    return true;
                }
            } else if strict_under(&entry.head, &norm) && self.path_visible(&entry.head) {
                return true;
            }
        }
        false
    }

    pub fn shown_mode(&self, path: &[u32]) -> Option<(usize, Mode)> {
        let norm = norm_abs(path);
        let parts = parts(&norm);
        let mut best: Option<(usize, Mode)> = None;
        for entry in &self.shown {
            let Some(mode) = entry.mode else {
                continue;
            };
            if !entry.matches(&norm, &parts) {
                continue;
            }
            best = match best {
                None => Some((entry.depth, mode)),
                Some((depth, _)) if entry.depth > depth => Some((entry.depth, mode)),
                Some((depth, old)) if entry.depth == depth => Some((depth, old.min(mode))),
                found => found,
            };
        }
        best
    }

    pub fn path_covers(&self, path: &[u32], ancestors: bool) -> bool {
        let norm = norm_abs(path);
        self.exact
            .iter()
            .map(|entry| &entry.path)
            .chain(self.patterns.iter().filter_map(|entry| entry.head.as_ref()))
            .any(|head| head == &norm || (ancestors && under(head, &norm)))
    }

    /// Whether the entries could cover a name below `src` and not the same
    /// name below `dst`, or the reverse. An entry over a path covers all that
    /// is below it.
    pub fn tells_apart(&self, src: &[u32], dst: &[u32]) -> bool {
        let covered = self.hide_depth(src).is_some();
        if covered != self.hide_depth(dst).is_some() {
            return true;
        }
        let (src, dst) = (norm_abs(src), norm_abs(dst));
        !covered
            && (self
                .exact
                .iter()
                .any(|entry| under(&entry.path, &src) || under(&entry.path, &dst))
                || self
                    .patterns
                    .iter()
                    .any(|entry| entry.tells_apart(&src, &dst)))
    }

    pub fn hides_intersect(&self, path: &[u32]) -> bool {
        self.hide_depth(path).is_some() || self.hides_below(path)
    }

    /// Whether anything at or under `path` stays hidden: a hide over it
    /// that no deeper show reopens, or one that could reach below it.
    pub fn hidden_within(&self, path: &[u32]) -> bool {
        self.hide_depth(path)
            .is_some_and(|hidden| self.show_depth(path).is_none_or(|shown| shown <= hidden))
            || self.hides_below(path)
    }

    fn hides_below(&self, path: &[u32]) -> bool {
        if self.patterns.iter().any(|entry| entry.head.is_none()) || self.path_covers(path, true) {
            return true;
        }
        let norm = norm_abs(path);
        self.patterns
            .iter()
            .filter_map(|entry| entry.head.as_ref())
            .any(|head| head == &[SLASH] || strict_under(&norm, head))
    }

    pub fn move_reveals(&self, src: &[u32], dst: &[u32]) -> bool {
        if self.exact.is_empty() && self.patterns.is_empty() {
            return false;
        }
        let source = norm_abs(src);
        let destination = norm_abs(dst);
        if source == [SLASH] {
            return true;
        }
        if let Some(hidden) = self.hide_depth(&source) {
            if self.path_visible(&source)
                && self.show_depth(&source).unwrap_or(0) <= hidden
                && self.path_visible(&destination)
            {
                return true;
            }
        }
        for entry in &self.exact {
            if !strict_under(&entry.path, &source) {
                continue;
            }
            let mut mapped = if destination == [SLASH] {
                Vec::new()
            } else {
                destination.clone()
            };
            mapped.extend_from_slice(&entry.path[source.len()..]);
            if self.path_visible(&mapped) {
                return true;
            }
        }
        self.patterns
            .iter()
            .filter_map(|entry| entry.head.as_ref())
            .any(|head| under(head, &source) || under(&source, head))
    }

    /// Judge the names a folder moved from `src` to `dst` puts there, each
    /// one the session sees, an empty name the folder itself: a hidden
    /// place takes no write, and a move is one.
    pub fn landed(&self, src: &[u32], dst: &[u32], names: &[Text]) -> Landed {
        let (src, dst) = (norm_abs(src), norm_abs(dst));
        let mut below = Vec::new();
        for (name, part) in names.iter().enumerate() {
            let (old, new) = (child(&src, part), child(&dst, part));
            if !self.path_visible(&new) {
                let hidden = Some(name);
                return Landed { hidden, below };
            }
            if self.could_hide(&new) && self.sees_apart(&old, &new) {
                below.push(name);
            }
        }
        Landed {
            hidden: None,
            below,
        }
    }

    /// Whether a hide that no show over `path` outweighs could cover
    /// something at or below it.
    fn could_hide(&self, path: &[u32]) -> bool {
        let shown = self.show_depth(path);
        let meets = |depth: usize, head: &[u32]| {
            shown.is_none_or(|shown| shown <= depth) && (under(head, path) || under(path, head))
        };
        self.exact
            .iter()
            .any(|entry| meets(entry.depth, &entry.path))
            || self
                .patterns
                .iter()
                .any(|entry| meets(entry.depth, entry.head.as_deref().unwrap_or(&[SLASH])))
    }

    /// Whether any one hide or show could cover a name below `src` and not
    /// the same name below `dst`, or the reverse: where none does, the
    /// session sees the same of both.
    fn sees_apart(&self, src: &[u32], dst: &[u32]) -> bool {
        let exact = |entry: &[u32]| {
            under(src, entry) != under(dst, entry)
                || strict_under(entry, src)
                || strict_under(entry, dst)
        };
        let pattern = |entry: &Pattern| {
            entry.matches(&parts(src)) != entry.matches(&parts(dst)) || entry.tells_apart(src, dst)
        };
        self.exact.iter().any(|entry| exact(&entry.path))
            || self.patterns.iter().any(pattern)
            || self.shown.iter().any(|entry| match &entry.pattern {
                Some(shown) => shown.head.is_some() && pattern(shown),
                None => exact(&entry.head),
            })
    }

    pub fn link_trace_hidden(&self, trace: &[LinkStep]) -> bool {
        self.fold_link_trace(LinkState::Unfollowed, trace) == LinkState::Hidden
    }

    pub fn fold_link_trace(&self, mut state: LinkState, trace: &[LinkStep]) -> LinkState {
        if matches!(state, LinkState::Hidden | LinkState::HopLimit) {
            return state;
        }
        for step in trace {
            state = match step {
                LinkStep::Follow(path) => {
                    if self.path_visible(path) {
                        LinkState::Followed
                    } else {
                        LinkState::Hidden
                    }
                }
                LinkStep::Enter {
                    path,
                    next_is_parent: true,
                }
                | LinkStep::Landing(path)
                    if state == LinkState::Followed =>
                {
                    if self.path_visible(path) {
                        LinkState::Followed
                    } else {
                        LinkState::Hidden
                    }
                }
                LinkStep::HopLimit => LinkState::HopLimit,
                _ => state,
            };
            if matches!(state, LinkState::Hidden | LinkState::HopLimit) {
                return state;
            }
        }
        state
    }

    pub fn visible_links(&self, candidates: &[LinkCandidate]) -> Vec<bool> {
        candidates
            .iter()
            .map(|candidate| {
                self.path_visible(&candidate.path) && !self.link_trace_hidden(&candidate.trace)
            })
            .collect()
    }

    pub fn var_hidden(&self, name: &[u32]) -> bool {
        self.names.iter().any(|exact| exact == name)
            || self.vars.iter().any(|pattern| pattern.matches(name))
    }

    pub fn effective_mode(
        &self,
        path: &[u32],
        prefix: &[u32],
        configured: Mode,
        cap: Option<Mode>,
    ) -> Mode {
        let mut best = cap.map(|mode| (anchor_depth(&norm_abs(prefix)), mode));
        if let Some((depth, mode)) = self.shown_mode(path) {
            best = match best {
                None => Some((depth, mode)),
                Some((old, _)) if depth > old => Some((depth, mode)),
                Some((old, prior)) if depth == old => Some((old, prior.min(mode))),
                found => found,
            };
        }
        configured.min(best.map_or(configured, |(_, mode)| mode))
    }

    pub fn strongest_mode(&self, prefix: &[u32], configured: Mode, cap: Option<Mode>) -> Mode {
        let norm = norm_abs(prefix);
        self.shown
            .iter()
            .filter_map(|entry| {
                entry
                    .mode
                    .filter(|_| under(&entry.head, &norm) || under(&norm, &entry.head))
            })
            .map(|mode| configured.min(mode))
            .fold(configured.min(cap.unwrap_or(Mode::Exec)), Mode::max)
    }

    pub fn readonly_below(
        &self,
        path: &[u32],
        prefix: &[u32],
        configured: Mode,
        cap: Option<Mode>,
    ) -> Option<Text> {
        let norm = norm_abs(path);
        for entry in &self.shown {
            let Some(mode) = entry.mode else {
                continue;
            };
            if entry.pattern.is_some() {
                if mode == Mode::Read && (under(&entry.head, &norm) || under(&norm, &entry.head)) {
                    return Some(path.to_vec());
                }
            } else {
                let anchor = norm_abs(&entry.path);
                if strict_under(&anchor, &norm)
                    && self.effective_mode(&anchor, prefix, configured, cap) == Mode::Read
                {
                    return Some(anchor);
                }
            }
        }
        None
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::policy::Show;
    use serde_json::Value;

    fn text(value: &str) -> Text {
        value.chars().map(u32::from).collect()
    }
    fn strings(value: &Value) -> Vec<Text> {
        value
            .as_array()
            .unwrap()
            .iter()
            .map(|value| text(value.as_str().unwrap()))
            .collect()
    }
    fn mode(value: &Value) -> Option<Mode> {
        match value.as_str() {
            Some("read") => Some(Mode::Read),
            Some("write") => Some(Mode::Write),
            Some("exec") => Some(Mode::Exec),
            None => None,
            Some(other) => panic!("unknown mode {other}"),
        }
    }
    fn matcher(hide: &[&str], show: &[(&str, Option<Mode>)]) -> VisibilityMatcher {
        VisibilityMatcher::new(Visibility {
            hidden: classify_paths(&hide.iter().map(|value| text(value)).collect::<Vec<_>>()),
            shown: show
                .iter()
                .map(|(path, mode)| Show {
                    path: text(path),
                    mode: *mode,
                })
                .collect(),
            ..Visibility::default()
        })
    }

    #[test]
    fn hides_read_exact_subtrees_component_names_and_anchored_paths() {
        let hidden = |hide: &[&str], path: &str| !matcher(hide, &[]).path_visible(&text(path));
        for path in ["/s3/secrets", "/s3/secrets/a.txt", "/s3/secrets/deep/b"] {
            assert!(hidden(&["/s3/secrets"], path));
        }
        for path in ["/s3", "/s3/secretsfoo", "/s3/other"] {
            assert!(!hidden(&["/s3/secrets"], path));
        }
        assert!(hidden(&["/s3/secrets/"], "/s3/secrets"));
        assert!(hidden(&["s3/secrets"], "/s3/secrets/a"));
        assert!(hidden(&["/s3"], "/s3/any/depth"));
        assert!(hidden(&["*.key"], "/other/deep/c.key"));
        assert!(hidden(&["*.key"], "/a/b.key/inside.txt"));
        assert!(!hidden(&["*.key"], "/a/keyed"));
        assert!(hidden(&["/config/*.pem"], "/config/x.pem/sub"));
        assert!(hidden(&["/config/*.pem"], "/config/nested/x.pem"));
        assert!(!hidden(&["/config/*.pem"], "/other/x.pem"));
        let vars = VisibilityMatcher::new(Visibility {
            vars: classify_vars(&[text("SLACK_TOKEN"), text("AWS_*")]),
            ..Visibility::default()
        });
        assert!(vars.var_hidden(&text("SLACK_TOKEN")));
        assert!(!vars.var_hidden(&text("SLACK_TOKEN2")));
        assert!(vars.var_hidden(&text("AWS_ACCESS_KEY_ID")));
        assert!(!vars.var_hidden(&text("HOME")));
    }

    #[test]
    fn covers_scores_and_shown_modes_read_the_anchor() {
        let vis = matcher(&["/s3/secrets", "/repo/docs/*", "*.pem"], &[]);
        for path in ["/s3/secrets", "/s3", "/", "/repo/docs", "/repo"] {
            assert!(vis.path_covers(&text(path), true), "{path}");
        }
        for path in ["/s3/secrets/a", "/s3/other", "/repo/docs/x", "/x"] {
            assert!(!vis.path_covers(&text(path), true), "{path}");
        }
        assert!(!vis.path_covers(&text("/repo"), false));
        let scored = matcher(&["/repo", "/repo/sealed/*", "*.pem"], &[]);
        assert_eq!(scored.hide_depth(&text("/repo/a/b/c")), Some(1));
        assert_eq!(scored.hide_depth(&text("/repo/sealed/x/deep")), Some(2));
        assert_eq!(scored.hide_depth(&text("/x/k.pem/y")), Some(0));
        assert_eq!(scored.hide_depth(&text("/other")), None);
        let shown = matcher(
            &[],
            &[
                ("/repo", Some(Mode::Read)),
                ("/repo/build", Some(Mode::Write)),
                ("/repo/public", None),
            ],
        );
        assert_eq!(
            shown.shown_mode(&text("/repo/src/a.py")),
            Some((1, Mode::Read))
        );
        assert_eq!(
            shown.shown_mode(&text("/repo/build/out")),
            Some((2, Mode::Write))
        );
        assert_eq!(
            shown.shown_mode(&text("/repo/public/x")),
            Some((1, Mode::Read))
        );
        assert_eq!(shown.show_depth(&text("/repo/public/x")), Some(2));
        assert_eq!(shown.shown_mode(&text("/elsewhere")), None);
        let tied = matcher(
            &[],
            &[("/repo", Some(Mode::Exec)), ("/repo/*", Some(Mode::Read))],
        );
        assert_eq!(tied.shown_mode(&text("/repo/x")), Some((1, Mode::Read)));
        assert_eq!(
            matcher(&[], &[("*.md", None)]).show_depth(&text("/a/x.md")),
            None
        );
    }

    #[test]
    fn hydrated_component_patterns_keep_zero_anchor_depth() {
        let matcher = VisibilityMatcher::new(Visibility {
            hidden: PathScope {
                paths: Vec::new(),
                patterns: vec![text("secret")],
            },
            shown: vec![Show {
                path: text("/secret"),
                mode: None,
            }],
            ..Visibility::default()
        });
        assert_eq!(matcher.hide_depth(&text("/secret/x")), Some(0));
        assert!(matcher.path_visible(&text("/secret/x")));
    }

    #[test]
    fn pre_migration_shared_visibility_cases() {
        let corpus: Value =
            serde_json::from_str(include_str!("../../../../integ/policy/matching.json")).unwrap();
        for case in corpus["visibility"].as_array().unwrap() {
            let matcher = VisibilityMatcher::new(Visibility {
                hidden: classify_paths(&strings(&case["hide"])),
                shown: case["show"]
                    .as_array()
                    .unwrap()
                    .iter()
                    .map(|entry| Show {
                        path: text(entry["path"].as_str().unwrap()),
                        mode: mode(&entry["mode"]),
                    })
                    .collect(),
                vars: classify_vars(&strings(&case["vars"])),
            });
            for query in case["queries"].as_array().unwrap() {
                let path = text(query["path"].as_str().unwrap());
                assert_eq!(
                    matcher.path_visible(&path),
                    query["visible"].as_bool().unwrap(),
                    "{query}"
                );
                assert_eq!(
                    matcher.hide_depth(&path),
                    query["hide_depth"].as_u64().map(|depth| depth as usize),
                    "{query}"
                );
                assert_eq!(
                    matcher.show_depth(&path),
                    query["show_depth"].as_u64().map(|depth| depth as usize),
                    "{query}"
                );
                assert_eq!(
                    matcher.shown_mode(&path),
                    query["mode"]
                        .as_array()
                        .map(|pair| (pair[0].as_u64().unwrap() as usize, mode(&pair[1]).unwrap())),
                    "{query}"
                );
                assert_eq!(
                    matcher.hides_intersect(&path),
                    query["hidden_under"].as_bool().unwrap(),
                    "{query}"
                );
            }
            for query in case["moves"].as_array().unwrap() {
                assert_eq!(
                    matcher.move_reveals(
                        &text(query["src"].as_str().unwrap()),
                        &text(query["dst"].as_str().unwrap())
                    ),
                    query["reveals"].as_bool().unwrap()
                );
            }
            for query in case["variables"].as_array().unwrap() {
                assert_eq!(
                    matcher.var_hidden(&text(query["name"].as_str().unwrap())),
                    query["hidden"].as_bool().unwrap()
                );
            }
        }
    }

    #[test]
    fn a_show_reopens_what_it_covers_but_not_what_it_leads_through() {
        let vis = matcher(&["/notes/private"], &[("/notes/private/public", None)]);
        assert!(!vis.hidden_within(&text("/notes/private/public")));
        assert!(!vis.hidden_within(&text("/notes/private/public/a")));
        assert!(vis.hidden_within(&text("/notes/private")));
        assert!(vis.hidden_within(&text("/notes")));
        assert!(vis.hidden_within(&text("/notes/private/other")));
        assert!(vis.hides_intersect(&text("/notes/private/public/a")));
        let nested = matcher(
            &["/notes/private", "/notes/private/public/secret"],
            &[("/notes/private/public", None)],
        );
        assert!(nested.hidden_within(&text("/notes/private/public")));
        assert!(!nested.hidden_within(&text("/notes/private/public/a")));
    }

    #[test]
    fn depth_ties_nested_hides_and_glob_show_anchors() {
        let vis = matcher(
            &["/repo", "/repo/public/private"],
            &[("/repo", None), ("/repo/public/*", None)],
        );
        assert!(vis.path_visible(&text("/repo")));
        assert!(vis.path_visible(&text("/repo/public")));
        assert!(vis.path_visible(&text("/repo/public/a")));
        assert!(!vis.path_visible(&text("/repo/public/private/a")));
        assert!(!vis.path_visible(&text("/repo/secret")));
        let tied = matcher(&["/repo/public"], &[("/repo/public/*", None)]);
        assert!(!tied.path_visible(&text("/repo/public")));
    }

    #[test]
    fn scopes_distinguish_containment_and_possible_intersection() {
        let vis = matcher(&["/repo/*/secret"], &[]);
        assert!(!vis.path_covers(&text("/repo/public"), true));
        assert!(vis.hides_intersect(&text("/repo/public")));
        assert!(!vis.hides_intersect(&text("/elsewhere")));
        assert!(vis.path_covers(&text("/repo"), false));
        assert!(!vis.path_covers(&text("/"), false));
        assert!(vis.path_covers(&text("/"), true));
        assert_eq!(anchor_depth(&text("/repo//private")), 1);
        assert_eq!(show_head(&text("/repo/public/*/key")), text("/repo/public"));
    }

    #[test]
    fn supplied_links_preserve_target_names_before_parent_steps() {
        let vis = matcher(&["/data/secret"], &[]);
        let trace = vec![
            LinkStep::Follow(text("/link")),
            LinkStep::Enter {
                path: text("/data/secret"),
                next_is_parent: true,
            },
            LinkStep::Landing(text("/data/public/file")),
        ];
        assert!(vis.link_trace_hidden(&trace));
        assert!(vis.link_trace_hidden(&[
            LinkStep::Follow(text("/relative")),
            LinkStep::Landing(text("/data/secret"))
        ]));
        assert!(!vis.link_trace_hidden(&[LinkStep::Landing(text("/data/secret"))]));
        assert!(!vis.link_trace_hidden(&[
            LinkStep::Follow(text("/a")),
            LinkStep::Follow(text("/b")),
            LinkStep::HopLimit
        ]));
        assert!(
            vis.link_trace_hidden(&[LinkStep::Follow(text("/data/secret")), LinkStep::HopLimit])
        );
        assert_eq!(
            vis.visible_links(&[
                LinkCandidate {
                    path: text("/data/secret/name"),
                    trace: vec![]
                },
                LinkCandidate {
                    path: text("/public"),
                    trace
                },
                LinkCandidate {
                    path: text("/open"),
                    trace: vec![]
                },
            ]),
            vec![false, false, true]
        );
    }

    #[test]
    fn moving_component_hides_keeps_names_hidden_but_anchored_hides_reveal() {
        assert!(!matcher(&["*.key"], &[]).move_reveals(&text("/repo"), &text("/public")));
        assert!(matcher(&["/repo/private"], &[]).move_reveals(&text("/repo"), &text("/public")));
        assert!(
            !matcher(&["/repo/private", "/public/private"], &[])
                .move_reveals(&text("/repo"), &text("/public"))
        );
        assert!(
            matcher(&["/repo/*/secret"], &[]).move_reveals(&text("/repo/sub"), &text("/public"))
        );
    }

    #[test]
    fn a_move_is_told_apart_where_an_entry_covers_one_end_only() {
        let (src, dst) = (text("/repo/box"), text("/repo/new"));
        let apart = |hides: &[&str]| {
            let vis = matcher(hides, &[]);
            let told = vis.tells_apart(&src, &dst);
            assert_eq!(told, vis.tells_apart(&dst, &src), "{hides:?}");
            told
        };
        for one_end in [
            "/repo/box/secret",
            "/repo/new/a/b",
            "/repo/box/*.txt",
            "/repo/new/**",
            "/repo/box",
            "/repo/*b*.txt",
            "/repo/[a-m]*/key",
        ] {
            assert!(apart(&[one_end]), "{one_end}");
        }
        for both_or_neither in [
            "*.env",
            "/repo/*.env",
            "/repo/*.t?t",
            "/repo/*/key",
            "/repo/**/keys/*",
            "/repo/?*",
            "/repo",
            "/repo/box2/x",
            "/out/*",
        ] {
            assert!(!apart(&[both_or_neither]), "{both_or_neither}");
        }
        assert!(!apart(&["/repo/box", "/repo/new"]));
        assert!(matcher(&["/repo/*.env"], &[]).tells_apart(&src, &text("/out/box")));
        assert!(!matcher(&[], &[]).tells_apart(&src, &dst));
    }

    /// Entries of every kind around the folders of `MOVES`.
    const ENTRIES: &str = "/ /r /r/a /r/a/c /r/a/c/d /r/b /r/b/c /r/b/c/d *d c /r/*d /r/*/c \
                           /r/a/* /r/b/**/d /r/?/c/* /*/a /r/[ab]/*";
    const MOVES: [(&str, &str); 4] = [
        ("/r/a", "/r/b"),
        ("/r/a/c", "/r/b/x"),
        ("/r/a", "/r/b/c"),
        ("/r/a/c", "/s"),
    ];

    /// Every two of `ENTRIES`.
    fn entry_pairs() -> impl Iterator<Item = [&'static str; 2]> {
        let entries = || ENTRIES.split(' ');
        entries()
            .enumerate()
            .flat_map(move |(at, one)| entries().take(at + 1).map(move |two| [one, two]))
    }

    /// Paths a folder holds, up to three names deep.
    fn held() -> Vec<String> {
        let names = ["c", "d", "x"];
        let mut held = names.map(String::from).to_vec();
        for at in 0..12 {
            for name in names {
                held.push(format!("{}/{name}", held[at]));
            }
        }
        held
    }

    #[test]
    fn a_move_not_told_apart_is_covered_alike_all_the_way_down() {
        let (held, mut alike) = (held(), 0);
        for pair in entry_pairs() {
            let vis = matcher(&pair, &[]);
            let covers = |path: String| vis.hide_depth(&text(&path)).is_some();
            for (src, dst) in MOVES {
                if vis.tells_apart(&text(src), &text(dst)) {
                    continue;
                }
                alike += 1;
                for name in &held {
                    let ends = [src, dst].map(|folder| covers(format!("{folder}/{name}")));
                    assert_eq!(ends[0], ends[1], "{pair:?} {src} {dst} {name}");
                }
            }
        }
        assert!(alike > 100, "{alike}");
    }

    #[test]
    fn a_moved_name_lands_where_the_session_sees_it() {
        let landed = |vis: &VisibilityMatcher, names: &[&str]| {
            let names: Vec<Text> = names.iter().map(|name| text(name)).collect();
            let landed = vis.landed(&text("/r/box"), &text("/r/new"), &names);
            (landed.hidden, landed.below)
        };
        let exact = matcher(&["/r/new/in/k", "/r/new/gone"], &[]);
        assert_eq!(landed(&exact, &["", "a", "in"]), (None, vec![0, 2]));
        assert_eq!(landed(&exact, &["a", "gone", "in"]), (Some(1), vec![]));
        let named = matcher(&["*.key", "/r/*.pem", "/out/x"], &[]);
        assert_eq!(landed(&named, &["", "in"]), (None, vec![]));
        assert_eq!(landed(&matcher(&[], &[]), &["", "a"]), (None, vec![]));
        // A show is deeper than a hide by name, so what it reopens is hidden
        // again wherever no show covers it.
        let into = matcher(&["/r/new", "*.key"], &[("/r/new/pub", None)]);
        assert_eq!(landed(&into, &["", "pub"]), (None, vec![0]));
        assert_eq!(landed(&into, &["pub", "a"]), (Some(1), vec![]));
        let out = matcher(&["*.key"], &[("/r/box", None)]);
        assert_eq!(landed(&out, &["", "in", "a.key"]), (Some(2), vec![0, 1]));
        for shows in [&["/r"][..], &["/r/box", "/r/new"], &["/r/*"]] {
            let shows: Vec<_> = shows.iter().map(|show| (*show, None)).collect();
            let between = matcher(&["/", "*.key", "/r/x/*"], &shows);
            assert_eq!(
                landed(&between, &["", "a.key"]),
                (None, vec![]),
                "{shows:?}"
            );
        }
    }

    #[test]
    fn a_move_landing_in_sight_is_in_sight_all_the_way_down() {
        let (held, mut clear) = (held(), 0);
        for pair in entry_pairs() {
            for show in ENTRIES.split(' ').map(Some).chain([None]) {
                let shows: Vec<_> = show.into_iter().map(|show| (show, None)).collect();
                let vis = matcher(&pair, &shows);
                let sees = |path: String| vis.path_visible(&text(&path));
                for (src, dst) in MOVES {
                    let landed = vis.landed(&text(src), &text(dst), &[vec![]]);
                    if !sees(src.into()) || landed != Landed::default() {
                        continue;
                    }
                    clear += 1;
                    for name in &held {
                        assert!(
                            !sees(format!("{src}/{name}")) || sees(format!("{dst}/{name}")),
                            "{pair:?} show {show:?} {src} {dst} {name}"
                        );
                    }
                }
            }
        }
        assert!(clear > 1000, "{clear}");
    }

    #[test]
    fn link_fold_preserves_context_and_absorbing_states_at_every_split() {
        let vis = matcher(&["/secret"], &[]);
        let traces = [
            vec![
                LinkStep::Enter {
                    path: text("/secret"),
                    next_is_parent: true,
                },
                LinkStep::Landing(text("/secret")),
            ],
            vec![
                LinkStep::Follow(text("/open")),
                LinkStep::Landing(text("/open")),
                LinkStep::Enter {
                    path: text("/secret"),
                    next_is_parent: true,
                },
            ],
            vec![
                LinkStep::Follow(text("/open")),
                LinkStep::HopLimit,
                LinkStep::Follow(text("/secret")),
            ],
            vec![LinkStep::Follow(text("/secret")), LinkStep::HopLimit],
        ];
        assert_eq!(
            vis.fold_link_trace(LinkState::Unfollowed, &traces[0]),
            LinkState::Unfollowed
        );
        assert_eq!(
            vis.fold_link_trace(LinkState::Unfollowed, &traces[1]),
            LinkState::Hidden
        );
        assert_eq!(
            vis.fold_link_trace(LinkState::Unfollowed, &traces[2]),
            LinkState::HopLimit
        );
        assert_eq!(
            vis.fold_link_trace(LinkState::Unfollowed, &traces[3]),
            LinkState::Hidden
        );
        for state in [
            LinkState::Unfollowed,
            LinkState::Followed,
            LinkState::Hidden,
            LinkState::HopLimit,
        ] {
            for trace in &traces {
                let expected = vis.fold_link_trace(state, trace);
                for split in 0..=trace.len() {
                    let partial = vis.fold_link_trace(state, &trace[..split]);
                    assert_eq!(vis.fold_link_trace(partial, &trace[split..]), expected);
                }
                for size in 1..=3 {
                    let partial = trace
                        .chunks(size)
                        .fold(state, |prior, chunk| vis.fold_link_trace(prior, chunk));
                    assert_eq!(partial, expected);
                }
            }
        }
    }

    #[test]
    fn effective_modes_retain_depth_ties_caps_and_readonly_descendants() {
        let vis = matcher(
            &[],
            &[
                ("/repo/build", Some(Mode::Write)),
                ("/repo/build", Some(Mode::Exec)),
                ("/repo/build/locked", Some(Mode::Read)),
                ("/repo/bin/*", Some(Mode::Exec)),
            ],
        );
        assert_eq!(
            vis.shown_mode(&text("/repo/build/a")),
            Some((2, Mode::Write))
        );
        assert_eq!(
            vis.effective_mode(
                &text("/repo/build/a"),
                &text("/repo"),
                Mode::Exec,
                Some(Mode::Read)
            ),
            Mode::Write
        );
        assert_eq!(
            vis.effective_mode(
                &text("/repo/build/a"),
                &text("/repo"),
                Mode::Read,
                Some(Mode::Read)
            ),
            Mode::Read
        );
        assert_eq!(
            vis.effective_mode(
                &text("/repo/other"),
                &text("/repo"),
                Mode::Exec,
                Some(Mode::Read)
            ),
            Mode::Read
        );
        assert_eq!(
            vis.strongest_mode(&text("/repo"), Mode::Exec, Some(Mode::Read)),
            Mode::Exec
        );
        assert_eq!(
            vis.readonly_below(
                &text("/repo/build"),
                &text("/repo"),
                Mode::Exec,
                Some(Mode::Read)
            ),
            Some(text("/repo/build/locked"))
        );
        let tied = matcher(&[], &[("/repo/*", Some(Mode::Exec))]);
        assert_eq!(
            tied.effective_mode(
                &text("/repo/a"),
                &text("/repo"),
                Mode::Exec,
                Some(Mode::Read)
            ),
            Mode::Read
        );
        let pattern = matcher(&[], &[("/repo/*/locked", Some(Mode::Read))]);
        assert_eq!(
            pattern.readonly_below(&text("/repo/sub"), &text("/repo"), Mode::Exec, None),
            Some(text("/repo/sub"))
        );
    }

    #[test]
    fn lone_surrogates_and_non_bmp_units_use_existing_shell_glob_semantics() {
        let vis = VisibilityMatcher::new(Visibility {
            hidden: PathScope {
                patterns: vec![vec![47, 42, 0xd800]],
                ..PathScope::default()
            },
            ..Visibility::default()
        });
        assert_eq!(vis.hide_depth(&[47, 0x1f600, 0xd800]), Some(0));
        assert!(vis.path_visible(&[47, 0x1f600]));
        let negated = matcher(&["[^a]*.key"], &[]);
        assert!(!negated.path_visible(&text("/b.key")));
        assert!(negated.path_visible(&text("/a.key")));
    }
}
