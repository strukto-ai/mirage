use crate::utils::glob::CompiledGlob;

/// Text as UTF-8, a lone surrogate written as its own three bytes, the
/// way Python's `surrogatepass` writes it, so both hosts' strings cross
/// whole.
pub type Text = Vec<u8>;

const SLASH: u8 = b'/';

/// Whether a glob pattern matches `path` or one of its ancestors, segment
/// by segment, so `*` never crosses a `/`: `/a/*.log` matches `/a/x.log`,
/// not `/a/d/x.log`, and `/a/d*` matches `/a/d/x.log`.
pub fn glob_prefix_match(path: &[u8], pattern: &[u8]) -> bool {
    glob_prefix_matcher(pattern)(path)
}

/// `glob_prefix_match` for one pattern, compiled once to ask of many paths.
pub fn glob_prefix_matcher(pattern: &[u8]) -> impl Fn(&[u8]) -> bool {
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
    fn a_lone_surrogate_is_a_name_like_any_other() {
        let mut link = text("/link");
        link.extend([0xED, 0xA0, 0x80]);
        link.push(SLASH);
        assert_eq!(points(&link[5..]), [0xD800, u32::from(SLASH)]);
        assert_eq!(points("é😀".as_bytes()), [0xE9, 0x1F600]);
        assert!(glob_prefix_match(&link, &text("/link?")));
        assert!(!glob_prefix_match(&link, &text("/link??")));
    }

    #[test]
    fn a_glob_matches_a_path_or_an_ancestor_segment_by_segment() {
        assert!(glob_prefix_match(&text("/a/x.log"), &text("/a/*.log")));
        assert!(!glob_prefix_match(&text("/a/d/x.log"), &text("/a/*.log")));
        assert!(glob_prefix_match(&text("/a/d/x.log"), &text("/a/d*")));
        assert!(!glob_prefix_match(&text("/a"), &text("/a/*")));
    }

    #[test]
    fn ancestors_leave_the_root_and_the_path_out() {
        assert_eq!(ancestors(&text("/a/b/c")), vec![text("/a"), text("/a/b")]);
        assert!(ancestors(&text("/a")).is_empty());
        assert_eq!(rstrip_slash(&text("/a//")), text("/a"));
        assert!(rstrip_slash(&text("///")).is_empty());
    }
}
