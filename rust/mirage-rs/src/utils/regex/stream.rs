use serde::{Deserialize, Serialize};

use super::parse::{self, Dialect};
use super::posix::{self, Posix, Spans, Tally, Walk};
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
        #[serde(default)]
        word: bool,
    },
    /// grep's pattern list, matched against one line at a time.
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
    /// The leftmost-longest match at or after `at` and its groups.
    Search,
    /// Every match a global substitution replaces.
    All,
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
        regex: Box<Regex>,
        git: bool,
        word: bool,
        warnings: Vec<&'static str>,
        needles: Option<Vec<Vec<u8>>>,
    },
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
    walk: Walk,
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
            word,
        } => {
            let options = posix::Options {
                extended,
                dialect,
                ignore_case,
                utf8,
                multiline,
                word,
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
                word,
                line,
                terminator: b'\n',
                extents: true,
            };
            let dialect = if git { Dialect::Posix } else { Dialect::Grep };
            let compiled = Regex::compile_lines(&patterns, &options, dialect, Lookup::Containing)
                .map_err(|refused| StreamError::refusal(&refused.words(&origins), 1))?;
            Matcher::Lines {
                regex: Box::new(compiled.regex),
                git,
                word,
                warnings: compiled.warnings,
                needles: compiled.needles,
            }
        }
    };
    Ok(Box::new(RegexStream {
        matcher,
        subject: Vec::new(),
        operation: Operation::Search,
        at: 0,
        reply: Vec::new(),
        walk: Walk::default(),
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
            (Matcher::Posix { regex, .. }, Operation::All) => loop {
                match regex.next(hay, &mut self.walk, budget) {
                    Step::Done(Some(spans)) => put_spans(out, &spans),
                    Step::Done(None) => break,
                    Step::Paused => return Ok(Step::Paused),
                }
            },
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
            (Matcher::Lines { regex, .. }, Operation::Test) => {
                let to = hay.len() - 1;
                let hit = match regex.matches(hay, 0, to, budget) {
                    Step::Done(hit) => hit,
                    Step::Paused => return Ok(Step::Paused),
                };
                if regex.exceeded() {
                    return Err(StreamError::new(EXCEEDED));
                }
                out.push(u8::from(hit));
            }
            (
                Matcher::Lines {
                    regex, git, word, ..
                },
                Operation::Extents,
            ) => {
                let to = hay.len() - 1;
                while self.at <= to {
                    if *budget == 0 {
                        return Ok(Step::Paused);
                    }
                    let at = self.at;
                    let found = match regex.extent(hay, 0, self.at, to, budget) {
                        Step::Done(found) => found,
                        Step::Paused => return Ok(Step::Paused),
                    };
                    if regex.exceeded() {
                        return Err(StreamError::new(EXCEEDED));
                    }
                    let Some((start, end)) = found else {
                        break;
                    };
                    // Git selects a line on an empty match but stops printing
                    // fragments there. Under -w only nonempty matches count.
                    if end > start || (*git && !*word) {
                        put(out, Some(start));
                        put(out, Some(end));
                        if end == start {
                            break;
                        }
                        // Git checks -w against the remaining fragment. A
                        // nonword byte in the consumed prefix keeps ^ tied
                        // to the original line without copying the suffix.
                        if *git && *word {
                            hay[end - 1] = b' ';
                        }
                        self.at = end;
                    } else {
                        self.at = start + regex.unit_len(hay, start, to);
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
        self.walk = Walk::default();
        self.tally = Tally::default();
        self.subject.clear();
        if self.subject.capacity() > KEPT {
            self.subject.shrink_to(KEPT);
        }
        match &mut self.matcher {
            Matcher::Posix { regex, .. } => regex.release(),
            Matcher::Lines { regex, .. } => regex.forget(),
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
        let out = ask(stream.as_mut(), r#"{"op":"all"}"#, b"ab");
        assert_eq!(words(&out).len(), 12);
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
