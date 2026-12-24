use regex_syntax::hir::{Class, Hir, HirKind};

use super::branches::Few;
use super::hir::parts;

/// The low bits of a byte that are looked at, which the two cases of a
/// letter share.
const BITS: usize = 5;

/// The alternatives past which four bytes of each are looked at, not three.
const SHORT: usize = 1 << 10;

/// The first bytes a match of one of many alternatives can have: a bit for
/// each run of them. Looking for all the alternatives at once takes about a
/// nanosecond a byte, however many there are, and finds a few places more
/// than a match begins at.
pub(super) struct Beginnings {
    bits: Vec<u64>,
    /// The bytes of a run.
    bytes: usize,
}

/// A beginning read so far: its run, and how many bytes that has.
type Read = (usize, usize);

/// Let each of `read` go on with `with`, up to `bytes` in all.
fn go_on(read: &[Read], with: &[u8], bytes: usize) -> Vec<Read> {
    let on = |&(run, len): &Read| {
        let more = with.iter().take(bytes - len);
        more.fold((run, len), |(run, len), &byte| {
            (follow(run, byte, bytes), len + 1)
        })
    };
    read.iter().map(on).collect()
}

/// A run of `bytes` with one more at its end.
#[inline(always)]
fn follow(run: usize, byte: u8, bytes: usize) -> usize {
    let kept = (run << BITS) & ((1 << (bytes * BITS)) - 1);
    kept | (usize::from(byte) & ((1 << BITS) - 1))
}

/// Every way a match of `hir` can begin; None where a few bytes do not tell.
fn read(hir: &Hir, bytes: usize) -> Option<Vec<Read>> {
    let mut sequence = Vec::new();
    parts(hir, &mut sequence);
    let mut read = vec![(0, 0)];
    for part in sequence {
        if read.iter().all(|&(_, len)| len == bytes) {
            break;
        }
        match part.kind() {
            HirKind::Empty | HirKind::Look(_) => {}
            HirKind::Literal(literal) => read = go_on(&read, &literal.0, bytes),
            HirKind::Class(class) => {
                let Some(few) = Few::of(class) else { break };
                let ways = few.units().iter().flat_map(|&unit| match class {
                    Class::Unicode(_) => {
                        let unit = char::from_u32(unit).unwrap_or_default();
                        go_on(&read, unit.encode_utf8(&mut [0; 4]).as_bytes(), bytes)
                    }
                    Class::Bytes(_) => go_on(&read, &[unit as u8], bytes),
                });
                read = ways.collect();
                read.sort_unstable();
                read.dedup();
            }
            _ => break,
        }
    }
    read.iter().all(|&(_, len)| len > 0).then_some(read)
}

impl Beginnings {
    /// None for what is no alternation, and where an alternative does not
    /// begin with a unit of its own.
    pub(super) fn of(hir: &Hir) -> Option<Beginnings> {
        let HirKind::Alternation(alternatives) = hir.kind() else {
            return None;
        };
        let bytes = 3 + usize::from(alternatives.len() > SHORT);
        let mut bits = vec![0; (1 << (bytes * BITS)) / 64];
        for alternative in alternatives {
            for (run, len) in read(alternative, bytes)? {
                // Whatever the bytes past a short one are.
                let free = (bytes - len) * BITS;
                let first = run << free;
                if free < 6 {
                    bits[first / 64] |= ((1u64 << (1 << free)) - 1) << (first % 64);
                } else {
                    bits[first / 64..(first + (1 << free)) / 64].fill(u64::MAX);
                }
            }
        }
        Some(Beginnings { bits, bytes })
    }

    /// The first place in `from..edge` where a match in `hay[..to]` could
    /// begin.
    pub(super) fn find(&self, hay: &[u8], from: usize, edge: usize, to: usize) -> Option<usize> {
        let rest = self.bytes - 1;
        let ahead = |at: usize| if at < to { hay[at] } else { 0 };
        let mut run = (from..from + rest).fold(0, |run, at| follow(run, ahead(at), self.bytes));
        let mut begins = |byte| {
            run = follow(run, byte, self.bytes);
            (self.bits[run / 64] >> (run % 64)) & 1 != 0
        };
        let whole = edge.min(to.saturating_sub(rest)).max(from);
        let last = &hay[(from + rest).min(to)..(whole + rest).min(to)];
        if let Some(at) = last.iter().position(|&byte| begins(byte)) {
            return Some(from + at);
        }
        (whole..edge).find(|_| begins(0))
    }
}

#[cfg(test)]
mod tests {
    use regex_automata::util::syntax;
    use regex_automata::{Anchored, Input, meta};

    use super::*;
    use crate::utils::dice::Dice;

    fn parse(pattern: &str) -> Hir {
        let mut parser = regex_syntax::ParserBuilder::new().utf8(false).build();
        parser.parse(pattern).unwrap()
    }

    #[test]
    fn no_place_a_match_begins_at_is_passed_over() {
        let mut dice = Dice(20);
        let (mut asked, mut passed) = (0, 0);
        // Enough of what no text here holds for four bytes to be looked at.
        let others: Vec<String> = (0..SHORT).map(|n| format!("zz{n}")).collect();
        for round in 0..300 {
            let word = |dice: &mut Dice| {
                let edge = dice.pick(&["", "", "", "^", r"\b"]);
                let units = &["a", "b", "k", "é", "s", "aa", "[ab]", "🍐"];
                let word: String = (0..1 + dice.roll(6)).map(|_| dice.pick(units)).collect();
                format!("{edge}{word}{}", dice.pick(&["", "", ".*", "$"]))
            };
            let words: Vec<String> = (0..2 + dice.roll(6)).map(|_| word(&mut dice)).collect();
            let case = dice.pick(&["", "?i:"]);
            let pattern = format!("({case}{})", words.join("|"));
            let long = format!("({case}{}|{})", words.join("|"), others.join("|"));
            let hir = parse(if round % 2 == 0 { &pattern } else { &long });
            // What all of a few words begin with is no part of their choice.
            let Some(beginnings) = Beginnings::of(&hir) else {
                assert!(!matches!(hir.kind(), HirKind::Alternation(_)), "{pattern}");
                continue;
            };
            assert_eq!(beginnings.bytes, 3 + round % 2);
            let regular = meta::Regex::builder()
                .syntax(syntax::Config::new().utf8(false))
                .build(&pattern)
                .unwrap();
            let units: &[&[u8]] = &[
                b"a",
                b"b",
                b"K",
                "\u{212A}".as_bytes(),
                "é".as_bytes(),
                "ſ".as_bytes(),
                "🍐".as_bytes(),
                b" ",
                b"\xff",
            ];
            let hay = dice.text(units, 30);
            let begins = |at: usize| {
                let input = Input::new(&hay).range(at..).anchored(Anchored::Yes);
                regular.is_match(input)
            };
            let from = dice.roll(hay.len() + 1);
            let mut at = from;
            for place in from..hay.len() {
                let found = beginnings.find(&hay, at, hay.len(), hay.len());
                let told = format!("{pattern} over {} at {place}", hay.escape_ascii());
                assert!(found.is_none_or(|found| found >= at), "{told}");
                assert_eq!(beginnings.find(&hay, place, place, hay.len()), None);
                if begins(place) {
                    assert!(found.is_some_and(|found| found <= place), "{told}");
                    let here = beginnings.find(&hay, place, place + 1, hay.len());
                    assert_eq!(here, Some(place), "{told}");
                }
                if found == Some(place) {
                    asked += 1;
                    at = place + 1;
                } else {
                    passed += 1;
                }
            }
        }
        assert!(passed > asked, "{asked} places asked for, {passed} passed");
    }

    #[test]
    fn one_alternative_that_begins_with_anything_leaves_nothing_to_look_for() {
        for pattern in ["ab|[a-z]b", "ab|.*b", "ab|b*", "(ab|cd)b|a", "ab"] {
            assert!(Beginnings::of(&parse(pattern)).is_none(), "{pattern}");
        }
        let short = Beginnings::of(&parse("a|bcdef")).unwrap();
        let find = |hay: &[u8]| short.find(hay, 0, hay.len(), hay.len());
        assert_eq!(find(b"xxa"), Some(2));
        assert_eq!(find(b"xxbcxxx"), None);
        assert_eq!(find(b"xxbcdxx"), Some(2));
        assert_eq!(find(b"xxbc"), None);
    }
}
