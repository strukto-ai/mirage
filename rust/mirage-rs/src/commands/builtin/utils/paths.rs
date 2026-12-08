use crate::utils::path::{
    Cycle, Text, dot_lookups, dot_prefixes, parent, posix_normpath, resolve_path, rstrip_slash,
};

/// The spellings of a path operand a walk reads, as the host's `PathSpec`
/// carries them: the path it rides, as typed, absolute with its dots kept
/// when it had any, and whether the classifier's walk already refused it.
#[derive(Clone, Copy, Debug, Default)]
pub struct PathSpec<'a> {
    pub path: &'a [u8],
    pub raw: &'a [u8],
    pub dotted: Option<&'a [u8]>,
    pub walk_error: bool,
}

impl PathSpec<'_> {
    /// The operand as a command reports it: as typed, else the path.
    pub fn name(&self) -> &[u8] {
        if self.raw.is_empty() {
            self.path
        } else {
            self.raw
        }
    }
}

/// What a walk of an operand's dots refuses, naming the operand as a
/// command reports it.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum DotRefusal {
    Missing(Text),
    NotDir(Text),
    Loop(Text),
    Exists(Text),
}

/// Where a dot walk stands: the next probe it needs answered, `(exists,
/// is_dir)`, or what it found.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum DotWalk {
    Probe(Text),
    Refused(DotRefusal),
    Clear,
}

/// Whether `path` is the path a dotted spelling names: its simplification,
/// or that simplification taken through the links.
fn spells(dotted: &[u8], path: &[u8], follow: &impl Fn(&[u8]) -> Result<Text, Cycle>) -> bool {
    if resolve_path(dotted, b"/") == path {
        return true;
    }
    let trimmed = rstrip_slash(dotted);
    let (head, name) = match trimmed.iter().rposition(|c| *c == b'/') {
        Some(at) => (&trimmed[..at], &trimmed[at + 1..]),
        None => (&b""[..], trimmed),
    };
    let (Ok(whole), Ok(above)) = (
        follow(dotted),
        follow(if head.is_empty() { b"/" } else { head }),
    ) else {
        return false;
    };
    let mut beside = rstrip_slash(&above).to_vec();
    beside.push(b'/');
    beside.extend_from_slice(name);
    path == resolve_path(&whole, b"/") || path == resolve_path(&beside, b"/")
}

/// The typed spelling, links before `..`, while it names the path; the
/// path otherwise. Without a trailing slash.
pub fn walk_spelling(spec: PathSpec<'_>, follow: impl Fn(&[u8]) -> Result<Text, Cycle>) -> Text {
    match spec.dotted {
        Some(dotted) if spells(dotted, spec.path, &follow) => {
            let trimmed = rstrip_slash(dotted);
            if trimmed.is_empty() {
                b"/".to_vec()
            } else {
                trimmed.to_vec()
            }
        }
        _ => spec.path.to_vec(),
    }
}

/// The dotted spelling a walk proves, when it still names the path.
fn walked_dots<'a>(
    spec: &PathSpec<'a>,
    follow: &impl Fn(&[u8]) -> Result<Text, Cycle>,
) -> Option<&'a [u8]> {
    let dotted = spec.dotted?;
    spells(dotted, &resolve_path(spec.path, b"/"), follow).then_some(dotted)
}

/// Missing when the walk of the operand's dots looks up a name the
/// session cannot see, a loop on the way first met; None when it sees
/// every one. The walk stops at the hidden name, so a link there is never
/// followed.
pub fn hidden_walk(
    spec: PathSpec<'_>,
    follow: impl Fn(&[u8]) -> Result<Text, Cycle>,
    visible: impl Fn(&[u8]) -> bool,
) -> Option<DotRefusal> {
    let dotted = walked_dots(&spec, &follow)?;
    let name = spec.name().to_vec();
    match dot_lookups(dotted, &follow, |looked| (!visible(looked)).then_some(())) {
        Ok(Some(())) => Some(DotRefusal::Missing(name)),
        Ok(None) => None,
        Err(Cycle) => Some(DotRefusal::Loop(name)),
    }
}

/// The answer to the probe of `path`, taken from the front of `answers`
/// when it was asked of that path. A link changed under a probe moves the
/// paths a walk asks, so an answer about another path proves nothing.
fn answer(answers: &mut &[(Text, bool, bool)], path: &[u8]) -> Option<(bool, bool)> {
    let ((asked, exists, is_dir), rest) = answers.split_first()?;
    if asked.as_slice() != path {
        return None;
    }
    *answers = rest;
    Some((*exists, *is_dir))
}

/// What the operand's dot components answer: each name in front of a dot
/// proved a directory in walk order, a miss judged by its nearest existing
/// ancestor, and a trailing slash a final `.`. `answers` holds the probes
/// asked so far, each with its answer, in the order they were asked; the
/// walk takes them while they answer the probes it asks and asks the next
/// one, exactly the probes the host's walk made, repeats and all.
pub fn dot_refusal(
    spec: PathSpec<'_>,
    follow: impl Fn(&[u8]) -> Result<Text, Cycle>,
    creates: bool,
    answers: &mut &[(Text, bool, bool)],
) -> DotWalk {
    let Some(dotted) = walked_dots(&spec, &follow) else {
        return DotWalk::Clear;
    };
    let name = spec.name().to_vec();
    let Ok(prefixes) = dot_prefixes(dotted, &follow) else {
        return DotWalk::Refused(DotRefusal::Loop(name));
    };
    let mut proved: Vec<&[u8]> = Vec::new();
    for prefix in &prefixes {
        if proved
            .iter()
            .any(|done| done.starts_with(prefix) && done.get(prefix.len()) == Some(&b'/'))
        {
            continue;
        }
        let Some((exists, is_dir)) = answer(answers, prefix) else {
            return DotWalk::Probe(prefix.clone());
        };
        if exists && is_dir {
            proved.push(prefix);
            continue;
        }
        if !exists {
            let mut node = parent(&posix_normpath(prefix));
            let mut ancestor_dir = true;
            while node != b"/" {
                let Some((exists, is_dir)) = answer(answers, &node) else {
                    return DotWalk::Probe(node);
                };
                if exists {
                    ancestor_dir = is_dir;
                    break;
                }
                node = parent(&node);
            }
            if ancestor_dir {
                return DotWalk::Refused(DotRefusal::Missing(name));
            }
        }
        return DotWalk::Refused(DotRefusal::NotDir(name));
    }
    if dotted.last() == Some(&b'/') {
        let Some((exists, is_dir)) = answer(answers, spec.path) else {
            return DotWalk::Probe(spec.path.to_vec());
        };
        if exists && !is_dir {
            return DotWalk::Refused(if creates {
                DotRefusal::Exists(name)
            } else {
                DotRefusal::NotDir(name)
            });
        }
    }
    DotWalk::Clear
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::utils::path::resolve_symlinks;

    fn spec<'a>(path: &'a str, raw: &'a str, dotted: &'a str) -> PathSpec<'a> {
        PathSpec {
            path: path.as_bytes(),
            raw: raw.as_bytes(),
            dotted: Some(dotted.as_bytes()),
            walk_error: false,
        }
    }

    fn follow_in<'a>(
        links: &'a [(&'a str, &'a str)],
    ) -> impl Fn(&[u8]) -> Result<Text, Cycle> + 'a {
        move |path| {
            resolve_symlinks(path, |held| {
                links
                    .iter()
                    .find(|(link, _)| link.as_bytes() == held)
                    .map(|(_, target)| target.as_bytes())
            })
        }
    }

    /// Run a dot walk against a store of directories and files.
    fn walk(
        spec: PathSpec<'_>,
        links: &[(&str, &str)],
        dirs: &[&str],
        files: &[&str],
        creates: bool,
    ) -> (DotWalk, Vec<String>) {
        let follow = follow_in(links);
        let mut probed = Vec::new();
        let mut asked = Vec::new();
        loop {
            match dot_refusal(spec, &follow, creates, &mut &probed[..]) {
                DotWalk::Probe(path) => {
                    let path = String::from_utf8(path).unwrap();
                    let dir = dirs.contains(&path.as_str());
                    probed.push((
                        path.as_bytes().to_vec(),
                        dir || files.contains(&path.as_str()),
                        dir,
                    ));
                    asked.push(path);
                }
                done => return (done, asked),
            }
        }
    }

    #[test]
    fn a_spelling_names_its_path_through_its_links() {
        let links = [("/lnk", "/real/dir")];
        let follow = follow_in(&links);
        assert_eq!(
            walk_spelling(spec("/real/f", "lnk/../f", "/lnk/../f/"), &follow),
            b"/lnk/../f"
        );
        assert_eq!(
            walk_spelling(spec("/elsewhere", "x/../y", "/x/../y"), &follow),
            b"/elsewhere"
        );
    }

    #[test]
    fn a_hidden_name_in_front_of_a_dot_is_missing_before_a_later_loop() {
        let links = [("/l", "/l")];
        let hidden = |path: &[u8]| path != b"/secret";
        let refusal = hidden_walk(
            spec("/f", "secret/../l/../f", "/secret/../l/../f"),
            follow_in(&links),
            hidden,
        );
        assert_eq!(
            refusal,
            Some(DotRefusal::Missing(b"secret/../l/../f".to_vec()))
        );
        let refusal = hidden_walk(spec("/f", "l/../f", "/l/../f"), follow_in(&links), |_| true);
        assert_eq!(refusal, Some(DotRefusal::Loop(b"l/../f".to_vec())));
        assert_eq!(
            hidden_walk(spec("/f", "f", "/f"), follow_in(&[]), hidden),
            None
        );
    }

    #[test]
    fn a_dot_walk_probes_in_walk_order_and_judges_a_miss_by_its_ancestor() {
        let (done, asked) = walk(spec("/f", "d/../f", "/d/../f"), &[], &["/d"], &[], false);
        assert_eq!((done, asked), (DotWalk::Clear, vec!["/d".to_string()]));
        let (done, asked) = walk(
            spec("/f", "nope/x/../../f", "/nope/x/../../f"),
            &[],
            &[],
            &[],
            false,
        );
        assert_eq!(
            done,
            DotWalk::Refused(DotRefusal::Missing(b"nope/x/../../f".to_vec()))
        );
        assert_eq!(asked, ["/nope/x", "/nope"]);
        let (done, _) = walk(
            spec("/f", "a.txt/x/../../f", "/a.txt/x/../../f"),
            &[],
            &[],
            &["/a.txt"],
            false,
        );
        assert_eq!(
            done,
            DotWalk::Refused(DotRefusal::NotDir(b"a.txt/x/../../f".to_vec()))
        );
        let (done, _) = walk(
            spec("/a.txt", "a.txt/.", "/a.txt/."),
            &[],
            &[],
            &["/a.txt"],
            false,
        );
        assert_eq!(
            done,
            DotWalk::Refused(DotRefusal::NotDir(b"a.txt/.".to_vec()))
        );
        let (done, asked) = walk(
            spec("/a.txt", "a.txt/", "/a.txt/"),
            &[],
            &[],
            &["/a.txt"],
            true,
        );
        assert_eq!(
            (done, asked),
            (
                DotWalk::Refused(DotRefusal::Exists(b"a.txt/".to_vec())),
                vec!["/a.txt".to_string()]
            )
        );
        let (done, asked) = walk(
            spec("/real/f", "lnk/../f", "/lnk/../f"),
            &[("/lnk", "/real/dir")],
            &["/real/dir"],
            &[],
            false,
        );
        assert_eq!(
            (done, asked),
            (DotWalk::Clear, vec!["/real/dir".to_string()])
        );
        let (done, asked) = walk(
            spec("/d/f", "d/e/../x/../f", "/d/e/../x/../f"),
            &[],
            &["/d", "/d/e"],
            &[],
            false,
        );
        assert_eq!(
            done,
            DotWalk::Refused(DotRefusal::Missing(b"d/e/../x/../f".to_vec()))
        );
        assert_eq!(asked, ["/d/e", "/d/x", "/d"]);
    }

    #[test]
    fn an_answer_proves_only_the_path_it_was_asked_of() {
        let dotted = spec("/f", "l/../x/../f", "/l/../x/../f");
        let moved = follow_in(&[("/l", "/b/missing")]);
        let asked = [(b"/a/good".to_vec(), true, true)];
        let mut answers = &asked[..];
        assert_eq!(
            dot_refusal(dotted, &moved, false, &mut answers),
            DotWalk::Probe(b"/b/missing".to_vec())
        );
        assert_eq!(answers.len(), 1);
        let (done, asked) = walk(dotted, &[("/l", "/b/missing")], &["/b", "/b/x"], &[], false);
        assert_eq!(
            done,
            DotWalk::Refused(DotRefusal::Missing(b"l/../x/../f".to_vec()))
        );
        assert_eq!(asked, ["/b/missing", "/b"]);
    }
}
