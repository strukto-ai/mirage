use super::names::{self, BLAKE2B};

/// What a checksum list's lines may hold: lines for one digest, or (None)
/// lines of any digest a tag names; `cksum` reads blanks before a tag's
/// name and base64 digests too.
pub(super) struct Grammar {
    pub(super) algorithm: Option<String>,
    pub(super) cksum: bool,
}

/// What reading a line leaves for the lines after it, in this list and the
/// lists after it on the same command line: whether an untagged line names
/// its file right after one blank (the reversed form, `digest name`), as
/// the first untagged line read decides, and the tag the last tagged line
/// named, which a malformed line is reported under when any tag may come.
pub(super) struct State {
    pub(super) reversed: Option<bool>,
    pub(super) tag: String,
}

/// A line that names a file: its digest in lowercase hex, the file's name,
/// the digest to compute (`blake2b-N` for a shorter BLAKE2b), and the name
/// as a verdict shows it. A name has one character for each of its bytes.
pub(super) struct Parsed {
    pub(super) digest: String,
    pub(super) name: String,
    pub(super) algorithm: String,
    pub(super) shown: String,
}

pub(super) enum Line {
    Skip,
    Malformed,
    Parsed(Parsed),
}

const BLANKS: [char; 2] = [' ', '\t'];

/// A name as a digest line or a verdict shows it: one holding a backslash,
/// newline or carriage return escapes them and is marked by a leading
/// backslash.
pub(super) fn shown(name: &str) -> String {
    if !name.contains(['\\', '\n', '\r']) {
        return name.to_owned();
    }
    let mut out = String::with_capacity(name.len() + 2);
    out.push('\\');
    for character in name.chars() {
        match character {
            '\\' => out.push_str("\\\\"),
            '\n' => out.push_str("\\n"),
            '\r' => out.push_str("\\r"),
            other => out.push(other),
        }
    }
    out
}

/// An escaped name read back, or None for a backslash that starts no
/// escape a digest line writes.
fn unescaped(name: &str) -> Option<String> {
    let mut out = String::with_capacity(name.len());
    let mut characters = name.chars();
    while let Some(character) = characters.next() {
        if character != '\\' {
            out.push(character);
            continue;
        }
        out.push(match characters.next()? {
            '\\' => '\\',
            'n' => '\n',
            'r' => '\r',
            _ => return None,
        });
    }
    Some(out)
}

/// The lowercase hex of a digest word of `bits` bits, written in hex in
/// either case or, where base64 is allowed, in padded base64.
fn digest_word(word: &str, bits: usize, base64: bool) -> Option<String> {
    if word.len() == bits / 4 && word.bytes().all(|byte| byte.is_ascii_hexdigit()) {
        return Some(word.to_ascii_lowercase());
    }
    if !base64 || word.len() != (bits / 8).div_ceil(3) * 4 {
        return None;
    }
    let bytes = crate::commands::builtin::generic::base64::decode_padded(word.as_bytes())?;
    (bytes.len() == bits / 8).then(|| {
        bytes
            .iter()
            .map(|byte| format!("{byte:02x}"))
            .collect::<String>()
    })
}

fn computed(algorithm: &str, bits: usize) -> String {
    if algorithm == BLAKE2B && bits != 512 {
        format!("{BLAKE2B}-{bits}")
    } else {
        algorithm.to_owned()
    }
}

/// Read one line of a checksum list, its newline gone.
pub(super) fn read(raw: &str, grammar: &Grammar, state: &mut State) -> Line {
    let line = raw.strip_suffix('\r').unwrap_or(raw);
    if line.is_empty() || line.starts_with('#') {
        return Line::Skip;
    }
    let rest = line.trim_start_matches(BLANKS);
    let (escaped, rest) = match rest.strip_prefix('\\') {
        Some(rest) => (true, rest),
        None => (false, rest),
    };
    if let Some(line) = tagged(rest, escaped, grammar, state) {
        return line;
    }
    match &grammar.algorithm {
        Some(algorithm) => untagged(rest, escaped, algorithm, grammar.cksum, state),
        None => Line::Malformed,
    }
}

/// The tag a line starts with, the digest it names and the line past the
/// tag, or None when no tag the grammar takes starts it.
fn tag_at<'a>(rest: &'a str, grammar: &Grammar) -> Option<(&'static str, &'static str, &'a str)> {
    let fixed = grammar.algorithm.as_deref().and_then(names::tag_of);
    let candidates: Vec<&'static str> = match (&grammar.algorithm, fixed) {
        (Some(_), Some(tag)) => vec![tag],
        (Some(_), None) => Vec::new(),
        (None, _) => names::tags().collect(),
    };
    candidates.into_iter().find_map(|tag| {
        let past = rest.strip_prefix(tag)?;
        let next = past.chars().next()?;
        let ends = BLANKS.contains(&next) || next == '(' || (tag == "BLAKE2b" && next == '-');
        ends.then(|| (tag, names::named_by(tag).unwrap_or_default(), past))
    })
}

fn tagged(rest: &str, escaped: bool, grammar: &Grammar, state: &mut State) -> Option<Line> {
    let (tag, algorithm, mut past) = tag_at(rest, grammar)?;
    state.tag = tag.to_owned();
    let malformed = Some(Line::Malformed);
    let mut bits = names::bits_of(algorithm)?;
    if let Some(after) = past.strip_prefix('-') {
        let digits = after.len() - after.trim_start_matches(|c: char| c.is_ascii_digit()).len();
        let Ok(named) = after[..digits].parse::<usize>() else {
            return malformed;
        };
        if named == 0 || named > 512 || named % 8 != 0 {
            return malformed;
        }
        bits = named;
        past = &after[digits..];
    }
    let past = if grammar.cksum {
        past.trim_start_matches(BLANKS)
    } else {
        past.strip_prefix(' ').unwrap_or(past)
    };
    let Some(inner) = past.strip_prefix('(') else {
        return malformed;
    };
    let Some(close) = inner.rfind(')') else {
        return malformed;
    };
    let after = inner[close + 1..].trim_start_matches(BLANKS);
    let Some(word) = after.strip_prefix('=') else {
        return malformed;
    };
    let Some(digest) = digest_word(word.trim_start_matches(BLANKS), bits, grammar.cksum) else {
        return malformed;
    };
    Some(parsed(
        &inner[..close],
        escaped,
        digest,
        computed(algorithm, bits),
    ))
}

fn untagged(rest: &str, escaped: bool, algorithm: &str, cksum: bool, state: &mut State) -> Line {
    let Some(end) = rest.find(BLANKS) else {
        return Line::Malformed;
    };
    let word = &rest[..end];
    let found = if algorithm == BLAKE2B {
        let bits = word.len() * 4;
        (word.len() % 2 == 0 && (8..=512).contains(&bits))
            .then(|| digest_word(word, bits, false).map(|digest| (digest, bits)))
            .flatten()
    } else {
        names::bits_of(algorithm)
            .and_then(|bits| digest_word(word, bits, cksum).map(|digest| (digest, bits)))
    };
    let Some((digest, bits)) = found else {
        return Line::Malformed;
    };
    let after = &rest[end + 1..];
    let marked = after.len() > 1 && after.starts_with([' ', '*']);
    let name = if !marked {
        if state.reversed == Some(false) {
            return Line::Malformed;
        }
        state.reversed = Some(true);
        after
    } else if state.reversed == Some(true) {
        after
    } else {
        state.reversed = Some(false);
        &after[1..]
    };
    parsed(name, escaped, digest, computed(algorithm, bits))
}

fn parsed(name: &str, escaped: bool, digest: String, algorithm: String) -> Line {
    let name = if escaped {
        match unescaped(name) {
            Some(name) => name,
            None => return Line::Malformed,
        }
    } else {
        name.to_owned()
    };
    Line::Parsed(Parsed {
        digest,
        shown: shown(&name),
        name,
        algorithm,
    })
}
