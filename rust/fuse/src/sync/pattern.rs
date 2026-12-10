//! `exclude` and `include` globs. A pattern matches a root-relative path
//! component by component, case-sensitively, each component with `*`,
//! `?` and `[...]` (`[!...]` negates). A pattern without `/` matches a
//! component at any depth; one with `/` is anchored at the replica root,
//! and a whole-component `**` spans zero or more components.

use super::failure::{Failure, Result};

/// Refuses a pattern outside the grammar every host checks too: empty, a
/// leading `!`, a NUL, a leading or trailing `/`, an empty, `.` or `..`
/// component, or `**` inside a component.
pub fn check(pattern: &str) -> std::result::Result<(), &'static str> {
    if pattern.is_empty() {
        return Err("empty");
    }
    if pattern.starts_with('!') {
        return Err("negated");
    }
    if pattern.contains('\0') {
        return Err("nul");
    }
    if pattern.starts_with('/') || pattern.ends_with('/') {
        return Err("slash");
    }
    for part in pattern.split('/') {
        if matches!(part, "" | "." | "..") {
            return Err("component");
        }
        if part != "**" && part.contains("**") {
            return Err("double_star");
        }
    }
    Ok(())
}

/// One component against one glob, as `fnmatch.fnmatchcase` reads it.
pub fn component(name: &str, glob: &str) -> bool {
    let name: Vec<char> = name.chars().collect();
    let glob: Vec<char> = glob.chars().collect();
    matches_from(&name, &glob)
}

fn matches_from(name: &[char], glob: &[char]) -> bool {
    let (mut n, mut g) = (0, 0);
    let mut star: Option<(usize, usize)> = None;
    while n < name.len() {
        if g < glob.len() {
            match glob[g] {
                '*' => {
                    star = Some((g, n));
                    g += 1;
                    continue;
                }
                '?' => {
                    n += 1;
                    g += 1;
                    continue;
                }
                '[' => {
                    if let Some((matched, next)) = class(&glob[g..], name[n]) {
                        if matched {
                            n += 1;
                            g += next;
                            continue;
                        }
                    } else if name[n] == '[' {
                        n += 1;
                        g += 1;
                        continue;
                    }
                }
                literal if literal == name[n] => {
                    n += 1;
                    g += 1;
                    continue;
                }
                _ => {}
            }
        }
        match star {
            Some((at, from)) => {
                g = at + 1;
                n = from + 1;
                star = Some((at, from + 1));
            }
            None => return false,
        }
    }
    glob[g..].iter().all(|&c| c == '*')
}

/// A bracket class at the start of `glob` against `c`: whether it
/// matched and its length, or `None` when the `[` opens no class.
fn class(glob: &[char], c: char) -> Option<(bool, usize)> {
    let mut at = 1;
    let negated = glob.get(at).is_some_and(|&first| first == '!');
    if negated {
        at += 1;
    }
    let start = at;
    let mut matched = false;
    while at < glob.len() {
        if glob[at] == ']' && at > start {
            return Some((matched != negated, at + 1));
        }
        if at + 2 < glob.len() && glob[at + 1] == '-' && glob[at + 2] != ']' {
            if glob[at] <= c && c <= glob[at + 2] {
                matched = true;
            }
            at += 3;
        } else {
            if glob[at] == c {
                matched = true;
            }
            at += 1;
        }
    }
    None
}

/// A parsed pattern: its components, and whether it is anchored.
#[derive(Clone, Debug)]
pub struct Pattern {
    parts: Vec<String>,
}

impl Pattern {
    pub fn new(text: &str) -> Self {
        Self {
            parts: text.split('/').map(str::to_owned).collect(),
        }
    }

    /// Whether the pattern holds a `/`, so it matches from the root.
    pub fn anchored(&self) -> bool {
        self.parts.len() > 1
    }

    /// Whether `path` (its components) matches the whole pattern.
    pub fn matches(&self, path: &[&str]) -> bool {
        if !self.anchored() {
            return path
                .last()
                .is_some_and(|name| component(name, &self.parts[0]));
        }
        let mut states = vec![0usize];
        for name in path {
            expand_stars(&self.parts, &mut states);
            let mut next = Vec::new();
            for &index in &states {
                if index < self.parts.len() && component(name, &self.parts[index]) {
                    let to = if self.parts[index] == "**" {
                        index
                    } else {
                        index + 1
                    };
                    if !next.contains(&to) {
                        next.push(to);
                    }
                }
            }
            if next.is_empty() {
                return false;
            }
            states = next;
        }
        expand_stars(&self.parts, &mut states);
        states.contains(&self.parts.len())
    }
}

fn expand_stars(parts: &[String], states: &mut Vec<usize>) {
    let mut at = 0;
    while at < states.len() {
        let index = states[at];
        if index < parts.len() && parts[index] == "**" && !states.contains(&(index + 1)) {
            states.push(index + 1);
        }
        at += 1;
    }
}

/// The scratch rules one capture applies. A path under an included folder
/// or matching `include` is durable; otherwise one matching `exclude` is
/// scratch, with everything under it; any other path is durable.
#[derive(Clone, Debug, Default)]
pub struct Rules {
    pub include: Vec<Pattern>,
    pub exclude: Vec<Pattern>,
}

/// What the rules make of one path whose parent folder is durable.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum Status {
    /// Durable; `included` when an `include` covers it, and so everything
    /// under it.
    Durable {
        included: bool,
    },
    Scratch,
}

impl Rules {
    /// Parses the wire's `{"exclude": [...], "include": [...]}`, refusing
    /// rules under which the replica's own `.git` would be scratch.
    pub fn parse(value: &serde_json::Value) -> Result<Self> {
        let bad = || Failure::new("bad_request", "Invalid scratch rules");
        let object = value.as_object().ok_or_else(bad)?;
        if object.len() != 2 {
            return Err(bad());
        }
        let list = |key: &str| -> Result<Vec<Pattern>> {
            object
                .get(key)
                .and_then(|value| value.as_array())
                .ok_or_else(bad)?
                .iter()
                .map(|item| {
                    let text = item.as_str().ok_or_else(bad)?;
                    check(text)
                        .map_err(|_| Failure::new("bad_request", "Invalid scratch pattern"))?;
                    Ok(Pattern::new(text))
                })
                .collect()
        };
        let rules = Self {
            include: list("include")?,
            exclude: list("exclude")?,
        };
        if rules.status(&[".git"], false) == Status::Scratch {
            return Err(Failure::new(
                "bad_request",
                "Scratch rules must not exclude .git",
            ));
        }
        Ok(rules)
    }

    /// The status of `path` (its components), whose parent folder is
    /// durable and `in_included` when an `include` covers that folder.
    pub fn status(&self, path: &[&str], in_included: bool) -> Status {
        if in_included || self.include.iter().any(|p| p.matches(path)) {
            Status::Durable { included: true }
        } else if self.exclude.iter().any(|p| p.matches(path)) {
            Status::Scratch
        } else {
            Status::Durable { included: false }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::Value;

    fn cases() -> Value {
        serde_json::from_str(include_str!("../../../../integ/config/sync-globs.json")).unwrap()
    }

    #[test]
    fn checks_the_shared_grammar() {
        for case in cases()["grammar"].as_array().unwrap() {
            let pattern = case["pattern"].as_str().unwrap();
            let expected = case["error"].as_str();
            assert_eq!(check(pattern).err(), expected, "{pattern:?}");
        }
    }

    #[test]
    fn matches_the_shared_table() {
        for case in cases()["matches"].as_array().unwrap() {
            let pattern = Pattern::new(case["pattern"].as_str().unwrap());
            let path: Vec<&str> = case["path"].as_str().unwrap().split('/').collect();
            let expected = case["matches"].as_bool().unwrap();
            assert_eq!(pattern.matches(&path), expected, "{case}");
        }
    }

    #[test]
    fn reads_bracket_classes_as_fnmatch_does() {
        assert!(component("a1", "a[0-9]"));
        assert!(!component("ab", "a[0-9]"));
        assert!(component("ab", "a[!0-9]"));
        assert!(component("a]", "a[]]"));
        assert!(component("a[", "a["));
        assert!(component("x.whl", "*.whl"));
        assert!(!component("x.whlx", "*.whl"));
        assert!(component("", "*"));
    }

    /// The rules a table case's `sync` block gives the guest: an omitted
    /// `exclude` is the shared default, as the hosts resolve it.
    fn rules_of(table: &Value, sync: &Value) -> Result<Rules> {
        let exclude = sync
            .get("exclude")
            .unwrap_or(&table["default_exclude"])
            .clone();
        let include = sync.get("include").cloned().unwrap_or(Value::Array(vec![]));
        Rules::parse(&serde_json::json!({"exclude": exclude, "include": include}))
    }

    /// Whether `path` is durable, as the walk decides it: neither it nor
    /// any folder above it is scratch.
    fn durable(rules: &Rules, path: &[&str]) -> bool {
        let mut in_included = false;
        for end in 1..=path.len() {
            match rules.status(&path[..end], in_included) {
                Status::Scratch => return false,
                Status::Durable { included } => in_included = included,
            }
        }
        true
    }

    #[test]
    fn gives_each_path_the_shared_status() {
        let table = cases();
        for case in table["status"].as_array().unwrap() {
            let rules = rules_of(&table, &case["sync"]).unwrap();
            let path: Vec<&str> = case["path"].as_str().unwrap().split('/').collect();
            let expected = case["status"] == "durable";
            assert_eq!(durable(&rules, &path), expected, "{case}");
        }
    }

    #[test]
    fn refuses_rules_that_exclude_git() {
        let table = cases();
        for case in table["configs"].as_array().unwrap() {
            if case["sync"]["mode"] == "never" {
                continue;
            }
            let parsed = rules_of(&table, &case["sync"]);
            assert_eq!(parsed.is_err(), case["error"] == "git", "{case}");
        }
    }
}
