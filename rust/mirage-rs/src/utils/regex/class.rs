use std::sync::OnceLock;

use regex_syntax::hir::{
    Class as HirClass, ClassBytes, ClassBytesRange, ClassUnicode, ClassUnicodeRange, Hir, HirKind,
};

use super::parse::{Class, Item, Set, Unit};
use crate::utils::generated::unicode_classes as classes;

/// What a set, `.` or a caseless literal matches: bytes outside a UTF-8
/// locale, characters in one, where a byte that is no part of a character
/// matches no set at all.
#[derive(Clone, Debug)]
pub(crate) enum Members {
    Bytes(ClassBytes),
    Chars(ClassUnicode),
}

/// Resolves a Unicode character class against regex-syntax's property tables.
pub(crate) fn unicode_set(pattern: &str) -> Option<ClassUnicode> {
    match regex_syntax::Parser::new().parse(pattern).ok()?.into_kind() {
        HirKind::Class(HirClass::Unicode(set)) => Some(set),
        _ => None,
    }
}

fn ranges(table: &[(u32, u32)]) -> ClassUnicode {
    ClassUnicode::new(table.iter().map(|&(lo, hi)| {
        ClassUnicodeRange::new(char::from_u32(lo).unwrap(), char::from_u32(hi).unwrap())
    }))
}

fn difference(class: Class, except: Class) -> ClassUnicode {
    let mut set = unicode_class(class).clone();
    set.difference(unicode_class(except));
    set
}

fn extended_case(property: &str, extra: &[(u32, u32)]) -> ClassUnicode {
    let mut set = unicode_set(property).expect("known Unicode case property");
    set.union(&ranges(extra));
    set
}

/// The C.UTF-8 POSIX classes, including the non-ASCII decimal digits that
/// count as letters and the titlecase letters with single-character mappings.
fn unicode_class(class: Class) -> &'static ClassUnicode {
    static TABLES: [OnceLock<ClassUnicode>; 12] = [const { OnceLock::new() }; 12];
    TABLES[class as usize].get_or_init(|| match class {
        Class::Alnum => unicode_set(r"[\p{Alphabetic}\p{Nd}]").unwrap(),
        Class::Alpha => difference(Class::Alnum, Class::Digit),
        Class::Blank => ranges(classes::BLANK),
        Class::Cntrl => unicode_set(r"[\p{Cc}\p{Zl}\p{Zp}]").unwrap(),
        Class::Digit | Class::Xdigit => ClassUnicode::new(
            class
                .ranges()
                .iter()
                .map(|&(lo, hi)| ClassUnicodeRange::new(char::from(lo), char::from(hi))),
        ),
        Class::Graph => difference(Class::Print, Class::Blank),
        Class::Print => ranges(classes::PRINT),
        Class::Punct => difference(Class::Graph, Class::Alnum),
        Class::Space => ranges(classes::SPACE),
        Class::Lower => extended_case(r"\p{Lowercase}", classes::LOWER_EXTRA),
        Class::Upper => extended_case(r"\p{Uppercase}", classes::UPPER_EXTRA),
    })
}

/// `[[:alnum:]_]`, the characters a word is made of.
pub(crate) fn word_char(c: char) -> bool {
    c == '_' || c.is_ascii_alphanumeric() || (!c.is_ascii() && has(unicode_class(Class::Alnum), c))
}

/// A class with the other cases of its letters, which takes long to make.
fn folded_class(class: Class) -> &'static ClassUnicode {
    static TABLES: [OnceLock<ClassUnicode>; 12] = [const { OnceLock::new() }; 12];
    TABLES[class as usize].get_or_init(|| {
        let mut folded = unicode_class(class).clone();
        folded.case_fold_simple();
        folded
    })
}

fn has(class: &ClassUnicode, c: char) -> bool {
    class
        .ranges()
        .binary_search_by(|range| {
            if range.end() < c {
                std::cmp::Ordering::Less
            } else if range.start() > c {
                std::cmp::Ordering::Greater
            } else {
                std::cmp::Ordering::Equal
            }
        })
        .is_ok()
}

fn byte(n: u32) -> u8 {
    u8::try_from(n.min(0xFF)).unwrap_or(0xFF)
}

impl Members {
    /// Every unit: `.`.
    pub(crate) fn any(utf8: bool) -> Members {
        if utf8 {
            Members::Chars(ClassUnicode::new([ClassUnicodeRange::new('\0', char::MAX)]))
        } else {
            Members::Bytes(ClassBytes::new([ClassBytesRange::new(0, 0xFF)]))
        }
    }

    /// One unit, matched in either case.
    pub(crate) fn folded(unit: Unit, utf8: bool) -> Members {
        let mut members = match unit {
            Unit::Char(c) if utf8 => {
                Members::Chars(ClassUnicode::new([ClassUnicodeRange::new(c, c)]))
            }
            unit => {
                let b = byte(unit.ordinal());
                Members::Bytes(ClassBytes::new([ClassBytesRange::new(b, b)]))
            }
        };
        members.fold();
        members
    }

    /// A bracket expression or its escape, folded under `ignore_case`
    /// before it is negated.
    pub(crate) fn of(set: &Set, utf8: bool, ignore_case: bool) -> Members {
        let mut members = if utf8 {
            let mut class = ClassUnicode::empty();
            let mut named = ClassUnicode::empty();
            for item in &set.items {
                match *item {
                    Item::Unit(Unit::Char(c)) => {
                        class.push(ClassUnicodeRange::new(c, c));
                    }
                    Item::Unit(Unit::Byte(_)) => {}
                    Item::Range(low, high) => {
                        if let (Some(low), Some(high)) = (
                            char::from_u32(low.ordinal()),
                            char::from_u32(high.ordinal()),
                        ) {
                            class.push(ClassUnicodeRange::new(low, high));
                        }
                    }
                    Item::Class(name) if ignore_case => named.union(folded_class(name)),
                    Item::Class(name) => named.union(unicode_class(name)),
                }
            }
            if ignore_case {
                class.case_fold_simple();
            }
            class.union(&named);
            Members::Chars(class)
        } else {
            let mut class = ClassBytes::empty();
            for item in &set.items {
                match *item {
                    Item::Unit(unit) => {
                        let b = byte(unit.ordinal());
                        class.push(ClassBytesRange::new(b, b));
                    }
                    Item::Range(low, high) => {
                        if low.ordinal() <= 0xFF {
                            class.push(ClassBytesRange::new(
                                byte(low.ordinal()),
                                byte(high.ordinal()),
                            ));
                        }
                    }
                    Item::Class(name) => {
                        for &(low, high) in name.ranges() {
                            class.push(ClassBytesRange::new(low, high));
                        }
                    }
                }
            }
            if ignore_case {
                class.case_fold_simple();
            }
            Members::Bytes(class)
        };
        if set.negated {
            members.negate();
        }
        members
    }

    /// Add the other case of every letter: ASCII's for bytes, Unicode's
    /// simple folding for characters.
    fn fold(&mut self) {
        match self {
            Members::Bytes(class) => class.case_fold_simple(),
            Members::Chars(class) => class.case_fold_simple(),
        }
    }

    fn negate(&mut self) {
        match self {
            Members::Bytes(class) => class.negate(),
            Members::Chars(class) => class.negate(),
        }
    }

    /// Leave out one byte: a record's terminator, or the newline under
    /// multi-line matching.
    pub(crate) fn without(&mut self, b: u8) {
        match self {
            Members::Bytes(class) => {
                class.difference(&ClassBytes::new([ClassBytesRange::new(b, b)]))
            }
            Members::Chars(class) => {
                let c = char::from(b);
                class.difference(&ClassUnicode::new([ClassUnicodeRange::new(c, c)]));
            }
        }
    }

    pub(crate) fn contains(&self, unit: Unit) -> bool {
        match (self, unit) {
            (Members::Bytes(class), unit) => {
                let b = byte(unit.ordinal());
                class
                    .ranges()
                    .iter()
                    .any(|range| range.start() <= b && b <= range.end())
            }
            (Members::Chars(class), Unit::Char(c)) => has(class, c),
            (Members::Chars(_), Unit::Byte(_)) => false,
        }
    }

    pub(crate) fn hir(&self) -> Hir {
        match self {
            Members::Bytes(class) => Hir::class(HirClass::Bytes(class.clone())),
            Members::Chars(class) => Hir::class(HirClass::Unicode(class.clone())),
        }
    }
}

/// Whether two characters are one letter in different cases, by Unicode's
/// simple case folding.
pub(crate) fn same_letter(a: char, b: char) -> bool {
    if a == b {
        return true;
    }
    let mut class = ClassUnicode::new([ClassUnicodeRange::new(a, a)]);
    class.case_fold_simple();
    has(&class, b)
}

#[cfg(test)]
mod tests {
    use sha2::{Digest, Sha256};

    use super::*;

    #[test]
    fn utf8_classes_draw_as_the_c_utf8_locale_does() {
        let is = |class, c: char| has(unicode_class(class), c);
        // The no-break spaces are no space or blank, and NEL is no space.
        for c in ['\u{A0}', '\u{2007}', '\u{202F}'] {
            assert!(!is(Class::Space, c) && !is(Class::Blank, c) && is(Class::Graph, c));
        }
        assert!(!is(Class::Space, '\u{85}') && is(Class::Space, '\u{3000}'));
        assert!(is(Class::Cntrl, '\u{2028}') && is(Class::Cntrl, '\u{2029}'));
        // Format and private use characters print.
        assert!(is(Class::Print, '\u{200D}') && is(Class::Punct, '\u{E000}'));
        // Other scripts' digits are letters; ASCII digits are not.
        assert!(is(Class::Alpha, '\u{660}') && !is(Class::Alpha, '7'));
        // A titlecase letter is upper, and the Latin ones lower too.
        assert!(is(Class::Upper, '\u{1C5}') && is(Class::Lower, '\u{1C5}'));
        assert!(is(Class::Upper, '\u{1F88}') && !is(Class::Lower, '\u{1F88}'));
    }

    /// Digests of the UTF-8 members of each class, in code point order,
    /// from the standalone Unicode 16.0 tables. A regex-syntax upgrade must
    /// still agree with the C.UTF-8 locale pinned in the command corpus.
    #[test]
    fn all_utf8_class_members_match_the_locale() {
        for (class, expected) in [
            (
                Class::Alnum,
                "00ac93a5068b6b3608ae22944a22c8d8df7dbd375e62aad23e348d26c8f26fe9",
            ),
            (
                Class::Alpha,
                "c94ae4fb409bb49eec50a57c2e1180722798989f267d93e01f36dffc5b81236b",
            ),
            (
                Class::Blank,
                "bcb1e900f172325ff4383dc18697092e4421d198f3338ba025b69fd8ed0b1673",
            ),
            (
                Class::Cntrl,
                "fbb54d6b9bff491a3b6d5393223a269e31b309f0362ed1d57ac6342a64e82ea4",
            ),
            (
                Class::Digit,
                "84d89877f0d4041efb6bf91a16f0248f2fd573e6af05c19f96bedb9f882f7882",
            ),
            (
                Class::Graph,
                "3eaec3d87cdb2ed6d18724598e30344ed442b358ad07c1542ffde8c88660bb92",
            ),
            (
                Class::Lower,
                "38347d9041c2f5a5b87ef5a614a854fb1ced068fa8adf6b9ce796bfe42f44a86",
            ),
            (
                Class::Print,
                "dcc56ff9474045d210b076fe5485e0d5293d1ea6c4ecb6221857ebaee0c4fff2",
            ),
            (
                Class::Punct,
                "198eccd11ba3b1111554cd3661e00831de12b1c8ee6162b36a8d895f58bf14f3",
            ),
            (
                Class::Space,
                "85b0791e028174ff290b16e76356590b2789f725d2b8be0d38f277beaf5c4c92",
            ),
            (
                Class::Upper,
                "23a51dc7526ef2793c0cf5242e3f072c147f39a4e0378d95f3c58595e55747e8",
            ),
            (
                Class::Xdigit,
                "4fb0115e6ea0cf1b0a23557d183c4743d2b396969ce97530980df29a733ad8c1",
            ),
        ] {
            let members: String = unicode_class(class)
                .ranges()
                .iter()
                .flat_map(|range| range.start()..=range.end())
                .collect();
            assert_eq!(
                Sha256::digest(members.as_bytes())
                    .iter()
                    .map(|b| format!("{b:02x}"))
                    .collect::<String>(),
                expected,
                "{class:?}"
            );
        }
    }

    fn set(negated: bool, items: Vec<Item>) -> Set {
        Set {
            negated,
            items,
            bracket: true,
        }
    }

    #[test]
    fn classes_are_unicode_under_utf8() {
        let alpha = Members::of(&set(false, vec![Item::Class(Class::Alpha)]), true, false);
        assert!(alpha.contains(Unit::Char('é')));
        assert!(!alpha.contains(Unit::Char('1')));
        let alpha = Members::of(&set(false, vec![Item::Class(Class::Alpha)]), false, false);
        assert!(!alpha.contains(Unit::Byte(0xE9)));
        let upper = Members::of(&set(false, vec![Item::Class(Class::Upper)]), true, true);
        assert!(upper.contains(Unit::Char('é')));
    }

    #[test]
    fn a_negated_set_matches_no_stray_byte() {
        let none = Members::of(&set(true, vec![Item::Unit(Unit::Char('a'))]), true, false);
        assert!(none.contains(Unit::Char('b')));
        assert!(!none.contains(Unit::Byte(0xFF)));
    }

    #[test]
    fn letters_fold_by_unicode() {
        assert!(same_letter('é', 'É'));
        assert!(same_letter('σ', 'Σ'));
        assert!(!same_letter('a', 'b'));
        assert!(word_char('é'));
        assert!(!word_char('-'));
    }
}
