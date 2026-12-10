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

    /// Whether this anchored pattern can match a path below the folder
    /// `path` because the folder's components match the pattern's leading
    /// components one for one. An unanchored pattern, or one whose prefix
    /// holds `**`, never reaches into a pruned folder.
    pub fn reaches_into(&self, path: &[&str]) -> bool {
        self.anchored()
            && self.parts.len() > path.len()
            && self.parts[..path.len()]
                .iter()
                .zip(path)
                .all(|(part, name)| part != "**" && component(name, part))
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

/// The scratch rules one capture applies: `include` before `exclude`.
#[derive(Clone, Debug, Default)]
pub struct Rules {
    pub include: Vec<Pattern>,
    pub exclude: Vec<Pattern>,
}

impl Rules {
    /// Parses the wire's `{"exclude": [...], "include": [...]}`.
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
        Ok(Self {
            include: list("include")?,
            exclude: list("exclude")?,
        })
    }

    pub fn included(&self, path: &[&str]) -> bool {
        self.include.iter().any(|pattern| pattern.matches(path))
    }

    pub fn excluded(&self, path: &[&str]) -> bool {
        self.exclude.iter().any(|pattern| pattern.matches(path))
    }

    /// Whether an anchored `include` names a path below the folder `path`.
    pub fn reaches_into(&self, path: &[&str]) -> bool {
        self.include
            .iter()
            .any(|pattern| pattern.reaches_into(path))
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

    #[test]
    fn reaches_only_through_an_anchored_prefix_without_double_star() {
        let rules = Rules {
            include: vec![Pattern::new("build/report.html"), Pattern::new("*.whl")],
            exclude: vec![Pattern::new("build")],
        };
        assert!(rules.reaches_into(&["build"]));
        assert!(!rules.reaches_into(&["dist"]));
        assert!(!Pattern::new("**/report.html").reaches_into(&["build"]));
        assert!(Pattern::new("b*/report.html").reaches_into(&["build"]));
        let nested = Pattern::new("packages/*/dist/manifest.json");
        assert!(nested.reaches_into(&["packages", "core", "dist"]));
        assert!(!nested.reaches_into(&["packages", "core", "build"]));
        assert!(!nested.reaches_into(&["packages", "core", "dist", "manifest.json"]));
    }
}
