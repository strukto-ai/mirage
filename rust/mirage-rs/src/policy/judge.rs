use serde::{Deserialize, Serialize};

use super::profile::anchored;
use super::tree::{Branch, CompiledTree, Line, Node, Placed, Verdict, rank, resolve};
use super::visibility::{child, norm_abs};
use super::{
    CommandFacts, FlagFact, Matched, Outcome, PathFact, Reading, Subject, Text, Visibility,
    VisibilityMatcher, classify_paths,
};

/// One command tree of a session and where it applies: everywhere, or,
/// for a mount's tree, on a line working inside that mount.
#[derive(Clone, Debug, Default, PartialEq, Eq, Deserialize, Serialize)]
#[serde(default)]
pub struct ScopedTree {
    pub mount: Option<Text>,
    pub root: Node,
}

/// A session's command trees: the profile's top-level tree, each mount's
/// tree and the inline permissions' trees, each judged on its own.
#[derive(Clone, Debug, Default, PartialEq, Eq, Deserialize, Serialize)]
#[serde(default)]
pub struct Trees {
    pub trees: Vec<ScopedTree>,
}

/// A leaf as a host names it: its decision, why, the paths it covers,
/// its place in its tree and the mount that tree belongs to. Its index
/// in `AdmissionMatcher::rules` is the id a ruling gives.
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
pub struct RuleLeaf {
    pub decision: Outcome,
    pub reason: Text,
    pub paths: Vec<Text>,
    pub at: Text,
    pub mount: Option<Text>,
}

/// A line's walk through one tree, kept by the host for the files the
/// line reaches.
#[derive(Clone, Debug, Default, PartialEq, Eq, Deserialize, Serialize)]
#[serde(default)]
pub struct Walked {
    pub tree: usize,
    pub branches: Vec<Branch>,
}

/// What a folder's move does to names in it: the first that must stay,
/// and, by index, those with something below them still to judge.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize)]
pub struct Moved {
    pub kept: Option<Kept>,
    pub below: Vec<usize>,
}

/// A name a rule keeps where it is, by index, and whether the rule covers
/// it at the new place rather than the old.
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
pub struct Kept {
    pub name: usize,
    pub landing: bool,
    pub rule: usize,
}

/// The answer for one line: the strictest decision over every tree that
/// applies and every path the line names.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize)]
pub struct Ruling {
    pub outcome: Outcome,
    pub rule: Option<usize>,
    pub matched_path: Option<Text>,
    pub asks: Vec<usize>,
    pub matched: Option<Matched>,
}

/// A line's words as the trees read them. A command with no grammar
/// gives its name as the path and every later word as an operand.
pub struct Read {
    path: Vec<Text>,
    flags: Vec<FlagFact>,
    operands: Vec<Text>,
}

impl Read {
    pub fn new(tokens: &[Text], reading: Option<&Reading>) -> Self {
        match reading {
            Some(reading) => Self {
                path: reading.path.clone(),
                flags: reading.flags.clone(),
                operands: reading.operands.clone(),
            },
            None => Self {
                path: tokens.first().cloned().into_iter().collect(),
                flags: Vec::new(),
                operands: tokens.iter().skip(1).cloned().collect(),
            },
        }
    }

    pub fn line(&self, tool: bool) -> Line<'_> {
        Line {
            path: &self.path,
            flags: &self.flags,
            operands: &self.operands,
            tool,
        }
    }
}

struct Scoped {
    mount: Option<Text>,
    tree: CompiledTree,
}

pub struct AdmissionMatcher {
    trees: Vec<Scoped>,
    table: Vec<Placed>,
    rules: Vec<RuleLeaf>,
    scopes: Vec<Option<VisibilityMatcher>>,
}

impl AdmissionMatcher {
    /// Compile a session's trees into one leaf table. A mount tree's
    /// paths are anchored to the mount, as a mount section's paths are.
    pub fn new(trees: Trees) -> Self {
        let mut table = Vec::new();
        let mut rules = Vec::new();
        let mut scopes = Vec::new();
        let mut compiled = Vec::new();
        for scoped in trees.trees {
            let start = table.len();
            let tree = CompiledTree::new(&scoped.root, &mut table);
            let mount = scoped.mount.as_deref().map(norm_abs);
            for placed in &mut table[start..] {
                if let Some(root) = &mount {
                    placed.leaf.paths = anchored(&placed.leaf.paths, root);
                }
                let leaf = &placed.leaf;
                scopes.push((!leaf.paths.is_empty()).then(|| {
                    VisibilityMatcher::new(Visibility {
                        hidden: classify_paths(&leaf.paths),
                        ..Visibility::default()
                    })
                }));
                rules.push(RuleLeaf {
                    decision: leaf.decision,
                    reason: leaf.reason.clone(),
                    paths: leaf.paths.clone(),
                    at: placed.at.clone(),
                    mount: mount.clone(),
                });
            }
            compiled.push(Scoped { mount, tree });
        }
        Self {
            trees: compiled,
            table,
            rules,
            scopes,
        }
    }

    pub fn rules(&self) -> &[RuleLeaf] {
        &self.rules
    }

    pub fn tree_count(&self) -> usize {
        self.trees.len()
    }

    pub fn has_rules(&self) -> bool {
        !self.trees.is_empty()
    }

    fn reaches(&self, id: usize, subject: &Subject) -> bool {
        let Some(scope) = &self.scopes[id] else {
            return true;
        };
        subject.path.as_ref().is_some_and(|path| {
            let path = &path.virtual_path;
            scope.hide_depth(path).is_some()
                || (subject.holds && scope.path_covers(path, subject.ancestors))
        })
    }

    /// How narrowly a refusal speaks, to break a tie between two equally
    /// strict ones: 2 for a leaf naming the command or with paths, 1 for
    /// a mount tree's root decision, 0 for the top-level root's. A root's
    /// own decision is a leaf at `/*` with no paths.
    fn standing(&self, leaf: Option<usize>, mounted: bool) -> u8 {
        let root = leaf.is_none_or(|id| {
            let rule = &self.rules[id];
            rule.paths.is_empty() && rule.at.split(|&unit| unit == 47).nth(1) == Some(&[42][..])
        });
        if root { u8::from(mounted) } else { 2 }
    }

    fn covers(&self, id: usize, path: &[u32]) -> bool {
        self.scopes[id]
            .as_ref()
            .is_none_or(|scope| scope.hide_depth(path).is_some())
    }

    /// Judge a line: every tree that applies to it, once for each path it
    /// names (once when it names none), the strictest result winning.
    /// Between two equally strict refusals the narrower one speaks
    /// (`standing`): a leaf naming the command or its paths over a tree
    /// root's own decision, and a mount's root over the top-level root.
    /// Every ask behind an ask result is reported, since the host needs
    /// each one answered.
    pub fn decide(&self, facts: &CommandFacts) -> Ruling {
        let read = Read::new(&facts.tokens, facts.line.as_ref());
        let line = read.line(facts.tool);
        let subjects = subjects(facts);
        let mut best: Option<(Verdict, &Subject, u8)> = None;
        let mut asks: Vec<usize> = Vec::new();
        for scoped in &self.trees {
            if scoped
                .mount
                .as_ref()
                .is_some_and(|mount| !touches(mount, facts))
            {
                continue;
            }
            let mounted = scoped.mount.is_some();
            let branches = scoped.tree.walk(&line);
            for subject in &subjects {
                let verdict = resolve(&branches, &self.table, &|id| self.reaches(id, subject));
                for &id in &verdict.asks {
                    if !asks.contains(&id) {
                        asks.push(id);
                    }
                }
                let standing = self.standing(verdict.leaf, mounted);
                if best.as_ref().is_none_or(|(held, _, held_standing)| {
                    let (now, then) = (rank(verdict.outcome), rank(held.outcome));
                    now > then
                        || (now == then && now > rank(Outcome::Allow) && standing > *held_standing)
                }) {
                    best = Some((verdict, subject, standing));
                }
            }
        }
        let Some((verdict, subject, _)) = best else {
            return Ruling::default();
        };
        Ruling {
            outcome: verdict.outcome,
            rule: verdict.leaf.filter(|_| verdict.outcome != Outcome::Allow),
            matched_path: verdict
                .leaf
                .filter(|&id| !self.rules[id].paths.is_empty())
                .and(subject.path.as_ref())
                .map(|path| path.display_path.clone()),
            asks: if verdict.outcome == Outcome::Ask {
                asks
            } else {
                Vec::new()
            },
            matched: verdict.matched,
        }
    }

    /// Judge the files a redirect opens that no command owns: a compound
    /// statement's (`{ cat; } < f`, a loop, a subshell) or a bare one
    /// (`> f`). There is no command to walk, so only a root leaf scoped
    /// to a path the redirect opens speaks: one with paths, or one of a
    /// mount tree, whose scope is its mount. A top-level root leaf with
    /// no paths is about commands and says nothing here. Each tree that
    /// applies is judged on its own and the strictest wins, as in
    /// `decide`.
    pub fn redirect(&self, paths: &[Text]) -> Ruling {
        let read = Read::new(&[], None);
        let line = read.line(true);
        let mut best: Option<(Verdict, &Text)> = None;
        let mut asks: Vec<usize> = Vec::new();
        for scoped in &self.trees {
            let branches = scoped.tree.walk(&line);
            for path in paths {
                if scoped
                    .mount
                    .as_ref()
                    .is_some_and(|mount| !under(path, mount))
                {
                    continue;
                }
                let verdict = resolve(&branches, &self.table, &|id| {
                    (scoped.mount.is_some() || !self.rules[id].paths.is_empty())
                        && self.covers(id, path)
                });
                for &id in &verdict.asks {
                    if !asks.contains(&id) {
                        asks.push(id);
                    }
                }
                if best
                    .as_ref()
                    .is_none_or(|(held, _)| rank(verdict.outcome) > rank(held.outcome))
                {
                    best = Some((verdict, path));
                }
            }
        }
        let Some((verdict, path)) = best else {
            return Ruling::default();
        };
        let refuses = verdict.outcome != Outcome::Allow;
        Ruling {
            outcome: verdict.outcome,
            rule: verdict.leaf.filter(|_| refuses),
            matched_path: refuses.then(|| path.clone()),
            asks: if verdict.outcome == Outcome::Ask {
                asks
            } else {
                Vec::new()
            },
            matched: None,
        }
    }

    /// A line's walk through every tree, which the host keeps for the
    /// files the line reaches (`io_reach`, `io_refusal`). A tree whose
    /// walk holds no deny and no ask is left out, since it can refuse no
    /// file: a line every tree allows walks nothing, and the host asks
    /// nothing for the files it reaches.
    pub fn naming(&self, tokens: &[Text], reading: Option<&Reading>, tool: bool) -> Vec<Walked> {
        let read = Read::new(tokens, reading);
        let line = read.line(tool);
        self.trees
            .iter()
            .enumerate()
            .map(|(tree, scoped)| Walked {
                tree,
                branches: scoped.tree.walk(&line),
            })
            .filter(|walked| {
                Self::walked_ids(std::slice::from_ref(walked))
                    .any(|id| self.rules[id].decision != Outcome::Allow)
            })
            .collect()
    }

    fn walked_ids<'w>(walked: &'w [Walked]) -> impl Iterator<Item = usize> + 'w {
        walked.iter().flat_map(|w| {
            w.branches.iter().flat_map(|branch| {
                branch
                    .steps
                    .iter()
                    .chain(&branch.groups)
                    .flat_map(|group| group.first.iter().chain(&group.then).copied())
            })
        })
    }

    /// Whether a decision the line's walk holds is scoped to a path at or
    /// under this one, so a walk below it has entries to judge. A mount
    /// tree's deny or ask with no paths is scoped to its mount, so a walk
    /// above or inside the mount reaches it. An ask the line holds a grant
    /// for refuses nothing (`io_refusal`), so it reaches nothing.
    pub fn io_reach(&self, walked: &[Walked], path: &[u32], granted: &[usize]) -> bool {
        walked.iter().any(|w| {
            let mount = self.trees.get(w.tree).and_then(|s| s.mount.as_ref());
            Self::walked_ids(std::slice::from_ref(w)).any(|id| {
                if self.rules[id].decision == Outcome::Ask && granted.contains(&id) {
                    return false;
                }
                match self.scopes.get(id).and_then(Option::as_ref) {
                    Some(scope) => scope.hides_intersect(path),
                    None => {
                        self.rules[id].decision != Outcome::Allow
                            && mount.is_some_and(|m| under(path, m) || under(m, path))
                    }
                }
            })
        })
    }

    /// The leaf that refuses a file the line reaches, judged as one more
    /// path of the line: a deny, or an ask the line was not granted. Every
    /// tree's asks count, as in `decide`, so a grant one tree asked for
    /// never answers another's.
    pub fn io_refusal(&self, walked: &[Walked], path: &[u32], granted: &[usize]) -> Option<usize> {
        let mut best: Option<Verdict> = None;
        let mut asks: Vec<usize> = Vec::new();
        for w in walked {
            let Some(scoped) = self.trees.get(w.tree) else {
                continue;
            };
            if scoped
                .mount
                .as_ref()
                .is_some_and(|mount| !under(path, mount))
            {
                continue;
            }
            let verdict = resolve(&w.branches, &self.table, &|id| self.covers(id, path));
            for &id in &verdict.asks {
                if !asks.contains(&id) {
                    asks.push(id);
                }
            }
            if best
                .as_ref()
                .is_none_or(|held| rank(verdict.outcome) > rank(held.outcome))
            {
                best = Some(verdict);
            }
        }
        let verdict = best?;
        match verdict.outcome {
            Outcome::Deny => verdict.leaf,
            Outcome::Ask => asks.into_iter().find(|id| !granted.contains(id)),
            Outcome::Allow => None,
        }
    }

    /// Judge the names in a folder the line moves from `src` to `dst`, each
    /// at both places, as one more path of the line. A name goes where the
    /// line may touch it at both, or where every rule that could refuse it
    /// covers both or neither: a rule left behind would no longer hold, for
    /// this command or another it also names. An empty name is the folder.
    pub fn io_moved(
        &self,
        walked: &[Walked],
        src: &[u32],
        dst: &[u32],
        names: &[Text],
        granted: &[usize],
    ) -> Moved {
        if !Self::walked_ids(walked).any(|id| self.refuses(id, granted)) {
            return Moved::default();
        }
        let (src, dst) = (norm_abs(src), norm_abs(dst));
        let mut below = Vec::new();
        for (name, part) in names.iter().enumerate() {
            let (old, new) = (child(&src, part), child(&dst, part));
            if let Some((landing, rule)) = self.kept(walked, &old, &new, granted) {
                let kept = Some(Kept {
                    name,
                    landing,
                    rule,
                });
                return Moved { kept, below };
            }
            if self.tells_apart(walked, &old, &new) {
                below.push(name);
            }
        }
        Moved { kept: None, below }
    }

    /// Whether a rule could refuse a path of a line run under the grants.
    fn refuses(&self, id: usize, granted: &[usize]) -> bool {
        match self.rules[id].decision {
            Outcome::Allow => false,
            Outcome::Ask => !granted.contains(&id),
            Outcome::Deny => true,
        }
    }

    /// The rule that keeps a path from moving, and whether it covers the
    /// new one.
    fn kept(
        &self,
        walked: &[Walked],
        old: &[u32],
        new: &[u32],
        granted: &[usize],
    ) -> Option<(bool, usize)> {
        let here = self.io_refusal(walked, old, granted);
        let there = self.io_refusal(walked, new, granted);
        match (here, there) {
            (None, None) => None,
            (Some(rule), None) => Some((false, rule)),
            (None, Some(rule)) => Some((true, rule)),
            (Some(_), Some(_)) => walked.iter().find_map(|w| {
                let mount = self.trees.get(w.tree).and_then(|s| s.mount.as_ref());
                let holds = |id: usize, path: &[u32]| {
                    mount.is_none_or(|m| under(path, m)) && self.covers(id, path)
                };
                Self::walked_ids(std::slice::from_ref(w))
                    .filter(|&id| self.refuses(id, granted))
                    .find(|&id| holds(id, old) != holds(id, new))
                    .map(|id| (holds(id, new), id))
            }),
        }
    }

    /// Whether a rule the line's walk holds could cover a name below `old`
    /// and not the same name below `new`, or the reverse.
    fn tells_apart(&self, walked: &[Walked], old: &[u32], new: &[u32]) -> bool {
        walked.iter().any(|w| {
            let mount = self.trees.get(w.tree).and_then(|s| s.mount.as_ref());
            Self::walked_ids(std::slice::from_ref(w)).any(|id| {
                match self.scopes.get(id).and_then(Option::as_ref) {
                    Some(scope) => scope.tells_apart(old, new),
                    None => mount.is_some_and(|m| {
                        under(old, m) != under(new, m)
                            || (!under(old, m) && (under(m, old) || under(m, new)))
                    }),
                }
            })
        })
    }

    /// Whether a session can run a command at all: no tree that applies
    /// everywhere denies every line of it.
    pub fn runs(&self, name: &[u32]) -> bool {
        self.trees
            .iter()
            .filter(|scoped| scoped.mount.as_ref().is_none_or(|mount| mount == &[47]))
            .all(|scoped| scoped.tree.may_run(name, &self.table))
    }

    /// Whether a ruling on the command depends on more than its name: its
    /// words, its options, its paths, or the mount the line works in.
    pub fn reads_args(&self, name: &[u32]) -> bool {
        self.trees.iter().any(|scoped| {
            scoped.tree.reads_args(name, &self.table)
                || (scoped.mount.is_some() && scoped.tree.speaks_for(name))
        })
    }

    /// Whether some tree could refuse or question a line of the command;
    /// with none, every line of it is allowed whatever its words, so a
    /// host need not read them to judge it.
    pub fn watches(&self, name: &[u32]) -> bool {
        self.trees
            .iter()
            .any(|scoped| scoped.tree.watches(name, &self.table))
    }

    /// Whether a ruling on the command depends on the paths it names.
    pub fn scopes_paths(&self, name: &[u32]) -> bool {
        self.trees.iter().any(|scoped| {
            scoped.tree.scopes_paths(name, &self.table)
                || (scoped.mount.is_some() && scoped.tree.speaks_for(name))
        })
    }
}

fn destination(facts: &CommandFacts) -> Option<&PathFact> {
    (facts.moves && facts.operands.len() >= 2 && facts.move_target.is_none())
        .then(|| facts.operands.last())
        .flatten()
}

pub fn subjects(facts: &CommandFacts) -> Vec<Subject> {
    if facts.paths.is_empty() {
        return vec![Subject::default()];
    }
    let mut subjects: Vec<Subject> = facts
        .paths
        .iter()
        .cloned()
        .map(|path| Subject {
            path: Some(path),
            ..Subject::default()
        })
        .collect();
    if facts.subtree {
        let dst = destination(facts);
        let count = facts.operands.len() - usize::from(dst.is_some());
        subjects.extend(facts.operands[..count].iter().cloned().map(|path| Subject {
            path: Some(path),
            holds: true,
            ancestors: true,
        }));
        if let Some(path) = dst {
            subjects.push(Subject {
                path: Some(path.clone()),
                holds: true,
                ancestors: false,
            });
        }
    }
    subjects
}

pub(crate) fn under(path: &[u32], root: &[u32]) -> bool {
    root == [47] || path == root || (path.starts_with(root) && path.get(root.len()) == Some(&47))
}

fn basename(path: &[u32]) -> &[u32] {
    let end = path
        .iter()
        .rposition(|&unit| unit != 47)
        .map_or(0, |at| at + 1);
    let value = &path[..end];
    value.rsplit(|&unit| unit == 47).next().unwrap_or_default()
}

pub(crate) fn touches(mount: &[u32], facts: &CommandFacts) -> bool {
    if under(&facts.cwd, mount) || facts.paths.iter().any(|p| under(&p.virtual_path, mount)) {
        return true;
    }
    if facts.walks {
        return facts.paths.iter().any(|p| under(mount, &p.virtual_path));
    }
    if !facts.subtree {
        return false;
    }
    let mut targets: Vec<&[u32]> = facts.move_target.as_deref().into_iter().collect();
    if let Some(dst) = destination(facts) {
        let name = basename(&dst.virtual_path);
        if facts.operands[..facts.operands.len() - 1]
            .iter()
            .all(|p| basename(&p.virtual_path) != name)
        {
            targets.extend(
                facts
                    .paths
                    .iter()
                    .filter(|p| basename(&p.virtual_path) == name)
                    .map(|p| p.virtual_path.as_slice()),
            );
        }
        targets.push(&dst.virtual_path);
    }
    facts
        .paths
        .iter()
        .any(|p| !targets.contains(&p.virtual_path.as_slice()) && under(mount, &p.virtual_path))
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::{Value, json};

    fn text(value: &str) -> Text {
        value.chars().map(u32::from).collect()
    }

    fn matcher(top: Value, mounts: &[(&str, Value)]) -> AdmissionMatcher {
        let mut trees = vec![ScopedTree {
            mount: None,
            root: crate::policy::document::tree_of(&top).unwrap(),
        }];
        for (prefix, tree) in mounts {
            trees.push(ScopedTree {
                mount: Some(text(prefix)),
                root: crate::policy::document::tree_of(tree).unwrap(),
            });
        }
        AdmissionMatcher::new(Trees { trees })
    }

    fn path(value: &str) -> PathFact {
        PathFact {
            virtual_path: text(value),
            display_path: text(value),
        }
    }

    fn facts(cwd: &str, words: &[&str], paths: &[&str]) -> CommandFacts {
        CommandFacts {
            tokens: words.iter().map(|w| text(w)).collect(),
            cwd: text(cwd),
            paths: paths.iter().map(|p| path(p)).collect(),
            operands: paths.iter().map(|p| path(p)).collect(),
            ..CommandFacts::default()
        }
    }

    fn strings(value: &Value) -> Vec<Text> {
        value
            .as_array()
            .map(|items| items.iter().map(|v| text(v.as_str().unwrap())).collect())
            .unwrap_or_default()
    }

    #[test]
    fn frozen_admission_corpus() {
        let corpus: Value =
            serde_json::from_str(include_str!("../../../../integ/policy/matching.json")).unwrap();
        for case in corpus["admissions"].as_array().unwrap() {
            let name = &case["name"];
            let trees = case["trees"]
                .as_array()
                .unwrap()
                .iter()
                .map(|tree| ScopedTree {
                    mount: tree["mount"].as_str().map(text),
                    root: crate::policy::document::tree_of(&tree["commands"]).unwrap(),
                })
                .collect();
            let m = AdmissionMatcher::new(Trees { trees });
            let facts = &case["facts"];
            let ruling = m.decide(&CommandFacts {
                tokens: strings(&facts["tokens"]),
                tool: facts["tool"].as_bool().unwrap(),
                cwd: text(facts["cwd"].as_str().unwrap()),
                paths: strings(&facts["paths"])
                    .iter()
                    .map(|p| path_of(p))
                    .collect(),
                operands: strings(&facts["operands"])
                    .iter()
                    .map(|p| path_of(p))
                    .collect(),
                walks: facts["walks"].as_bool().unwrap(),
                subtree: facts["subtree"].as_bool().unwrap(),
                moves: facts["command"] == "mv",
                ..CommandFacts::default()
            });
            let expected = &case["expected"];
            let at = |id: usize| m.rules()[id].at.clone();
            assert_eq!(
                ruling.outcome,
                serde_json::from_value::<Outcome>(expected["outcome"].clone()).unwrap(),
                "{name}"
            );
            assert_eq!(
                ruling.rule.map(at),
                expected["at"].as_str().map(text),
                "{name}"
            );
            assert_eq!(
                ruling.matched_path,
                expected["matched_path"].as_str().map(text),
                "{name}"
            );
            assert_eq!(
                ruling.asks.into_iter().map(at).collect::<Vec<_>>(),
                strings(&expected["asks"]),
                "{name}"
            );
        }
    }

    fn path_of(value: &[u32]) -> PathFact {
        PathFact {
            virtual_path: value.to_vec(),
            display_path: value.to_vec(),
        }
    }

    fn outcome(m: &AdmissionMatcher, cwd: &str, words: &[&str], paths: &[&str]) -> Outcome {
        m.decide(&facts(cwd, words, paths)).outcome
    }

    use Outcome::{Allow, Ask, Deny};

    #[test]
    fn a_mount_tree_is_judged_beside_the_top_level_and_only_tightens() {
        let m = matcher(
            json!({"*": "allow", "gh": "deny"}),
            &[(
                "/data",
                json!({"rm": "ask", "gh": {"pr": {"view": "allow"}}}),
            )],
        );
        let rows = [
            (
                "/",
                vec!["rm", "/data/report.md"],
                vec!["/data/report.md"],
                Ask,
            ),
            (
                "/data",
                vec!["rm", "report.md"],
                vec!["/data/report.md"],
                Ask,
            ),
            (
                "/",
                vec!["rm", "/tmp/scratch.md"],
                vec!["/tmp/scratch.md"],
                Allow,
            ),
            ("/data", vec!["gh", "pr", "view", "5"], vec![], Deny),
            ("/", vec!["gh", "pr", "view", "5"], vec![], Deny),
        ];
        for (cwd, words, paths, want) in rows {
            assert_eq!(outcome(&m, cwd, &words, &paths), want, "{cwd} {words:?}");
        }
    }

    #[test]
    fn each_path_is_judged_and_one_covered_path_carries_no_other() {
        let m = matcher(
            json!({"*": "deny", "rm": {"decision": "allow", "paths": ["/data/tmp/*"]}}),
            &[],
        );
        let rm = |paths: &[&str]| {
            let mut words = vec!["rm"];
            words.extend_from_slice(paths);
            outcome(&m, "/", &words, paths)
        };
        assert_eq!(rm(&["/data/tmp/a.log"]), Allow);
        assert_eq!(rm(&["/etc/passwd"]), Deny);
        assert_eq!(rm(&["/data/tmp/a.log", "/etc/passwd"]), Deny);
        assert_eq!(rm(&[]), Deny);
    }

    #[test]
    fn a_ruling_names_its_leaf_path_and_every_ask() {
        let m = matcher(
            json!({"cp": [
                {"decision": "ask", "reason": "a", "paths": ["/a/*"]},
                {"decision": "ask", "reason": "b", "paths": ["/b/*"]},
            ]}),
            &[],
        );
        let ruling = m.decide(&facts("/", &["cp", "/a/x", "/b/y"], &["/a/x", "/b/y"]));
        assert_eq!(ruling.outcome, Ask);
        assert_eq!(ruling.asks.len(), 2);
        assert_eq!(ruling.matched_path, Some(text("/a/x")));
        assert_eq!(m.rules()[ruling.rule.unwrap()].at, text("/cp/*/0"));
    }

    #[test]
    fn a_walked_file_is_judged_as_one_more_path() {
        let m = matcher(
            json!({"*": "allow", "grep": {"decision": "deny", "paths": ["/data/src/secret/*"]}}),
            &[],
        );
        let line = facts("/", &["grep", "-r", "x", "/data/src"], &["/data/src"]);
        assert_eq!(m.decide(&line).outcome, Allow);
        let walked = m.naming(&line.tokens, None, true);
        assert!(m.io_reach(&walked, &text("/data/src"), &[]));
        assert!(!m.io_reach(&walked, &text("/data/out"), &[]));
        assert_eq!(
            m.io_refusal(&walked, &text("/data/src/readme.md"), &[]),
            None
        );
        let refused = m.io_refusal(&walked, &text("/data/src/secret/key.pem"), &[]);
        assert_eq!(m.rules()[refused.unwrap()].decision, Deny);
    }

    #[test]
    fn a_walk_that_can_refuse_no_file_is_left_out() {
        let m = matcher(
            json!({
                "*": "allow",
                "rm": "deny",
                "cp": {"decision": "allow", "paths": ["/data/*"]},
            }),
            &[("/repo", json!({"git": "deny"}))],
        );
        assert!(m.naming(&[text("echo"), text("hi")], None, true).is_empty());
        let cp = m.naming(&[text("cp")], None, true);
        assert!(cp.is_empty());
        assert!(!m.io_reach(&cp, &text("/data"), &[]));
        assert_eq!(m.io_refusal(&cp, &text("/data/x"), &[]), None);
        let git = m.naming(&[text("git"), text("status")], None, true);
        assert_eq!(git.iter().map(|w| w.tree).collect::<Vec<_>>(), [1]);
        assert_eq!(m.naming(&[text("rm")], None, true).len(), 1);
    }

    #[test]
    fn a_walked_ask_needs_its_grant() {
        let m = matcher(
            json!({"cp": {"decision": "ask", "paths": ["/data/review/*"]}}),
            &[],
        );
        let walked = m.naming(&[text("cp")], None, true);
        let entry = text("/data/review/x");
        let ask = m.io_refusal(&walked, &entry, &[]).unwrap();
        assert_eq!(m.io_refusal(&walked, &entry, &[ask]), None);
    }

    #[test]
    fn a_granted_ask_reaches_nothing() {
        let m = matcher(
            json!({"rm": {"decision": "ask", "paths": ["/data/review/*"]}}),
            &[],
        );
        let walked = m.naming(&[text("rm"), text("-rf"), text("/data")], None, true);
        let ask = m.io_refusal(&walked, &text("/data/review/x"), &[]).unwrap();
        assert!(m.io_reach(&walked, &text("/data"), &[]));
        assert!(m.io_reach(&walked, &text("/data/review"), &[]));
        assert!(!m.io_reach(&walked, &text("/data"), &[ask]));
        assert!(!m.io_reach(&walked, &text("/data/review"), &[ask]));
    }

    #[test]
    fn a_granted_ask_leaves_a_deny_below_it_reaching() {
        let m = matcher(
            json!({"rm": [
                {"decision": "ask", "paths": ["/data/*"]},
                {"decision": "deny", "paths": ["/data/keep/*"]},
            ]}),
            &[],
        );
        let walked = m.naming(&[text("rm"), text("-rf"), text("/data")], None, true);
        let ask = m.io_refusal(&walked, &text("/data/x"), &[]).unwrap();
        assert_eq!(m.rules()[ask].decision, Ask);
        assert!(m.io_reach(&walked, &text("/data"), &[ask]));
        assert!(m.io_reach(&walked, &text("/data/keep"), &[ask]));
        let deny = m
            .io_refusal(&walked, &text("/data/keep/y"), &[ask])
            .unwrap();
        assert_eq!(m.rules()[deny].decision, Deny);
    }

    #[test]
    fn a_mount_trees_leaf_with_no_paths_reaches_its_mount() {
        let m = matcher(
            json!({"grep": "ask"}),
            &[
                ("/repo/private", json!({"git": "deny"})),
                ("/repo/open", json!({"git": "allow"})),
            ],
        );
        let walked = m.naming(
            &[text("git"), text("cat-file"), text("-p"), text("x")],
            None,
            true,
        );
        assert!(m.io_reach(&walked, &text("/repo"), &[]));
        assert!(m.io_reach(&walked, &text("/repo/private/s.txt"), &[]));
        assert!(!m.io_reach(&walked, &text("/repo/open"), &[]));
        assert!(!m.io_reach(&walked, &text("/other"), &[]));
        let refused = m.io_refusal(&walked, &text("/repo/private/s.txt"), &[]);
        assert_eq!(m.rules()[refused.unwrap()].decision, Deny);
        assert_eq!(m.io_refusal(&walked, &text("/repo/pub.txt"), &[]), None);
        let grep = m.naming(&[text("grep"), text("-r"), text("x")], None, true);
        assert!(!m.io_reach(&grep, &text("/repo"), &[]));
    }

    #[test]
    fn a_walked_file_needs_every_trees_grant() {
        let m = matcher(
            json!({"grep": "ask"}),
            &[(
                "/data",
                json!({"*": {"decision": "ask", "paths": ["secret"]}}),
            )],
        );
        let line = facts("/", &["grep", "-r", "x", "/data"], &["/data"]);
        let walked = m.naming(&line.tokens, None, true);
        let entry = text("/data/secret");
        let first = m.io_refusal(&walked, &entry, &[]).unwrap();
        let second = m.io_refusal(&walked, &entry, &[first]).unwrap();
        assert_ne!(first, second);
        assert_eq!(m.io_refusal(&walked, &entry, &[first, second]), None);
        assert_eq!(m.io_refusal(&walked, &text("/data/x"), &[first]), None);
    }

    #[test]
    fn a_moved_name_goes_where_its_rules_hold_at_both_ends() {
        let m = matcher(
            json!({
                "*": [
                    {"decision": "deny", "paths": ["/r/box/key.txt", "/r/new/in/closed"]},
                    {"decision": "deny", "paths": ["*.env"]},
                ],
                "python3": {"decision": "deny", "paths": ["*.txt"]},
                "mv": {"decision": "allow", "paths": ["/r/box/key.txt"]},
                "cp": {"decision": "ask", "paths": ["/r/box/asked"]},
            }),
            &[],
        );
        let moved = |command: &str, names: &[&str], granted: &[usize]| {
            m.io_moved(
                &m.naming(&[text(command)], None, true),
                &text("/r/box"),
                &text("/r/new/"),
                &names.iter().map(|name| text(name)).collect::<Vec<_>>(),
                granted,
            )
        };
        let kept = |command: &str, name: &str| {
            moved(command, &[name], &[])
                .kept
                .map(|kept| (kept.landing, m.rules()[kept.rule].paths[0].clone()))
        };
        assert_eq!(moved("ls", &["", "in", "a.env", "b"], &[]).below, [0, 1]);
        assert_eq!(moved("ls", &["b", "key.txt"], &[]).kept.unwrap().name, 1);
        assert_eq!(kept("ls", "key.txt"), Some((false, text("/r/box/key.txt"))));
        assert_eq!(
            kept("ls", "in/closed"),
            Some((true, text("/r/box/key.txt")))
        );
        assert_eq!(kept("ls", "in/a.env"), None);
        // Refused at both ends, by a rule of its own and by one it leaves.
        assert_eq!(
            kept("python3", "key.txt"),
            Some((false, text("/r/box/key.txt")))
        );
        assert_eq!(kept("python3", "b.txt"), None);
        assert_eq!(kept("mv", "key.txt"), None);
        let ask = moved("cp", &["asked"], &[]).kept.unwrap();
        assert_eq!(m.rules()[ask.rule].decision, Ask);
        assert_eq!(moved("cp", &["asked"], &[ask.rule]).kept, None);
    }

    #[test]
    fn a_granted_ask_sends_a_move_nowhere_unless_a_deny_stands_behind_it() {
        let ask = json!({"decision": "ask", "paths": ["/r/box/**/private", "/r/new"]});
        let below = |doc: Value, granted: bool| {
            let m = matcher(doc, &[]);
            let asked = m.rules().iter().position(|rule| rule.decision == Ask);
            m.io_moved(
                &m.naming(&[text("mv")], None, true),
                &text("/r/box"),
                &text("/r/new"),
                &[vec![]],
                &asked.filter(|_| granted).into_iter().collect::<Vec<_>>(),
            )
        };
        let alone = json!({ "mv": ask });
        assert_eq!(below(alone.clone(), true), Moved::default());
        assert!(below(alone, false).kept.is_some());
        let behind = json!({"*": "deny", "mv": [ask, {"decision": "allow", "paths": ["/r/box"]}]});
        assert_eq!(below(behind, true).below, [0]);
    }

    #[test]
    fn a_mount_trees_leaf_with_no_paths_tells_its_mount_apart() {
        let m = matcher(json!({}), &[("/r/m", json!({"mv": "deny"}))]);
        let walked = m.naming(&[text("mv")], None, true);
        let below = |src: &str, dst: &str| {
            m.io_moved(&walked, &text(src), &text(dst), &[vec![]], &[])
                .below
                .len()
        };
        assert_eq!(below("/r", "/s"), 1);
        assert_eq!(below("/s", "/r"), 1);
        assert_eq!(below("/r/m/a", "/r/m/b"), 0);
        assert_eq!(below("/r/a", "/r/b"), 0);
    }

    #[test]
    fn runs_reads_and_scopes_answer_across_trees() {
        let m = matcher(
            json!({"*": "deny", "ls": "allow", "gh": {"pr": {"view": "allow"}}}),
            &[("/data", json!({"cat": "ask"}))],
        );
        assert!(m.runs(&text("ls")) && m.runs(&text("gh")));
        assert!(!m.runs(&text("rm")) && !m.runs(&text("cat")));
        assert!(m.scopes_paths(&text("cat")) && !m.scopes_paths(&text("ls")));
        assert!(m.reads_args(&text("gh")) && !m.reads_args(&text("ls")));
        assert!(m.has_rules() && !AdmissionMatcher::new(Trees::default()).has_rules());
    }

    #[test]
    fn a_redirect_meets_only_the_root_leaves_scoped_to_its_paths() {
        let sealed = matcher(
            json!({"*": {"decision": "deny", "paths": ["/d/secret.txt"]}}),
            &[],
        );
        let ruling = sealed.redirect(&[text("/d/out"), text("/d/secret.txt")]);
        assert_eq!(ruling.outcome, Deny);
        assert_eq!(ruling.matched_path, Some(text("/d/secret.txt")));
        assert_eq!(sealed.redirect(&[text("/d/out")]).outcome, Allow);
        let closed = matcher(json!({"*": "deny", "ls": "allow"}), &[]);
        assert_eq!(closed.redirect(&[text("/d/out")]).outcome, Allow);
        let named = matcher(
            json!({"cat": {"decision": "deny", "paths": ["/d/secret.txt"]}}),
            &[],
        );
        assert_eq!(named.redirect(&[text("/d/secret.txt")]).outcome, Allow);
        let asks = matcher(
            json!({"*": {"decision": "ask", "paths": ["/d/*"]}}),
            &[(
                "/d",
                json!({"*": {"decision": "ask", "paths": ["secret.txt"]}}),
            )],
        );
        let ruling = asks.redirect(&[text("/d/secret.txt")]);
        assert_eq!((ruling.outcome, ruling.asks.len()), (Ask, 2));
        assert_eq!(asks.redirect(&[text("/e/x")]).outcome, Allow);
    }

    #[test]
    fn a_mount_tree_answers_a_refusal_the_top_level_root_ties() {
        let tied = matcher(
            json!({"*": "deny", "echo": "allow"}),
            &[("/d", json!({"*": "deny"}))],
        );
        let ruling = tied.decide(&facts("/", &["cat", "/d/f.txt"], &["/d/f.txt"]));
        assert_eq!(ruling.outcome, Deny);
        assert_eq!(tied.rules()[ruling.rule.unwrap()].mount, Some(text("/d")));
        let outside = tied.decide(&facts("/", &["cat", "/e/f.txt"], &["/e/f.txt"]));
        assert_eq!(outside.outcome, Deny);
        assert_eq!(tied.rules()[outside.rule.unwrap()].mount, None);
    }

    #[test]
    fn a_leaf_naming_the_command_answers_a_refusal_a_mount_root_ties() {
        let named = matcher(
            json!({"cat": "deny"}),
            &[("/d", json!({"*": "deny", "printf": "allow"}))],
        );
        let ruling = named.decide(&facts("/d", &["cat", "f.txt"], &["/d/f.txt"]));
        assert_eq!(ruling.outcome, Deny);
        let rule = &named.rules()[ruling.rule.unwrap()];
        assert_eq!(
            (rule.mount.clone(), rule.at.clone()),
            (None, text("/cat/*"))
        );
        let inner = matcher(json!({"*": "deny"}), &[("/d", json!({"cat": "deny"}))]);
        let ruling = inner.decide(&facts("/d", &["cat", "f.txt"], &["/d/f.txt"]));
        assert_eq!(inner.rules()[ruling.rule.unwrap()].at, text("/cat/*"));
    }

    #[test]
    fn a_redirect_inside_a_folder_meets_the_folders_root_leaf() {
        let sealed = matcher(json!({"*": "allow"}), &[("/d/keep", json!({"*": "deny"}))]);
        let ruling = sealed.redirect(&[text("/d/out"), text("/d/keep/f.txt")]);
        assert_eq!(ruling.outcome, Deny);
        assert_eq!(ruling.matched_path, Some(text("/d/keep/f.txt")));
        assert_eq!(
            sealed.rules()[ruling.rule.unwrap()].mount,
            Some(text("/d/keep"))
        );
        assert_eq!(sealed.redirect(&[text("/d/out")]).outcome, Allow);
        assert_eq!(sealed.redirect(&[text("/d/keeper")]).outcome, Allow);
        let asks = matcher(json!({}), &[("/d/keep", json!({"*": "ask"}))]);
        let ruling = asks.redirect(&[text("/d/keep/f.txt")]);
        assert_eq!((ruling.outcome, ruling.asks.len()), (Ask, 1));
        let named = matcher(
            json!({}),
            &[("/d/keep", json!({"cat": "deny", "echo": "deny"}))],
        );
        assert_eq!(named.redirect(&[text("/d/keep/f.txt")]).outcome, Allow);
    }
}
