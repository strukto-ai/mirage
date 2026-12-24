//! Shell patterns over a value: `${v#p}`, `${v%p}`, `${v/p/r}`, `${v^p}`
//! and `case`'s match, run by the glob matcher. A pattern is matcher units
//! with each quoted special character as the matcher's quote mark, so `"*"`
//! matches only a star. A value is read as units too: its characters under
//! a UTF-8 locale, its bytes in the C locale, a byte that is no character
//! standing as its surrogate escape, which no class matches.

use std::cell::RefCell;
use std::collections::HashMap;
use std::rc::Rc;

use serde_json::{Value as Json, json};

use crate::Stream;
use crate::utils::glob::{self, Ahead, Pace, Segments, Text};
use crate::workspace::executor::write::Fault;

/// A pattern being built from a word's live and quoted runs.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct Pattern {
    units: Vec<u32>,
    pub nocase: bool,
}

impl Pattern {
    /// Append text, its special characters live or, `quoted`, literal.
    pub fn push(&mut self, bytes: &[u8], quoted: bool, utf8: bool) {
        for (_, unit) in (Text { bytes, utf8 }).units() {
            self.units
                .push(if quoted { glob::quote(unit) } else { unit });
        }
    }

    pub fn is_empty(&self) -> bool {
        self.units.is_empty()
    }
}

/// The characters a recase handles between two pauses.
const RECASE_SLICE: usize = 2048;
/// The compiled patterns a shell keeps for the next expansion that asks.
const COMPILED_KEPT: usize = 16;
/// The units fed to the matcher at a time, so a long subject is never
/// copied into bytes whole; a matcher whose pattern or subject ran longer
/// is not kept, so what the shell keeps stays small.
const FEED_UNITS: usize = 4096;

/// Whether a pattern matches the whole of a text. A kept matcher is left at
/// the start of it, with nothing of what the last operation read.
const WHOLE: &[u8] = br#"{"kind":"matches"}"#;

/// What a compiled pattern was read with: extglob, and the locale.
type Reading = (bool, bool);

enum Compiled {
    /// One with no extglob group, which any number of operations share.
    Segments(Rc<Segments>),
    /// One with a group, on a matcher that runs one operation at a time.
    Groups(Box<dyn Stream>),
}

thread_local! {
    /// The patterns value operations compiled last, most recent first: a
    /// loop over `${v#p}` compiles `p` once. A matcher is lent to one
    /// operation at a time, so one paused midway never shares it.
    static COMPILED: RefCell<Vec<(Pattern, Reading, Compiled)>> = RefCell::default();
}

/// `pattern` compiled, by an operation before this one or now, pausing on
/// the way.
async fn lend(
    pattern: &Pattern,
    extglob: bool,
    utf8: bool,
    pause: &mut impl AsyncFnMut() -> Result<(), Fault>,
) -> Result<Compiled, Fault> {
    let reading = (extglob, utf8);
    let kept = COMPILED.with_borrow_mut(|kept| {
        let at = kept
            .iter()
            .position(|(units, each, _)| *each == reading && units == pattern)?;
        Some(kept.remove(at).2)
    });
    if let Some(kept) = kept {
        return Ok(kept);
    }
    let (units, nocase) = (&pattern.units, pattern.nocase);
    let read = glob::read(units, extglob, nocase, utf8, &mut Pace::new(pause)).await?;
    Ok(match read {
        Ok(segments) => Compiled::Segments(Rc::new(segments)),
        Err(matcher) => Compiled::Groups(matcher),
    })
}

/// Keep a compiled pattern an operation finished with for the next that
/// asks.
fn keep(pattern: &Pattern, extglob: bool, utf8: bool, compiled: Compiled) {
    if pattern.units.len() > FEED_UNITS {
        return;
    }
    COMPILED.with_borrow_mut(|kept| {
        kept.insert(0, (pattern.clone(), (extglob, utf8), compiled));
        kept.truncate(COMPILED_KEPT);
    });
}

/// `pattern` as its stars part it, kept for the next that asks, or the
/// matcher of one with an extglob group.
async fn segments(
    pattern: &Pattern,
    extglob: bool,
    utf8: bool,
    pause: &mut impl AsyncFnMut() -> Result<(), Fault>,
) -> Result<Result<Rc<Segments>, Box<dyn Stream>>, Fault> {
    Ok(match lend(pattern, extglob, utf8, pause).await? {
        Compiled::Segments(segments) => {
            let shared = Compiled::Segments(Rc::clone(&segments));
            keep(pattern, extglob, utf8, shared);
            Ok(segments)
        }
        Compiled::Groups(matcher) => Err(matcher),
    })
}

/// Run one operation of a matcher over `text` to its answer, pausing
/// between the slices of its work, so a long one lets the host run others
/// or stop it.
async fn answer(
    glob: &mut dyn Stream,
    operation: &[u8],
    text: Text<'_>,
    pause: &mut impl AsyncFnMut() -> Result<(), Fault>,
) -> Result<Json, Fault> {
    let mut out = Vec::new();
    if glob.begin(operation).is_err() {
        return Ok(Json::Null);
    }
    let mut piece = Vec::new();
    for (_, unit) in text.units() {
        piece.extend(unit.to_le_bytes());
        if piece.len() == FEED_UNITS * 4 {
            if glob.feed(&piece, &mut out).is_err() {
                return Ok(Json::Null);
            }
            piece.clear();
        }
    }
    let ready = glob.feed(&piece, &mut out);
    if ready.and_then(|()| glob.finish(&mut out)).is_err() {
        return Ok(Json::Null);
    }
    loop {
        if glob.drain(&mut out).is_err() {
            return Ok(Json::Null);
        }
        if !glob.busy() {
            break;
        }
        pause().await?;
    }
    Ok(serde_json::from_slice(&out).unwrap_or(Json::Null))
}

/// `answer` by the matcher of an extglob pattern, which is kept for the
/// next operation that asks.
async fn ask(
    pattern: &Pattern,
    extglob: bool,
    mut glob: Box<dyn Stream>,
    operation: Json,
    text: Text<'_>,
    pause: &mut impl AsyncFnMut() -> Result<(), Fault>,
) -> Result<Json, Fault> {
    let said = answer(&mut *glob, operation.to_string().as_bytes(), text, pause).await?;
    if text.bytes.len() <= FEED_UNITS && glob.begin(WHOLE).is_ok() {
        keep(pattern, extglob, text.utf8, Compiled::Groups(glob));
    }
    Ok(said)
}

/// Where units of a text start, asked for in rising order.
struct Offsets<'a> {
    text: Text<'a>,
    count: usize,
    at: usize,
}

impl<'a> Offsets<'a> {
    fn new(text: Text<'a>) -> Self {
        Offsets {
            text,
            count: 0,
            at: 0,
        }
    }

    /// Where the unit counted `index` from the first starts, or the text
    /// ends.
    fn of(&mut self, index: usize) -> usize {
        if !self.text.utf8 {
            return index.min(self.text.bytes.len());
        }
        while self.count < index
            && let Some((_, width)) = self.text.unit(self.at)
        {
            self.count += 1;
            self.at += width;
        }
        self.at
    }
}

/// Whether `pattern` matches the whole of `value`, as `case` tests an arm.
pub async fn matches(
    value: &[u8],
    pattern: &Pattern,
    extglob: bool,
    utf8: bool,
    pause: &mut impl AsyncFnMut() -> Result<(), Fault>,
) -> Result<bool, Fault> {
    let text = Text { bytes: value, utf8 };
    match segments(pattern, extglob, utf8, pause).await? {
        Ok(segments) => segments.matches(text, &mut Pace::new(pause)).await,
        Err(stream) => {
            let whole = json!({"kind": "matches"});
            let answer = ask(pattern, extglob, stream, whole, text, pause).await?;
            Ok(answer == Json::Bool(true))
        }
    }
}

/// `${v#p}`, `${v##p}`, `${v%p}`, `${v%%p}`: the value less the shortest or
/// longest prefix or suffix the pattern matches, the value itself when it
/// matches none.
pub async fn strip(
    value: &[u8],
    pattern: &Pattern,
    longest: bool,
    prefix: bool,
    extglob: bool,
    utf8: bool,
    pause: &mut impl AsyncFnMut() -> Result<(), Fault>,
) -> Result<Vec<u8>, Fault> {
    if pattern.is_empty() {
        return Ok(value.to_vec());
    }
    let text = Text { bytes: value, utf8 };
    let at = match segments(pattern, extglob, utf8, pause).await? {
        Ok(segments) => {
            let pace = &mut Pace::new(pause);
            if prefix {
                segments.prefix(text, longest, pace).await?
            } else {
                segments.suffix(text, longest, pace).await?
            }
        }
        Err(stream) => {
            let operation = if prefix {
                json!({"kind": "end", "start": 0, "longest": longest})
            } else {
                json!({"kind": "suffix", "longest": longest})
            };
            ask(pattern, extglob, stream, operation, text, pause)
                .await?
                .as_u64()
                .map(|index| Offsets::new(text).of(index as usize))
        }
    };
    Ok(match at {
        None => value.to_vec(),
        Some(at) if prefix => value[at..].to_vec(),
        Some(at) => value[..at].to_vec(),
    })
}

/// A replacement's runs, each quoted or live, and whether `&` in a live
/// run is the match (`patsub_replacement`, on by default): `${x/b/[&]}` is
/// `a[b]c`, while `\&` and `"&"` stay literal.
#[derive(Debug, Clone, Default)]
pub struct Replacement {
    pub runs: Vec<(Vec<u8>, bool)>,
    pub amp: bool,
}

impl Replacement {
    /// Append the replacement for `matched` to `out`; false, `out` left
    /// short, at the first piece that would take it past `room` bytes.
    fn render(&self, matched: &[u8], out: &mut Vec<u8>, room: Option<usize>) -> bool {
        let fits = |out: &Vec<u8>, more: usize| room.is_none_or(|room| out.len() + more <= room);
        for (run, quoted) in &self.runs {
            let live = !*quoted && self.amp;
            for (n, piece) in run.split(|&byte| live && byte == b'&').enumerate() {
                if n > 0 {
                    if !fits(out, matched.len()) {
                        return false;
                    }
                    out.extend_from_slice(matched);
                }
                if !fits(out, piece.len()) {
                    return false;
                }
                out.extend_from_slice(piece);
            }
        }
        true
    }
}

/// `${v/p/r}`, `${v//p/r}`, `${v/#p/r}`, `${v/%p/r}`: the value with the
/// first or every longest match replaced, or one anchored at its start or
/// end, where an empty pattern matches (`${v/#/P}` prefixes `P`); None
/// once the result grows past `room` bytes.
#[allow(clippy::too_many_arguments)]
pub async fn replace(
    value: &[u8],
    pattern: &Pattern,
    replacement: &Replacement,
    all: bool,
    anchor: Option<&str>,
    extglob: bool,
    utf8: bool,
    room: Option<usize>,
    pause: &mut impl AsyncFnMut() -> Result<(), Fault>,
) -> Result<Option<Vec<u8>>, Fault> {
    if pattern.is_empty() {
        let mut out = Vec::with_capacity(value.len());
        let fits = match anchor {
            Some("#") => {
                let fits = replacement.render(b"", &mut out, room);
                out.extend_from_slice(value);
                fits
            }
            Some("%") => {
                out.extend_from_slice(value);
                replacement.render(b"", &mut out, room)
            }
            _ => {
                out.extend_from_slice(value);
                true
            }
        };
        return Ok((fits && room.is_none_or(|room| out.len() <= room)).then_some(out));
    }
    let text = Text { bytes: value, utf8 };
    let mut out = Vec::with_capacity(value.len());
    let mut cursor = 0;
    let mut replaced = |(start, end): (usize, usize), out: &mut Vec<u8>| {
        out.extend_from_slice(&value[cursor..start]);
        cursor = end;
        replacement.render(&value[start..end], out, room)
    };
    match segments(pattern, extglob, utf8, pause).await? {
        Ok(segments) => {
            let pace = &mut Pace::new(pause);
            let mut ahead = Ahead::default();
            let mut from = 0;
            loop {
                let found = match anchor {
                    Some("#") => segments.prefix(text, true, pace).await?.map(|end| (0, end)),
                    Some(_) => segments
                        .suffix(text, true, pace)
                        .await?
                        .map(|start| (start, value.len())),
                    None => segments.next(text, from, &mut ahead, pace).await?,
                };
                let Some(span) = found else {
                    break;
                };
                if !replaced(span, &mut out) {
                    return Ok(None);
                }
                from = span.1;
                if !all || anchor.is_some() || from >= value.len() {
                    break;
                }
                pace.spend(span.1 - span.0).await?;
            }
        }
        Err(stream) => {
            let operation = json!({"kind": "replace", "all": all, "anchor": anchor});
            let spans = ask(pattern, extglob, stream, operation, text, pause).await?;
            let mut offsets = Offsets::new(text);
            for span in spans.as_array().into_iter().flatten() {
                let (Some(start), Some(end)) = (span[0].as_u64(), span[1].as_u64()) else {
                    continue;
                };
                let (start, end) = (offsets.of(start as usize), offsets.of(end as usize));
                if !replaced((start, end), &mut out) {
                    return Ok(None);
                }
            }
        }
    }
    out.extend_from_slice(&value[cursor..]);
    Ok(room.is_none_or(|room| out.len() <= room).then_some(out))
}

/// Which way a recase turns a letter.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Case {
    Upper,
    Lower,
    /// `~`: upper to lower and lower to upper.
    Toggle,
}

impl Case {
    fn of(op: &str) -> Self {
        match op.as_bytes().first() {
            Some(b'^') => Case::Upper,
            Some(b',') => Case::Lower,
            _ => Case::Toggle,
        }
    }
}

/// `${v^p}`, `${v^^p}`, `${v,p}`, `${v,,p}`, `${v~p}`, `${v~~p}`: the
/// first or every character the pattern matches upper- or lowercased or
/// its case toggled, a grouped pattern asked once of each it meets and a
/// pause after each slice of characters.
pub async fn recase(
    op: &str,
    value: &[u8],
    pattern: &Pattern,
    extglob: bool,
    utf8: bool,
    pause: &mut impl AsyncFnMut() -> Result<(), Fault>,
) -> Result<Vec<u8>, Fault> {
    let case = Case::of(op);
    let every = op.len() == 2;
    let any = pattern.is_empty();
    let mut matcher = lend(pattern, extglob, utf8, pause).await?;
    let mut said = HashMap::new();
    let text = Text { bytes: value, utf8 };
    let mut out = Vec::with_capacity(value.len());
    let mut at = 0;
    while let Some((unit, width)) = text.unit(at) {
        let char = &value[at..at + width];
        let takes = match &mut matcher {
            _ if any => true,
            Compiled::Segments(segments) => segments.takes(unit),
            Compiled::Groups(glob) => match said.get(&unit) {
                Some(&takes) => takes,
                None => {
                    let text = Text { bytes: char, utf8 };
                    let whole = answer(&mut **glob, WHOLE, text, pause).await?;
                    *said.entry(unit).or_insert(whole == Json::Bool(true))
                }
            },
        };
        if takes {
            recase_char(char, case, utf8, &mut out);
        } else {
            out.extend_from_slice(char);
        }
        let slice = at / RECASE_SLICE;
        at += width;
        if !every {
            out.extend_from_slice(&value[at..]);
            break;
        }
        if at / RECASE_SLICE > slice {
            pause().await?;
        }
    }
    keep(pattern, extglob, utf8, matcher);
    Ok(out)
}

/// The value with its first character, or every one, recased: `${v@U}`,
/// `${v@u}`, `${v@L}` and a recase with no pattern. In the C locale only
/// ASCII letters change, as a byte's case does.
pub fn cased(value: &[u8], case: Case, every: bool, utf8: bool) -> Vec<u8> {
    let text = Text { bytes: value, utf8 };
    let mut out = Vec::with_capacity(value.len());
    let mut at = 0;
    while let Some((_, width)) = text.unit(at) {
        recase_char(&value[at..at + width], case, utf8, &mut out);
        at += width;
        if !every {
            out.extend_from_slice(&value[at..]);
            break;
        }
    }
    out
}

fn recase_char(char: &[u8], case: Case, utf8: bool, out: &mut Vec<u8>) {
    let raises = |lower: bool| match case {
        Case::Upper => true,
        Case::Lower => false,
        Case::Toggle => lower,
    };
    match std::str::from_utf8(char) {
        Ok(text) if utf8 && !text.is_ascii() => {
            for c in text.chars() {
                let mut put = |c: char| {
                    out.extend_from_slice(c.encode_utf8(&mut [0; 4]).as_bytes());
                };
                if raises(c.is_lowercase()) {
                    c.to_uppercase().for_each(&mut put);
                } else {
                    c.to_lowercase().for_each(&mut put);
                }
            }
        }
        _ => out.extend(char.iter().map(|b| {
            if raises(b.is_ascii_lowercase()) {
                b.to_ascii_uppercase()
            } else {
                b.to_ascii_lowercase()
            }
        })),
    }
}

/// A substring by characters (bytes in the C locale): from the one counted
/// `start` on, `length` of them or, negative, up to that many from the end.
/// A length past the end runs to it, however large.
pub fn substring(value: &[u8], start: usize, length: Option<i64>, utf8: bool) -> Vec<u8> {
    let text = Text { bytes: value, utf8 };
    let rest = &value[Offsets::new(text).of(start)..];
    let taken = match length {
        None => return rest.to_vec(),
        Some(taken) if taken >= 0 => usize::try_from(taken).unwrap_or(usize::MAX),
        // Counted from the end, and never back past the start.
        Some(back) => (self::length(rest, utf8) as i64 + back).max(0) as usize,
    };
    let end = Offsets::new(Text { bytes: rest, utf8 }).of(taken);
    rest[..end].to_vec()
}

/// How many characters a value holds: bytes in the C locale.
pub fn length(value: &[u8], utf8: bool) -> usize {
    if !utf8 {
        return value.len();
    }
    value
        .utf8_chunks()
        .map(|chunk| chunk.valid().chars().count() + chunk.invalid().len())
        .sum()
}

#[cfg(test)]
mod tests {
    use std::pin::pin;
    use std::task::{Context, Poll, Waker};

    use super::*;
    use crate::utils::dice::Dice;

    fn run<T>(future: impl Future<Output = T>) -> T {
        let mut future = pin!(future);
        match future
            .as_mut()
            .poll(&mut Context::from_waker(Waker::noop()))
        {
            Poll::Ready(value) => value,
            Poll::Pending => panic!("nothing here waits"),
        }
    }

    fn strip(
        value: &[u8],
        pattern: &Pattern,
        longest: bool,
        prefix: bool,
        extglob: bool,
        utf8: bool,
    ) -> Vec<u8> {
        let pause = &mut async || Ok(());
        run(super::strip(
            value, pattern, longest, prefix, extglob, utf8, pause,
        ))
        .unwrap()
    }

    #[allow(clippy::too_many_arguments)]
    fn replace(
        value: &[u8],
        pattern: &Pattern,
        replacement: &Replacement,
        all: bool,
        anchor: Option<&str>,
        extglob: bool,
        utf8: bool,
        room: Option<usize>,
    ) -> Option<Vec<u8>> {
        let pause = &mut async || Ok(());
        run(super::replace(
            value,
            pattern,
            replacement,
            all,
            anchor,
            extglob,
            utf8,
            room,
            pause,
        ))
        .unwrap()
    }

    fn recase(op: &str, value: &[u8], pattern: &Pattern, extglob: bool, utf8: bool) -> Vec<u8> {
        let pause = &mut async || Ok(());
        run(super::recase(op, value, pattern, extglob, utf8, pause)).unwrap()
    }

    fn pattern(live: &str, quoted: &str) -> Pattern {
        let mut pattern = Pattern::default();
        pattern.push(live.as_bytes(), false, true);
        pattern.push(quoted.as_bytes(), true, true);
        pattern
    }

    #[test]
    fn long_work_pauses_and_a_refused_pause_stops_it() {
        let value = vec![b'a'; 100_000];
        let p = pattern("+(a)", "");
        let mut pauses = 0;
        let counted = &mut async || {
            pauses += 1;
            Ok(())
        };
        let out = run(super::strip(&value, &p, true, true, true, false, counted)).unwrap();
        assert!(out.is_empty());
        assert!(pauses > 1);
        let mut pauses = 0;
        let counted = &mut async || {
            pauses += 1;
            Ok(())
        };
        let upper = run(super::recase(
            "^^",
            &value,
            &pattern("[a]", ""),
            false,
            false,
            counted,
        ));
        assert_eq!(upper.unwrap(), vec![b'A'; 100_000]);
        assert_eq!(pauses, 100_000 / RECASE_SLICE);
        let stopped = &mut async || Err(Fault::Memory);
        let replaced = run(super::replace(
            &value,
            &p,
            &Replacement::default(),
            true,
            None,
            true,
            false,
            None,
            stopped,
        ));
        assert!(replaced.is_err());
    }

    #[test]
    fn strips_prefixes_and_suffixes() {
        let p = pattern("*/", "");
        assert_eq!(strip(b"a/b/c", &p, false, true, false, true), b"b/c");
        assert_eq!(strip(b"a/b/c", &p, true, true, false, true), b"c");
        let p = pattern(".*", "");
        assert_eq!(strip(b"f.tar.gz", &p, false, false, false, true), b"f.tar");
        assert_eq!(strip(b"f.tar.gz", &p, true, false, false, true), b"f");
        let star = pattern("", "*");
        assert_eq!(strip(b"*x", &star, false, true, false, true), b"x");
        assert_eq!(strip(b"ax", &star, false, true, false, true), b"ax");
    }

    #[test]
    fn replaces_first_every_and_anchored() {
        let p = pattern("o", "");
        let text = |t: &str| Replacement {
            runs: vec![(t.as_bytes().to_vec(), false)],
            amp: true,
        };
        assert_eq!(
            replace(b"foo", &p, &text("0"), false, None, false, true, None).unwrap(),
            b"f0o"
        );
        assert_eq!(
            replace(b"foo", &p, &text("0"), true, None, false, true, None).unwrap(),
            b"f00"
        );
        assert_eq!(
            replace(b"oof", &p, &text("_"), false, Some("#"), false, true, None).unwrap(),
            b"_of"
        );
        assert_eq!(
            replace(b"foo", &p, &text("_"), false, Some("%"), false, true, None).unwrap(),
            b"fo_"
        );
        assert_eq!(
            replace(b"foo", &p, &text("<&>"), true, None, false, true, None).unwrap(),
            b"f<o><o>"
        );
        assert_eq!(
            replace(b"foo", &p, &text("<&>"), true, None, false, true, Some(4)),
            None
        );
        let quoted = Replacement {
            runs: vec![(b"&".to_vec(), true)],
            amp: true,
        };
        assert_eq!(
            replace(b"foo", &p, &quoted, false, None, false, true, None).unwrap(),
            b"f&o"
        );
    }

    #[test]
    fn characters_follow_the_locale() {
        let p = pattern("?", "");
        assert_eq!(strip("éx".as_bytes(), &p, false, true, false, true), b"x");
        assert_eq!(
            strip("éx".as_bytes(), &p, false, true, false, false),
            b"\xa9x"
        );
        assert_eq!(
            substring("héllo".as_bytes(), 1, Some(2), true),
            "él".as_bytes()
        );
        assert_eq!(substring(b"abc", 1, Some(i64::MAX), false), b"bc");
        assert_eq!(length("héllo".as_bytes(), false), 6);
    }

    #[test]
    fn a_kept_matcher_forgets_what_it_read() {
        let p = pattern("@(a|b)", "");
        for last in ["strip", "replace", "matches", "recase"] {
            match last {
                "strip" => assert_eq!(strip(b"ax", &p, true, true, true, true), b"x"),
                "replace" => {
                    let none = &Replacement::default();
                    let left = replace(b"ax", &p, none, true, None, true, true, None);
                    assert_eq!(left.unwrap(), b"x");
                }
                "matches" => {
                    let pause = &mut async || Ok(());
                    assert!(run(matches(b"a", &p, true, true, pause)).unwrap());
                }
                _ => assert_eq!(recase("^^", b"xa", &p, true, true), b"xA"),
            }
            assert_eq!(recase("^", b"ab", &p, true, true), b"Ab", "after {last}");
        }
    }

    /// Each `[` is read to the end of the pattern, where `:]` ends no bracket.
    #[test]
    fn a_long_pattern_is_read_a_part_at_a_time() {
        let long = "[:".repeat(3000) + "]";
        for live in [long.clone(), format!("@({long})")] {
            // The second turn would find it compiled.
            for refused in [true, false] {
                let p = pattern(&live, "");
                let mut pauses = 0;
                let pause = &mut async || {
                    pauses += 1;
                    if refused { Err(Fault::Memory) } else { Ok(()) }
                };
                let left = if live.len() == long.len() {
                    run(super::strip(b"abc", &p, true, true, true, true, pause))
                } else {
                    run(super::recase("^", b"abc", &p, true, true, pause))
                };
                assert_eq!(left.ok(), (!refused).then(|| b"abc".to_vec()));
                assert!(if refused { pauses == 1 } else { pauses > 10 }, "{pauses}");
            }
        }
    }

    #[test]
    fn a_grouped_pattern_is_asked_once_of_each_character() {
        let words: Vec<String> = (0..3000).map(|word| word.to_string()).collect();
        let p = pattern(&format!("@({}|a|é)", words.join("|")), "");
        let mut pauses = 0;
        let pause = &mut async || {
            pauses += 1;
            Ok(())
        };
        let value = "aébé".repeat(5000);
        let upper = run(super::recase("^^", value.as_bytes(), &p, true, true, pause));
        assert_eq!(upper.unwrap(), "AÉbÉ".repeat(5000).as_bytes());
        assert!((10..1000).contains(&pauses), "{pauses}");
    }

    #[test]
    fn recases_matching_characters() {
        assert_eq!(
            recase("^", b"abc", &Pattern::default(), false, true),
            b"Abc"
        );
        assert_eq!(
            recase("^^", b"abc", &pattern("[ab]", ""), false, true),
            b"ABc"
        );
        assert_eq!(
            recase(",,", "ÀB".as_bytes(), &Pattern::default(), false, true),
            "àb".as_bytes()
        );
        assert_eq!(
            recase("^^", "é".as_bytes(), &Pattern::default(), false, false),
            "é".as_bytes()
        );
    }

    /// A pattern with no extglob group is matched by what its stars part, and
    /// answers as the matcher that groups need does.
    #[test]
    fn a_pattern_without_groups_answers_as_the_group_matcher_does() {
        let tokens = [
            "a",
            "b",
            "ab",
            "é",
            "*",
            "*",
            "?",
            "[ab]",
            "[!a]",
            "[é-ü]",
            "[[:alpha:]]",
        ];
        let units: [&[u8]; 7] = [
            b"a",
            b"b",
            "é".as_bytes(),
            "🍐".as_bytes(),
            b"\xff",
            b"\xa9",
            b"A",
        ];
        let mut dice = Dice(2895);
        let mut matched = 0;
        for _ in 0..600 {
            let live: String = (0..1 + dice.roll(5)).map(|_| dice.pick(&tokens)).collect();
            let value = dice.text(&units, 8);
            let utf8 = dice.roll(4) > 0;
            let mut p = Pattern::default();
            p.push(live.as_bytes(), false, utf8);
            p.nocase = dice.roll(4) == 0;
            let text = Text {
                bytes: &value,
                utf8,
            };
            let grouped = |operation: Json| {
                let config = json!({
                    "pattern": p.units,
                    "nocase": p.nocase,
                    "operation": {"kind": "matches"},
                });
                let stream = glob::open(config.to_string().as_bytes()).unwrap();
                let pause = &mut async || Ok(());
                run(ask(&p, false, stream, operation, text, pause)).unwrap()
            };
            let place = |index: &Json| Some(Offsets::new(text).of(index.as_u64()? as usize));
            let told = format!("{live} over {}, utf8 {utf8}", value.escape_ascii());
            let pause = &mut async || Ok::<(), Fault>(());
            let pace = &mut Pace::new(pause);
            let read = run(glob::read(&p.units, false, p.nocase, utf8, pace));
            let Ok(segments) = read.unwrap() else {
                panic!("no group: {told}");
            };
            let whole = run(segments.matches(text, &mut Pace::new(pause))).unwrap();
            let want = grouped(json!({"kind": "matches"}));
            assert_eq!(Json::Bool(whole), want, "{told}");
            matched += usize::from(whole);
            let mut at = 0;
            while let Some((unit, width)) = text.unit(at) {
                let bytes = &value[at..at + width];
                let one = run(segments.matches(Text { bytes, utf8 }, &mut Pace::new(pause)));
                assert_eq!(segments.takes(unit), one.unwrap(), "unit {at}, {told}");
                at += width;
            }
            for longest in [false, true] {
                let want = place(&grouped(json!({"kind": "end", "longest": longest})));
                let got = run(segments.prefix(text, longest, &mut Pace::new(pause))).unwrap();
                assert_eq!(got, want, "prefix {longest}, {told}");
                let want = place(&grouped(json!({"kind": "suffix", "longest": longest})));
                let got = run(segments.suffix(text, longest, &mut Pace::new(pause))).unwrap();
                assert_eq!(got, want, "suffix {longest}, {told}");
            }
            let marked = Replacement {
                runs: vec![(b"<&>".to_vec(), false)],
                amp: true,
            };
            for (all, anchor) in [
                (false, None),
                (true, None),
                (false, Some("#")),
                (false, Some("%")),
            ] {
                let spans = grouped(json!({"kind": "replace", "all": all, "anchor": anchor}));
                let mut want = Vec::new();
                let mut cursor = 0;
                for span in spans.as_array().unwrap() {
                    let (start, end) = (place(&span[0]).unwrap(), place(&span[1]).unwrap());
                    want.extend_from_slice(&value[cursor..start]);
                    want.extend([b"<", &value[start..end], b">"].concat());
                    cursor = end;
                }
                want.extend_from_slice(&value[cursor..]);
                let got = replace(&value, &p, &marked, all, anchor, false, utf8, None);
                assert_eq!(got, Some(want), "replace {all} {anchor:?}, {told}");
            }
        }
        assert!(matched > 40, "{matched}");
    }

    /// A long value lets the host run others while a pattern reads it, by
    /// the bytes of plain text and by the unit of anything else, and stops
    /// when it is told to.
    #[test]
    fn a_long_value_is_read_a_part_at_a_time() {
        let value = b"word ".repeat(400_000);
        for (live, utf8) in [("*zzz*", true), ("*[z]*", true), ("*[z]*", false)] {
            let p = pattern(live, "");
            for turn in 0..3 {
                let mut pauses = 0;
                let mut read = |refused: bool| {
                    let pause = &mut async || {
                        pauses += 1;
                        if refused { Err(Fault::Memory) } else { Ok(()) }
                    };
                    let none = &Replacement::default();
                    match turn {
                        0 => run(matches(&value, &p, false, utf8, pause)).map(|found| !found),
                        1 => run(super::strip(&value, &p, true, false, false, utf8, pause))
                            .map(|left| left == value),
                        _ => run(super::replace(
                            &value, &p, none, true, None, false, utf8, None, pause,
                        ))
                        .map(|left| left.is_some_and(|left| left == value)),
                    }
                };
                assert!(matches!(read(false), Ok(true)), "{live} {turn}");
                assert!(read(true).is_err(), "{live} {turn}");
                assert!(pauses > 3, "{live} {turn} paused {pauses} times");
            }
        }
    }
}
