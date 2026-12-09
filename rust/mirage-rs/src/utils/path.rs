use crate::policy::LinkStep;
use crate::utils::glob::CompiledGlob;

/// Text as UTF-8, a lone surrogate written as its own three bytes, the
/// way Python's `surrogatepass` writes it, so both hosts' strings cross
/// whole.
pub type Text = Vec<u8>;

const SLASH: u8 = b'/';

/// Whether a glob pattern matches a path or one of its ancestors, segment
/// by segment, so `*` never crosses a `/`: `/a/*.log` matches `/a/x.log`,
/// not `/a/d/x.log`, and `/a/d*` matches `/a/d/x.log`. The pattern is
/// compiled once, to ask of many paths.
pub fn glob_prefix_matcher(pattern: &[u8]) -> impl Fn(&[u8]) -> bool + use<> {
    let patterns: Vec<CompiledGlob> = trim_slashes(pattern)
        .split(|c| *c == SLASH)
        .map(|segment| CompiledGlob::new(points(segment)))
        .collect();
    move |path| {
        let names: Vec<&[u8]> = trim_slashes(path).split(|c| *c == SLASH).collect();
        names.len() >= patterns.len()
            && names
                .iter()
                .zip(&patterns)
                .all(|(name, pattern)| pattern.matches(&points(name)))
    }
}

/// The code points of `text`, a surrogate's three bytes read as the
/// surrogate.
pub fn points(text: &[u8]) -> Vec<u32> {
    let mut out = Vec::with_capacity(text.len());
    let mut at = 0;
    while let Some(&lead) = text.get(at) {
        let (width, bits) = match lead {
            0..=0x7F => (1, lead),
            0xC0..=0xDF => (2, lead & 0x1F),
            0xE0..=0xEF => (3, lead & 0x0F),
            _ => (4, lead & 0x07),
        };
        let tail = text.get(at + 1..at + width).unwrap_or_default();
        out.push(tail.iter().fold(u32::from(bits), |point, byte| {
            point << 6 | u32::from(byte & 0x3F)
        }));
        at += width;
    }
    out
}

/// The proper ancestors of a normalized key, outermost first, the root
/// left out: `/a/b/c` has `/a` and `/a/b`.
pub fn ancestors(path: &[u8]) -> Vec<Text> {
    let parts: Vec<&[u8]> = trim_slashes(path).split(|c| *c == SLASH).collect();
    (1..parts.len())
        .map(|count| {
            let mut out = Vec::new();
            for part in &parts[..count] {
                out.push(SLASH);
                out.extend_from_slice(part);
            }
            out
        })
        .collect()
}

/// `path` without its trailing slashes; the root, all slashes, is empty.
pub fn rstrip_slash(path: &[u8]) -> &[u8] {
    let end = path
        .iter()
        .rposition(|c| *c != SLASH)
        .map_or(0, |at| at + 1);
    &path[..end]
}

/// `path` in its directory form, one slash at each end, the root a lone
/// slash: the form a prefix comparison needs, so `/a/` cannot match `/ab`.
pub fn norm_dir(path: &[u8]) -> Text {
    let start = path.iter().position(|c| *c != SLASH).unwrap_or(path.len());
    let body = rstrip_slash(&path[start..]);
    let mut out = Vec::with_capacity(body.len() + 2);
    out.push(SLASH);
    if !body.is_empty() {
        out.extend_from_slice(body);
        out.push(SLASH);
    }
    out
}

/// Resolve `.` and `..` and collapse repeated slashes without touching
/// any store, as POSIX `normpath` does, a leading `//` one slash too.
pub fn posix_normpath(path: &[u8]) -> Text {
    if path.is_empty() {
        return b".".to_vec();
    }
    let absolute = path.first() == Some(&SLASH);
    let mut parts: Vec<&[u8]> = Vec::new();
    for part in path.split(|c| *c == SLASH) {
        match part {
            b"" | b"." => {}
            b".." if (!absolute && parts.is_empty()) || parts.last() == Some(&&b".."[..]) => {
                parts.push(part);
            }
            b".." => {
                parts.pop();
            }
            _ => parts.push(part),
        }
    }
    let mut out = Vec::with_capacity(path.len());
    if absolute {
        out.push(SLASH);
    }
    for (at, part) in parts.iter().enumerate() {
        if at > 0 {
            out.push(SLASH);
        }
        out.extend_from_slice(part);
    }
    if out.is_empty() {
        out.push(b'.');
    }
    out
}

/// `path` resolved against `cwd` when relative, then normalized.
pub fn resolve_path(path: &[u8], cwd: &[u8]) -> Text {
    if path.first() == Some(&SLASH) {
        return posix_normpath(path);
    }
    let mut joined = rstrip_slash(cwd).to_vec();
    joined.push(SLASH);
    joined.extend_from_slice(path);
    posix_normpath(&joined)
}

/// The directory a normalized path sits in; the root for a top name.
pub fn parent(path: &[u8]) -> Text {
    match path.iter().rposition(|c| *c == SLASH) {
        Some(at) if at > 0 => path[..at].to_vec(),
        _ => vec![SLASH],
    }
}

/// Whether a spelling's last name, before any trailing slash, is `.` or
/// `..`.
pub fn ends_at_dot(spelling: &[u8]) -> bool {
    let name = rstrip_slash(spelling)
        .rsplit(|c| *c == SLASH)
        .next()
        .unwrap_or_default();
    name == b"." || name == b".."
}

/// The most links one resolution follows before it is a loop.
pub const MAX_SYMLINK_HOPS: usize = 40;

/// A resolution that followed more than `MAX_SYMLINK_HOPS` links: a loop,
/// or a link that grows without end (ELOOP).
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Cycle;

/// `path` with every link prefix resolved, links before a later `..`; a
/// relative target starts at the link's directory, an absolute one at
/// the root. `links` answers a path's target.
pub fn resolve_symlinks<'a>(
    path: &[u8],
    links: impl Fn(&[u8]) -> Option<&'a [u8]>,
) -> Result<Text, Cycle> {
    if unlinked(path, &links) {
        return Ok(path.to_vec());
    }
    walk_links(path, &links, None)
}

/// The steps `resolve_symlinks` takes, as the visibility rules read
/// them, a loop ending in `HopLimit`.
pub fn trace_symlinks<'a>(path: &[u8], links: impl Fn(&[u8]) -> Option<&'a [u8]>) -> Vec<LinkStep> {
    let mut trace = Vec::new();
    let _ = walk_links(path, &links, Some(&mut trace));
    trace
}

/// Whether the walk hands `path` back as it is: absolute, plain names
/// only, and no prefix a link.
fn unlinked<'a>(path: &[u8], links: &impl Fn(&[u8]) -> Option<&'a [u8]>) -> bool {
    if path.first() != Some(&SLASH) {
        return false;
    }
    let body = if path.len() > 1 && path.last() == Some(&SLASH) {
        &path[1..path.len() - 1]
    } else {
        &path[1..]
    };
    if body.is_empty() {
        return path == b"/";
    }
    let mut prefix = Vec::with_capacity(path.len());
    for part in body.split(|c| *c == SLASH) {
        if part.is_empty() || part == b"." || part == b".." {
            return false;
        }
        prefix.push(SLASH);
        prefix.extend_from_slice(part);
        if links(&prefix).is_some() {
            return false;
        }
    }
    true
}

fn walk_links<'a>(
    path: &[u8],
    links: &impl Fn(&[u8]) -> Option<&'a [u8]>,
    mut trace: Option<&mut Vec<LinkStep>>,
) -> Result<Text, Cycle> {
    let mut pending: Vec<Text> = path
        .split(|c| *c == SLASH)
        .rev()
        .map(<[u8]>::to_vec)
        .collect();
    let mut resolved: Vec<Text> = Vec::new();
    let mut hops = 0;
    while let Some(part) = pending.pop() {
        if part.is_empty() || part == b"." {
            continue;
        }
        if part == b".." {
            resolved.pop();
            continue;
        }
        let candidate = joined(&resolved, Some(&part));
        let Some(target) = links(&candidate) else {
            if let Some(trace) = trace.as_deref_mut() {
                let next = pending
                    .iter()
                    .rev()
                    .find(|part| !part.is_empty() && *part != b".");
                if hops > 0 && next.is_some_and(|next| next == b"..") {
                    trace.push(LinkStep::Enter {
                        path: points(&candidate),
                        next_is_parent: true,
                    });
                }
            }
            resolved.push(part);
            continue;
        };
        if let Some(trace) = trace.as_deref_mut() {
            trace.push(LinkStep::Follow(points(&candidate)));
        }
        hops += 1;
        if hops > MAX_SYMLINK_HOPS {
            if let Some(trace) = trace.as_deref_mut() {
                trace.push(LinkStep::HopLimit);
            }
            return Err(Cycle);
        }
        if target.first() == Some(&SLASH) {
            resolved.clear();
        }
        pending.extend(target.split(|c| *c == SLASH).rev().map(<[u8]>::to_vec));
    }
    let mut landing = joined(&resolved, None);
    if hops > 0 {
        if let Some(trace) = trace {
            trace.push(LinkStep::Landing(points(&landing)));
        }
    }
    if !resolved.is_empty() && path.last() == Some(&SLASH) {
        landing.push(SLASH);
    }
    Ok(landing)
}

/// `/` and the names, then `last` when given, joined.
fn joined(names: &[Text], last: Option<&[u8]>) -> Text {
    let mut out = Vec::new();
    for name in names.iter().map(Vec::as_slice).chain(last) {
        out.push(SLASH);
        out.extend_from_slice(name);
    }
    if out.is_empty() {
        out.push(SLASH);
    }
    out
}

/// The directories a walk of an absolute dotted spelling has to find, in
/// walk order: whatever stands in front of a `.` or `..`, followed
/// through its links first; the root, always one, left out.
pub fn dot_prefixes(
    dotted: &[u8],
    follow: impl Fn(&[u8]) -> Result<Text, Cycle>,
) -> Result<Vec<Text>, Cycle> {
    let mut current = vec![SLASH];
    let mut found: Vec<Text> = Vec::new();
    for part in dotted
        .split(|c| *c == SLASH)
        .filter(|part| !part.is_empty())
    {
        if part == b"." || part == b".." {
            current = follow(&current)?;
            if current != b"/" && !found.contains(&current) {
                found.push(current.clone());
            }
            if part == b".." {
                current = parent(&current);
            }
            continue;
        }
        current = rstrip_slash(&current).to_vec();
        current.push(SLASH);
        current.extend_from_slice(part);
    }
    Ok(found)
}

/// Each name a walk of an absolute dotted spelling looks up in front of a
/// dot, in walk order and before a link there is followed, handed to
/// `look` until it answers `Some`; a loop met on the way is `Err`. A name
/// `look` stops at is never followed.
pub fn dot_lookups<T>(
    dotted: &[u8],
    follow: impl Fn(&[u8]) -> Result<Text, Cycle>,
    mut look: impl FnMut(&[u8]) -> Option<T>,
) -> Result<Option<T>, Cycle> {
    let mut current = vec![SLASH];
    for part in dotted
        .split(|c| *c == SLASH)
        .filter(|part| !part.is_empty())
    {
        if part == b"." || part == b".." {
            if current != b"/" {
                if let Some(found) = look(&current) {
                    return Ok(Some(found));
                }
            }
            current = follow(&current)?;
            if part == b".." {
                current = parent(&current);
            }
            continue;
        }
        current = rstrip_slash(&current).to_vec();
        current.push(SLASH);
        current.extend_from_slice(part);
    }
    Ok(None)
}

fn trim_slashes(path: &[u8]) -> &[u8] {
    let start = path.iter().position(|c| *c != SLASH).unwrap_or(path.len());
    let end = path
        .iter()
        .rposition(|c| *c != SLASH)
        .map_or(start, |at| at + 1);
    &path[start..end]
}

#[cfg(test)]
mod tests {
    use super::*;

    fn text(value: &str) -> Text {
        value.as_bytes().to_vec()
    }

    #[test]
    fn a_directory_form_has_one_slash_at_each_end() {
        assert_eq!(norm_dir(b"data/s"), text("/data/s/"));
        assert_eq!(norm_dir(b"//data//"), text("/data/"));
        assert_eq!(norm_dir(b""), text("/"));
        assert_eq!(norm_dir(b"///"), text("/"));
    }

    #[test]
    fn a_lone_surrogate_is_a_name_like_any_other() {
        let mut link = text("/link");
        link.extend([0xED, 0xA0, 0x80]);
        link.push(SLASH);
        assert_eq!(points(&link[5..]), [0xD800, u32::from(SLASH)]);
        assert_eq!(points("é😀".as_bytes()), [0xE9, 0x1F600]);
        assert!(glob_prefix_matcher(&text("/link?"))(&link));
        assert!(!glob_prefix_matcher(&text("/link??"))(&link));
    }

    #[test]
    fn a_glob_matches_a_path_or_an_ancestor_segment_by_segment() {
        let logs = glob_prefix_matcher(&text("/a/*.log"));
        assert!(logs(&text("/a/x.log")));
        assert!(!logs(&text("/a/d/x.log")));
        assert!(glob_prefix_matcher(&text("/a/d*"))(&text("/a/d/x.log")));
        assert!(!glob_prefix_matcher(&text("/a/*"))(&text("/a")));
    }

    fn table<'a>(links: &'a [(&'a str, &'a str)]) -> impl Fn(&[u8]) -> Option<&'a [u8]> {
        move |path| {
            links
                .iter()
                .find(|(link, _)| link.as_bytes() == path)
                .map(|(_, target)| target.as_bytes())
        }
    }

    fn resolved(path: &str, links: &[(&str, &str)]) -> Result<String, Cycle> {
        resolve_symlinks(path.as_bytes(), table(links)).map(|path| String::from_utf8(path).unwrap())
    }

    #[test]
    fn normpath_resolves_dots_and_folds_slashes() {
        let cases = [
            ("//a/./b/../c", "/a/c"),
            ("/../a", "/a"),
            ("a/../../b", "../b"),
            ("", "."),
            ("./", "."),
            ("/", "/"),
            ("///x//", "/x"),
        ];
        for (path, normal) in cases {
            assert_eq!(posix_normpath(path.as_bytes()), text(normal), "{path}");
        }
        assert_eq!(resolve_path(b"./x", b"/a/b"), text("/a/b/x"));
        assert_eq!(resolve_path(b"../f", b"/a/b/"), text("/a/f"));
        assert_eq!(parent(b"/a/b"), text("/a"));
        assert_eq!(parent(b"/a"), text("/"));
        assert!(ends_at_dot(b"a/..//") && ends_at_dot(b"..") && !ends_at_dot(b"a/b/"));
        assert!(!ends_at_dot(b"/") && !ends_at_dot(b""));
    }

    #[test]
    fn links_resolve_before_a_later_dot_dot_and_keep_a_trailing_slash() {
        assert_eq!(
            resolved("/a/link/f.txt", &[("/a/link", "/a/real")]),
            Ok("/a/real/f.txt".into())
        );
        assert_eq!(
            resolved("/a/link", &[("/a/link", "real")]),
            Ok("/a/real".into())
        );
        assert_eq!(resolved("/a/bc", &[("/a/b", "/x")]), Ok("/a/bc".into()));
        let bin = [("/bin", "usr/bin")];
        for (path, landing) in [
            ("/usr/bin/", "/usr/bin/"),
            ("/", "/"),
            ("//", "/"),
            ("/bin/sed", "/usr/bin/sed"),
            ("/a//b", "/a/b"),
            ("/a/./b", "/a/b"),
            ("/a/../bin/x", "/usr/bin/x"),
            ("a/b", "/a/b"),
        ] {
            assert_eq!(resolved(path, &bin), Ok(landing.into()), "{path}");
        }
        let dirs = [("/data/al", "/other/dir"), ("/data/root", "/")];
        for (path, landing) in [
            ("/data/al/", "/other/dir/"),
            ("/data/al/../", "/other/"),
            ("/data/plain/", "/data/plain/"),
            ("/data/root/", "/"),
        ] {
            assert_eq!(resolved(path, &dirs), Ok(landing.into()), "{path}");
        }
        type Case<'a> = (&'a str, &'a [(&'a str, &'a str)], &'a str);
        let targets: [Case<'_>; 7] = [
            ("/data/s/al", &[("/data/s/al", "../a.txt")], "/data/a.txt"),
            (
                "/data/s/al",
                &[("/data/s/al", "../next"), ("/data/next", "./a.txt")],
                "/data/a.txt",
            ),
            (
                "/data/al",
                &[("/data/al", "/data/s/../a.txt")],
                "/data/a.txt",
            ),
            ("/data/al/x", &[("/data/al", "s/..")], "/data/x"),
            (
                "/data/al",
                &[("/data/al", "dir/../a.txt"), ("/data/dir", "/other/deep")],
                "/other/a.txt",
            ),
            ("/data/al", &[("/data/al", "../../../../a.txt")], "/a.txt"),
            ("/a/b", &[], "/a/b"),
        ];
        for (path, links, landing) in targets {
            assert_eq!(resolved(path, links), Ok(landing.into()), "{path}");
        }
        assert_eq!(resolved("/a", &[("/a", "/b"), ("/b", "/a")]), Err(Cycle));
        assert_eq!(resolved("/a", &[("/a", "/a/x")]), Err(Cycle));
    }

    #[test]
    fn a_trace_names_each_link_the_names_a_dot_dot_leaves_and_the_landing() {
        let links = [("/l", "/data/secret/../pub")];
        assert_eq!(
            trace_symlinks(b"/l", table(&links)),
            [
                LinkStep::Follow(points(b"/l")),
                LinkStep::Enter {
                    path: points(b"/data/secret"),
                    next_is_parent: true,
                },
                LinkStep::Landing(points(b"/data/pub")),
            ]
        );
        let looped = trace_symlinks(b"/a", table(&[("/a", "/b"), ("/b", "/a")]));
        assert_eq!(looped.last(), Some(&LinkStep::HopLimit));
        assert!(trace_symlinks(b"/plain", table(&links)).is_empty());
    }

    #[test]
    fn a_dot_walk_finds_each_directory_in_front_of_a_dot_and_stops_where_asked() {
        let links = [("/lnk", "/real/dir")];
        let follow = |path: &[u8]| resolve_symlinks(path, table(&links));
        assert_eq!(
            dot_prefixes(b"/a/b/../c/./d", follow),
            Ok(vec![text("/a/b"), text("/a/c")])
        );
        assert_eq!(
            dot_prefixes(b"/lnk/../f", follow),
            Ok(vec![text("/real/dir")])
        );
        let mut seen = Vec::new();
        let stopped = dot_lookups(b"/lnk/../x/../f", follow, |name| {
            seen.push(String::from_utf8(name.to_vec()).unwrap());
            (name == b"/real/x").then_some(())
        });
        assert_eq!(stopped, Ok(Some(())));
        assert_eq!(seen, ["/lnk", "/real/x"]);
        let looped = [("/a", "/b"), ("/b", "/a")];
        let follow = |path: &[u8]| resolve_symlinks(path, table(&looped));
        assert_eq!(dot_lookups(b"/a/../f", follow, |_| None::<()>), Err(Cycle));
        assert_eq!(dot_lookups(b"/a/../f", follow, |_| Some(())), Ok(Some(())));
    }

    #[test]
    fn ancestors_leave_the_root_and_the_path_out() {
        assert_eq!(ancestors(&text("/a/b/c")), vec![text("/a"), text("/a/b")]);
        assert!(ancestors(&text("/a")).is_empty());
        assert_eq!(rstrip_slash(&text("/a//")), text("/a"));
        assert!(rstrip_slash(&text("///")).is_empty());
    }
}
