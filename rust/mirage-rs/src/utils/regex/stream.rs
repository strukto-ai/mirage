use std::cmp::Reverse;

use serde::{Deserialize, Serialize};

use super::parse::{self, Dialect};
use super::posix::{self, Posix, Spans, Tally};
use super::{EXCEEDED, Lookup, Options as GrepOptions, Regex, STEPS, Step, Syntax};
use crate::{Stream, StreamError, constants::KEPT, parse_config};

/// An offset that stands for a group with no part in the match.
const UNSET: u32 = u32::MAX;

#[derive(Deserialize)]
#[serde(tag = "mode", rename_all = "lowercase", deny_unknown_fields)]
enum Config {
    /// One expression, matched against a whole subject with its groups.
    Posix {
        #[serde(deserialize_with = "crate::latin1")]
        pattern: Vec<u8>,
        #[serde(default)]
        extended: bool,
        dialect: Dialect,
        #[serde(default)]
        ignore_case: bool,
        #[serde(default)]
        utf8: bool,
        #[serde(default)]
        multiline: bool,
    },
    /// grep's pattern list, matched against one line at a time. Under `git`
    /// a -P list holds any number of patterns.
    Lines {
        #[serde(deserialize_with = "crate::latin1_list")]
        patterns: Vec<Vec<u8>>,
        syntax: Syntax,
        #[serde(default)]
        ignore_case: bool,
        #[serde(default)]
        utf8: bool,
        #[serde(default)]
        word: bool,
        #[serde(default)]
        line: bool,
        #[serde(default)]
        git: bool,
        /// As grep's own config has them.
        #[serde(default, deserialize_with = "crate::latin1_list")]
        origins: Vec<Vec<u8>>,
    },
}

#[derive(Deserialize, Clone, Copy)]
#[serde(rename_all = "lowercase")]
enum Operation {
    /// The leftmost-longest match at or after `at` and its groups; of a line,
    /// its first match alone.
    Search,
    /// Whether the line, or a POSIX expression's subject, matches.
    Test,
    /// Each match grep -o prints from the line.
    Extents,
    /// How many times git's pickaxe counts the pattern in the subject.
    Contains,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Request {
    op: Operation,
    #[serde(default)]
    at: usize,
}

#[derive(Serialize)]
struct Metadata<'a> {
    groups: usize,
    warnings: &'a [&'static str],
    needles: Option<Vec<String>>,
}

enum Matcher {
    Posix {
        regex: Box<Posix>,
        /// Texts one of which every match holds, when any are known.
        needles: Option<Vec<Vec<u8>>>,
    },
    Lines {
        lines: Lines,
        warnings: Vec<&'static str>,
        needles: Option<Vec<Vec<u8>>>,
    },
}

/// The patterns of one line search: a list as one matcher, but one each for
/// git's -P patterns and those of its -w.
struct Lines {
    parts: Vec<Part>,
    git: bool,
    /// git's -w, which grep's matcher has in it.
    word: bool,
    /// Where the part being asked is to look on from.
    from: usize,
}

/// One matcher of a line search.
struct Part {
    regex: Regex,
    /// git's -P pattern, until a search past a line's start compiles `inside`.
    source: Option<(Vec<u8>, GrepOptions)>,
    /// That pattern for what is left of a line.
    inside: Option<Regex>,
    /// What it answered last: its next match, None for no more. One yet to be
    /// asked has no answer.
    next: Option<Option<(usize, usize)>>,
}

/// The characters of git's words, which are ASCII's under any locale (2.56.1).
fn in_word(byte: u8) -> bool {
    byte == b'_' || byte.is_ascii_alphanumeric()
}

/// Whether git's -w takes a match in `hay[at..to]`, what is left of a line: it
/// is not empty, and no word character is beside it.
fn is_word(hay: &[u8], at: usize, to: usize, (start, end): (usize, usize)) -> bool {
    let free = |edge: bool, place: usize| edge || !in_word(hay[place]);
    start < end && free(start == at, start.wrapping_sub(1)) && free(end == to, end)
}

impl Part {
    fn new(regex: Regex, source: Option<(Vec<u8>, GrepOptions)>) -> Self {
        Self {
            regex,
            source,
            inside: None,
            next: None,
        }
    }

    /// The leftmost match in the line `hay[..to]` at or after `at`. Under `git`
    /// only what is left of the line there is searched, and `^` holds at the
    /// line's own start alone (2.50.1).
    fn found(
        &mut self,
        git: bool,
        hay: &mut [u8],
        at: usize,
        to: usize,
        budget: &mut u64,
    ) -> Step<Option<(usize, usize)>> {
        if at == 0 || !git {
            return self.regex.extent(hay, 0, at, to, budget);
        }
        if let Some((pattern, options)) = self.source.take() {
            let options = GrepOptions {
                inside: true,
                ..options
            };
            let rest = Regex::compile_lines(&[pattern], &options, Dialect::Posix, Lookup::None);
            self.inside = rest.ok().map(|compiled| compiled.regex);
        }
        if let Some(inside) = &mut self.inside {
            let found = inside.extent(&hay[at..], 0, 0, to - at, budget);
            return found.map(|found| found.map(|(start, end)| (at + start, at + end)));
        }
        // A basic or extended pattern sees of the byte before `at` only that it
        // is in no word and ends no line.
        let hidden = std::mem::replace(&mut hay[at - 1], 0);
        let found = self.regex.extent(hay, at - 1, at, to, budget);
        hay[at - 1] = hidden;
        found
    }

    fn exceeded(&mut self) -> bool {
        self.regex.exceeded() || self.inside.as_mut().is_some_and(Regex::exceeded)
    }

    /// Whether its answer can hang on the text before a match's end.
    fn looks_back(&self) -> bool {
        self.inside.as_ref().unwrap_or(&self.regex).looks_back()
    }

    fn forget(&mut self) {
        self.next = None;
        self.regex.forget();
        if let Some(inside) = &mut self.inside {
            inside.forget();
        }
    }
}

impl Lines {
    /// Whether any of them matches the line `hay[..to]`.
    fn matches(
        &mut self,
        hay: &mut [u8],
        to: usize,
        budget: &mut u64,
    ) -> Result<Step<bool>, StreamError> {
        if self.word {
            let found = self.extent(hay, 0, to, budget)?;
            return Ok(found.map(|found| found.is_some()));
        }
        for part in &mut self.parts {
            if part.next.is_some() {
                continue;
            }
            let hit = match part.regex.matches(hay, 0, to, budget) {
                Step::Done(hit) => hit,
                Step::Paused => return Ok(Step::Paused),
            };
            if part.exceeded() {
                return Err(StreamError::new(EXCEEDED));
            }
            if hit {
                return Ok(Step::Done(true));
            }
            part.next = Some(None);
        }
        Ok(Step::Done(false))
    }

    /// Their leftmost match in the line `hay[..to]` at or after `at`, the
    /// longest of those that start there. Each is asked only once the search
    /// is past its last answer. Under git's -w a pattern's own match that is
    /// no word leaves it to look on from the next place a word can start.
    fn extent(
        &mut self,
        hay: &mut [u8],
        at: usize,
        to: usize,
        budget: &mut u64,
    ) -> Result<Step<Option<(usize, usize)>>, StreamError> {
        for part in &mut self.parts {
            if part
                .next
                .is_some_and(|found| found.is_none_or(|(start, _)| start >= at))
            {
                continue;
            }
            let mut from = self.from.max(at);
            let answer = loop {
                while from > at && from < to && in_word(hay[from - 1]) {
                    if *budget == 0 {
                        self.from = from;
                        return Ok(Step::Paused);
                    }
                    *budget -= 1;
                    from += 1;
                }
                let found = match part.found(self.git, hay, from, to, budget) {
                    Step::Done(found) => found,
                    Step::Paused => {
                        self.from = from;
                        return Ok(Step::Paused);
                    }
                };
                if part.exceeded() {
                    return Err(StreamError::new(EXCEEDED));
                }
                let Some(found) = found else {
                    break None;
                };
                if !self.word || is_word(hay, at, to, found) {
                    break Some(found);
                }
                from = found.0 + 1;
                if from > to {
                    break None;
                }
            };
            self.from = 0;
            part.next = Some(answer);
        }
        let found = self.parts.iter().filter_map(|part| part.next.flatten());
        Ok(Step::Done(
            found.min_by_key(|&(start, end)| (start, Reverse(end))),
        ))
    }

    /// Under git the text before a match's end is gone: ask again each pattern
    /// whose answer could hang on it.
    fn cut(&mut self) {
        for part in &mut self.parts {
            if self.git && (self.word || part.looks_back()) {
                part.next = None;
            }
        }
    }

    fn unit_len(&self, hay: &[u8], pos: usize, to: usize) -> usize {
        self.parts
            .first()
            .map_or(1, |part| part.regex.unit_len(hay, pos, to))
    }

    fn forget(&mut self) {
        self.from = 0;
        self.parts.iter_mut().for_each(Part::forget);
    }
}

/// A compiled expression the host searches one subject after another:
/// `begin` names the search, `feed` the subject's bytes, and `finish`
/// writes the answer as little-endian u32 offsets, a start and an end per
/// group with `u32::MAX` for none (posix), a pair per match (extents), or
/// one byte (test). A -P line search that gives up at the match limit
/// refuses in GNU grep's words instead of answering. A search that takes
/// more than `STEPS` leaves the stream `busy`, and the `drain` that
/// finishes it writes the answer.
struct RegexStream {
    matcher: Matcher,
    subject: Vec<u8>,
    operation: Operation,
    at: usize,
    /// The answer so far, while `busy`.
    reply: Vec<u8>,
    tally: Tally,
    busy: bool,
}

pub(crate) fn open(config: &[u8]) -> Result<Box<dyn Stream>, StreamError> {
    let matcher = match parse_config::<Config>(config)? {
        Config::Posix {
            pattern,
            extended,
            dialect,
            ignore_case,
            utf8,
            multiline,
        } => {
            let options = posix::Options {
                extended,
                dialect,
                ignore_case,
                utf8,
                multiline,
            };
            let regex = Posix::compile(&pattern, &options).map_err(StreamError::new)?;
            let needles = parse::parse(&pattern, extended, utf8, dialect)
                .ok()
                .and_then(|parsed| posix::needles(&[&parsed.ast], ignore_case, utf8));
            Matcher::Posix {
                regex: Box::new(regex),
                needles,
            }
        }
        Config::Lines {
            patterns,
            syntax,
            ignore_case,
            utf8,
            word,
            line,
            git,
            origins,
        } => {
            let options = GrepOptions {
                syntax,
                ignore_case,
                utf8,
                word: word && !git,
                line,
                terminator: b'\n',
                extents: true,
                inside: false,
            };
            let dialect = if git { Dialect::Posix } else { Dialect::Grep };
            let each = git && (word || syntax == Syntax::Perl);
            let size = if each { 1 } else { patterns.len().max(1) };
            let mut parts = Vec::new();
            let mut warnings = Vec::new();
            let mut needles = Some(Vec::new());
            for list in patterns.chunks(size) {
                let compiled = Regex::compile_lines(list, &options, dialect, Lookup::Containing)
                    .map_err(|refused| StreamError::refusal(&refused.words(&origins), 1))?;
                let source = (git && syntax == Syntax::Perl).then(|| (list[0].clone(), options));
                parts.push(Part::new(compiled.regex, source));
                warnings.extend(compiled.warnings);
                needles = needles
                    .zip(compiled.needles)
                    .map(|(needles, more)| [needles, more].concat());
            }
            Matcher::Lines {
                lines: Lines {
                    parts,
                    git,
                    word: git && word,
                    from: 0,
                },
                warnings,
                needles,
            }
        }
    };
    Ok(Box::new(RegexStream {
        matcher,
        subject: Vec::new(),
        operation: Operation::Search,
        at: 0,
        reply: Vec::new(),
        tally: Tally::default(),
        busy: false,
    }))
}

fn texts(needles: &Option<Vec<Vec<u8>>>) -> Option<Vec<String>> {
    needles.as_ref().map(|needles| {
        needles
            .iter()
            .map(|needle| String::from_utf8_lossy(needle).into_owned())
            .collect()
    })
}

fn put(out: &mut Vec<u8>, value: Option<usize>) {
    let value = value.map_or(UNSET, |v| u32::try_from(v).unwrap_or(UNSET - 1));
    out.extend_from_slice(&value.to_le_bytes());
}

fn put_spans(out: &mut Vec<u8>, spans: &Spans) {
    for span in spans {
        put(out, span.map(|(start, _)| start));
        put(out, span.map(|(_, end)| end));
    }
}

impl RegexStream {
    /// Go on with the answer `begin` asked for, `budget` steps at most;
    /// `Step::Paused` leaves the rest to the next `drain`. A line search's
    /// subject ends in the terminator `finish` added.
    fn answer(&mut self, budget: &mut u64) -> Result<Step<()>, StreamError> {
        let hay = self.subject.as_mut_slice();
        let out = &mut self.reply;
        match (&mut self.matcher, self.operation) {
            (Matcher::Posix { regex, .. }, Operation::Search) => {
                if self.at <= hay.len() {
                    match regex.search(hay, self.at, budget) {
                        Step::Done(Some(spans)) => put_spans(out, &spans),
                        Step::Done(None) => {}
                        Step::Paused => return Ok(Step::Paused),
                    }
                }
            }
            (Matcher::Posix { regex, .. }, Operation::Contains) => {
                match regex.contains(hay, &mut self.tally, budget) {
                    Step::Done(count) => put(out, Some(count)),
                    Step::Paused => return Ok(Step::Paused),
                }
            }
            (Matcher::Posix { regex, .. }, Operation::Test) => match regex.test(hay, budget) {
                Step::Done(hit) => put(out, Some(usize::from(hit))),
                Step::Paused => return Ok(Step::Paused),
            },
            (Matcher::Lines { lines, .. }, Operation::Test) => {
                let to = hay.len() - 1;
                match lines.matches(hay, to, budget)? {
                    Step::Done(hit) => out.push(u8::from(hit)),
                    Step::Paused => return Ok(Step::Paused),
                }
            }
            (Matcher::Lines { lines, .. }, Operation::Search) => {
                let to = hay.len() - 1;
                match lines.extent(hay, 0, to, budget)? {
                    Step::Done(found) => put_spans(out, &found.map(Some).into_iter().collect()),
                    Step::Paused => return Ok(Step::Paused),
                }
            }
            (Matcher::Lines { lines, .. }, Operation::Extents) => {
                let to = hay.len() - 1;
                while self.at <= to {
                    if *budget == 0 {
                        return Ok(Step::Paused);
                    }
                    let at = self.at;
                    let found = match lines.extent(hay, at, to, budget)? {
                        Step::Done(found) => found,
                        Step::Paused => return Ok(Step::Paused),
                    };
                    let Some((start, end)) = found else {
                        break;
                    };
                    // Git selects a line on an empty match but stops printing
                    // fragments there.
                    if end > start || lines.git {
                        put(out, Some(start));
                        put(out, Some(end));
                        if end == start {
                            break;
                        }
                        lines.cut();
                        self.at = end;
                    } else {
                        self.at = start + lines.unit_len(hay, start, to);
                    }
                    *budget = budget.saturating_sub((self.at - at) as u64);
                }
            }
            _ => return Err(StreamError::new("regex operation does not fit its mode")),
        }
        Ok(Step::Done(()))
    }

    /// The answer is out or abandoned. A cached pattern keeps its stream:
    /// the subject and the buffers a long one grew go back rather than
    /// stay with it.
    fn settle(&mut self) {
        self.busy = false;
        self.reply.clear();
        if self.reply.capacity() > KEPT {
            self.reply.shrink_to(KEPT);
        }
        self.tally = Tally::default();
        self.subject.clear();
        if self.subject.capacity() > KEPT {
            self.subject.shrink_to(KEPT);
        }
        match &mut self.matcher {
            Matcher::Posix { regex, .. } => regex.release(),
            Matcher::Lines { lines, .. } => lines.forget(),
        }
    }
}

impl Stream for RegexStream {
    fn feed(&mut self, input: &[u8], _: &mut Vec<u8>) -> Result<(), StreamError> {
        self.subject.extend_from_slice(input);
        Ok(())
    }

    fn finish(&mut self, out: &mut Vec<u8>) -> Result<(), StreamError> {
        if let Matcher::Lines { .. } = self.matcher {
            self.subject.push(b'\n');
        }
        self.busy = true;
        self.drain(out)
    }

    fn busy(&self) -> bool {
        self.busy
    }

    fn drain(&mut self, out: &mut Vec<u8>) -> Result<(), StreamError> {
        if !self.busy {
            return Ok(());
        }
        let mut budget = STEPS;
        let answered = match self.answer(&mut budget) {
            Ok(Step::Paused) => return Ok(()),
            Ok(Step::Done(())) => Ok(()),
            Err(err) => Err(err),
        };
        // What a refused search found before it stays with the refusal.
        out.append(&mut self.reply);
        self.settle();
        answered
    }

    fn begin(&mut self, config: &[u8]) -> Result<(), StreamError> {
        let request: Request = parse_config(config)?;
        self.settle();
        self.operation = request.op;
        self.at = request.at;
        Ok(())
    }

    fn metadata(&self, out: &mut Vec<u8>) {
        let metadata = match &self.matcher {
            Matcher::Posix { regex, needles } => Metadata {
                groups: regex.groups(),
                warnings: &[],
                needles: texts(needles),
            },
            Matcher::Lines {
                warnings, needles, ..
            } => Metadata {
                groups: 0,
                warnings,
                needles: texts(needles),
            },
        };
        if let Ok(json) = serde_json::to_vec(&metadata) {
            out.extend_from_slice(&json);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn words(out: &[u8]) -> Vec<u32> {
        out.chunks(4)
            .map(|word| u32::from_le_bytes(word.try_into().unwrap()))
            .collect()
    }

    fn ask(stream: &mut dyn Stream, request: &str, subject: &[u8]) -> Vec<u8> {
        stream.begin(request.as_bytes()).unwrap();
        let mut out = Vec::new();
        stream.feed(subject, &mut out).unwrap();
        stream.finish(&mut out).unwrap();
        while stream.busy() {
            stream.drain(&mut out).unwrap();
        }
        out
    }

    #[test]
    fn git_extents_share_the_line_and_stop_at_an_empty_winner() {
        let mut stream =
            open(br#"{"mode":"lines","git":true,"syntax":"extended","patterns":["^ab","baba"]}"#)
                .unwrap();
        let request = r#"{"op":"extents"}"#;
        assert_eq!(
            words(&ask(stream.as_mut(), request, b"abababa")),
            [0, 2, 3, 7]
        );
        let mut empty =
            open(br#"{"mode":"lines","git":true,"syntax":"extended","patterns":["^","b+"]}"#)
                .unwrap();
        assert_eq!(words(&ask(empty.as_mut(), request, b"abb")), [0, 0]);
        let mut word = open(
            br#"{"mode":"lines","git":true,"word":true,"syntax":"extended","patterns":["^","b+"]}"#,
        )
        .unwrap();
        assert_eq!(words(&ask(word.as_mut(), request, b"!bb")), [1, 3]);
        let mut edges = open(
            br#"{"mode":"lines","git":true,"word":true,"syntax":"extended","patterns":["x","@","^!"]}"#,
        )
        .unwrap();
        assert_eq!(words(&ask(edges.as_mut(), request, b"x@")), [0, 1, 1, 2]);
        assert_eq!(words(&ask(edges.as_mut(), request, b"x!")), [0, 1]);
        assert!(ask(edges.as_mut(), request, b"y@").is_empty());
    }

    #[test]
    fn git_perl_patterns_share_one_search_of_the_line() {
        let extents = |patterns: &str, line: &[u8]| {
            let config =
                format!(r#"{{"mode":"lines","git":true,"syntax":"perl","patterns":{patterns}}}"#);
            let mut stream = open(config.as_bytes()).unwrap();
            let hit = ask(stream.as_mut(), r#"{"op":"test"}"#, line) == [1];
            let spans = words(&ask(stream.as_mut(), r#"{"op":"extents"}"#, line));
            assert_eq!(hit, !spans.is_empty(), "{patterns}");
            spans
        };
        assert_eq!(extents(r#"["ab","bc|c"]"#, b"abc"), [0, 2, 2, 3]);
        assert_eq!(extents(r#"["abc",".."]"#, b"abcdef"), [0, 3, 3, 5]);
        assert_eq!(extents(r#"["a","ab"]"#, b"ababa"), [0, 2, 2, 4, 4, 5]);
        assert_eq!(extents(r#"["^","b+"]"#, b"abb"), [0, 0]);
        assert!(extents(r#"["b+","c"]"#, b"ad").is_empty());
        assert_eq!(extents(r#"["x","(b)\\1"]"#, b"xbbx"), [0, 1, 1, 3, 3, 4]);
        assert!(extents("[]", b"a").is_empty());
    }

    #[test]
    fn git_searches_what_is_left_of_a_line_afresh() {
        let request = r#"{"op":"extents"}"#;
        for (syntax, patterns, line, want) in [
            ("perl", r#"["\\b\\w"]"#, "foo", vec![0, 1, 1, 2, 2, 3]),
            ("perl", r#"["foo","\\bbar"]"#, "foobar", vec![0, 3, 3, 6]),
            ("perl", r#"["foo","(?<!o)bar"]"#, "foobar", vec![0, 3, 3, 6]),
            ("perl", r#"["foo","(?<=fo.)bar"]"#, "foobar", vec![0, 3]),
            ("perl", r#"["foo","^bar"]"#, "foobar", vec![0, 3]),
            ("extended", r#"["foo|\\bbar"]"#, "foobar", vec![0, 3, 3, 6]),
        ] {
            let config = |git: bool| {
                format!(
                    r#"{{"mode":"lines","git":{git},"syntax":"{syntax}","patterns":{patterns}}}"#
                )
            };
            let mut stream = open(config(true).as_bytes()).unwrap();
            let found = words(&ask(stream.as_mut(), request, line.as_bytes()));
            assert_eq!(found, want, "{patterns}");
        }
        let mut grep = open(br#"{"mode":"lines","syntax":"perl","patterns":["\\b\\w"]}"#).unwrap();
        assert_eq!(words(&ask(grep.as_mut(), request, b"foo")), [0, 1]);
    }

    // Each answer is git 2.50.1's.
    #[test]
    fn what_is_left_of_a_line_starts_where_the_last_match_ended() {
        let extents = |patterns: &[&str], line: &str| {
            let config = serde_json::json!({
                "mode": "lines", "git": true, "syntax": "perl", "utf8": true, "patterns": patterns,
            });
            let mut stream = open(config.to_string().as_bytes()).unwrap();
            let found = ask(stream.as_mut(), r#"{"op":"extents"}"#, line.as_bytes());
            words(&found).len() / 2
        };
        for (behind, found) in [
            (r"(?<=\x00)b", 1),
            (r"(?<!\x00)b", 2),
            (r"(?<=.)b", 1),
            (r"(?<=\W)b", 1),
            (r"(?<!.)b", 2),
            (r"\Ab", 2),
            (r"\Gb", 2),
            (r"^b", 1),
            (r"(?m)^b", 1),
            (r"(?<=^)b", 1),
            (r"(?<!^)b", 2),
            (r"\bb", 2),
        ] {
            assert_eq!(extents(&["a", behind], "ab"), found, "{behind}");
        }
        for (pattern, found) in [
            (r"\Aa", 3),
            (r"^a", 1),
            (r"(?<!a)a", 3),
            (r"(?!\A)a", 1),
            (r"(?<!\A)a", 1),
            (r"(?:^|(?<=x))a|\Aa", 3),
        ] {
            assert_eq!(extents(&[pattern], "aaa"), found, "{pattern}");
        }
    }

    #[test]
    fn a_line_s_first_match_is_found_without_the_rest() {
        let mut stream = open(
            br#"{"mode":"lines","git":true,"syntax":"perl","patterns":["x|ok|(a+)+\\1$","b"]}"#,
        )
        .unwrap();
        let line = [b"ok ".as_slice(), &[b'a'; 40], b"b"].concat();
        let first = ask(stream.as_mut(), r#"{"op":"search"}"#, &line);
        assert_eq!(words(&first), [0, 2]);
        assert_eq!(ask(stream.as_mut(), r#"{"op":"test"}"#, &line), [1]);
        stream.begin(br#"{"op":"extents"}"#).unwrap();
        let mut out = Vec::new();
        stream.feed(&line, &mut out).unwrap();
        let err = stream.finish(&mut out).err().unwrap();
        assert_eq!(err.message, EXCEEDED);
        assert!(ask(stream.as_mut(), r#"{"op":"search"}"#, b"none").is_empty());
    }

    #[test]
    fn a_long_word_is_passed_over_in_steps() {
        let mut stream = open(
            br#"{"mode":"lines","git":true,"word":true,"syntax":"extended","patterns":["a"]}"#,
        )
        .unwrap();
        let line = [vec![b'a'; 3 * STEPS as usize], b" a".to_vec()].concat();
        stream.begin(br#"{"op":"extents"}"#).unwrap();
        let mut out = Vec::new();
        stream.feed(&line, &mut out).unwrap();
        stream.finish(&mut out).unwrap();
        let mut drains = 0;
        while stream.busy() {
            stream.drain(&mut out).unwrap();
            drains += 1;
        }
        assert!(drains >= 3, "{drains}");
        let end = line.len() as u32;
        assert_eq!(words(&out), [end - 1, end]);
    }

    #[test]
    fn git_takes_a_patterns_own_match_as_a_word_or_looks_further_on() {
        for (syntax, patterns, line, want) in [
            // Never a shorter match of the same start, as grep's -w tries.
            ("extended", r#"[" +"]"#, "a-  b", vec![]),
            ("extended", r#"["ab|abc"]"#, "abc-ab", vec![0, 3, 4, 6]),
            ("perl", r#"["(?<!a)(?:abc)+?"]"#, "abcabc", vec![]),
            ("perl", r#"["(?:ab){2}-?"]"#, "abab-ab", vec![]),
            // Only ASCII is in a word.
            ("extended", r#"["a"]"#, "éaé", vec![2, 3]),
            ("extended", r#"["\u00c3\u00a9"]"#, "aéé", vec![3, 5]),
            ("perl", r#"["-\\b"]"#, "-é", vec![0, 1]),
            // Each pattern looks on by itself, from the next word's start.
            ("extended", r#"["a-","b"]"#, "a-b", vec![2, 3]),
            (
                "perl",
                r#"["[^a].{2}\\K[^a]{2}"]"#,
                "babbab-acb--b",
                vec![11, 13],
            ),
            ("extended", r#"["a*"]"#, "b", vec![]),
        ] {
            let config = format!(
                r#"{{"mode":"lines","git":true,"word":true,"utf8":true,"syntax":"{syntax}","patterns":{patterns}}}"#
            );
            let mut stream = open(config.as_bytes()).unwrap();
            let request = r#"{"op":"extents"}"#;
            let found = words(&ask(stream.as_mut(), request, line.as_bytes()));
            assert_eq!(found, want, "{patterns} in {line}");
            let hit = ask(stream.as_mut(), r#"{"op":"test"}"#, line.as_bytes());
            assert_eq!(hit, [u8::from(!want.is_empty())], "{patterns} in {line}");
        }
    }

    #[test]
    fn a_long_line_with_no_word_in_it_yields_between_tries() {
        let mut stream = open(
            br#"{"mode":"lines","git":true,"word":true,"syntax":"extended","patterns":["a-"]}"#,
        )
        .unwrap();
        let mut line = b"a-b ".repeat(STEPS as usize);
        line.extend_from_slice(b"a-");
        let mut out = Vec::new();
        stream.begin(br#"{"op":"extents"}"#).unwrap();
        stream.feed(&line, &mut out).unwrap();
        stream.finish(&mut out).unwrap();
        assert!(stream.busy());
        while stream.busy() {
            stream.drain(&mut out).unwrap();
        }
        let end = line.len() as u32;
        assert_eq!(words(&out), [end - 2, end]);
    }

    #[test]
    fn git_perl_patterns_that_overlap_read_a_long_line_once() {
        let mut stream =
            open(br#"{"mode":"lines","git":true,"syntax":"perl","patterns":["ab","bc|c","zz"]}"#)
                .unwrap();
        let count = 200_000;
        let spans = words(&ask(
            stream.as_mut(),
            r#"{"op":"extents"}"#,
            &b"abc".repeat(count),
        ));
        assert_eq!(spans.len(), 4 * count);
        assert_eq!(spans[spans.len() - 4..], {
            let end = 3 * count as u32;
            [end - 3, end - 1, end - 1, end]
        });
    }

    #[test]
    fn a_long_search_stays_busy_until_drained() {
        let mut stream =
            open(br#"{"mode":"posix","pattern":"\\(a\\|aa\\)*\\1c","dialect":"sed"}"#).unwrap();
        let subject = [&[b'a'; 28][..], b"b"].concat();
        let mut out = Vec::new();
        stream.begin(br#"{"op":"search"}"#).unwrap();
        stream.feed(&subject, &mut out).unwrap();
        stream.finish(&mut out).unwrap();
        assert!(stream.busy());
        // A new request drops the one left paused.
        assert_eq!(
            words(&ask(stream.as_mut(), r#"{"op":"test"}"#, b"aac")),
            [1]
        );
        stream.begin(br#"{"op":"test"}"#).unwrap();
        stream.feed(&subject, &mut out).unwrap();
        stream.finish(&mut out).unwrap();
        let mut drains = 0;
        while stream.busy() {
            stream.drain(&mut out).unwrap();
            drains += 1;
        }
        assert!(drains > 0);
        assert_eq!(words(&out), [0]);
    }

    #[test]
    fn posix_search_reports_each_group() {
        let mut stream =
            open(br#"{"mode":"posix","pattern":"\\(a\\)\\|\\(b\\)","dialect":"sed"}"#).unwrap();
        let mut meta = Vec::new();
        stream.metadata(&mut meta);
        assert!(String::from_utf8(meta).unwrap().contains(r#""groups":2"#));
        let out = ask(stream.as_mut(), r#"{"op":"search"}"#, b"xb");
        assert_eq!(words(&out), [1, 2, UNSET, UNSET, 1, 2]);
        let out = ask(stream.as_mut(), r#"{"op":"search","at":2}"#, b"xb");
        assert!(out.is_empty());
        assert_eq!(words(&ask(stream.as_mut(), r#"{"op":"test"}"#, b"xb")), [1]);
        assert_eq!(words(&ask(stream.as_mut(), r#"{"op":"test"}"#, b"xy")), [0]);
    }

    #[test]
    fn a_refused_pattern_carries_regerrors_wording() {
        let err = open(br#"{"mode":"posix","pattern":"a**","dialect":"sed"}"#)
            .err()
            .unwrap();
        assert_eq!(err.message, parse::INVALID_PRECEDING);
        assert!(open(br#"{"mode":"posix","pattern":"a**","dialect":"posix"}"#).is_ok());
    }

    #[test]
    fn a_posix_expression_names_the_texts_every_match_holds() {
        let needles = |config: &[u8]| {
            let stream = open(config).unwrap();
            let mut meta = Vec::new();
            stream.metadata(&mut meta);
            String::from_utf8(meta).unwrap()
        };
        assert!(
            needles(br#"{"mode":"posix","pattern":"FETCH_HEAD","dialect":"posix"}"#)
                .contains(r#""needles":["FETCH_HEAD"]"#)
        );
        assert!(
            needles(
                br#"{"mode":"posix","pattern":"foo.*bar|baz1","extended":true,"dialect":"posix"}"#
            )
            .contains(r#""needles":["foo","baz1"]"#)
        );
        assert!(
            needles(br#"{"mode":"posix","pattern":"Fetch","dialect":"posix","ignore_case":true}"#)
                .contains(r#""needles":["fetch"]"#)
        );
        assert!(
            needles(br#"{"mode":"posix","pattern":"a*","dialect":"posix"}"#)
                .contains(r#""needles":null"#)
        );
    }

    #[test]
    fn long_lines_without_a_literal_resume_inside_the_search() {
        let mut stream =
            open(br#"{"mode":"lines","patterns":["^[ab]+","[ab]+c$"],"syntax":"extended"}"#)
                .unwrap();
        let mut line = vec![b'a'; 3 * STEPS as usize];
        line.push(b'c');
        let mut out = Vec::new();
        stream.begin(br#"{"op":"extents"}"#).unwrap();
        stream.feed(&line, &mut out).unwrap();
        stream.finish(&mut out).unwrap();
        assert!(stream.busy());
        while stream.busy() {
            stream.drain(&mut out).unwrap();
        }
        assert_eq!(words(&out), [0, line.len() as u32]);
        let miss = vec![b'x'; 2 * STEPS as usize];
        assert_eq!(ask(stream.as_mut(), r#"{"op":"test"}"#, &miss), [0]);
    }

    #[test]
    fn counted_classes_reject_incomplete_and_overlapping_candidates() {
        let mut stream =
            open(br#"{"mode":"lines","patterns":["[ab]{2}aba[cd]{2}"],"syntax":"extended"}"#)
                .unwrap();
        let mut line = vec![b'x'; STEPS as usize - 3];
        line.extend_from_slice(b"abababacc");
        let start = STEPS as u32 - 1;
        assert_eq!(
            words(&ask(stream.as_mut(), r#"{"op":"extents"}"#, &line)),
            [start, start + 7]
        );
        assert!(ask(stream.as_mut(), r#"{"op":"extents"}"#, b"abaxxababa").is_empty());
    }

    #[test]
    fn repeated_line_extents_resume_and_can_be_abandoned() {
        let mut stream = open(
            br#"{"mode":"lines","patterns":[".{900}needle.{1600}"],"syntax":"extended","utf8":true}"#,
        ).unwrap();
        let block = format!("{}needle{}", "λ".repeat(900), "a".repeat(1600));
        let subject = block.repeat(24);
        let mut out = Vec::new();
        stream.begin(br#"{"op":"extents"}"#).unwrap();
        stream.feed(subject.as_bytes(), &mut out).unwrap();
        stream.finish(&mut out).unwrap();
        assert!(stream.busy());
        assert!(out.is_empty());
        assert!(ask(stream.as_mut(), r#"{"op":"extents"}"#, b"needle").is_empty());
        let spans = words(&ask(
            stream.as_mut(),
            r#"{"op":"extents"}"#,
            subject.as_bytes(),
        ));
        let width = block.len() as u32;
        assert_eq!(
            spans,
            (0..24)
                .flat_map(|i| [i * width, (i + 1) * width])
                .collect::<Vec<_>>()
        );
    }

    #[test]
    fn lines_select_and_extend_like_grep() {
        let mut stream =
            open(br#"{"mode":"lines","patterns":["ab|abcd","x"],"syntax":"extended","word":true}"#)
                .unwrap();
        assert_eq!(ask(stream.as_mut(), r#"{"op":"test"}"#, b"abcd y"), [1]);
        assert_eq!(ask(stream.as_mut(), r#"{"op":"test"}"#, b"abcde"), [0]);
        let out = ask(stream.as_mut(), r#"{"op":"extents"}"#, b"abcd x");
        assert_eq!(words(&out), [0, 4, 5, 6]);
        let mut meta = Vec::new();
        stream.metadata(&mut meta);
        assert!(
            String::from_utf8(meta)
                .unwrap()
                .contains(r#""needles":["ab","abcd","x"]"#)
        );
    }

    #[test]
    fn perl_lines_select_and_find_needles_past_their_assertions() {
        let mut stream = open(
            br#"{"mode":"lines","patterns":["(?<=id=)value\\d+|key=\\Kvalue"],"syntax":"perl"}"#,
        )
        .unwrap();
        assert_eq!(ask(stream.as_mut(), r#"{"op":"test"}"#, b"id=value1"), [1]);
        assert_eq!(ask(stream.as_mut(), r#"{"op":"test"}"#, b"value1"), [0]);
        let out = ask(stream.as_mut(), r#"{"op":"extents"}"#, b"key=value");
        assert_eq!(words(&out), [4, 9]);
        let mut meta = Vec::new();
        stream.metadata(&mut meta);
        assert!(
            String::from_utf8(meta)
                .unwrap()
                .contains(r#""needles":["value","key=value"]"#)
        );
    }

    #[test]
    fn perl_lines_refuse_past_the_match_limit() {
        let mut stream =
            open(br#"{"mode":"lines","patterns":["^(a|a)+\\1c|^ok"],"syntax":"perl"}"#).unwrap();
        let mut runaway = vec![b'a'; 40];
        runaway.extend_from_slice(b"xc");
        for op in [r#"{"op":"test"}"#, r#"{"op":"extents"}"#] {
            stream.begin(op.as_bytes()).unwrap();
            let mut out = Vec::new();
            stream.feed(&runaway, &mut out).unwrap();
            let err = stream.finish(&mut out).err().unwrap();
            assert_eq!(err.message, EXCEEDED);
        }
        assert_eq!(ask(stream.as_mut(), r#"{"op":"test"}"#, b"ok"), [1]);
        assert_eq!(
            words(&ask(stream.as_mut(), r#"{"op":"extents"}"#, b"ok")),
            [0, 2]
        );
    }
}
