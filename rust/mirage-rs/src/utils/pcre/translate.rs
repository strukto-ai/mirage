//! A PCRE2 pattern re-emitted for fancy-regex: one scan that refuses what
//! PCRE2 refuses, in its words and at its offsets, and emits what it
//! accepts without leaning on any shorthand whose meaning differs. `\d \w
//! \s \h \v` and the POSIX classes are explicit sets (ASCII for grep, which
//! runs PCRE2 without UCP; Unicode for rg, which sets it), and case folding
//! is applied to each literal and class, by Unicode over UTF-8 and by ASCII
//! over bytes.
// Compile error texts from PCRE2 10.43 and 10.46 (BSD-3-Clause WITH
// PCRE2-exception; see licenses/third_party/pcre2.txt).

use std::cell::RefCell;
use std::collections::BTreeSet;
use std::iter::once;

use regex_syntax::hir::{Class, Hir, HirKind, Look, Repetition};

use super::charset::{
    self, ASCII_DIGIT, ASCII_SPACE, ASCII_WORD, CharSet, NEWLINE_SEQUENCE, PCRE_HSPACE,
    PCRE_VSPACE, Property,
};

const MISSING_PAREN: &str = "missing closing parenthesis";
const UNMATCHED_PAREN: &str = "unmatched closing parenthesis";
const MISSING_BRACKET: &str = "missing terminating ] for character class";
const TRAILING_BACKSLASH: &str = "\\ at end of pattern";
const TRAILING_C: &str = "\\c at end of pattern";
const NOTHING_TO_REPEAT: &str = "quantifier does not follow a repeatable item";
const QUANTIFIER_ORDER: &str = "numbers out of order in {} quantifier";
const QUANTIFIER_BIG: &str = "number too big in {} quantifier";
const LOOKBEHIND_UNLIMITED: &str = "length of lookbehind assertion is not limited";
const LOOKBEHIND_LONG: &str = "branch too long in variable-length lookbehind assertion";
/// PCRE2's default limit on a variable-length lookbehind's branches.
const LOOKBEHIND_MAX: usize = 255;
const SURROGATE: &str = "disallowed Unicode code point (>= 0xd800 && <= 0xdfff)";
const UNKNOWN_PROPERTY: &str = "unknown property after \\P or \\p";
const MALFORMED_PROPERTY: &str = "malformed \\P or \\p sequence";
const N_IN_CLASS: &str = "\\N is not supported in a class";
const NO_SUBPATTERN: &str = "reference to non-existent subpattern";
const BAD_GROUP_SYNTAX: &str = "unrecognized character after (? or (?-";
const CODE_POINT_BIG: &str = "character code point value in \\x{} or \\o{} is too large";
const RANGE_BAD: &str = "invalid range in character class";
const RANGE_ORDER: &str = "range out of order in character class";
const POSIX_UNKNOWN: &str = "unknown POSIX class name";
const HEX_BAD: &str = "non-hex character in \\x{} (closing brace missing?)";
const OCTAL_BAD: &str = "non-octal character in \\o{} (closing brace missing?)";
const DIGITS_MISSING: &str = "digits missing after \\x or in \\x{} or \\o{} or \\N{U+}";
const ESCAPE_UNKNOWN: &str = "unrecognized character follows \\";
const NAME_EXPECTED: &str = "subpattern name expected";
const NAME_UNTERMINATED: &str = "syntax error in subpattern name (missing terminator?)";
const NAME_DIGIT: &str = "subpattern name must start with a non-digit";
const NAME_DUPLICATE: &str = "two named subpatterns have the same name (PCRE2_DUPNAMES not set)";
const COMMENT_UNTERMINATED: &str = "missing ) after (?# comment";
const KEEP_IN_LOOKAROUND: &str =
    "\\K is not allowed in lookarounds (but see PCRE2_EXTRA_ALLOW_LOOKAROUND_BSK)";
const TOO_DEEP: &str = "parentheses are too deeply nested";
const TOO_LARGE: &str = "regular expression is too large";
const NAMED_CHAR_UTF: &str = "\\N{U+dddd} is supported only in Unicode (UTF) mode";
const CASE_ESCAPES: &str = "PCRE2 does not support \\F, \\L, \\l, \\N{name}, \\U, or \\u";
const ESCAPE_IN_CLASS: &str = "escape sequence is invalid in character class";
const G_SYNTAX: &str =
    "\\g is not followed by a braced, angle-bracketed, or quoted name/number or by a plain number";
const K_SYNTAX: &str = "\\k is not followed by a braced, angle-bracketed, or quoted name";

const FLAG_LETTERS: &str = "imnsxJU";

/// PCRE2's default limit on groups inside one another.
const NESTED: usize = 250;

/// The most bytes PCRE2 compiles a pattern to.
const LARGEST: usize = 1 << 16;

/// The bytes it takes for a group beside what that holds, for one that
/// captures, and for each bar.
const GROUP: usize = 6;
const CAPTURE: usize = 8;
const BRANCH: usize = 3;

/// A set of more ranges than this is spelled out once, then copied.
const WIDE: usize = 16;

/// The most nodes a back-reference's copy of its group holds.
const COPIED: usize = 1 << 10;

/// A pattern PCRE2 (or mirage's reading of it) refuses: PCRE2's text and
/// where in the pattern, in characters, it reports it.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct PcreError {
    pub(crate) message: String,
    pub(crate) offset: usize,
}

fn unsupported(what: &str) -> String {
    format!("{what} is not supported in mirage")
}

/// How the pattern is read and what it is matched against.
#[derive(Clone, Copy, Debug, Default)]
pub(crate) struct Mode {
    /// UTF with UCP (ripgrep's default): Unicode classes and folding.
    pub(crate) unicode: bool,
    /// The subject is bytes, each one a character (PCRE2 without UTF).
    pub(crate) bytes: bool,
    pub(crate) ignore_case: bool,
    pub(crate) multi_line: bool,
    pub(crate) dotall: bool,
    /// PCRE2_NEWLINE_ANYCRLF: `\r` ends a line too, for the anchors and
    /// for `.`.
    pub(crate) crlf: bool,
    /// grep's -x: the match spans the whole record, outside the pattern
    /// PCRE2 reads (so a refusal's offset does not count it).
    pub(crate) whole_line: bool,
    /// The subject is one line, with no newline in it.
    pub(crate) one_line: bool,
    /// The subject starts inside its line (PCRE2_NOTBOL): `^` holds nowhere
    /// in it, while `\A` still does at its start.
    pub(crate) inside: bool,
}

/// Where PCRE2 tries a pattern, past the place a search begins at.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum Tries {
    Everywhere,
    /// Where lines start, for a pattern that starts with `^` or `.*`.
    LineStarts,
    /// Nowhere, for one that starts with a `.*` whose `.` takes a newline too.
    Nowhere,
}

/// The fancy-regex source, whether the whole pattern folds case, and an
/// extended POSIX expression every match of it also matches (assertions
/// dropped, back-references and sets widened to any character), for
/// finding the literals each match holds.
pub(crate) struct Translated {
    pub(crate) source: String,
    pub(crate) fold: bool,
    pub(crate) regular: String,
    /// The pattern without what only a backtracker reads: every match of it
    /// is in one of this, which starts no later.
    pub(crate) hir: Hir,
    /// `hir` is the pattern itself.
    pub(crate) exact: bool,
    /// `\G` ties a match to where the search began, so it cannot begin at a
    /// match of `hir`.
    pub(crate) tied: bool,
    /// A match could start inside a CRLF, which a search that moves on steps
    /// over whole. PCRE2 does so in CRLF mode, except for a pattern that names
    /// a CR or an LF and is tried elsewhere than where lines start.
    pub(crate) whole_crlf: bool,
    /// Where a search goes on. Over UTF-8 no match starts at a place this
    /// leaves out, while a byte that is not parts the text in two.
    pub(crate) tries: Tries,
    /// A `\K` is in the pattern, so a match can start past where its attempt
    /// began.
    pub(crate) keeps: bool,
    /// The most characters before a place that decide whether the pattern
    /// matches there.
    pub(crate) behind: usize,
    /// The groups the pattern numbers, and the number of each named one.
    pub(crate) groups: usize,
    pub(crate) names: Vec<(String, usize)>,
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
struct Flags {
    i: bool,
    m: bool,
    n: bool,
    s: bool,
    x: bool,
    xx: bool,
    u: bool,
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum Kind {
    Group,
    Ahead,
    Behind,
    Atomic,
}

/// What PCRE2 compiles an atom to, which tells what a quantifier adds.
#[derive(Clone, Copy)]
enum Item {
    Char,
    Type,
    Class,
    Group,
}

impl Item {
    /// The bytes one of `one` takes with a quantifier, or a few less. A group
    /// is written out as often as it may have to match, each time it need
    /// not inside a group of its own.
    fn repeated(self, one: usize, low: usize, high: Option<usize>) -> usize {
        let counted = !matches!((low, high), (0 | 1, None) | (0, Some(1)));
        let kind = usize::from(matches!(self, Item::Type));
        match self {
            Item::Char | Item::Type | Item::Class if high == Some(low) && low < 2 => one,
            Item::Class => one + if counted { 5 } else { 1 },
            Item::Char | Item::Type if !counted => one + kind,
            Item::Char | Item::Type => {
                let some = one + 2 + kind;
                match high {
                    None => some + one + kind,
                    Some(high) if high == low || low == 0 => some,
                    Some(_) if low == 1 => one + some,
                    Some(_) => 2 * some,
                }
            }
            Item::Group => {
                let needed = one.saturating_mul(low);
                let more = match high {
                    None => usize::from(low == 0) * (one + 1),
                    Some(0) => one + 1,
                    Some(high) => {
                        let each = (one + 1 + GROUP).saturating_mul(high - low);
                        each.saturating_sub(GROUP)
                    }
                };
                needed.saturating_add(more)
            }
        }
    }
}

type Width = (usize, Option<usize>);

fn add_width(a: Width, b: Width) -> Width {
    let high = match (a.1, b.1) {
        (Some(x), Some(y)) => Some(x.saturating_add(y)),
        _ => None,
    };
    (a.0.saturating_add(b.0), high)
}

struct Frame {
    /// The number of a capturing group.
    group: Option<usize>,
    open_at: usize,
    out_start: usize,
    /// `Translator::size` before it.
    size_from: usize,
    flags: Flags,
    kind: Kind,
    negative: bool,
    branches: Vec<usize>,
    widths: Vec<Width>,
    low: usize,
    high: Option<usize>,
}

impl Frame {
    fn new(open_at: usize, out_start: usize, flags: Flags, kind: Kind, negative: bool) -> Self {
        Self {
            group: None,
            open_at,
            out_start,
            size_from: 0,
            flags,
            kind,
            negative,
            branches: Vec::new(),
            widths: Vec::new(),
            low: 0,
            high: Some(0),
        }
    }
}

/// What every way through a piece starts with.
#[derive(Clone, PartialEq, Eq)]
enum First {
    /// Nothing yet: the piece opens or closes a group.
    Nothing,
    /// A `.`, which a `*` makes a line's start, or the search's own where it
    /// takes a newline too (`Any`).
    Dot,
    Any,
    /// Where a line starts: at `^`, or at `.*`, with the groups around that
    /// one, the whole pattern first, as 0.
    Line(Vec<usize>),
    /// Where the search began, in the same way.
    Search(Vec<usize>),
    Other,
}

impl First {
    /// What either of two branches starts with.
    fn or(self, other: Self) -> Self {
        match (self, other) {
            (Self::Line(mut groups), Self::Line(more)) => {
                groups.extend(more);
                Self::Line(groups)
            }
            (Self::Search(mut groups), Self::Search(more)) => {
                groups.extend(more);
                Self::Search(groups)
            }
            _ => Self::Other,
        }
    }
}

/// One emitted item: its fancy-regex text, its regular approximation, and
/// what it adds to `Translated::hir`.
#[derive(Clone)]
struct Piece {
    text: String,
    regular: String,
    hir: Hir,
    first: First,
}

impl Piece {
    fn new(text: impl Into<String>, regular: impl Into<String>, hir: Hir) -> Self {
        Self {
            text: text.into(),
            regular: regular.into(),
            hir,
            first: First::Other,
        }
    }

    /// A group's opener or closer, or the bar between two alternatives.
    fn mark(text: impl Into<String>, regular: impl Into<String>) -> Self {
        Self::new(text, regular, Hir::empty()).starting(First::Nothing)
    }

    fn starting(self, first: First) -> Self {
        Self { first, ..self }
    }

    fn assertion(text: impl Into<String>, hir: Hir) -> Self {
        Self::new(text, "", hir)
    }
}

const BAR: &str = "|";
/// What matches nowhere.
const NEVER: &str = "(*FAIL)";

/// Nothing, which compiles to no step and keeps fancy-regex 0.22.0 from
/// reading together what it `misreads`.
const APART: &str = "x{0}";

fn repeat_of(hir: &Hir) -> Option<&Repetition> {
    match hir.kind() {
        HirKind::Repetition(repeat) => Some(repeat),
        _ => None,
    }
}

/// Whether fancy-regex 0.22.0 reads `next` together with what stands before it
/// in its branch, and then matches something else:
/// - `(?:a|ab)+c`, a repeat of a part with more than one length. It does not go
///   back for another way through the part, which can reach further.
/// - `(?:X+(?:YX*)?)+`, which it takes for `X+(?:YX*)*`.
/// - `X{2,5}Y?X{1,4}`, which it takes for `X{2,5}YX{1,4}|X{3,9}`.
fn misreads(branch: &[Hir], next: &Piece) -> bool {
    let [before @ .., last] = branch else {
        return false;
    };
    let Some(repeat) = repeat_of(last) else {
        return false;
    };
    let part = repeat.sub.properties();
    let varies =
        !matches!(repeat.sub.kind(), HirKind::Class(_)) && part.minimum_len() != part.maximum_len();
    // A repeat alone in its group is read with the one around it, rightly.
    let alone = next.first == First::Nothing && before.len() < 2;
    if varies && repeat.greedy && !alone {
        return true;
    }
    let around = before.last().and_then(repeat_of).zip(repeat_of(&next.hir));
    repeat.min == 0 && around.is_some_and(|(left, right)| left.sub == right.sub)
}

fn join(pieces: impl IntoIterator<Item = Piece>) -> Piece {
    let mut out = Piece::mark("", "");
    let mut branches = vec![Vec::new()];
    let mut firsts = vec![First::Nothing];
    for piece in pieces {
        let branch = branches.last_mut().expect("a branch");
        if misreads(branch, &piece) {
            out.text.push_str(APART);
        }
        out.text.push_str(&piece.text);
        out.regular.push_str(&piece.regular);
        if piece.text == BAR {
            branches.push(Vec::new());
            firsts.push(First::Nothing);
            continue;
        }
        branch.push(piece.hir);
        let first = firsts.last_mut().expect("a branch");
        if *first == First::Nothing {
            *first = piece.first;
        }
    }
    out.hir = Hir::alternation(branches.into_iter().map(Hir::concat).collect());
    out.first = firsts.into_iter().reduce(First::or).expect("a branch");
    out
}

/// What a back-reference to a group that matches `hir` can match: the same
/// text, whatever stands around it, in either case when it `folds`. None
/// past `COPIED` nodes.
fn copy(hir: &Hir, folds: bool, room: &mut usize) -> Option<Hir> {
    *room = room.checked_sub(1)?;
    let mut all = |parts: &[Hir]| {
        parts
            .iter()
            .map(|part| copy(part, folds, room))
            .collect::<Option<Vec<_>>>()
    };
    Some(match hir.kind() {
        HirKind::Empty | HirKind::Look(_) => Hir::empty(),
        HirKind::Literal(literal) if folds => match std::str::from_utf8(&literal.0) {
            Ok(text) => Hir::concat(
                text.chars()
                    .map(|c| charset::fold(&CharSet::chars(&[u32::from(c)]), false).hir(false))
                    .collect(),
            ),
            Err(_) => return None,
        },
        HirKind::Class(class) if folds => {
            let mut class = class.clone();
            class.case_fold_simple();
            Hir::class(class)
        }
        HirKind::Literal(_) | HirKind::Class(_) => hir.clone(),
        HirKind::Capture(capture) => copy(&capture.sub, folds, room)?,
        HirKind::Repetition(repetition) => Hir::repetition(Repetition {
            sub: Box::new(copy(&repetition.sub, folds, room)?),
            ..repetition.clone()
        }),
        HirKind::Concat(parts) => Hir::concat(all(parts)?),
        HirKind::Alternation(parts) => Hir::alternation(all(parts)?),
    })
}

struct Translator {
    src: Vec<char>,
    mode: Mode,
    pos: usize,
    flags: Flags,
    out: Vec<Piece>,
    atom_start: Option<usize>,
    atom_width: Width,
    /// The bytes PCRE2 compiles what was read so far to, or a few less. What
    /// comes after `LARGEST` of them is read and not built.
    size: usize,
    /// A group got too large before its end. PCRE2 stops there, so it does
    /// not look for the groups that later back-references name.
    stopped: bool,
    /// `size` before the last atom, and what that is.
    atom_from: usize,
    item: Item,
    repeatable: bool,
    quantified: bool,
    look: bool,
    stack: Vec<Frame>,
    total_groups: usize,
    groups: usize,
    names: Vec<(String, usize)>,
    all_names: Vec<String>,
    backrefs: Vec<(usize, usize)>,
    /// What each numbered group closed so far adds to `Translated::hir`.
    bodies: Vec<(usize, Hir)>,
    exact: bool,
    tied: bool,
    keeps: bool,
    behind: usize,
    /// The whole pattern folds outside the translation: sets still fold
    /// before they are negated, literals stay as written.
    folded: bool,
    /// The pattern names a CR or an LF, by itself or in a set.
    names_newline: bool,
    /// The wide sets spelled out so far, which a list of patterns repeats.
    wide: RefCell<Vec<(CharSet, Piece)>>,
}

fn is_digit(ch: char) -> bool {
    ch.is_ascii_digit()
}

fn is_name_start(ch: char) -> bool {
    ch.is_ascii_alphabetic() || ch == '_'
}

fn is_name_char(ch: char) -> bool {
    ch.is_ascii_alphanumeric() || ch == '_'
}

/// The characters that are more than themselves outside a class.
const SPECIAL: &str = "\\^$.|?*+()[]{}";

fn first_of(text: &[char], wanted: &str) -> usize {
    let found = text.iter().position(|&ch| wanted.contains(ch));
    found.unwrap_or(text.len())
}

fn first_outside(text: &[char], allowed: &str) -> usize {
    text.iter()
        .position(|ch| !allowed.contains(*ch))
        .unwrap_or(text.len())
}

const HEX: &str = "0123456789abcdefABCDEF";

/// `$` without `m`, and `\Z`.
const LAST_END: &str = "(?=\\n?\\z)";
const LAST_END_CRLF: &str = "(?=(?:\\r\\n?|\\n)?\\z)";
/// `^` and `$` under `m`: no line starts where the subject ends. In CRLF mode
/// a `\r` and a `\n` each end a line, so both hold between the two of a CRLF.
const LINE_START: &str = "(?:^|(?<=\\n)(?!\\z))";
const LINE_START_CRLF: &str = "(?:^|(?<=[\\r\\n])(?!\\z))";
const LINE_END: &str = "(?=\\n|\\z)";
const LINE_END_CRLF: &str = "(?=[\\r\\n]|\\z)";
/// Not inside a CRLF, unless the search began there.
const OUTSIDE_CRLF: &str = "(?!(?<=\\r)(?!\\G)\\n)";

fn parse_number(digits: &[char], radix: u32) -> u64 {
    digits.iter().fold(0u64, |acc, ch| {
        acc.saturating_mul(u64::from(radix))
            .saturating_add(u64::from(ch.to_digit(radix).unwrap_or(0)))
    })
}

impl Translator {
    fn new(src: Vec<char>, mode: Mode, flags: Flags) -> Self {
        let total_groups = count_groups(&src);
        let all_names = named_groups(&src);
        Self {
            src,
            mode,
            pos: 0,
            flags,
            out: Vec::new(),
            atom_start: None,
            atom_width: (0, Some(0)),
            size: GROUP,
            stopped: false,
            atom_from: 0,
            item: Item::Char,
            repeatable: false,
            quantified: false,
            look: false,
            stack: vec![Frame::new(0, 0, flags, Kind::Group, false)],
            total_groups,
            groups: 0,
            names: Vec::new(),
            all_names,
            backrefs: Vec::new(),
            bodies: Vec::new(),
            exact: true,
            tied: false,
            keeps: false,
            behind: 1,
            folded: false,
            names_newline: false,
            wide: RefCell::default(),
        }
    }

    fn fail(&self, message: impl Into<String>, offset: Option<usize>) -> PcreError {
        PcreError {
            message: message.into(),
            offset: offset.unwrap_or(self.pos),
        }
    }

    fn peek(&self, ahead: usize) -> Option<char> {
        self.src.get(self.pos + ahead).copied()
    }

    fn starts_with(&self, at: usize, text: &str) -> bool {
        let mut rest = self.src.get(at..).unwrap_or_default().iter();
        text.chars().all(|ch| rest.next() == Some(&ch))
    }

    fn find(&self, from: usize, text: &str) -> Option<usize> {
        let len = text.chars().count();
        (from..self.src.len()).find(|&i| i + len <= self.src.len() && self.starts_with(i, text))
    }

    fn slice(&self, from: usize, to: usize) -> String {
        self.src[from.min(self.src.len())..to.min(self.src.len())]
            .iter()
            .collect()
    }

    fn translate(mut self) -> Result<Translated, PcreError> {
        loop {
            self.skip_space();
            if self.pos >= self.src.len() {
                break;
            }
            self.step()?;
            let frame = self.stack.last().expect("the outermost frame");
            self.stopped |= self.size - frame.size_from > LARGEST;
        }
        if self.stack.len() > 1 {
            return Err(self.fail(MISSING_PAREN, Some(self.src.len())));
        }
        for &(number, offset) in &self.backrefs {
            if number == 0 || number > self.groups {
                return Err(self.fail(NO_SUBPATTERN, Some(offset)));
            }
        }
        // The end of the pattern takes one more. This offset is the one of
        // PCRE2 10.43, which rg 14.1.1 is built with, and of 10.45. 10.46
        // names the start of some of these patterns, and 10.47 of all.
        if self.size >= LARGEST {
            return Err(self.fail(TOO_LARGE, Some(self.src.len())));
        }
        let joined = join(std::mem::take(&mut self.out));
        let tries = self.tries(&joined);
        let whole_crlf = self.mode.crlf
            && starts_at_newline(&joined.hir)
            && (!self.names_newline || tries == Tries::LineStarts);
        // `Look::StartLF` holds after a `\n` that ends the subject too.
        let exact = self.exact
            && !whole_crlf
            && !at_edge(&joined.hir, true, |part| {
                matches!(part.kind(), HirKind::Look(Look::StartLF))
            });
        Ok(Translated {
            source: joined.text,
            fold: false,
            regular: joined.regular,
            exact,
            hir: joined.hir,
            tied: self.tied,
            whole_crlf,
            tries,
            keeps: self.keeps,
            behind: self.behind,
            groups: self.groups,
            names: self.names,
        })
    }

    /// Where PCRE2 goes on to try the pattern: only where lines start when
    /// every way through it starts with `^`, or with a `.*` that no
    /// back-reference repeats, and it cannot look for one of two letters
    /// instead.
    fn tries(&self, whole: &Piece) -> Tries {
        let (groups, tries) = match &whole.first {
            First::Line(groups) => (groups, Tries::LineStarts),
            First::Search(groups) => (groups, Tries::Nowhere),
            _ => return Tries::Everywhere,
        };
        let repeated = |(number, _): &(usize, usize)| groups.contains(number);
        if self.backrefs.iter().any(repeated)
            || tries == Tries::LineStarts && few_starts(&whole.hir, self.folded)
        {
            return Tries::Everywhere;
        }
        tries
    }

    fn skip_space(&mut self) {
        while self.flags.x && self.pos < self.src.len() {
            let ch = self.src[self.pos];
            if " \t\n\r\x0c\x0b".contains(ch) {
                self.pos += 1;
            } else if ch == '#' {
                self.pos = self
                    .find(self.pos, "\n")
                    .map_or(self.src.len(), |end| end + 1);
            } else {
                return;
            }
        }
    }

    fn step(&mut self) -> Result<(), PcreError> {
        let ch = self.src[self.pos];
        match ch {
            '(' => self.open_group(),
            ')' => self.close_group(),
            '|' => {
                self.pos += 1;
                self.alternate();
                Ok(())
            }
            '[' if self.starts_with(self.pos, "[[:<:]]")
                || self.starts_with(self.pos, "[[:>:]]") =>
            {
                let start = self.src[self.pos + 3] == '<';
                self.pos += 7;
                let edge = self.word_edge(start);
                let look = match (start, self.mode.unicode) {
                    (true, true) => Look::WordStartUnicode,
                    (true, false) => Look::WordStartAscii,
                    (false, true) => Look::WordEndUnicode,
                    (false, false) => Look::WordEndAscii,
                };
                self.assertion(edge, Some(look));
                Ok(())
            }
            '[' => {
                let from = self.pos;
                let cs = self.parse_class()?;
                let piece = self.class_piece(&cs);
                let (item, size) = self.class_size(&cs, from);
                self.atom(piece, (1, Some(1)), item, size);
                Ok(())
            }
            '*' | '+' | '?' => self.quantifier(ch),
            '{' if self.interval_at(self.pos)?.is_some() => self.quantifier(ch),
            '\\' => self.escape(),
            '.' => {
                self.pos += 1;
                let (cs, first) = if self.flags.s {
                    (charset::all(), First::Any)
                } else {
                    (self.within_line(), First::Dot)
                };
                let piece = self.class_piece(&cs).starting(first);
                self.atom(piece, (1, Some(1)), Item::Type, 1);
                Ok(())
            }
            '^' if self.mode.inside => {
                self.pos += 1;
                self.assertion_as(NEVER, Some(Hir::fail()));
                Ok(())
            }
            '^' => {
                self.pos += 1;
                let (text, look) = match (self.flags.m, self.mode.crlf) {
                    (false, _) => ("^", Some(Look::Start)),
                    (true, true) => (LINE_START_CRLF, None),
                    (true, false) => (LINE_START, Some(Look::StartLF)),
                };
                self.assertion(text, look);
                let piece = self.out.last_mut().expect("the assertion");
                piece.first = First::Line(Vec::new());
                Ok(())
            }
            '$' => {
                self.pos += 1;
                let (text, look) = match (self.flags.m, self.mode.crlf) {
                    (true, true) => (LINE_END_CRLF, None),
                    (true, false) => (LINE_END, Some(Look::EndLF)),
                    (false, _) => self.last_end(),
                };
                self.assertion(text, look);
                Ok(())
            }
            _ => {
                match self.plain() {
                    0 | 1 => {
                        self.pos += 1;
                        self.literal(u32::from(ch));
                    }
                    run => self.literals(run),
                }
                Ok(())
            }
        }
    }

    /// How many characters from here on are literals as they stand and take
    /// no quantifier, which can be one piece. A comment and `\E` may stand
    /// before a quantifier.
    fn plain(&self) -> usize {
        if self.flags.i || self.flags.x {
            return 0;
        }
        let rest = &self.src[self.pos..];
        let run = first_of(rest, SPECIAL);
        let quantified = matches!(rest.get(run), Some('*' | '+' | '?' | '{' | '(' | '\\'));
        run.saturating_sub(usize::from(quantified))
    }

    fn literals(&mut self, run: usize) {
        let mut piece = Piece::new("", "", Hir::empty());
        let mut bytes = Vec::new();
        let mut size = 0;
        for at in self.pos..self.pos + run {
            let ch = self.src[at];
            let cp = u32::from(ch);
            self.name(cp);
            size += self.char_size(cp);
            piece.text.push_str(&self.char_text(cp));
            piece.regular.push_str(&ere_char(cp));
            match u8::try_from(cp) {
                Ok(byte) if self.mode.bytes => bytes.push(byte),
                _ => bytes.extend(ch.encode_utf8(&mut [0; 4]).as_bytes()),
            }
        }
        piece.hir = Hir::literal(bytes);
        self.pos += run;
        self.atom(piece, (run, Some(run)), Item::Char, size);
    }

    fn atom(&mut self, piece: Piece, width: Width, item: Item, size: usize) {
        self.atom_from = self.size;
        self.size += size;
        self.item = item;
        self.atom_start = Some(self.out.len());
        let built = self.size <= LARGEST;
        self.out
            .push(if built { piece } else { Piece::mark("", "") });
        self.atom_width = width;
        self.repeatable = true;
        self.quantified = false;
        self.look = false;
        let frame = self.stack.last_mut().expect("the outermost frame");
        (frame.low, frame.high) = add_width((frame.low, frame.high), width);
    }

    /// An assertion, and the look-around that says the same where one does.
    fn assertion(&mut self, text: impl Into<String>, look: Option<Look>) {
        self.assertion_as(text, look.map(Hir::look));
    }

    /// An assertion, and the expression that says the same where one does.
    fn assertion_as(&mut self, text: impl Into<String>, hir: Option<Hir>) {
        self.exact &= hir.is_some();
        self.size += 1;
        self.out
            .push(Piece::assertion(text, hir.unwrap_or_else(Hir::empty)));
        self.atom_start = None;
        self.repeatable = false;
    }

    /// `$` and `\Z`, which also hold before a newline that ends the
    /// subject, are its end where it has no newline.
    fn last_end(&self) -> (&'static str, Option<Look>) {
        let text = if self.mode.crlf {
            LAST_END_CRLF
        } else {
            LAST_END
        };
        (text, self.mode.one_line.then_some(Look::End))
    }

    /// Every character but those that end a line: what `.` and `\N` match.
    fn within_line(&self) -> CharSet {
        let ends: &[u32] = if self.mode.crlf {
            &[0x0A, 0x0D]
        } else {
            &[0x0A]
        };
        charset::all().minus(&CharSet::chars(ends))
    }

    /// One literal code point outside a class. Folded under `i`, it still
    /// reads as itself in the regular approximation when the whole line is
    /// caseless, since its needles then fold too.
    fn literal(&mut self, cp: u32) {
        self.name(cp);
        let cases = self.caseless(&CharSet::chars(&[cp]));
        if !self.folded && cases.single().is_none() {
            let mut piece = self.class_piece(&cases);
            if self.mode.ignore_case {
                piece.regular = ere_char(cp);
            }
            self.atom(piece, (1, Some(1)), Item::Char, self.char_size(cp));
            return;
        }
        let piece = Piece::new(self.char_text(cp), ere_char(cp), cases.hir(self.mode.bytes));
        self.atom(piece, (1, Some(1)), Item::Char, self.char_size(cp));
    }

    fn name(&mut self, cp: u32) {
        self.names_newline |= matches!(cp, 0x0A | 0x0D);
    }

    fn char_size(&self, cp: u32) -> usize {
        let wide = char::from_u32(cp).filter(|_| !self.mode.bytes);
        1 + wide.map_or(1, char::len_utf8)
    }

    /// What PCRE2 compiles the set written from `from` on to, and the bytes
    /// that takes: a map of 32 for one that holds some of the first 256
    /// characters, and less for one of others or of properties alone. One
    /// letter, or all but one, is no set.
    fn class_size(&self, cs: &CharSet, from: usize) -> (Item, usize) {
        let low = CharSet::of(&[(0, 0xFF)]);
        let every = if self.mode.bytes {
            low.clone()
        } else {
            charset::all()
        };
        let (cs, others) = (cs.intersect(&every), every.minus(cs));
        if others.is_empty() {
            return (Item::Type, 1);
        }
        for each in [&cs, &others] {
            if let Some(&(first, _)) = each.ranges().first() {
                let letter = charset::fold(&CharSet::chars(&[first]), self.mode.bytes);
                if each.minus(&letter).is_empty() {
                    return (Item::Char, self.char_size(first));
                }
            }
        }
        let text = &self.src[from..self.pos];
        let property = text.windows(2).any(|pair| {
            matches!(pair, ['\\', 'p' | 'P'])
                || self.mode.unicode && matches!(pair, ['\\', _] | ['[', ':'])
        });
        let mapped = !cs.intersect(&low).is_empty() && !others.intersect(&low).is_empty();
        (Item::Class, if mapped && !property { 33 } else { 8 })
    }

    /// A set folded when `i` is in force: by Unicode over UTF-8, by
    /// ASCII over bytes.
    fn caseless(&self, cs: &CharSet) -> CharSet {
        if self.flags.i {
            charset::fold(cs, self.mode.bytes)
        } else {
            cs.clone()
        }
    }

    fn alternate(&mut self) {
        self.size += BRANCH;
        self.out.push(Piece::mark(BAR, BAR));
        let frame = self.stack.last_mut().expect("the outermost frame");
        frame.widths.push((frame.low, frame.high));
        (frame.low, frame.high) = (0, Some(0));
        frame.branches.push(self.out.len());
        self.atom_start = None;
        self.repeatable = false;
    }

    fn open_group(&mut self) -> Result<(), PcreError> {
        let start = self.pos;
        if self.starts_with(start, "(*") {
            return self.verb(start);
        }
        self.pos += 1;
        if self.peek(0) != Some('?') {
            if self.flags.n {
                self.push(start, Piece::mark("(?:", "("), Kind::Group, false)?;
            } else {
                self.capture(start, None)?;
            }
            return Ok(());
        }
        self.pos += 1;
        let Some(ch) = self.peek(0) else {
            return Err(self.fail(MISSING_PAREN, Some(self.src.len())));
        };
        let next = self.peek(1);
        if ch == '<' && matches!(next, Some('=') | Some('!')) {
            self.pos += 2;
            let negative = next == Some('!');
            let opener = if negative { "(?<!" } else { "(?<=" };
            self.push(start, Piece::mark(opener, ""), Kind::Behind, negative)?;
            return Ok(());
        }
        if ch == '=' || ch == '!' {
            self.pos += 1;
            let opener = if ch == '!' { "(?!" } else { "(?=" };
            self.push(start, Piece::mark(opener, ""), Kind::Ahead, ch == '!')?;
            return Ok(());
        }
        if ch == '<' || ch == '\'' || (ch == 'P' && next == Some('<')) {
            self.pos += if ch == 'P' { 2 } else { 1 };
            let name = self.group_name(if ch == '\'' { '\'' } else { '>' })?;
            self.capture(start, Some(name))?;
            return Ok(());
        }
        match ch {
            ':' => {
                self.pos += 1;
                self.push(start, Piece::mark("(?:", "("), Kind::Group, false)?;
                return Ok(());
            }
            '>' => {
                self.pos += 1;
                self.push(start, Piece::mark("(?>", "("), Kind::Atomic, false)?;
                return Ok(());
            }
            '#' => {
                let Some(close) = self.find(self.pos, ")") else {
                    return Err(self.fail(COMMENT_UNTERMINATED, Some(self.src.len())));
                };
                self.pos = close + 1;
                return Ok(());
            }
            'C' => {
                let Some(close) = self.find(self.pos, ")") else {
                    return Err(self.fail(MISSING_PAREN, Some(self.src.len())));
                };
                self.pos = close + 1;
                return Ok(());
            }
            _ => {}
        }
        if ch == 'P' && matches!(next, Some('=') | Some('>')) {
            if next == Some('>') {
                return Err(self.fail(unsupported("(?P>name) recursion"), Some(start)));
            }
            self.pos += 2;
            let Some(close) = self.find(self.pos, ")") else {
                return Err(self.fail(NAME_UNTERMINATED, Some(self.src.len())));
            };
            let name = self.slice(self.pos, close);
            let at = self.pos;
            self.pos = close + 1;
            self.named_backref(&name, at);
            return Ok(());
        }
        if ch == '|' {
            return Err(self.fail(unsupported("(?| branch reset"), Some(start)));
        }
        if ch == '(' {
            return Err(self.fail(unsupported("(?( conditional group"), Some(start)));
        }
        if "R&+".contains(ch) || is_digit(ch) || (ch == '-' && next.is_some_and(is_digit)) {
            return Err(self.fail(unsupported("recursion"), Some(start)));
        }
        if ch == '*' {
            return Err(self.fail(unsupported("(?* non-atomic lookaround"), Some(start)));
        }
        self.inline_flags(start)
    }

    fn verb(&mut self, start: usize) -> Result<(), PcreError> {
        let Some(close) = self.find(start, ")") else {
            return Err(self.fail(MISSING_PAREN, Some(self.src.len())));
        };
        let name = self.slice(start + 2, close);
        if (start == 0 || self.out.is_empty())
            && [
                "UTF",
                "UTF8",
                "UCP",
                "NO_JIT",
                "NO_START_OPT",
                "NO_AUTO_POSSESS",
                "NO_DOTSTAR_ANCHOR",
            ]
            .contains(&name.as_str())
        {
            self.pos = close + 1;
            return Ok(());
        }
        Err(self.fail(unsupported(&format!("(*{name})")), Some(start)))
    }

    fn capture(&mut self, start: usize, name: Option<String>) -> Result<(), PcreError> {
        self.groups += 1;
        let opener = match name {
            Some(name) => {
                if self.names.iter().any(|(each, _)| *each == name) {
                    return Err(self.fail(NAME_DUPLICATE, None));
                }
                let opener = format!("(?<{name}>");
                self.names.push((name, self.groups));
                opener
            }
            None => "(".to_string(),
        };
        self.push(start, Piece::mark(opener, "("), Kind::Group, false)?;
        self.size += CAPTURE - GROUP;
        if let Some(frame) = self.stack.last_mut() {
            frame.group = Some(self.groups);
        }
        Ok(())
    }

    fn group_name(&mut self, terminator: char) -> Result<String, PcreError> {
        let begin = self.pos;
        match self.peek(0) {
            None => return Err(self.fail(NAME_EXPECTED, None)),
            Some(ch) if ch == terminator => return Err(self.fail(NAME_EXPECTED, None)),
            Some(ch) if is_digit(ch) => return Err(self.fail(NAME_DIGIT, None)),
            Some(ch) if !is_name_start(ch) => return Err(self.fail(NAME_EXPECTED, None)),
            _ => {}
        }
        while self.peek(0).is_some_and(is_name_char) {
            self.pos += 1;
        }
        let end = self.pos;
        if self.peek(0) != Some(terminator) {
            return Err(self.fail(NAME_UNTERMINATED, None));
        }
        self.pos += 1;
        Ok(self.slice(begin, end))
    }

    /// Open a group. The stack holds the whole pattern too.
    fn push(
        &mut self,
        start: usize,
        opener: Piece,
        kind: Kind,
        negative: bool,
    ) -> Result<(), PcreError> {
        if self.stack.len() > NESTED {
            return Err(self.fail(TOO_DEEP, None));
        }
        let mut frame = Frame::new(start, self.out.len(), self.flags, kind, negative);
        frame.size_from = self.size;
        self.size += GROUP;
        self.out.push(opener);
        frame.branches.push(self.out.len());
        self.stack.push(frame);
        self.atom_start = None;
        self.repeatable = false;
        Ok(())
    }

    fn inline_flags(&mut self, start: usize) -> Result<(), PcreError> {
        let mut flags = self.flags;
        let mut on = true;
        if self.peek(0) == Some('^') {
            flags = Flags {
                u: flags.u,
                ..Flags::default()
            };
            self.pos += 1;
        }
        let end = loop {
            if self.pos >= self.src.len() {
                return Err(self.fail(MISSING_PAREN, Some(self.src.len())));
            }
            let ch = self.src[self.pos];
            self.pos += 1;
            if ch == ':' || ch == ')' {
                break ch;
            }
            if ch == '-' && on {
                on = false;
                continue;
            }
            if !FLAG_LETTERS.contains(ch) {
                return Err(self.fail(BAD_GROUP_SYNTAX, Some(self.pos - 1)));
            }
            match ch {
                'J' => {}
                'x' if self.peek(0) == Some('x') => {
                    self.pos += 1;
                    flags.x = on;
                    flags.xx = on;
                }
                'i' => flags.i = on,
                'm' => flags.m = on,
                'n' => flags.n = on,
                's' => flags.s = on,
                'x' => flags.x = on,
                _ => flags.u = on,
            }
        };
        if end == ':' {
            self.push(start, Piece::mark("(?:", "("), Kind::Group, false)?;
        } else {
            self.atom_start = None;
            self.repeatable = false;
        }
        self.flags = flags;
        Ok(())
    }

    fn close_group(&mut self) -> Result<(), PcreError> {
        if self.stack.len() == 1 {
            return Err(self.fail(UNMATCHED_PAREN, None));
        }
        let mut frame = self.stack.pop().expect("an open group");
        self.pos += 1;
        self.atom_from = frame.size_from;
        self.item = Item::Group;
        // `(?!)` can hold nowhere, which one byte says.
        if frame.negative && self.size == frame.size_from + GROUP {
            self.size = frame.size_from + 1;
        }
        frame.widths.push((frame.low, frame.high));
        self.flags = frame.flags;
        if frame.kind == Kind::Behind {
            return self.close_lookbehind(frame);
        }
        let closer = if frame.kind == Kind::Ahead {
            Piece::mark(")", "")
        } else {
            Piece::mark(")", ")")
        };
        let edge = frame.kind == Kind::Ahead && self.edge(&frame);
        self.out.push(closer);
        let mut whole = join(self.out.drain(frame.out_start..));
        if frame.negative || !matches!(whole.first, First::Line(_) | First::Search(_)) {
            whole.first = First::Other;
        }
        self.exact &= frame.kind != Kind::Atomic;
        if let Some(group) = frame.group {
            self.bodies.push((group, whole.hir.clone()));
        }
        if frame.kind == Kind::Ahead {
            whole.regular.clear();
            whole.hir = self.around(edge, false);
            self.out.push(whole);
            self.atom_start = Some(frame.out_start);
            self.atom_width = (0, Some(0));
            self.repeatable = true;
            self.quantified = false;
            self.look = true;
            return Ok(());
        }
        let low = frame.widths.iter().map(|w| w.0).min().unwrap_or(0);
        let high = if frame.widths.iter().any(|w| w.1.is_none()) {
            None
        } else {
            frame.widths.iter().filter_map(|w| w.1).max()
        };
        let width = (low, high);
        self.out.push(whole);
        self.atom_start = Some(frame.out_start);
        self.atom_width = width;
        self.repeatable = true;
        self.quantified = false;
        self.look = false;
        let parent = self.stack.last_mut().expect("the outermost frame");
        (parent.low, parent.high) = add_width((parent.low, parent.high), width);
        Ok(())
    }

    /// `(?<=` / `(?<!`, which PCRE2 takes when each alternative is
    /// bounded, a variable one to 255 characters.
    fn close_lookbehind(&mut self, frame: Frame) -> Result<(), PcreError> {
        let mut most = 0;
        for &(low, high) in &frame.widths {
            let Some(high) = high else {
                return Err(self.fail(LOOKBEHIND_UNLIMITED, Some(frame.open_at)));
            };
            if low != high && high > LOOKBEHIND_MAX {
                return Err(self.fail(LOOKBEHIND_LONG, Some(frame.open_at)));
            }
            most = most.max(high);
        }
        self.behind = self.behind.saturating_add(most);
        let opener = if frame.negative { "(?<!" } else { "(?<=" };
        let edge = self.edge(&frame);
        let body = join(self.out.drain(frame.out_start + 1..));
        let text = format!("{opener}{})", body.text);
        let hir = self.around(edge, true);
        self.out.truncate(frame.out_start);
        self.out.push(Piece::assertion(text, hir));
        self.atom_start = None;
        self.repeatable = false;
        Ok(())
    }

    /// Whether a lookaround about to close wants no word character there and
    /// nothing else: it is `(?<!\w)` or `(?!\w)`.
    fn edge(&self, frame: &Frame) -> bool {
        let word = self.class_piece(&self.word_class()).text;
        let body = &self.out[frame.out_start + 1..];
        frame.negative && matches!(body, [only] if only.text == word)
    }

    /// What a lookaround adds to `Translated::hir`: the `edge` of a word, or
    /// else nothing.
    fn around(&mut self, edge: bool, behind: bool) -> Hir {
        if edge {
            return Hir::look(match (behind, self.mode.unicode) {
                (true, true) => Look::WordStartHalfUnicode,
                (true, false) => Look::WordStartHalfAscii,
                (false, true) => Look::WordEndHalfUnicode,
                (false, false) => Look::WordEndHalfAscii,
            });
        }
        self.exact = false;
        Hir::empty()
    }

    fn quantifier(&mut self, op: char) -> Result<(), PcreError> {
        let mut at = self.pos;
        let (low, high, token) = if op == '{' {
            let (low, high, end) = self.interval_at(self.pos)?.expect("an interval");
            self.pos = end;
            at = end - 1;
            let token = match high {
                Some(high) if high == low => format!("{{{low}}}"),
                None => format!("{{{low},}}"),
                Some(high) => format!("{{{low},{high}}}"),
            };
            (low, high, token)
        } else {
            self.pos += 1;
            let (low, high) = match op {
                '*' => (0, None),
                '+' => (1, None),
                _ => (0, Some(1)),
            };
            (low, high, op.to_string())
        };
        let start = match self.atom_start {
            Some(start) if self.repeatable && !self.quantified => start,
            _ => return Err(self.fail(NOTHING_TO_REPEAT, Some(at))),
        };
        let mut suffix = match self.peek(0) {
            Some(ch @ ('?' | '+')) => {
                self.pos += 1;
                Some(ch)
            }
            _ => None,
        };
        if self.flags.u {
            suffix = match suffix {
                None => Some('?'),
                Some('?') => None,
                other => other,
            };
        }
        if self.look {
            if low == 0 {
                self.out.truncate(start);
            }
            self.repeatable = false;
            return Ok(());
        }
        if !self.stopped {
            let one = self.size - self.atom_from;
            let repeated = self.item.repeated(one, low, high);
            self.size = self.atom_from.saturating_add(repeated).min(usize::MAX / 2);
        }
        let grouped = self.out.len() - start > 1;
        let mut body = join(self.out.drain(start..));
        if grouped {
            body.text = format!("(?:{})", body.text);
            body.regular = format!("({})", body.regular);
        }
        let width = self.atom_width;
        let frame = self.stack.last_mut().expect("the outermost frame");
        frame.low -= width.0;
        if let (Some(high), Some(w)) = (frame.high, width.1) {
            frame.high = Some(high - w);
        }
        let least = width.0.saturating_mul(low);
        let mut most = match (high, width.1) {
            (Some(h), Some(w)) => Some(w.saturating_mul(h)),
            _ => None,
        };
        if high.is_none() && width.1 == Some(0) {
            most = Some(0);
        }
        (frame.low, frame.high) = add_width((frame.low, frame.high), (least, most));
        let regular = format!("{}{token}", body.regular);
        // fancy-regex repeats no look-around by itself, but a choice with one,
        // and PCRE2 leaves a loop at a turn that takes no text.
        let mut token = token;
        if width.1 == Some(0) {
            body.text = format!("(?:{}|{NEVER})", body.text);
            if high.is_none() {
                token = format!("{{{low},{}}}", low.max(1));
            }
        }
        let text = match suffix {
            Some('+') => format!("(?>{}{token})", body.text),
            _ if (low, high) == (1, Some(1)) => body.text,
            Some('?') => format!("{}{token}?", body.text),
            _ => format!("{}{token}", body.text),
        };
        // PCRE2 leaves a loop at a turn that takes nothing, whichever way of
        // the body that was; a regular search tries the ways left first.
        let takes_nothing = body.hir.properties().minimum_len() == Some(0);
        self.exact &= suffix != Some('+') && (high.is_some() || !takes_nothing);
        let hir = Hir::repetition(Repetition {
            min: low as u32,
            max: high.map(|high| high as u32),
            greedy: suffix != Some('?'),
            sub: Box::new(body.hir),
        });
        let plain = self.stack.iter().all(|frame| frame.kind == Kind::Group);
        let groups = self.stack.iter().filter_map(|frame| frame.group);
        let around = || once(0).chain(groups.clone()).collect();
        // A count that gives nothing back is an atomic group, where `.*`
        // starts no line. `++` is none, nor is `{1,}+`.
        let atomic = suffix == Some('+') && (low > 1 || high.is_some());
        let first = match body.first {
            First::Line(groups) | First::Search(groups) if atomic && !groups.is_empty() => {
                First::Other
            }
            first @ (First::Line(_) | First::Search(_)) if low > 0 => first,
            First::Dot if plain && low == 0 && high.is_none() => First::Line(around()),
            First::Any if plain && low == 0 && high.is_none() => First::Search(around()),
            _ => First::Other,
        };
        self.out
            .push(Piece::new(text, regular, hir).starting(first));
        self.quantified = true;
        self.atom_width = (least, most);
        Ok(())
    }

    /// A `{n}`, `{n,}`, `{n,m}` or `{,m}` quantifier at `i`: its bounds and
    /// the index past the `}`, or None when the brace is a literal.
    fn interval_at(&self, i: usize) -> Result<Option<(usize, Option<usize>, usize)>, PcreError> {
        let src = &self.src;
        let blanks = |mut j: usize| {
            while j < src.len() && (src[j] == ' ' || src[j] == '\t') {
                j += 1;
            }
            j
        };
        let digits = |mut j: usize| {
            let begin = j;
            while j < src.len() && is_digit(src[j]) {
                j += 1;
            }
            (begin, j)
        };
        if src.get(i) != Some(&'{') {
            return Ok(None);
        }
        let mut j = blanks(i + 1);
        let (low_begin, low_end) = digits(j);
        j = blanks(low_end);
        let mut comma = false;
        let (mut high_begin, mut high_end) = (j, j);
        if src.get(j) == Some(&',') {
            comma = true;
            j = blanks(j + 1);
            (high_begin, high_end) = digits(j);
            j = blanks(high_end);
        }
        if src.get(j) != Some(&'}') {
            return Ok(None);
        }
        let end = j + 1;
        let low_text = &src[low_begin..low_end];
        let high_text = &src[high_begin..high_end];
        if low_text.is_empty() && !(comma && !high_text.is_empty()) {
            return Ok(None);
        }
        let low = parse_number(low_text, 10);
        let high = if !comma {
            Some(low)
        } else if high_text.is_empty() {
            None
        } else {
            Some(parse_number(high_text, 10))
        };
        if low > 65535 || high.is_some_and(|h| h > 65535) {
            return Err(self.fail(QUANTIFIER_BIG, Some(end - 1)));
        }
        if high.is_some_and(|h| h < low) {
            return Err(self.fail(QUANTIFIER_ORDER, Some(end - 1)));
        }
        Ok(Some((low as usize, high.map(|h| h as usize), end)))
    }

    fn escape(&mut self) -> Result<(), PcreError> {
        let start = self.pos;
        if self.pos + 1 >= self.src.len() {
            return Err(self.fail(TRAILING_BACKSLASH, Some(self.src.len())));
        }
        let ch = self.src[self.pos + 1];
        self.pos += 2;
        match ch {
            'Q' => {
                let end = self.find(self.pos, "\\E");
                let text: Vec<char> = self.src[self.pos..end.unwrap_or(self.src.len())].to_vec();
                self.pos = end.map_or(self.src.len(), |end| end + 2);
                for c in text {
                    self.literal(u32::from(c));
                }
                return Ok(());
            }
            'E' => return Ok(()),
            'K' => return self.keep(),
            'G' => {
                self.tied = true;
                self.assertion("\\G", None);
                return Ok(());
            }
            'X' | 'C' => return Err(self.fail(unsupported(&format!("\\{ch}")), Some(start))),
            'R' => {
                let class = self.class_piece(&CharSet::of(NEWLINE_SEQUENCE));
                let text = format!("(?>\\r\\n|{})", class.text);
                let hir = Hir::alternation(vec![Hir::literal(*b"\r\n"), class.hir]);
                self.exact = false;
                self.atom(Piece::new(text, "..?", hir), (1, Some(2)), Item::Type, 1);
                return Ok(());
            }
            'b' | 'B' => {
                let text = self.boundary(ch == 'b');
                let look = match (ch == 'b', self.mode.unicode) {
                    (true, true) => Look::WordUnicode,
                    (true, false) => Look::WordAscii,
                    (false, true) => Look::WordUnicodeNegate,
                    (false, false) => Look::WordAsciiNegate,
                };
                self.assertion(text, Some(look));
                return Ok(());
            }
            'A' => {
                self.assertion("\\A", Some(Look::Start));
                return Ok(());
            }
            'z' => {
                self.assertion("\\z", Some(Look::End));
                return Ok(());
            }
            'Z' => {
                let (text, look) = self.last_end();
                self.assertion(text, look);
                return Ok(());
            }
            'N' if self.peek(0) == Some('{') => return self.named_char(),
            _ => {}
        }
        if (ch == 'g' || ch == 'k' || (is_digit(ch) && ch != '0')) && self.reference(start, ch)? {
            return Ok(());
        }
        if let Some(cs) = self.class_escape(ch)? {
            let first = if ch == 'N' { First::Dot } else { First::Other };
            let piece = self.class_piece(&cs).starting(first);
            let property = "pP".contains(ch) || self.mode.unicode && "dDsSwW".contains(ch);
            let every = "pP".contains(ch) && charset::all().minus(&cs).is_empty();
            let size = if property && !every { 3 } else { 1 };
            self.atom(piece, (1, Some(1)), Item::Type, size);
            return Ok(());
        }
        let cp = self.char_escape(ch, false)?;
        self.literal(cp);
        Ok(())
    }

    fn named_char(&mut self) -> Result<(), PcreError> {
        if self.mode.bytes {
            return Err(self.fail(NAMED_CHAR_UTF, None));
        }
        let close = self.find(self.pos, "}");
        let body: Vec<char> = match close {
            Some(close) if close > 0 => self.src[self.pos + 1..close].to_vec(),
            _ => Vec::new(),
        };
        if !(body.len() >= 2 && body[0] == 'U' && body[1] == '+') {
            return Err(self.fail(CASE_ESCAPES, None));
        }
        let digits = &body[2..];
        if digits.is_empty() || digits.iter().any(|d| !HEX.contains(*d)) {
            return Err(self.fail(DIGITS_MISSING, None));
        }
        let close = close.expect("a closing brace");
        self.pos = close + 1;
        let cp = self.code_point(parse_number(digits, 16), close)?;
        self.literal(cp);
        Ok(())
    }

    fn keep(&mut self) -> Result<(), PcreError> {
        if self
            .stack
            .iter()
            .any(|f| f.kind == Kind::Ahead || f.kind == Kind::Behind)
        {
            return Err(self.fail(KEEP_IN_LOOKAROUND, Some(self.src.len())));
        }
        self.keeps = true;
        self.assertion("\\K", None);
        Ok(())
    }

    /// A back-reference, or false when `\ddd` is an octal escape.
    fn reference(&mut self, start: usize, ch: char) -> Result<bool, PcreError> {
        if is_digit(ch) {
            let mut end = self.pos;
            while end < self.src.len() && is_digit(self.src[end]) {
                end += 1;
            }
            let mut digits = vec![ch];
            digits.extend_from_slice(&self.src[self.pos..end]);
            let number = parse_number(&digits, 10);
            let octal = number >= 10 && ch < '8';
            if octal && number > self.total_groups as u64 {
                return Ok(false);
            }
            self.pos = end;
            let number = usize::try_from(number).unwrap_or(usize::MAX);
            self.backref(number, self.pos - 1);
            return Ok(true);
        }
        if ch == 'g' {
            let Some((reference, end)) = self.g_reference(self.pos) else {
                if matches!(self.peek(0), Some('<') | Some('\'')) {
                    return Err(self.fail(unsupported("subroutine calls"), Some(start)));
                }
                return Err(self.fail(G_SYNTAX, None));
            };
            self.pos = end;
            match reference {
                Reference::Name(name, at) => self.named_backref(&name, at),
                Reference::Number(number) => {
                    let number = if number < 0 {
                        self.groups as i64 + 1 + number
                    } else {
                        number
                    };
                    if number <= 0 {
                        return Err(self.fail(NO_SUBPATTERN, None));
                    }
                    self.backref(number as usize, self.pos - 1);
                }
            }
            return Ok(true);
        }
        let Some((name, begin, end)) = self.k_reference(self.pos) else {
            return Err(self.fail(K_SYNTAX, None));
        };
        self.pos = end;
        self.named_backref(&name, begin);
        Ok(true)
    }

    fn g_reference(&self, at: usize) -> Option<(Reference, usize)> {
        let src = &self.src;
        let number = |from: usize| {
            let mut j = from;
            if src.get(j) == Some(&'-') {
                j += 1;
            }
            let digits_start = j;
            while j < src.len() && is_digit(src[j]) {
                j += 1;
            }
            (j > digits_start).then(|| {
                let value = parse_number(&src[digits_start..j], 10).min(i64::MAX as u64) as i64;
                (if src[from] == '-' { -value } else { value }, j)
            })
        };
        if src.get(at) == Some(&'{') {
            if let Some((value, end)) =
                number(at + 1).filter(|&(_, end)| src.get(end) == Some(&'}'))
            {
                return Some((Reference::Number(value), end + 1));
            }
            if src.get(at + 1).copied().is_some_and(is_name_start) {
                let mut j = at + 2;
                while j < src.len() && is_name_char(src[j]) {
                    j += 1;
                }
                if src.get(j) == Some(&'}') {
                    return Some((Reference::Name(self.slice(at + 1, j), at + 1), j + 1));
                }
            }
            return None;
        }
        number(at).map(|(value, end)| (Reference::Number(value), end))
    }

    fn k_reference(&self, at: usize) -> Option<(String, usize, usize)> {
        let src = &self.src;
        let close = match src.get(at) {
            Some('<') => '>',
            Some('\'') => '\'',
            Some('{') => '}',
            _ => return None,
        };
        if !src.get(at + 1).copied().is_some_and(is_name_start) {
            return None;
        }
        let mut j = at + 2;
        while j < src.len() && is_name_char(src[j]) {
            j += 1;
        }
        (src.get(j) == Some(&close)).then(|| (self.slice(at + 1, j), at + 1, j + 1))
    }

    fn backref(&mut self, number: usize, offset: usize) {
        let text = if self.flags.i {
            format!("(?i:\\{number})")
        } else {
            format!("(?:\\{number})")
        };
        let hir = self.copied(number);
        self.atom(
            Piece::new(text, self.widened(), hir),
            (0, None),
            Item::Char,
            2,
        );
        self.refer(number, offset);
    }

    /// Note the group a back-reference needs, 0 where it names none: PCRE2
    /// looks for them once it has read the whole pattern.
    fn refer(&mut self, number: usize, offset: usize) {
        if !self.stopped {
            self.backrefs.push((number, offset));
        }
    }

    /// What stands for a back-reference in `Translated::hir`: a copy of its
    /// group, or any text for one that is large or still open.
    fn copied(&mut self, number: usize) -> Hir {
        self.exact = false;
        let mut room = COPIED;
        self.bodies
            .iter()
            .find(|(group, _)| *group == number)
            .and_then(|(_, body)| copy(body, self.flags.i, &mut room))
            .unwrap_or_else(|| {
                let any = if self.mode.bytes {
                    CharSet::of(&[(0, 0xFF)])
                } else {
                    charset::all()
                };
                Hir::repetition(Repetition {
                    min: 0,
                    max: None,
                    greedy: true,
                    sub: Box::new(any.hir(self.mode.bytes)),
                })
            })
    }

    fn named_backref(&mut self, name: &str, at: usize) {
        let known = self.names.iter().find(|(each, _)| each == name);
        // No group has the number 0, so a name not met yet copies none.
        let number = known.map_or(0, |(_, number)| *number);
        if number > 0 || !self.all_names.iter().any(|n| n == name) {
            self.refer(number, at);
        }
        let text = if self.flags.i {
            format!("(?i:\\k<{name}>)")
        } else {
            format!("\\k<{name}>")
        };
        let hir = self.copied(number);
        self.atom(
            Piece::new(text, self.widened(), hir),
            (0, None),
            Item::Char,
            2,
        );
    }

    /// What stands for a back-reference in the regular approximation: any
    /// run of characters.
    fn widened(&self) -> String {
        ".*".to_string()
    }

    fn class_escape(&mut self, ch: char) -> Result<Option<CharSet>, PcreError> {
        if ch == 'N' {
            return Ok(Some(self.within_line()));
        }
        let unicode = self.mode.unicode;
        let base = match ch.to_ascii_lowercase() {
            'd' if unicode => Some(charset::category("Nd")),
            'd' => Some(CharSet::of(ASCII_DIGIT)),
            's' if unicode => Some(CharSet::of(PCRE_HSPACE).union(&CharSet::of(PCRE_VSPACE))),
            's' => Some(CharSet::of(ASCII_SPACE)),
            'w' if unicode => Some(charset::pcre_word().clone()),
            'w' => Some(CharSet::of(ASCII_WORD)),
            'h' => Some(CharSet::of(PCRE_HSPACE)),
            'v' => Some(CharSet::of(PCRE_VSPACE)),
            _ => None,
        };
        if let Some(cs) = base {
            return Ok(Some(if ch.is_ascii_uppercase() {
                cs.negate()
            } else {
                cs
            }));
        }
        if ch == 'p' || ch == 'P' {
            let cs = self.property()?;
            return Ok(Some(if ch == 'P' { cs.negate() } else { cs }));
        }
        Ok(None)
    }

    fn property(&mut self) -> Result<CharSet, PcreError> {
        let name = if self.peek(0) == Some('{') {
            let Some(close) = self.find(self.pos, "}") else {
                return Err(self.fail(MALFORMED_PROPERTY, Some(self.src.len())));
            };
            let name = self.slice(self.pos + 1, close);
            self.pos = close + 1;
            name
        } else if let Some(ch) = self.peek(0) {
            self.pos += 1;
            if !ch.is_alphabetic() {
                return Err(self.fail(MALFORMED_PROPERTY, None));
            }
            ch.to_string()
        } else {
            return Err(self.fail(MALFORMED_PROPERTY, Some(self.src.len())));
        };
        let (negated, bare) = match name.trim_start().strip_prefix('^') {
            Some(rest) => (true, rest),
            None => (false, name.as_str()),
        };
        let cs = match charset::pcre_property(bare) {
            Property::Set(cs) => cs,
            Property::Unsupported => {
                return Err(self.fail(unsupported(&format!("\\p{{{name}}}")), None));
            }
            Property::Unknown => return Err(self.fail(UNKNOWN_PROPERTY, None)),
        };
        let cased = ["Lu", "Ll", "Lt"]
            .iter()
            .any(|each| charset::category(each).ranges() == cs.ranges());
        let cs = if self.flags.i && cased {
            charset::category("LC")
        } else {
            cs
        };
        Ok(if negated { cs.negate() } else { cs })
    }

    fn char_escape(&mut self, ch: char, in_class: bool) -> Result<u32, PcreError> {
        match ch {
            'a' => return Ok(0x07),
            'e' => return Ok(0x1B),
            'f' => return Ok(0x0C),
            'n' => return Ok(0x0A),
            'r' => return Ok(0x0D),
            't' => return Ok(0x09),
            'b' if in_class => return Ok(0x08),
            _ => {}
        }
        if ch == 'c' {
            let Some(letter) = self.peek(0) else {
                return Err(self.fail(TRAILING_C, Some(self.src.len())));
            };
            self.pos += 1;
            let upper = letter.to_uppercase().next().unwrap_or(letter);
            return Ok(u32::from(upper) ^ 0x40);
        }
        if ch == 'x' {
            return self.hex_escape();
        }
        if ch == 'o' {
            if self.peek(0) != Some('{') {
                return Err(self.fail(DIGITS_MISSING, None));
            }
            let close = self.find(self.pos, "}");
            let digits: Vec<char> = match close {
                Some(close) if close > 0 => self.src[self.pos + 1..close].to_vec(),
                _ => Vec::new(),
            };
            if close.is_none()
                || digits.is_empty()
                || digits.iter().any(|d| !"01234567".contains(*d))
            {
                let message = if !digits.is_empty() || close.is_none() {
                    OCTAL_BAD
                } else {
                    DIGITS_MISSING
                };
                return Err(self.fail(
                    message,
                    Some(self.pos + 1 + first_outside(&digits, "01234567")),
                ));
            }
            let close = close.expect("a closing brace");
            self.pos = close + 1;
            return self.code_point(parse_number(&digits, 8), close);
        }
        if is_digit(ch) {
            if ch == '8' || ch == '9' {
                return Ok(u32::from(ch));
            }
            let mut end = self.pos;
            while end < self.src.len() && end < self.pos + 2 && ('0'..='7').contains(&self.src[end])
            {
                end += 1;
            }
            let mut digits = vec![ch];
            digits.extend_from_slice(&self.src[self.pos..end]);
            self.pos = end;
            return Ok(parse_number(&digits, 8) as u32);
        }
        if "LlUu".contains(ch) || (ch == 'N' && self.peek(0) == Some('{')) {
            return Err(self.fail(CASE_ESCAPES, None));
        }
        if ch.is_ascii_alphanumeric() {
            return Err(self.fail(ESCAPE_UNKNOWN, Some(self.pos - 1)));
        }
        Ok(u32::from(ch))
    }

    fn hex_escape(&mut self) -> Result<u32, PcreError> {
        if self.peek(0) == Some('{') {
            let close = self.find(self.pos, "}");
            let digits: Vec<char> = match close {
                Some(close) if close > 0 => self.src[self.pos + 1..close].to_vec(),
                _ => Vec::new(),
            };
            if close.is_none() || digits.iter().any(|d| !HEX.contains(*d)) {
                return Err(self.fail(HEX_BAD, Some(self.pos + 1 + first_outside(&digits, HEX))));
            }
            if digits.is_empty() {
                return Err(self.fail(DIGITS_MISSING, None));
            }
            let close = close.expect("a closing brace");
            self.pos = close + 1;
            return self.code_point(parse_number(&digits, 16), close);
        }
        let mut end = self.pos;
        while end < self.src.len() && end < self.pos + 2 && HEX.contains(self.src[end]) {
            end += 1;
        }
        if end == self.pos {
            return Err(self.fail(DIGITS_MISSING, None));
        }
        let value = parse_number(&self.src[self.pos..end], 16) as u32;
        self.pos = end;
        Ok(value)
    }

    fn code_point(&self, value: u64, offset: usize) -> Result<u32, PcreError> {
        let limit = if self.mode.bytes { 0xFF } else { 0x10FFFF };
        if value > limit {
            return Err(self.fail(CODE_POINT_BIG, Some(offset)));
        }
        if (0xD800..=0xDFFF).contains(&value) {
            return Err(self.fail(SURROGATE, Some(offset)));
        }
        Ok(value as u32)
    }

    fn parse_class(&mut self) -> Result<CharSet, PcreError> {
        self.pos += 1;
        let mut negated = false;
        if self.peek(0) == Some('^') {
            negated = true;
            self.pos += 1;
        }
        let mut cs = CharSet::default();
        let mut fixed = CharSet::default();
        let mut named = Vec::new();
        let mut first = true;
        loop {
            if self.flags.xx {
                while matches!(self.peek(0), Some(' ') | Some('\t')) {
                    self.pos += 1;
                }
            }
            if self.pos >= self.src.len() {
                return Err(self.fail(MISSING_BRACKET, Some(self.src.len())));
            }
            let ch = self.src[self.pos];
            if ch == ']' && !first {
                self.pos += 1;
                break;
            }
            first = false;
            if self.starts_with(self.pos, "\\Q") {
                let end = self.find(self.pos + 2, "\\E");
                let text: Vec<u32> = self.src[self.pos + 2..end.unwrap_or(self.src.len())]
                    .iter()
                    .map(|&c| u32::from(c))
                    .collect();
                self.pos = end.map_or(self.src.len(), |end| end + 2);
                cs = cs.union(&CharSet::chars(&text));
                named.extend(text);
                continue;
            }
            if self.starts_with(self.pos, "\\E") {
                self.pos += 2;
                continue;
            }
            if let Some(posix) = self.posix_class()? {
                fixed = fixed.union(&posix);
                continue;
            }
            let low = self.class_char()?;
            let ranged = self.peek(0) == Some('-') && !matches!(self.peek(1), Some(']') | None);
            let low = match low {
                Member::Set(set) => {
                    if ranged && !self.starts_with(self.pos + 1, "\\E") {
                        return Err(self.fail(RANGE_BAD, Some(self.pos + 1)));
                    }
                    fixed = fixed.union(&set);
                    continue;
                }
                Member::Char(low) => low,
            };
            named.push(low);
            if !ranged {
                cs = cs.union(&CharSet::chars(&[low]));
                continue;
            }
            self.pos += 1;
            if self.starts_with(self.pos, "[:") && self.posix_name().is_some() {
                return Err(self.fail(RANGE_BAD, Some(self.pos)));
            }
            let high = match self.class_char()? {
                Member::Set(_) => return Err(self.fail(RANGE_BAD, Some(self.pos - 1))),
                Member::Char(high) => high,
            };
            if high < low {
                return Err(self.fail(RANGE_ORDER, Some(self.pos - 1)));
            }
            named.push(high);
            cs = cs.union(&CharSet::of(&[(low, high)]));
        }
        // PCRE2 has no set for all but one letter, and does not look at which.
        if !(negated && named.len() == 1 && fixed.is_empty()) {
            named.into_iter().for_each(|cp| self.name(cp));
        }
        let cs = self.caseless(&cs).union(&fixed);
        Ok(if negated { cs.negate() } else { cs })
    }

    fn posix_name(&self) -> Option<String> {
        let close = self.find(self.pos + 2, ":]")?;
        let name = self.slice(self.pos + 2, close);
        let body = name.strip_prefix('^').unwrap_or(&name);
        (!body.is_empty()
            && body
                .chars()
                .all(|c| c.is_ascii_lowercase() || c == '<' || c == '>'))
        .then_some(name)
    }

    fn posix_class(&mut self) -> Result<Option<CharSet>, PcreError> {
        if !self.starts_with(self.pos, "[:") {
            return Ok(None);
        }
        let Some(name) = self.posix_name() else {
            return Ok(None);
        };
        let (negated, bare) = match name.strip_prefix('^') {
            Some(rest) => (true, rest.to_string()),
            None => (false, name.clone()),
        };
        if bare == "<" || bare == ">" {
            return Err(self.fail(unsupported(&format!("[[:{bare}:]]")), None));
        }
        let close = self.find(self.pos + 2, ":]").expect("a closing :]");
        let Some(cs) = charset::posix_set(&bare, self.mode.unicode) else {
            return Err(self.fail(POSIX_UNKNOWN, Some(close + 2)));
        };
        self.pos = close + 2;
        let cs = if self.flags.i && !self.mode.unicode {
            charset::fold(&cs, true)
        } else {
            cs
        };
        Ok(Some(if negated { cs.negate() } else { cs }))
    }

    fn class_char(&mut self) -> Result<Member, PcreError> {
        let ch = self.src[self.pos];
        if ch != '\\' {
            self.pos += 1;
            return Ok(Member::Char(u32::from(ch)));
        }
        if self.pos + 1 >= self.src.len() {
            return Err(self.fail(TRAILING_BACKSLASH, Some(self.src.len())));
        }
        let letter = self.src[self.pos + 1];
        self.pos += 2;
        if letter == 'N' {
            return Err(self.fail(N_IN_CLASS, None));
        }
        if "BRXGKAzZgk".contains(letter) {
            return Err(self.fail(ESCAPE_IN_CLASS, None));
        }
        if let Some(cs) = self.class_escape(letter)? {
            return Ok(Member::Set(cs));
        }
        Ok(Member::Char(self.char_escape(letter, true)?))
    }

    fn word_class(&self) -> CharSet {
        if self.mode.unicode {
            charset::pcre_word().clone()
        } else {
            CharSet::of(ASCII_WORD)
        }
    }

    /// Spencer's `[[:<:]]` / `[[:>:]]`: a word's start or end.
    fn word_edge(&self, start: bool) -> String {
        let w = self.class_piece(&self.word_class()).text;
        if start {
            format!("(?<!{w})(?={w})")
        } else {
            format!("(?<={w})(?!{w})")
        }
    }

    /// `\b` (`word`) or `\B` over the dialect's word class.
    fn boundary(&self, word: bool) -> String {
        if self.mode.bytes {
            return if word { "(?-u:\\b)" } else { "(?-u:\\B)" }.to_string();
        }
        let w = self.class_piece(&self.word_class()).text;
        if word {
            format!("(?:(?<={w})(?!{w})|(?<!{w})(?={w}))")
        } else {
            format!("(?:(?<={w})(?={w})|(?<!{w})(?!{w}))")
        }
    }

    /// One literal code point outside a class.
    fn char_text(&self, cp: u32) -> String {
        if (0x20..=0x7E).contains(&cp) {
            let ch = char::from_u32(cp).expect("printable ASCII");
            if SPECIAL.contains(ch) {
                return format!("\\{ch}");
            }
            return ch.to_string();
        }
        self.code_text(cp)
    }

    fn code_text(&self, cp: u32) -> String {
        if self.mode.bytes {
            format!("\\x{cp:02X}")
        } else {
            format!("\\x{{{cp:X}}}")
        }
    }

    /// A set as one atom that matches exactly its members: in byte mode
    /// only the code points a byte can be.
    fn class_piece(&self, cs: &CharSet) -> Piece {
        if self.size > LARGEST {
            return Piece::mark("", "");
        }
        let mut wide = self.wide.borrow_mut();
        if let Some((_, piece)) = wide.iter().find(|(set, _)| set == cs) {
            return piece.clone();
        }
        let piece = self.spelled(cs);
        if cs.ranges().len() > WIDE {
            wide.push((cs.clone(), piece.clone()));
        }
        piece
    }

    fn spelled(&self, cs: &CharSet) -> Piece {
        let cs = if self.mode.bytes {
            cs.intersect(&CharSet::of(&[(0, 0xFF)]))
        } else {
            cs.intersect(&charset::all())
        };
        let hir = cs.hir(self.mode.bytes);
        if let Some(single) = cs.single() {
            return Piece::new(self.char_text(single), ere_char(single), hir);
        }
        if cs.is_empty() {
            return Piece::new(NEVER, "", hir);
        }
        let mut text = String::from("[");
        for &(low, high) in cs.ranges() {
            text.push_str(&self.code_text(low));
            if high > low {
                text.push('-');
                text.push_str(&self.code_text(high));
            }
        }
        text.push(']');
        if self.mode.bytes {
            text = format!("(?-u:{text})");
        }
        Piece::new(text, ".", hir)
    }
}

/// One literal in the extended POSIX approximation: printable ASCII as
/// itself, anything else as any character.
fn ere_char(cp: u32) -> String {
    match char::from_u32(cp) {
        Some(ch) if ch.is_ascii_graphic() || ch == ' ' => {
            if "\\.[()*+?{|^$".contains(ch) {
                format!("\\{ch}")
            } else {
                ch.to_string()
            }
        }
        _ => ".".to_string(),
    }
}

enum Member {
    Char(u32),
    Set(CharSet),
}

enum Reference {
    Number(i64),
    Name(String, usize),
}

/// Whether a match of `hir` can start at a `\n`: on it, or empty before it.
fn starts_at_newline(hir: &Hir) -> bool {
    let newline = |part: &Hir| match part.kind() {
        HirKind::Literal(literal) => literal.0.first() == Some(&b'\n'),
        HirKind::Class(Class::Unicode(class)) => {
            class.iter().any(|r| (r.start()..=r.end()).contains(&'\n'))
        }
        HirKind::Class(Class::Bytes(class)) => {
            class.iter().any(|r| (r.start()..=r.end()).contains(&b'\n'))
        }
        _ => false,
    };
    is_nullable(hir) || at_edge(hir, false, newline)
}

/// Whether a part that `wanted` picks can stand where a match of `hir` starts,
/// or where it ends, with only empty parts beyond it.
fn at_edge(hir: &Hir, end: bool, wanted: fn(&Hir) -> bool) -> bool {
    let edge = |part: &Hir| at_edge(part, end, wanted);
    match hir.kind() {
        HirKind::Repetition(repetition) => edge(&repetition.sub),
        HirKind::Capture(capture) => edge(&capture.sub),
        HirKind::Alternation(each) => each.iter().any(edge),
        HirKind::Concat(each) => {
            let mut parts: Vec<&Hir> = each.iter().collect();
            if end {
                parts.reverse();
            }
            let empty = parts.iter().take_while(|part| is_nullable(part)).count();
            parts.into_iter().take(empty + 1).any(edge)
        }
        _ => wanted(hir),
    }
}

/// Whether every match of `hir` starts with one of two letters, a letter that
/// `folds` being two.
fn few_starts(hir: &Hir, folds: bool) -> bool {
    let mut starts = BTreeSet::new();
    let cased = |c: &&char| folds && (c.is_lowercase() || c.is_uppercase());
    find_starts(hir, &mut starts) == Some(true)
        && starts.len() + starts.iter().filter(cased).count() <= 2
}

/// Add the letters a match of `hir` starts with, and tell whether one always
/// does. None past two, and for what PCRE2 looks no further into: a letter
/// under `*`, or a group that can match nothing.
fn find_starts(hir: &Hir, starts: &mut BTreeSet<char>) -> Option<bool> {
    let always = match hir.kind() {
        HirKind::Empty | HirKind::Look(_) => false,
        HirKind::Literal(literal) => {
            starts.insert(char::from(literal.0[0]));
            true
        }
        HirKind::Class(Class::Unicode(class)) => {
            starts.extend(class.iter().flat_map(|r| r.start()..=r.end()).take(3));
            true
        }
        HirKind::Class(Class::Bytes(class)) => {
            let bytes = class.iter().flat_map(|r| r.start()..=r.end());
            starts.extend(bytes.take(3).map(char::from));
            true
        }
        HirKind::Capture(capture) => find_starts(&capture.sub, starts)?,
        HirKind::Repetition(repetition) => {
            let sub = &repetition.sub;
            let skipped = repetition.max == Some(1) || matches!(sub.kind(), HirKind::Class(_));
            if !find_starts(sub, starts)? || repetition.min == 0 && !skipped {
                return None;
            }
            repetition.min > 0
        }
        HirKind::Concat(each) => {
            let mut always = false;
            for part in each {
                always = always || find_starts(part, starts)?;
            }
            always
        }
        HirKind::Alternation(each) => {
            let mut always = true;
            for part in each {
                always &= find_starts(part, starts)?;
            }
            always
        }
    };
    (starts.len() <= 2).then_some(always)
}

fn is_nullable(hir: &Hir) -> bool {
    hir.properties().minimum_len() == Some(0)
}

/// How many capturing groups a PCRE2 pattern has, for `\10`.
fn count_groups(pattern: &[char]) -> usize {
    let starts = |i: usize, text: &str| {
        text.chars()
            .enumerate()
            .all(|(k, c)| pattern.get(i + k) == Some(&c))
    };
    let mut count = 0;
    let mut i = 0;
    while i < pattern.len() {
        let ch = pattern[i];
        if ch == '\\' {
            if starts(i, "\\Q") {
                i = (i + 2..pattern.len())
                    .find(|&j| starts(j, "\\E"))
                    .map_or(pattern.len(), |end| end + 2);
                continue;
            }
            i += 2;
            continue;
        }
        if ch == '[' {
            i += 1;
            if pattern.get(i) == Some(&'^') {
                i += 1;
            }
            if pattern.get(i) == Some(&']') {
                i += 1;
            }
            while i < pattern.len() && pattern[i] != ']' {
                i += if pattern[i] == '\\' { 2 } else { 1 };
            }
            i += 1;
            continue;
        }
        if ch == '(' {
            let named = (starts(i + 1, "?<") || starts(i + 1, "?'") || starts(i + 1, "?P<"))
                && !(starts(i + 1, "?<=") || starts(i + 1, "?<!"));
            if !(starts(i + 1, "?") || starts(i + 1, "*")) || named {
                count += 1;
            }
        }
        i += 1;
    }
    count
}

/// The group names a PCRE2 pattern defines anywhere.
fn named_groups(pattern: &[char]) -> Vec<String> {
    let mut names = Vec::new();
    for i in 0..pattern.len() {
        if pattern[i] != '(' || pattern.get(i + 1) != Some(&'?') {
            continue;
        }
        let (mut j, close) = match (pattern.get(i + 2), pattern.get(i + 3)) {
            (Some('P'), Some('<')) => (i + 4, '>'),
            (Some('<'), _) => (i + 3, '>'),
            (Some('\''), _) => (i + 3, '\''),
            _ => continue,
        };
        if !pattern.get(j).copied().is_some_and(is_name_start) {
            continue;
        }
        let begin = j;
        while j < pattern.len() && is_name_char(pattern[j]) {
            j += 1;
        }
        if pattern.get(j) == Some(&close) {
            names.push(pattern[begin..j].iter().collect());
        }
    }
    names
}

/// An inline option group that could change case sensitivity (or, with
/// `x`, what the text of the pattern is).
fn has_inline_case(pattern: &[char]) -> bool {
    (0..pattern.len()).any(|i| {
        if pattern[i] != '(' || pattern.get(i + 1) != Some(&'?') {
            return false;
        }
        let mut j = i + 2;
        let mut last = None;
        while let Some(&c) = pattern.get(j) {
            if c.is_ascii_alphabetic() || c == '^' || c == '-' {
                last = Some(c);
                if c == 'i' || c == '^' {
                    return true;
                }
                j += 1;
            } else {
                break;
            }
        }
        matches!(last, Some('i') | Some('^'))
    })
}

/// A set the pattern names that case folding leaves alone (a type escape,
/// a property, a word boundary or a POSIX class), so the whole pattern
/// cannot fold outside the translation.
fn has_fixed_set(pattern: &[char]) -> bool {
    pattern
        .windows(2)
        .any(|pair| (pair[0] == '\\' && "dDsSwWhHvVpPbB".contains(pair[1])) || pair == ['[', ':'])
}

/// The first sequence of `pattern` that is not UTF-8, worded as PCRE2's
/// check of a UTF pattern words it.
pub(crate) fn utf8_error(pattern: &[u8]) -> Option<String> {
    let mut at = 0;
    while at < pattern.len() {
        let lead = pattern[at];
        at += 1;
        if lead < 0x80 {
            continue;
        }
        if lead < 0xC0 {
            return Some("UTF-8 error: isolated byte with 0x80 bit set".into());
        }
        if lead >= 0xFE {
            return Some("UTF-8 error: illegal byte (0xfe or 0xff)".into());
        }
        let extra = match lead {
            0xC0..=0xDF => 1,
            0xE0..=0xEF => 2,
            0xF0..=0xF7 => 3,
            0xF8..=0xFB => 4,
            _ => 5,
        };
        let left = pattern.len() - at;
        if left < extra {
            let missing = extra - left;
            let plural = if missing == 1 { "" } else { "s" };
            return Some(format!(
                "UTF-8 error: {missing} byte{plural} missing at end"
            ));
        }
        let tail = &pattern[at..at + extra];
        if let Some(k) = tail.iter().position(|&b| b & 0xC0 != 0x80) {
            return Some(format!("UTF-8 error: byte {} top bits not 0x80", k + 2));
        }
        let second = tail[0];
        let overlong = match extra {
            1 => lead & 0x3E == 0,
            2 => lead == 0xE0 && second & 0x20 == 0,
            3 => lead == 0xF0 && second & 0x30 == 0,
            4 => lead == 0xF8 && second & 0x38 == 0,
            _ => lead == 0xFC && second & 0x3C == 0,
        };
        if overlong {
            return Some(format!("UTF-8 error: overlong {}-byte sequence", extra + 1));
        }
        match extra {
            2 if lead == 0xED && second >= 0xA0 => {
                return Some("UTF-8 error: code points 0xd800-0xdfff are not defined".into());
            }
            3 if lead > 0xF4 || (lead == 0xF4 && second > 0x8F) => {
                return Some(
                    "UTF-8 error: code points greater than 0x10ffff are not defined".into(),
                );
            }
            4 => return Some("UTF-8 error: 5-byte character is not allowed (RFC 3629)".into()),
            5 => return Some("UTF-8 error: 6-byte character is not allowed (RFC 3629)".into()),
            _ => {}
        }
        at += extra;
    }
    None
}

/// Translate a PCRE2 pattern, given as the characters PCRE2 reads.
pub(crate) fn translate(pattern: &[char], mode: Mode) -> Result<Translated, PcreError> {
    let flags = Flags {
        i: mode.ignore_case,
        m: mode.multi_line,
        s: mode.dotall,
        ..Flags::default()
    };
    let folded = mode.ignore_case && !has_inline_case(pattern) && !has_fixed_set(pattern);
    let mut translator = Translator::new(pattern.to_vec(), mode, flags);
    translator.folded = folded;
    let mut translated = translator.translate()?;
    translated.fold = folded;
    Ok(translated)
}

/// The source fancy-regex compiles: the translation, folded throughout
/// when it asks. Where a match cannot say that its attempt began inside a
/// CRLF, the pattern refuses to begin there.
pub(crate) fn source(translated: &Translated, whole_line: bool) -> String {
    let fold = if translated.fold { "(?i)" } else { "" };
    if whole_line {
        format!("{fold}^(?:{})\\z", translated.source)
    } else if translated.whole_crlf && translated.keeps {
        format!("{fold}{OUTSIDE_CRLF}(?:{})", translated.source)
    } else {
        format!("{fold}{}", translated.source)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn chars(text: &str) -> Vec<char> {
        text.chars().collect()
    }

    fn err(pattern: &str) -> (String, usize) {
        let error = translate(&chars(pattern), Mode::default())
            .err()
            .expect("a refusal");
        (error.message, error.offset)
    }

    #[test]
    fn refusals_keep_pcre2_wording_and_offsets() {
        assert_eq!(err("a("), (MISSING_PAREN.into(), 2));
        assert_eq!(err("a)"), (UNMATCHED_PAREN.into(), 1));
        assert_eq!(err("[a"), (MISSING_BRACKET.into(), 2));
        assert_eq!(err("*a"), (NOTHING_TO_REPEAT.into(), 0));
        assert_eq!(err("a{3,2}"), (QUANTIFIER_ORDER.into(), 5));
        assert_eq!(err("(?<=a+)b"), (LOOKBEHIND_UNLIMITED.into(), 0));
        assert_eq!(err("\\2(a)"), (NO_SUBPATTERN.into(), 1));
        assert_eq!(
            err("(?|a)").0,
            "(?| branch reset is not supported in mirage"
        );
    }

    #[test]
    fn a_quantifier_takes_the_last_letter_of_a_run() {
        for (pattern, plain) in [
            ("abc*d", "abc*d"),
            ("ab(?#c)*d", "ab*d"),
            ("ab\\E+d", "ab+d"),
            ("abc{2}de", "abc{2}de"),
            ("ab|cd?", "ab|cd?"),
            ("(?x) a b * c", "ab*c"),
            ("a\\.b", "a\\.b"),
        ] {
            let translated = translate(&chars(pattern), Mode::default()).unwrap();
            assert_eq!(translated.regular, plain, "{pattern}");
            let parsed = regex_syntax::parse(plain).unwrap();
            assert_eq!(translated.hir.to_string(), parsed.to_string(), "{pattern}");
        }
    }

    /// The bytes one of each takes in `grep -P` and in `rg -P`, by how many
    /// of them those take.
    #[test]
    fn a_pattern_is_as_large_as_pcre2_compiles_it() {
        let exact = [
            ("a", 2, 2),
            ("abcdef", 12, 12),
            ("a*", 2, 2),
            ("[a-z]", 33, 33),
            ("[a-z]*", 34, 34),
            ("[abc]", 33, 33),
            ("[^a]", 2, 2),
            ("[^a-z]", 33, 33),
            (".", 1, 1),
            (".*", 2, 2),
            (r"\w", 1, 3),
            (r"\w*", 2, 4),
            (r"\d", 1, 3),
            (r"\s+", 2, 4),
            ("[[:alpha:]]", 33, 8),
            ("(ab)", 12, 12),
            ("(?:ab)", 10, 10),
            ("^a", 3, 3),
            ("a$", 3, 3),
            ("é", 3, 3),
            ("[é-ü]", 33, 33),
            ("[aé]", 33, 33),
            (r"\p{L}", 3, 3),
            ("(?i)ab", 4, 4),
            ("(?=ab)", 10, 10),
            ("a{3}", 4, 4),
            ("a{2,5}", 8, 8),
            ("(?:ab){3}", 30, 30),
            ("(?:ab){2,5}", 65, 65),
            (r"(ab)\1", 14, 14),
            ("a{0,250}", 4, 4),
            (r"\x{2603}", 4, 4),
            ("[aA]", 2, 2),
            ("[ab]", 33, 33),
            ("[é]", 3, 3),
            ("[^é]", 3, 3),
            ("(?i)a", 2, 2),
            ("(?i)[ab]", 33, 33),
            ("[ж]", 3, 3),
            ("[^ж]", 3, 3),
            (r"[\d]", 33, 8),
            (r"[^\w]", 33, 8),
            (r"\h", 1, 1),
            (r"\R", 1, 1),
            (r"a\z", 3, 3),
            (r"\Ba", 3, 3),
            (r"a\K", 3, 3),
            ("(?>ab)", 10, 10),
            ("(?:a|b)", 13, 13),
            ("(?:a|b)*", 14, 14),
            ("(?:ab)+", 10, 10),
            ("(?:ab)?", 11, 11),
            ("(?:ab)*", 11, 11),
            ("(?:ab){0,3}", 45, 45),
            ("(?:ab){2,}", 20, 20),
            ("(?:ab){0}", 11, 11),
            ("(ab){3}", 36, 36),
            ("[a-z]{3}", 38, 38),
            ("[a-z]{2,5}", 38, 38),
            (r"\w{2,5}", 8, 12),
            (r"\w{2,}", 6, 10),
            (".{0,250}", 4, 4),
            (".*?", 2, 2),
            ("a{3,}", 6, 6),
            ("a{0}", 2, 2),
            ("a{1}", 2, 2),
            ("(?i)é", 3, 3),
            (r"\Q.\E", 2, 2),
            (r"(a)(?:\1)", 18, 18),
            ("()", 8, 8),
            ("(?:)", 6, 6),
            ("[]a]", 33, 33),
            (r"[\p{L}]", 8, 8),
            ("(?i)[^a]", 2, 2),
            ("[a-z]{1}", 33, 33),
            (r"\w{1}", 1, 3),
            (r"\w{0}", 1, 3),
            ("a{1,5}", 6, 6),
            (r"\w{1,5}", 5, 9),
            ("(ab){2,5}", 75, 75),
            ("(ab){0,3}", 51, 51),
            ("(?:|a)", 11, 11),
            (r"\p{Any}", 1, 1),
            (r"(ab)\1*", 14, 14),
            (r"(ab)\1{3}", 16, 16),
            (r"[^\d]", 33, 8),
            ("[[:digit:]]", 33, 8),
            ("(?i)[^é]", 3, 3),
            ("[a-z]{1,}", 34, 34),
            ("(?!)", 1, 1),
            ("(?:(?!)|a)", 12, 12),
        ];
        // These take more than is counted for them.
        let less = [
            (r"[\w-]", 33, 40),
            (r"\bab\b", 8, 8),
            ("(?i)k", 3, 3),
            ("[жш]", 11, 11),
            (r"[\x{400}-\x{450}]", 10, 10),
            (r"[\da-f]", 33, 40),
            (r"\ba", 4, 4),
            ("(?=a)*", 9, 9),
            ("(?i)[k]", 3, 3),
            ("(?i)[^k]", 3, 3),
            ("[kK]", 33, 33),
            ("[^aA]", 33, 33),
            ("(?i)[ak]", 41, 41),
            ("[aa]", 33, 33),
            (r"[\s\S]", 1, 11),
        ];
        let counted = |shape: Vec<char>, unicode, bytes| {
            let mode = Mode {
                unicode,
                bytes,
                ..Mode::default()
            };
            let mut translator = Translator::new(shape, mode, Flags::default());
            while translator.pos < translator.src.len() {
                translator.step().unwrap();
            }
            translator.size - GROUP
        };
        let size = |shape: &str, unicode| counted(chars(shape), unicode, false);
        for (shape, grep, rg) in exact {
            assert_eq!(
                (size(shape, false), size(shape, true)),
                (grep, rg),
                "{shape}"
            );
        }
        // `grep -P` where a character is a byte.
        for (shape, grep) in [
            ("[^a]", 2),
            ("[^a-z]", 33),
            ("é", 4),
            ("(?i)[^a]", 2),
            ("(?i)[k]", 2),
            (r"\w{1,5}", 5),
            ("[é]", 33),
            ("[^é]", 33),
            (r"[\s\S]", 1),
            (r"(ab)\1*", 14),
        ] {
            let shape_of_bytes = shape.bytes().map(char::from).collect();
            assert_eq!(counted(shape_of_bytes, false, true), grep, "{shape}");
        }
        for (shape, grep, rg) in less {
            let counted = (size(shape, false), size(shape, true));
            assert!(counted.0 <= grep && counted.1 <= rg, "{shape}: {counted:?}");
        }
    }

    #[test]
    fn a_pattern_is_refused_where_pcre2_finds_it_too_large() {
        for (shape, most) in [("a", 13_106), ("abcdef", 4_368), ("[a-z]*", 1_771)] {
            let of = |count| vec![shape; count].join("|");
            assert!(
                translate(&chars(&of(most)), Mode::default()).is_ok(),
                "{shape}"
            );
            let more = of(most + 1);
            assert_eq!(err(&more), (TOO_LARGE.into(), more.len()), "{shape}");
        }
        for (count, message) in [(32_765, NO_SUBPATTERN), (32_766, TOO_LARGE)] {
            let pattern = format!(r"(?:{}\1)", "a".repeat(count));
            assert_eq!(err(&pattern).0, message);
        }
    }

    /// What `rg -P` refuses each with, and at the `!`. `A` stands for 20,000
    /// letters, and `H` for half as many.
    #[test]
    fn a_pattern_is_refused_for_what_pcre2_finds_first() {
        for (message, shapes) in [
            (
                TOO_LARGE,
                &[
                    "AA!",
                    "A|A!",
                    "AA|b!",
                    "A|A|b!",
                    "A|A|b|c!",
                    "(?:A|A|b){2}!",
                    "(?=A|A|b)c!",
                ][..],
            ),
            (
                TOO_LARGE,
                &[
                    r"A|A\|!",
                    "A|A[|]!",
                    "A|A(?#|)!",
                    r"A|A\Q|\E!",
                    "(?:ab|cd){0,60000}!",
                ],
            ),
            (
                TOO_LARGE,
                &[
                    r"AA\1!",
                    r"AA\8!",
                    r"AA\88!",
                    r"AA\2(b)!",
                    r"AA\g{1}!",
                    r"AA\k<n>!",
                    "AA(?P=n)!",
                ],
            ),
            (
                TOO_LARGE,
                &[
                    r"A|A|\1!",
                    r"(?:AA)\1!",
                    r"(?:A)(?:A)\1!",
                    r"(?:a{3}){20000}\1!",
                ],
            ),
            (
                NO_SUBPATTERN,
                &[
                    r"\!1AA",
                    r"\k<!n>AA",
                    r"HHH(?:H\!1)",
                    r"HHH(?:H\k<!n>)H",
                    r"A|\!1|A|b",
                ],
            ),
            (
                NO_SUBPATTERN,
                &[
                    r"(?:aaaa\!1){20000}",
                    r"a\8!8",
                    r"\8!1(a)",
                    r"\!1\k<n>",
                    r"\k<!n>\1",
                ],
            ),
            (
                MISSING_PAREN,
                &["AA(!", r"AA\1(!", r"\1(!", r"\88(!", r"\k<n>(!"],
            ),
            (
                MISSING_PAREN,
                &["((((a{60000}){60000}){60000}){60000}){60000}|(!"],
            ),
            (QUANTIFIER_ORDER, &[r"AA\8{2,1!}", r"AA\k<n>{2,1!}"]),
        ] {
            for shape in shapes {
                let full = shape
                    .replace('A', &"a".repeat(20_000))
                    .replace('H', &"a".repeat(10_000));
                let at = full.find('!').expect("a place");
                assert_eq!(err(&full.replace('!', "")), (message.into(), at), "{shape}");
            }
        }
    }

    /// A deeper one would overflow the stack of what walks its groups.
    #[test]
    fn groups_nest_as_deep_as_pcre2_lets_them() {
        for open in ["(", "(?:", "(?:x|y", "(?=", "(?<!", "(?>", "(?i:"] {
            let nested = |depth: usize| format!("{}a{}", open.repeat(depth), ")".repeat(depth));
            assert!(translate(&chars(&nested(NESTED)), Mode::default()).is_ok());
            let opener = open.trim_end_matches("x|y").len();
            let at = open.len() * NESTED + opener;
            for depth in [NESTED + 1, 100_000] {
                assert_eq!(err(&nested(depth)), (TOO_DEEP.into(), at), "{open}");
            }
        }
    }

    #[test]
    fn group_counting_skips_lookarounds_and_classes() {
        assert_eq!(count_groups(&chars("(a)(?:b)(?<n>c)(?<=d)[(]\\(")), 2);
    }

    #[test]
    fn a_caseless_line_without_inline_options_folds_throughout() {
        let mode = Mode {
            ignore_case: true,
            ..Mode::default()
        };
        let translated = translate(&chars("ab"), mode).unwrap();
        assert!(translated.fold);
        assert_eq!(source(&translated, false), "(?i)ab");
        assert_eq!(source(&translated, true), "(?i)^(?:ab)\\z");
    }

    #[test]
    fn a_caseless_line_keeps_its_letters_in_the_regular_reading() {
        let caseless = Mode {
            ignore_case: true,
            ..Mode::default()
        };
        let translated = translate(&chars("gamma\\s+delta"), caseless).unwrap();
        assert!(!translated.fold);
        assert!(
            translated.regular.starts_with("gamma"),
            "{}",
            translated.regular
        );
        assert!(
            translated.regular.ends_with("delta"),
            "{}",
            translated.regular
        );
        let inline = translate(&chars("(?i)gamma"), Mode::default()).unwrap();
        assert_eq!(inline.regular, ".....");
    }

    #[test]
    fn lookarounds_and_back_references_leave_the_regular_reading() {
        let translated = translate(&chars("(?<=x)(ab)\\1(?=y)"), Mode::default()).unwrap();
        assert_eq!(translated.regular, "(ab).*");
        assert_eq!(translated.source, "(?<=x)(ab)(?:\\1)(?=y)");
    }
}
