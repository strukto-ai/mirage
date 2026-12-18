/// One unit of a pattern or subject: a character, or a byte that is no
/// part of one (every byte is a unit of its own outside a UTF-8 locale).
#[derive(Clone, Copy, PartialEq, Eq, Debug, Hash)]
pub(crate) enum Unit {
    Char(char),
    Byte(u8),
}

impl Unit {
    /// The unit's ordinal for ranges: a code point, or a byte's value.
    pub(crate) fn ordinal(self) -> u32 {
        match self {
            Unit::Char(c) => u32::from(c),
            Unit::Byte(b) => u32::from(b),
        }
    }

    pub(crate) fn ascii(self) -> Option<u8> {
        match self {
            Unit::Char(c) if c.is_ascii() => u8::try_from(c).ok(),
            Unit::Byte(b) if b.is_ascii() => Some(b),
            _ => None,
        }
    }

    fn is(self, c: u8) -> bool {
        self.ascii() == Some(c)
    }
}

/// The units of `bytes`: characters under UTF-8, with a byte no character
/// owns kept as itself; bytes otherwise.
pub(crate) fn units(bytes: &[u8], utf8: bool) -> Vec<Unit> {
    if !utf8 {
        return bytes.iter().map(|&b| Unit::Byte(b)).collect();
    }
    let mut out = Vec::with_capacity(bytes.len());
    let mut rest = bytes;
    while !rest.is_empty() {
        match std::str::from_utf8(rest) {
            Ok(text) => {
                out.extend(text.chars().map(Unit::Char));
                break;
            }
            Err(err) => {
                let (valid, after) = rest.split_at(err.valid_up_to());
                out.extend(
                    std::str::from_utf8(valid)
                        .unwrap_or_default()
                        .chars()
                        .map(Unit::Char),
                );
                let bad = err.error_len().unwrap_or(after.len());
                out.extend(after[..bad].iter().map(|&b| Unit::Byte(b)));
                rest = &after[bad..];
            }
        }
    }
    out
}

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub(crate) enum Class {
    Alnum,
    Alpha,
    Blank,
    Cntrl,
    Digit,
    Graph,
    Lower,
    Print,
    Punct,
    Space,
    Upper,
    Xdigit,
}

impl Class {
    fn named(name: &[Unit]) -> Option<Class> {
        let name: Vec<u8> = name.iter().map(|u| u.ascii()).collect::<Option<_>>()?;
        Some(match name.as_slice() {
            b"alnum" => Class::Alnum,
            b"alpha" => Class::Alpha,
            b"blank" => Class::Blank,
            b"cntrl" => Class::Cntrl,
            b"digit" => Class::Digit,
            b"graph" => Class::Graph,
            b"lower" => Class::Lower,
            b"print" => Class::Print,
            b"punct" => Class::Punct,
            b"space" => Class::Space,
            b"upper" => Class::Upper,
            b"xdigit" => Class::Xdigit,
            _ => return None,
        })
    }

    /// The class's ASCII members as inclusive byte ranges. Classes are the
    /// C locale's in a UTF-8 locale too.
    pub(crate) fn ranges(self) -> &'static [(u8, u8)] {
        match self {
            Class::Alnum => &[(b'0', b'9'), (b'A', b'Z'), (b'a', b'z')],
            Class::Alpha => &[(b'A', b'Z'), (b'a', b'z')],
            Class::Blank => &[(b'\t', b'\t'), (b' ', b' ')],
            Class::Cntrl => &[(0, 0x1F), (0x7F, 0x7F)],
            Class::Digit => &[(b'0', b'9')],
            Class::Graph => &[(b'!', b'~')],
            Class::Lower => &[(b'a', b'z')],
            Class::Print => &[(b' ', b'~')],
            Class::Punct => &[(b'!', b'/'), (b':', b'@'), (b'[', b'`'), (b'{', b'~')],
            Class::Space => &[(b'\t', b'\r'), (b' ', b' ')],
            Class::Upper => &[(b'A', b'Z')],
            Class::Xdigit => &[(b'0', b'9'), (b'A', b'F'), (b'a', b'f')],
        }
    }
}

#[derive(Clone, PartialEq, Eq, Debug)]
pub(crate) enum Item {
    Unit(Unit),
    Range(Unit, Unit),
    Class(Class),
}

/// A bracket expression, or one of the escapes that stand for one.
#[derive(Clone, PartialEq, Eq, Debug)]
pub(crate) struct Set {
    pub(crate) negated: bool,
    pub(crate) items: Vec<Item>,
    /// Written as a bracket expression, not as `\w \W \s \S`: only a
    /// negated bracket expression leaves out the newline under multi-line
    /// matching.
    pub(crate) bracket: bool,
}

impl Set {
    /// `\w`: the underscore is the unit the subject holds, a character
    /// under UTF-8 and a byte otherwise.
    fn word(negated: bool, utf8: bool) -> Set {
        let underscore = if utf8 {
            Unit::Char('_')
        } else {
            Unit::Byte(b'_')
        };
        Set {
            negated,
            items: vec![Item::Class(Class::Alnum), Item::Unit(underscore)],
            bracket: false,
        }
    }

    fn space(negated: bool) -> Set {
        Set {
            negated,
            items: vec![Item::Class(Class::Space)],
            bracket: false,
        }
    }
}

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub(crate) enum Look {
    /// `^`: the start of the record, or of a line under multi-line
    /// matching.
    Start,
    /// `$`: the end of the record, or of a line.
    End,
    /// A `$` of a pattern with groups, under a search that places them:
    /// regexec then holds it to the end of the subject even before a
    /// newline the match goes on to consume.
    GroupedEnd,
    /// `` \` ``: the start of the whole subject.
    SubjectStart,
    /// `\'`: the end of the whole subject.
    SubjectEnd,
    Word,
    NotWord,
    WordStart,
    WordEnd,
}

#[derive(Clone, PartialEq, Eq, Debug)]
pub(crate) enum Ast {
    Empty,
    Unit(Unit),
    Any,
    Set(Set),
    Look(Look),
    Group(usize, Box<Ast>),
    Backref(usize),
    Repeat(Box<Ast>, u32, Option<u32>),
    Concat(Vec<Ast>),
    Alternate(Vec<Ast>),
}

impl Ast {
    pub(crate) fn has_backref(&self) -> bool {
        self.any(&|ast| matches!(ast, Ast::Backref(_)))
    }

    /// Whether `\b \B \< \>` appear.
    pub(crate) fn has_word_look(&self) -> bool {
        self.any(&|ast| {
            matches!(
                ast,
                Ast::Look(Look::Word | Look::NotWord | Look::WordStart | Look::WordEnd)
            )
        })
    }

    /// Whether every `^` can only stand where a match starts and every
    /// `$` only where one ends: elsewhere regcomp's anchors read the
    /// newlines the match consumes, which the automata cannot see.
    pub(crate) fn anchors_at_edges(&self) -> bool {
        self.edges(true, true)
    }

    /// The expression with each `$` a `GroupedEnd`, as a search that
    /// places groups reads a pattern that has any.
    pub(crate) fn held_ends(&self) -> Ast {
        match self {
            Ast::Look(Look::End) => Ast::Look(Look::GroupedEnd),
            Ast::Group(group, inner) => Ast::Group(*group, Box::new(inner.held_ends())),
            Ast::Repeat(inner, min, max) => Ast::Repeat(Box::new(inner.held_ends()), *min, *max),
            Ast::Concat(items) => Ast::Concat(items.iter().map(Ast::held_ends).collect()),
            Ast::Alternate(items) => Ast::Alternate(items.iter().map(Ast::held_ends).collect()),
            other => other.clone(),
        }
    }

    fn zero_width(&self) -> bool {
        match self {
            Ast::Empty | Ast::Look(_) => true,
            Ast::Group(_, inner) => inner.zero_width(),
            Ast::Concat(items) => items.iter().all(Ast::zero_width),
            _ => false,
        }
    }

    fn edges(&self, first: bool, last: bool) -> bool {
        match self {
            Ast::Look(Look::Start) => first,
            Ast::Look(Look::End | Look::GroupedEnd) => last,
            Ast::Group(_, inner) => inner.edges(first, last),
            Ast::Repeat(inner, _, _) => inner.edges(false, false),
            Ast::Alternate(items) => items.iter().all(|item| item.edges(first, last)),
            Ast::Concat(items) => items.iter().enumerate().all(|(i, item)| {
                item.edges(
                    first && items[..i].iter().all(Ast::zero_width),
                    last && items[i + 1..].iter().all(Ast::zero_width),
                )
            }),
            _ => true,
        }
    }

    /// Whether any unit the expression spells, in or out of a set,
    /// passes `test`.
    pub(crate) fn any_unit(&self, test: &dyn Fn(Unit) -> bool) -> bool {
        self.any(&|ast| match ast {
            Ast::Unit(unit) => test(*unit),
            Ast::Set(set) => set.items.iter().any(|item| match *item {
                Item::Unit(unit) => test(unit),
                Item::Range(low, high) => test(low) || test(high),
                Item::Class(_) => false,
            }),
            _ => false,
        })
    }

    fn any(&self, test: &dyn Fn(&Ast) -> bool) -> bool {
        test(self)
            || match self {
                Ast::Group(_, inner) | Ast::Repeat(inner, _, _) => inner.any(test),
                Ast::Concat(items) | Ast::Alternate(items) => {
                    items.iter().any(|item| item.any(test))
                }
                _ => false,
            }
    }
}

/// Which program's reading of a pattern: they share POSIX's syntax and
/// GNU's extensions, and differ in what they refuse.
#[derive(Clone, Copy, PartialEq, Eq, Debug, serde::Deserialize)]
#[serde(rename_all = "lowercase")]
pub(crate) enum Dialect {
    /// GNU grep 3.11: an extended operator with nothing to repeat is
    /// dropped with a warning, and a malformed interval is text.
    Grep,
    /// GNU sed 4.9: an operator with nothing to repeat is refused in an
    /// extended expression, and in a basic one a `*` or an interval may
    /// not follow another repetition.
    Sed,
    /// sed 4.9 under --posix: Sed's rules without its extensions, so
    /// `\+`, `\?`, `\|` and the letter escapes (`\w`, `\<`, `\b`, ...)
    /// each stand for their character.
    SedPosix,
    /// What expr, nl, bash's `=~` and git read: a basic expression refuses
    /// nothing grep reads as text and takes an inverted range as empty.
    Posix,
    /// awk's dynamic and literal expressions: an escape spells a byte as
    /// in a string (`\n`, octal, `\x`), inside a bracket expression too;
    /// `\y` is a word boundary, `\d` a digit, `\A` and `\Z` the subject's
    /// edges; a malformed interval is text, an unmatched `)` refused.
    Awk,
    /// GNU tac 9.7's -r, Emacs's syntax over a basic expression: `+` and
    /// `?` repeat and `\+`, `\?`, `\{` are text, there are no intervals
    /// and no `[:class:]`, an inverted range is empty, and a negated set
    /// matches a newline that `.` does not.
    Emacs,
}

// The refusals, worded as GNU grep prints them after `grep: `.
pub(crate) const UNMATCHED_OPEN: &str = "Unmatched ( or \\(";
pub(crate) const UNMATCHED_CLOSE: &str = "Unmatched ) or \\)";
pub(crate) const UNMATCHED_BRACE: &str = "Unmatched \\{";
pub(crate) const UNMATCHED_BRACKET: &str = "Unmatched [, [^, [:, [., or [=";
pub(crate) const INVALID_PATTERN: &str = "Invalid regular expression";
pub(crate) const TRAILING_BACKSLASH: &str = "Trailing backslash";
pub(crate) const BAD_CLASS: &str = "Invalid character class name";
pub(crate) const BAD_COLLATION: &str = "Invalid collation character";
pub(crate) const BAD_INTERVAL: &str = "Invalid content of \\{\\}";
pub(crate) const BAD_BACKREF: &str = "Invalid back reference";
pub(crate) const BAD_RANGE: &str = "Invalid range end";
pub(crate) const TOO_BIG: &str = "Regular expression too big";
pub(crate) const INVALID_PRECEDING: &str = "Invalid preceding regular expression";
pub(crate) const COLON_CLASS: &str = "character class syntax is [[:space:]], not [:space:]";
/// GNU's refusal of a pattern nested past what its stack holds (grep 3.11
/// takes 5,000 nested groups and refuses 20,000).
pub(crate) const STACK_OVERFLOW: &str = "stack overflow";

/// The deepest a pattern's groups, alternatives and repetitions may nest,
/// regex-syntax's own default: every walk of the tree, ours and the
/// automata compiler's, recurses, and a wasm build has a 1 MiB stack.
const NEST_LIMIT: usize = 250;

fn nested(depth: usize) -> Result<usize, &'static str> {
    if depth > NEST_LIMIT {
        Err(STACK_OVERFLOW)
    } else {
        Ok(depth)
    }
}

/// The largest count an interval takes.
const DUP_MAX: u32 = 0x7FFF;

pub(crate) struct Parsed {
    pub(crate) ast: Ast,
    /// How -o reads an extended expression when that differs from how
    /// lines are selected. GNU 3.11 reads three constructs two ways:
    /// selecting lines it drops a leading interval whole, closes a group
    /// right after a dropped operator, and lets an operator make an
    /// anchor optional; for -o (and for refusing the pattern) it drops a
    /// leading `{` alone, takes that `)` as a literal, and ignores an
    /// operator on an anchor. So `{1}a` prints `1}a`, `(?)` is
    /// `Unmatched ( or \(`, and `a$*` selects `ab` but prints nothing
    /// from it.
    pub(crate) extents: Option<Ast>,
    /// What GNU grep warns about the expression, without `grep: warning: `.
    pub(crate) warnings: Vec<&'static str>,
    /// How many groups the expression opens.
    pub(crate) groups: usize,
}

/// Parse one expression: POSIX basic or extended, with the extensions GNU
/// reads (`\w \W \s \S \b \B \< \> \` \'`, back-references in both
/// syntaxes, `\| \+ \?` in a basic one and `{,n}` intervals). Where POSIX
/// leaves a construct open, the choice is the one `dialect`'s program
/// shows.
pub(crate) fn parse(
    pattern: &[u8],
    extended: bool,
    utf8: bool,
    dialect: Dialect,
) -> Result<Parsed, &'static str> {
    let units = units(pattern, utf8);
    let mut parser = Parser::new(&units, extended, utf8, dialect, false);
    let ast = parser.whole()?;
    let extents = if extended && dialect == Dialect::Grep {
        let printed = Parser::new(&units, extended, utf8, dialect, true).whole()?;
        (printed != ast).then_some(printed)
    } else {
        None
    };
    Ok(Parsed {
        ast,
        extents,
        warnings: parser.warnings,
        groups: parser.groups,
    })
}

/// A fixed string's units, each one matched as itself.
pub(crate) fn literal(pattern: &[u8], utf8: bool) -> Ast {
    let mut items: Vec<Ast> = units(pattern, utf8).into_iter().map(Ast::Unit).collect();
    match items.len() {
        0 => Ast::Empty,
        1 => items.pop().unwrap_or(Ast::Empty),
        _ => Ast::Concat(items),
    }
}

enum Interval {
    Valid {
        min: u32,
        max: Option<u32>,
        end: usize,
    },
    Literal,
}

struct Parser<'a> {
    units: &'a [Unit],
    pos: usize,
    extended: bool,
    utf8: bool,
    dialect: Dialect,
    /// Read the expression as -o does (see `Parsed::extents`).
    as_printed: bool,
    groups: usize,
    closed: Vec<bool>,
    // A group an earlier alternative of an open alternation holds: a
    // back-reference cannot reach it until the alternation ends.
    hidden: Vec<bool>,
    depth: usize,
    warnings: Vec<&'static str>,
}

impl<'a> Parser<'a> {
    fn new(
        units: &'a [Unit],
        extended: bool,
        utf8: bool,
        dialect: Dialect,
        as_printed: bool,
    ) -> Self {
        Parser {
            units,
            pos: 0,
            extended,
            utf8,
            dialect,
            as_printed,
            groups: 0,
            closed: vec![false],
            hidden: vec![false],
            depth: 0,
            warnings: Vec::new(),
        }
    }

    fn whole(&mut self) -> Result<Ast, &'static str> {
        let (ast, _) = self.alternation()?;
        if self.pos < self.units.len() {
            // Only a `)` with no group open stops the top level early.
            return Err(UNMATCHED_CLOSE);
        }
        Ok(ast)
    }

    fn peek(&self, at: usize) -> Option<Unit> {
        self.units.get(at).copied()
    }

    fn is(&self, at: usize, c: u8) -> bool {
        self.peek(at).is_some_and(|u| u.is(c))
    }

    fn escaped(&self, at: usize, c: u8) -> bool {
        self.is(at, b'\\') && self.is(at + 1, c)
    }

    /// Whether the extensions to the standard operators and escapes hold.
    fn extensions(&self) -> bool {
        self.dialect != Dialect::SedPosix
    }

    fn at_alternation(&self) -> bool {
        if self.extended {
            self.is(self.pos, b'|')
        } else {
            self.extensions() && self.escaped(self.pos, b'|')
        }
    }

    fn at_close(&self) -> bool {
        if self.depth == 0 {
            // sed alone refuses an extended `)` that closes nothing; grep
            // and awk read it as text.
            return self.extended
                && matches!(self.dialect, Dialect::Sed | Dialect::SedPosix)
                && self.is(self.pos, b')');
        }
        if self.extended {
            self.is(self.pos, b')')
        } else {
            self.escaped(self.pos, b')')
        }
    }

    /// An alternation and how deep its tree goes, as every parsing step
    /// below returns.
    fn alternation(&mut self) -> Result<(Ast, usize), &'static str> {
        let before = self.groups;
        let mut hid = Vec::new();
        let (first, mut depth) = self.branch()?;
        let mut branches = vec![first];
        while self.at_alternation() {
            self.pos += if self.extended { 1 } else { 2 };
            for group in before + 1..=self.groups {
                if !self.hidden[group] {
                    self.hidden[group] = true;
                    hid.push(group);
                }
            }
            let (branch, deep) = self.branch()?;
            branches.push(branch);
            depth = depth.max(deep);
        }
        for group in hid {
            self.hidden[group] = false;
        }
        Ok(if branches.len() == 1 {
            (branches.pop().unwrap_or(Ast::Empty), depth)
        } else {
            (Ast::Alternate(branches), nested(depth + 1)?)
        })
    }

    fn branch(&mut self) -> Result<(Ast, usize), &'static str> {
        let mut items: Vec<Ast> = Vec::new();
        let mut depth = 1;
        // As -o reads it, a `)` right after a dropped operator is text.
        let mut literal_close = false;
        while self.pos < self.units.len() && !self.at_alternation() {
            if std::mem::take(&mut literal_close) && self.is(self.pos, b')') {
                self.pos += 1;
                items.push(Ast::Unit(self.units[self.pos - 1]));
                continue;
            }
            if self.at_close() {
                break;
            }
            if !self.extended && self.escaped(self.pos, b')') {
                return Err(UNMATCHED_CLOSE);
            }
            // Nothing to repeat: the branch's start, or for grep only
            // anchors before (a basic expression's `^` alone); regcomp
            // repeats no anchor at all.
            let bare = if self.dialect != Dialect::Grep {
                items.is_empty() || matches!(items.last(), Some(Ast::Look(_)))
            } else if self.extended {
                items.iter().all(|item| matches!(item, Ast::Look(_)))
            } else {
                items.is_empty()
                    || matches!(
                        items.last(),
                        Some(Ast::Look(Look::Start | Look::SubjectStart))
                    )
            };
            if bare {
                let at = self.pos;
                if self.leading_operator()? {
                    literal_close = self.as_printed && !self.is(at, b'{');
                    continue;
                }
            }
            let (atom, deep) = self.atom(items.is_empty(), bare)?;
            // A leading anchor leaves the operator after it to the next
            // round, which finds nothing to repeat.
            let leading = match atom {
                Ast::Look(_) if self.dialect != Dialect::Grep => true,
                Ast::Look(Look::Start | Look::SubjectStart) => bare,
                Ast::Look(_) => bare && self.extended,
                _ => false,
            };
            let (atom, deep) = if leading {
                (atom, deep)
            } else {
                self.operators(atom, deep)?
            };
            items.push(atom);
            depth = depth.max(deep);
        }
        Ok(match items.len() {
            0 => (Ast::Empty, 1),
            1 => (items.pop().unwrap_or(Ast::Empty), depth),
            _ => (Ast::Concat(items), nested(depth + 1)?),
        })
    }

    /// A repetition operator with nothing before it. An extended one is
    /// dropped with GNU's warning; a basic one is a literal, which
    /// `atom` reads. True when one was dropped.
    fn leading_operator(&mut self) -> Result<bool, &'static str> {
        let Some(unit) = self.peek(self.pos) else {
            return Ok(false);
        };
        if !self.extended {
            // sed refuses a basic interval with nothing to repeat.
            if matches!(self.dialect, Dialect::Sed | Dialect::SedPosix)
                && self.escaped(self.pos, b'{')
            {
                return Err(INVALID_PRECEDING);
            }
            return Ok(false);
        }
        if self.dialect == Dialect::Awk
            && unit.is(b'{')
            && matches!(self.extended_interval(self.pos)?, Interval::Literal)
        {
            return Ok(false);
        }
        if self.dialect != Dialect::Grep {
            return match unit.ascii() {
                Some(b'*' | b'+' | b'?' | b'{') => Err(INVALID_PRECEDING),
                _ => Ok(false),
            };
        }
        let warning = match unit.ascii() {
            Some(b'*') => "* at start of expression",
            Some(b'+') => "+ at start of expression",
            Some(b'?') => "? at start of expression",
            Some(b'{') if self.as_printed => {
                self.pos += 1;
                return Ok(true);
            }
            Some(b'{') => match self.extended_interval(self.pos)? {
                Interval::Valid { end, .. } => {
                    self.warnings.push("{...} at start of expression");
                    self.pos = end;
                    return Ok(true);
                }
                Interval::Literal => return Ok(false),
            },
            _ => return Ok(false),
        };
        self.warnings.push(warning);
        self.pos += 1;
        Ok(true)
    }

    /// One atom; `first` when it starts its branch, `bare` when nothing
    /// before it can be repeated.
    fn atom(&mut self, first: bool, bare: bool) -> Result<(Ast, usize), &'static str> {
        let unit = self.units[self.pos];
        self.pos += 1;
        let Some(c) = unit.ascii() else {
            return Ok((Ast::Unit(unit), 1));
        };
        Ok(match c {
            b'.' => (Ast::Any, 1),
            b'[' => (Ast::Set(self.bracket()?), 1),
            b'\\' => return self.escape(bare),
            b'(' if self.extended => self.group()?,
            b'^' if self.extended || first => (Ast::Look(Look::Start), 1),
            b'$' if self.extended || self.basic_end() => (Ast::Look(Look::End), 1),
            _ => (Ast::Unit(unit), 1),
        })
    }

    // A basic `$` anchors only at the end of its branch.
    fn basic_end(&self) -> bool {
        self.pos == self.units.len()
            || self.escaped(self.pos, b')')
            || (self.extensions() && self.escaped(self.pos, b'|'))
    }

    fn group(&mut self) -> Result<(Ast, usize), &'static str> {
        self.groups += 1;
        let index = self.groups;
        self.closed.push(false);
        self.hidden.push(false);
        self.depth += 1;
        // Refused before the parse recurses any deeper.
        nested(self.depth)?;
        let (inner, depth) = self.alternation()?;
        self.depth -= 1;
        let closed = if self.extended {
            self.is(self.pos, b')')
        } else {
            self.escaped(self.pos, b')')
        };
        if !closed {
            return Err(UNMATCHED_OPEN);
        }
        self.pos += if self.extended { 1 } else { 2 };
        self.closed[index] = true;
        Ok((Ast::Group(index, Box::new(inner)), nested(depth + 1)?))
    }

    fn escape(&mut self, bare: bool) -> Result<(Ast, usize), &'static str> {
        let Some(unit) = self.peek(self.pos) else {
            // Awk reads a trailing backslash as itself, as mawk does.
            if self.dialect == Dialect::Awk {
                return Ok((Ast::Unit(self.units[self.pos - 1]), 1));
            }
            return Err(TRAILING_BACKSLASH);
        };
        self.pos += 1;
        let Some(c) = unit.ascii() else {
            return Ok((Ast::Unit(unit), 1));
        };
        if c == b'(' && !self.extended {
            return self.group();
        }
        if self.dialect == Dialect::Awk {
            if let Some(byte) = self.awk_byte(c) {
                return Ok((Ast::Unit(Unit::Byte(byte)), 1));
            }
            let ast = match c {
                b'y' => Ast::Look(Look::Word),
                b'd' | b'D' => Ast::Set(Set {
                    negated: c == b'D',
                    items: vec![Item::Class(Class::Digit)],
                    bracket: false,
                }),
                b'A' => Ast::Look(Look::SubjectStart),
                b'Z' => Ast::Look(Look::SubjectEnd),
                b'8' | b'9' => Ast::Unit(unit),
                _ => return self.gnu_escape(unit, c, bare),
            };
            return Ok((ast, 1));
        }
        self.gnu_escape(unit, c, bare)
    }

    /// The byte an awk escape spells, the escape's letter or first digit
    /// already read: a C control escape, one to three octal digits, or
    /// `\x` and one or two hex digits.
    fn awk_byte(&mut self, c: u8) -> Option<u8> {
        let digit = |unit: Option<Unit>, radix: u32| {
            unit.and_then(Unit::ascii)
                .and_then(|d| char::from(d).to_digit(radix))
        };
        let (radix, mut value, most) = match c {
            b'a' => return Some(7),
            b'f' => return Some(12),
            b'n' => return Some(b'\n'),
            b'r' => return Some(b'\r'),
            b't' => return Some(b'\t'),
            b'v' => return Some(11),
            b'0'..=b'7' => (8, u32::from(c - b'0'), 2),
            b'x' if digit(self.peek(self.pos), 16).is_some() => (16, 0, 2),
            _ => return None,
        };
        for _ in 0..most {
            let Some(d) = digit(self.peek(self.pos), radix) else {
                break;
            };
            value = value * radix + d;
            self.pos += 1;
        }
        u8::try_from(value & 0xFF).ok()
    }

    fn gnu_escape(&mut self, unit: Unit, c: u8, bare: bool) -> Result<(Ast, usize), &'static str> {
        if !self.extensions() && b"wWsSbB<>`'".contains(&c) {
            return Ok((Ast::Unit(unit), 1));
        }
        Ok((
            match c {
                // Basic operators with nothing to repeat are their literals.
                b'{' | b'}' | b'+' | b'?'
                    if !self.extended && (bare || self.dialect == Dialect::Emacs) =>
                {
                    Ast::Unit(unit)
                }
                b'1'..=b'9' => {
                    let n = usize::from(c - b'0');
                    if n > self.groups || !self.closed[n] || self.hidden[n] {
                        return Err(BAD_BACKREF);
                    }
                    Ast::Backref(n)
                }
                b'w' => Ast::Set(Set::word(false, self.utf8)),
                b'W' => Ast::Set(Set::word(true, self.utf8)),
                b's' => Ast::Set(Set::space(false)),
                b'S' => Ast::Set(Set::space(true)),
                b'b' => Ast::Look(Look::Word),
                b'B' => Ast::Look(Look::NotWord),
                b'<' => Ast::Look(Look::WordStart),
                b'>' => Ast::Look(Look::WordEnd),
                b'`' => Ast::Look(Look::SubjectStart),
                b'\'' => Ast::Look(Look::SubjectEnd),
                _ => Ast::Unit(unit),
            },
            1,
        ))
    }

    fn operators(&mut self, mut atom: Ast, mut depth: usize) -> Result<(Ast, usize), &'static str> {
        let mut repeated = false;
        loop {
            // In sed's basic syntax a `*` or an interval may not follow
            // another repetition (`a**`, `a\{2\}*`); `\+` and `\?` may.
            if repeated
                && !self.extended
                && matches!(self.dialect, Dialect::Sed | Dialect::SedPosix)
                && (self.is(self.pos, b'*') || self.escaped(self.pos, b'{'))
            {
                return Err(INVALID_PRECEDING);
            }
            let (min, max, width) = if self.is(self.pos, b'*') {
                (0, None, 1)
            } else if self.dialect == Dialect::Emacs {
                match self.peek(self.pos).and_then(Unit::ascii) {
                    Some(b'+') => (1, None, 1),
                    Some(b'?') => (0, Some(1), 1),
                    _ => return Ok((atom, depth)),
                }
            } else if self.extended {
                match self.peek(self.pos).and_then(Unit::ascii) {
                    Some(b'+') => (1, None, 1),
                    Some(b'?') => (0, Some(1), 1),
                    Some(b'{') => match self.extended_interval(self.pos)? {
                        Interval::Valid { min, max, end } => (min, max, end - self.pos),
                        Interval::Literal => return Ok((atom, depth)),
                    },
                    _ => return Ok((atom, depth)),
                }
            } else if self.extensions() && self.escaped(self.pos, b'+') {
                (1, None, 2)
            } else if self.extensions() && self.escaped(self.pos, b'?') {
                (0, Some(1), 2)
            } else if self.escaped(self.pos, b'{') {
                let (min, max, end) = self.basic_interval(self.pos + 2)?;
                (min, max, end - self.pos)
            } else {
                return Ok((atom, depth));
            };
            self.pos += width;
            repeated = true;
            // As -o reads it, an operator leaves an anchor as it was.
            if !(self.as_printed && matches!(atom, Ast::Look(_))) {
                depth = nested(depth + 1)?;
                atom = Ast::Repeat(Box::new(atom), min, max);
            }
        }
    }

    fn digits(&self, mut at: usize) -> (Option<u32>, usize) {
        let mut value: Option<u32> = None;
        while let Some(d) = self
            .peek(at)
            .and_then(Unit::ascii)
            .filter(u8::is_ascii_digit)
        {
            let next = value
                .unwrap_or(0)
                .saturating_mul(10)
                .saturating_add(u32::from(d - b'0'));
            value = Some(next.min(DUP_MAX + 1));
            at += 1;
        }
        (value, at)
    }

    fn bounds(
        min: Option<u32>,
        max: Option<u32>,
        comma: bool,
    ) -> Result<(u32, Option<u32>), &'static str> {
        let low = min.unwrap_or(0);
        let high = if comma { max } else { Some(low) };
        if high.is_some_and(|high| high < low) {
            return Err(BAD_INTERVAL);
        }
        if low > DUP_MAX || high.is_some_and(|high| high > DUP_MAX) {
            return Err(TOO_BIG);
        }
        Ok((low, high))
    }

    /// An extended `{`: an interval, a literal brace (an unfinished or
    /// malformed one), or a refusal.
    fn extended_interval(&self, at: usize) -> Result<Interval, &'static str> {
        let start = at + 1;
        if !matches!(self.dialect, Dialect::Grep | Dialect::Awk) {
            return self.strict_interval(start);
        }
        match self.peek(start).and_then(Unit::ascii) {
            Some(b'}') => return Err(BAD_INTERVAL),
            Some(c) if c.is_ascii_digit() || c == b',' => {}
            _ => return Ok(Interval::Literal),
        }
        let (min, mut at) = self.digits(start);
        let comma = self.is(at, b',');
        let mut max = None;
        if comma {
            (max, at) = self.digits(at + 1);
        }
        match self.peek(at).and_then(Unit::ascii) {
            Some(b'}') => {
                let (min, max) = Self::bounds(min, max, comma)?;
                Ok(Interval::Valid {
                    min,
                    max,
                    end: at + 1,
                })
            }
            Some(b',') => Err(BAD_INTERVAL),
            _ => Ok(Interval::Literal),
        }
    }

    /// An extended `{` as regcomp reads it, from the unit after it: an
    /// interval or a refusal, never text.
    fn strict_interval(&self, start: usize) -> Result<Interval, &'static str> {
        if start >= self.units.len() {
            return Err(UNMATCHED_BRACE);
        }
        let (min, mut at) = self.digits(start);
        let comma = self.is(at, b',');
        let mut max = None;
        if comma {
            (max, at) = self.digits(at + 1);
        }
        if at >= self.units.len() {
            return Err(UNMATCHED_BRACE);
        }
        if !self.is(at, b'}') || (min.is_none() && !comma) {
            return Err(BAD_INTERVAL);
        }
        let (min, max) = Self::bounds(min, max, comma)?;
        Ok(Interval::Valid {
            min,
            max,
            end: at + 1,
        })
    }

    /// A basic `\{`'s bounds, from the unit after it to its `\}`.
    fn basic_interval(&self, start: usize) -> Result<(u32, Option<u32>, usize), &'static str> {
        let (min, mut at) = self.digits(start);
        let comma = self.is(at, b',');
        let mut max = None;
        if comma {
            (max, at) = self.digits(at + 1);
        }
        if at >= self.units.len() || (self.is(at, b'\\') && at + 1 >= self.units.len()) {
            return Err(UNMATCHED_BRACE);
        }
        if !self.escaped(at, b'}') || (min.is_none() && !comma) {
            return Err(BAD_INTERVAL);
        }
        let (min, max) = Self::bounds(min, max, comma)?;
        Ok((min, max, at + 2))
    }

    fn bracket(&mut self) -> Result<Set, &'static str> {
        let negated = self.is(self.pos, b'^');
        if negated {
            self.pos += 1;
        }
        if self.pos >= self.units.len() {
            return Err(INVALID_PATTERN);
        }
        let content = self.pos;
        let mut items = Vec::new();
        let mut first = true;
        loop {
            let Some(unit) = self.peek(self.pos) else {
                return Err(UNMATCHED_BRACKET);
            };
            if unit.is(b']') && !first {
                break;
            }
            first = false;
            let (start, ends) = self.element()?;
            if self.is(self.pos, b'-') && self.peek(self.pos + 1).is_some_and(|u| !u.is(b']')) {
                let (Item::Unit(low), true) = (start, ends) else {
                    return Err(BAD_RANGE);
                };
                self.pos += 1;
                let (Item::Unit(high), true) = self.element()? else {
                    return Err(BAD_RANGE);
                };
                if self.is(self.pos, b'-') && self.peek(self.pos + 1).is_some_and(|u| !u.is(b']')) {
                    return Err(BAD_RANGE);
                }
                if low.ordinal() > high.ordinal() {
                    // A basic expression's inverted range is empty to
                    // regcomp; grep, sed and an extended one refuse it.
                    if self.extended || !matches!(self.dialect, Dialect::Posix | Dialect::Emacs) {
                        return Err(BAD_RANGE);
                    }
                    continue;
                }
                items.push(Item::Range(self.endpoint(low), self.endpoint(high)));
            } else {
                items.push(start);
            }
        }
        let body = &self.units[content..self.pos];
        if !matches!(self.dialect, Dialect::Posix | Dialect::Awk | Dialect::Emacs)
            && body.len() >= 2
            && body[0].is(b':')
            && body[body.len() - 1].is(b':')
        {
            return Err(COLON_CLASS);
        }
        self.pos += 1;
        Ok(Set {
            negated,
            items,
            bracket: self.dialect != Dialect::Emacs,
        })
    }

    /// One bracket member: a unit, `[:class:]`, `[=u=]` or `[.u.]`, and
    /// whether it can end a range, which `[=u=]` cannot (`[[=a=]-z]` is
    /// refused where `[[.a.]-z]` is not). Awk reads only the class, as
    /// mawk 1.3.4 does: its `[.` and `[=` are members.
    fn element(&mut self) -> Result<(Item, bool), &'static str> {
        let Some(unit) = self.peek(self.pos) else {
            return Err(UNMATCHED_BRACKET);
        };
        if self.dialect == Dialect::Awk && unit.is(b'\\') {
            if let Some(next) = self.peek(self.pos + 1) {
                self.pos += 2;
                let byte = next.ascii().and_then(|c| self.awk_byte(c));
                return Ok((Item::Unit(byte.map_or(next, Unit::Byte)), true));
            }
        }
        if unit.is(b'[') && self.dialect != Dialect::Emacs {
            if let Some(kind) = self.peek(self.pos + 1).and_then(Unit::ascii) {
                if kind == b':' || (matches!(kind, b'=' | b'.') && self.dialect != Dialect::Awk) {
                    let open = self.pos + 2;
                    let close = (open..self.units.len().saturating_sub(1))
                        .find(|&at| self.units[at].is(kind) && self.units[at + 1].is(b']'))
                        .ok_or(UNMATCHED_BRACKET)?;
                    let name = &self.units[open..close];
                    self.pos = close + 2;
                    return match kind {
                        b':' => Class::named(name)
                            .map(|class| (Item::Class(class), false))
                            .ok_or(BAD_CLASS),
                        _ if name.len() == 1 => Ok((Item::Unit(name[0]), kind == b'.')),
                        _ => Err(BAD_COLLATION),
                    };
                }
            }
        }
        self.pos += 1;
        Ok((Item::Unit(unit), true))
    }

    /// A range endpoint: under UTF-8 a byte that is no part of a character
    /// stands for the code point of its value there (GNU 3.11 matches `é`
    /// with `[\xe0-\xea]`), where as a member of its own it matches
    /// nothing (`[\xe9]` does not match `é`, nor `[\xff]` the byte).
    fn endpoint(&self, unit: Unit) -> Unit {
        match unit {
            Unit::Byte(b) if self.utf8 => Unit::Char(char::from(b)),
            unit => unit,
        }
    }
}

/// A byte that is no part of a character, which only a literal match of
/// that same byte may take; in a set one matches nothing.
pub(crate) fn has_raw_byte(ast: &Ast) -> bool {
    let raw = |unit: &Unit| matches!(unit, Unit::Byte(_));
    match ast {
        Ast::Unit(unit) => raw(unit),
        Ast::Group(_, inner) | Ast::Repeat(inner, _, _) => has_raw_byte(inner),
        Ast::Concat(items) | Ast::Alternate(items) => items.iter().any(has_raw_byte),
        _ => false,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn ere(pattern: &str) -> Result<Ast, &'static str> {
        parse(pattern.as_bytes(), true, false, Dialect::Grep).map(|p| p.ast)
    }

    fn bre(pattern: &str) -> Result<Ast, &'static str> {
        parse(pattern.as_bytes(), false, false, Dialect::Grep).map(|p| p.ast)
    }

    fn lit(c: char) -> Ast {
        Ast::Unit(Unit::Byte(c as u8))
    }

    #[test]
    fn refusals_carry_gnus_wording() {
        let cases: [(&str, bool, &str); 20] = [
            ("(a", true, UNMATCHED_OPEN),
            ("\\(a", false, UNMATCHED_OPEN),
            ("a\\)", false, UNMATCHED_CLOSE),
            ("a\\{1", false, UNMATCHED_BRACE),
            ("a\\{x\\}", false, BAD_INTERVAL),
            ("a{2,1}", true, BAD_INTERVAL),
            ("a{}", true, BAD_INTERVAL),
            ("a{1,2,3}", true, BAD_INTERVAL),
            ("a{32768}", true, TOO_BIG),
            ("[", false, INVALID_PATTERN),
            ("[^", true, INVALID_PATTERN),
            ("[a", true, UNMATCHED_BRACKET),
            ("[[:foo:]]", true, BAD_CLASS),
            ("[[.ab.]]", true, BAD_COLLATION),
            ("[z-a]", true, BAD_RANGE),
            ("[a-c-e]", false, BAD_RANGE),
            ("[[=a=]-z]", false, BAD_RANGE),
            ("[a-[=b=]]", true, BAD_RANGE),
            ("(a)x|y\\1", true, BAD_BACKREF),
            ("[:alpha:]", true, COLON_CLASS),
        ];
        for (pattern, extended, want) in cases {
            let got = parse(pattern.as_bytes(), extended, false, Dialect::Grep).err();
            assert_eq!(got, Some(want), "{pattern}");
        }
        assert_eq!(
            parse(b"a\\", true, false, Dialect::Grep).err(),
            Some(TRAILING_BACKSLASH)
        );
    }

    #[test]
    fn basic_operators_with_nothing_to_repeat_are_literals() {
        assert_eq!(bre("*a"), Ok(Ast::Concat(vec![lit('*'), lit('a')])));
        assert_eq!(
            bre("\\{1\\}"),
            Ok(Ast::Concat(vec![lit('{'), lit('1'), lit('}')]))
        );
        assert_eq!(
            bre("^*"),
            Ok(Ast::Concat(vec![Ast::Look(Look::Start), lit('*')]))
        );
        assert_eq!(
            bre("a^b"),
            Ok(Ast::Concat(vec![lit('a'), lit('^'), lit('b')]))
        );
        assert_eq!(
            bre("a$b"),
            Ok(Ast::Concat(vec![lit('a'), lit('$'), lit('b')]))
        );
    }

    #[test]
    fn extended_leading_operators_are_dropped_with_a_warning() {
        let parsed = parse(b"*a", true, false, Dialect::Grep).unwrap();
        assert_eq!(parsed.ast, lit('a'));
        assert_eq!(parsed.warnings, ["* at start of expression"]);
        let parsed = parse(b"{1}a", true, false, Dialect::Grep).unwrap();
        assert_eq!(parsed.ast, lit('a'));
        assert_eq!(parsed.warnings, ["{...} at start of expression"]);
        assert_eq!(ere("{"), Ok(lit('{')));
    }

    #[test]
    fn a_malformed_extended_interval_is_a_literal_brace() {
        for pattern in ["a{1", "a{1,", "a{x}", "a{1x}", "a{1;2}"] {
            let ast = ere(pattern).unwrap();
            assert!(
                matches!(ast, Ast::Concat(ref items) if items[1] == lit('{')),
                "{pattern}"
            );
        }
        assert_eq!(
            ere("a{,2}"),
            Ok(Ast::Repeat(Box::new(lit('a')), 0, Some(2)))
        );
    }

    #[test]
    fn a_back_reference_sees_only_its_own_branch() {
        assert!(ere("(a)(b|\\1)").is_ok());
        assert!(ere("((a)|b)\\2").is_ok());
        assert_eq!(ere("((a)|\\2)"), Err(BAD_BACKREF));
        assert_eq!(ere("\\1"), Err(BAD_BACKREF));
    }

    #[test]
    fn bracket_edges() {
        let set = |items: Vec<Item>| {
            Ok(Ast::Set(Set {
                negated: false,
                items,
                bracket: true,
            }))
        };
        let b = |c: char| Unit::Byte(c as u8);
        assert_eq!(
            ere("[]a]"),
            set(vec![Item::Unit(b(']')), Item::Unit(b('a'))])
        );
        assert_eq!(ere("[]-a]"), set(vec![Item::Range(b(']'), b('a'))]));
        assert_eq!(
            ere("[a-]"),
            set(vec![Item::Unit(b('a')), Item::Unit(b('-'))])
        );
        assert_eq!(ere("[%--]"), set(vec![Item::Range(b('%'), b('-'))]));
        assert_eq!(ere("[[.-.]-0]"), set(vec![Item::Range(b('-'), b('0'))]));
        assert_eq!(ere("[a-[.z.]]"), set(vec![Item::Range(b('a'), b('z'))]));
        assert_eq!(
            ere("[[=a=]-]"),
            set(vec![Item::Unit(b('a')), Item::Unit(b('-'))])
        );
        assert_eq!(ere("[\\]"), set(vec![Item::Unit(b('\\'))]));
    }
}
