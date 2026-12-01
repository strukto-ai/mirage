use std::cmp::Ordering;

use crate::number::is_blank;

/// A C-locale `-n` number at the front of a field, exact however long:
/// optional blanks, an optional `-`, digits, an optional fraction. Zero is
/// never negative and leading and trailing zeroes do not count.
#[derive(PartialEq, Eq)]
pub(crate) struct Number<'a> {
    pub(super) negative: bool,
    pub(super) integer: &'a [u8],
    pub(super) fraction: &'a [u8],
}

#[derive(Default)]
enum NumberPhase {
    #[default]
    Blanks,
    Zeroes,
    Integer,
    Fraction,
    Trim,
    Done,
}

#[derive(Default)]
struct HumanScan {
    at: Option<usize>,
    nonzero: bool,
    order: Option<i32>,
}

/// Offsets into a borrowed key, retained while the caller yields.
#[derive(Default)]
pub(super) struct NumberScan {
    phase: NumberPhase,
    at: usize,
    negative: bool,
    integer: (usize, usize),
    fraction: (usize, usize),
    human: HumanScan,
}

impl NumberScan {
    pub(super) fn step(&mut self, field: &[u8], bytes: &mut usize) -> bool {
        loop {
            if matches!(self.phase, NumberPhase::Done) {
                return true;
            }
            if *bytes == 0 {
                return false;
            }
            if matches!(self.phase, NumberPhase::Trim) {
                let (start, end) = self.fraction;
                let from = start.max(end.saturating_sub(*bytes));
                let part = &field[from..end];
                let last = part.iter().rposition(|&byte| byte != b'0');
                *bytes -= last.map_or(part.len(), |at| part.len() - at);
                self.fraction.1 = last.map_or(from, |at| from + at + 1);
                if last.is_some() || from == start {
                    self.phase = NumberPhase::Done;
                }
                continue;
            }
            let end = field.len().min(self.at.saturating_add(*bytes));
            let part = &field[self.at..end];
            let stop = part.iter().position(|&byte| match self.phase {
                NumberPhase::Blanks => !is_blank(byte),
                NumberPhase::Zeroes => byte != b'0',
                _ => !byte.is_ascii_digit(),
            });
            let count = stop.unwrap_or(part.len());
            self.at += count;
            *bytes -= count;
            if stop.is_none() && end < field.len() {
                continue;
            }
            match self.phase {
                NumberPhase::Blanks => {
                    self.negative = field.get(self.at) == Some(&b'-');
                    self.at += usize::from(self.negative);
                    self.phase = NumberPhase::Zeroes;
                }
                NumberPhase::Zeroes => {
                    self.integer.0 = self.at;
                    self.phase = NumberPhase::Integer;
                }
                NumberPhase::Integer => {
                    self.integer.1 = self.at;
                    if field.get(self.at) == Some(&b'.') {
                        self.at += 1;
                        self.fraction.0 = self.at;
                        self.phase = NumberPhase::Fraction;
                    } else {
                        self.phase = NumberPhase::Trim;
                    }
                }
                NumberPhase::Fraction => {
                    self.fraction.1 = self.at;
                    self.phase = NumberPhase::Trim;
                }
                _ => unreachable!(),
            }
        }
    }

    pub(super) fn number<'a>(&self, field: &'a [u8]) -> Number<'a> {
        Number {
            negative: self.negative
                && (self.integer.0 != self.integer.1 || self.fraction.0 != self.fraction.1),
            integer: &field[self.integer.0..self.integer.1],
            fraction: &field[self.fraction.0..self.fraction.1],
        }
    }

    pub(super) fn step_human(&mut self, field: &[u8], bytes: &mut usize) -> bool {
        if !self.step(field, bytes) {
            return false;
        }
        if self.human.order.is_some() {
            return true;
        }
        let at = *self.human.at.get_or_insert_with(|| {
            self.human.nonzero =
                self.integer.0 != self.integer.1 || self.fraction.0 != self.fraction.1;
            self.at
        });
        let end = field.len().min(at.saturating_add(*bytes));
        let part = &field[at..end];
        let stop = part
            .iter()
            .position(|&byte| !byte.is_ascii_digit() && byte != b'.');
        let count = stop.unwrap_or(part.len());
        self.human.nonzero |= part[..count]
            .iter()
            .any(|&byte| (b'1'..=b'9').contains(&byte));
        *bytes -= count;
        self.human.at = Some(at + count);
        if stop.is_none() && end < field.len() {
            return false;
        }
        let order = if self.human.nonzero {
            human_unit(field.get(at + count))
        } else {
            0
        };
        self.human.order = Some(if self.negative { -order } else { order });
        true
    }

    pub(super) fn human_order(&self) -> i32 {
        self.human.order.unwrap()
    }
}

impl Ord for Number<'_> {
    fn cmp(&self, other: &Self) -> Ordering {
        if self.negative != other.negative {
            return if self.negative {
                Ordering::Less
            } else {
                Ordering::Greater
            };
        }
        // Both integer parts are free of leading zeros, so the longer is
        // the larger.
        let order = (self.integer.len().cmp(&other.integer.len()))
            .then_with(|| self.integer.cmp(other.integer))
            .then_with(|| self.fraction.cmp(other.fraction));
        if self.negative {
            order.reverse()
        } else {
            order
        }
    }
}

impl PartialOrd for Number<'_> {
    fn partial_cmp(&self, other: &Self) -> Option<Ordering> {
        Some(self.cmp(other))
    }
}

/// The most digits, integer and fraction together, a number word holds.
const WORD_DIGITS: usize = 14;

/// A number as a word that orders as `Number` does, or None when it has
/// more than `WORD_DIGITS` digits. The top two bits are 01 for a negative
/// number and 10 for any other; below them come the integer's length in
/// four bits, then each digit plus one in four bits, integer then
/// fraction, so a shorter fraction ends in zeros below every digit. A
/// negative number's bits below its sign are inverted, so the larger it
/// is, the smaller its word.
pub(super) fn number_word(negative: bool, integer: &[u8], fraction: &[u8]) -> Option<u64> {
    let digits = integer.len() + fraction.len();
    if digits > WORD_DIGITS {
        return None;
    }
    let packed = integer
        .iter()
        .chain(fraction)
        .fold(integer.len() as u64, |word, &digit| {
            word << 4 | u64::from(digit - b'0' + 1)
        });
    let magnitude = packed << (58 - 4 * digits);
    let below = (1u64 << 62) - 1;
    Some(if negative {
        1 << 62 | (!magnitude & below)
    } else {
        2 << 62 | magnitude
    })
}

fn skip_blanks(field: &[u8]) -> usize {
    field
        .iter()
        .position(|&byte| !is_blank(byte))
        .unwrap_or(field.len())
}

fn digit_run(field: &[u8], from: usize) -> usize {
    field[from..]
        .iter()
        .position(|byte| !byte.is_ascii_digit())
        .map_or(field.len(), |at| from + at)
}

pub(crate) fn leading_number(field: &[u8]) -> Number<'_> {
    let (negative, integer, fraction) = number_spans(field);
    Number {
        negative,
        integer: &field[integer.0..integer.1],
        fraction: &field[fraction.0..fraction.1],
    }
}

/// `leading_number`'s sign, and where in `field` its integer digits
/// (without leading zeros) and fraction digits (without trailing zeros)
/// are.
pub(super) fn number_spans(field: &[u8]) -> (bool, (usize, usize), (usize, usize)) {
    let mut at = skip_blanks(field);
    let minus = field.get(at) == Some(&b'-');
    if minus {
        at += 1;
    }
    let end = digit_run(field, at);
    let integer = (
        field[at..end]
            .iter()
            .position(|&d| d != b'0')
            .map_or(end, |zeros| at + zeros),
        end,
    );
    let mut fraction = (end, end);
    if field.get(end) == Some(&b'.') {
        let stop = digit_run(field, end + 1);
        fraction = (
            end + 1,
            field[end + 1..stop]
                .iter()
                .rposition(|&d| d != b'0')
                .map_or(end + 1, |last| end + 2 + last),
        );
    }
    let empty = integer.0 == integer.1 && fraction.0 == fraction.1;
    (minus && !empty, integer, fraction)
}

/// `-h`'s key: the unit's order (negated for a
/// negative number, 0 without a nonzero digit) and then the number. The
/// unit is the byte after the run of digits and points.
pub(crate) fn human_order(field: &[u8]) -> (i32, Number<'_>) {
    let mut at = skip_blanks(field);
    let minus = field.get(at) == Some(&b'-');
    if minus {
        at += 1;
    }
    let mut end = at;
    while end < field.len() && (field[end].is_ascii_digit() || field[end] == b'.') {
        end += 1;
    }
    let nonzero = field[at..end]
        .iter()
        .any(|&byte| (b'1'..=b'9').contains(&byte));
    let order = if nonzero {
        human_unit(field.get(end))
    } else {
        0
    };
    (if minus { -order } else { order }, leading_number(field))
}

fn human_unit(byte: Option<&u8>) -> i32 {
    match byte {
        Some(b'K' | b'k') => 1,
        Some(b'M') => 2,
        Some(b'G') => 3,
        Some(b'T') => 4,
        Some(b'P') => 5,
        Some(b'E') => 6,
        Some(b'Z') => 7,
        Some(b'Y') => 8,
        Some(b'R') => 9,
        Some(b'Q') => 10,
        _ => 0,
    }
}

/// `-g`: what strtod reads at the front of the field. A field with no
/// number sorts first, then NaN, then the numbers by value, -0 equal to 0.
/// Two NaNs order by sign, `-nan` first, as GNU sort 9.7 does.
pub(crate) fn general_order(a: &[u8], b: &[u8]) -> Ordering {
    match (strtod(a), strtod(b)) {
        (None, None) => Ordering::Equal,
        (None, Some(_)) => Ordering::Less,
        (Some(_), None) => Ordering::Greater,
        (Some(x), Some(y)) => match (x.is_nan(), y.is_nan()) {
            (true, true) => y.is_sign_negative().cmp(&x.is_sign_negative()),
            (true, false) => Ordering::Less,
            (false, true) => Ordering::Greater,
            (false, false) => x.partial_cmp(&y).unwrap_or(Ordering::Equal),
        },
    }
}

fn ascii_prefix(field: &[u8], at: usize, word: &[u8]) -> bool {
    field.len() >= at + word.len() && field[at..at + word.len()].eq_ignore_ascii_case(word)
}

/// The double C's strtod reads at the front of `field` in the C locale,
/// or `None` when no number starts there: blanks (isspace), a sign, then a
/// hex float, a decimal float, inf or infinity, or nan with an optional
/// `(chars)` tag.
pub(crate) fn strtod(field: &[u8]) -> Option<f64> {
    strtod_prefix(field).map(|(value, _)| value)
}

/// `strtod` with where its number ends, which is where C's strtod leaves
/// its end pointer.
pub(crate) fn strtod_prefix(field: &[u8]) -> Option<(f64, usize)> {
    let mut at = field
        .iter()
        .position(|byte| !matches!(byte, b' ' | b'\t' | b'\n' | 0x0B | 0x0C | b'\r'))
        .unwrap_or(field.len());
    let negative = match field.get(at) {
        Some(b'-') => {
            at += 1;
            true
        }
        Some(b'+') => {
            at += 1;
            false
        }
        _ => false,
    };
    let (value, end) = hex_float(field, at)
        .or_else(|| decimal_float(field, at))
        .or_else(|| {
            if ascii_prefix(field, at, b"infinity") {
                Some((f64::INFINITY, at + 8))
            } else if ascii_prefix(field, at, b"inf") {
                Some((f64::INFINITY, at + 3))
            } else if ascii_prefix(field, at, b"nan") {
                Some((f64::NAN, nan_tag(field, at + 3)))
            } else {
                None
            }
        })?;
    Some((if negative { -value } else { value }, end))
}

/// Past a nan's `(chars)` tag, letters, digits and underscores in
/// parentheses, or `at` when none follows.
fn nan_tag(field: &[u8], at: usize) -> usize {
    if field.get(at) != Some(&b'(') {
        return at;
    }
    let close = field[at + 1..]
        .iter()
        .position(|byte| !(byte.is_ascii_alphanumeric() || *byte == b'_'))
        .map_or(field.len(), |gap| at + 1 + gap);
    if field.get(close) == Some(&b')') {
        close + 1
    } else {
        at
    }
}

fn decimal_float(field: &[u8], at: usize) -> Option<(f64, usize)> {
    let whole_end = digit_run(field, at);
    let mut end = whole_end;
    if field.get(end) == Some(&b'.') {
        end = digit_run(field, end + 1);
    }
    let mantissa_digits = (whole_end - at) + end.saturating_sub(whole_end + 1);
    if mantissa_digits == 0 {
        return None;
    }
    if matches!(field.get(end), Some(b'e' | b'E')) {
        let mut exp = end + 1;
        if matches!(field.get(exp), Some(b'+' | b'-')) {
            exp += 1;
        }
        let stop = digit_run(field, exp);
        if stop > exp {
            end = stop;
        }
    }
    let value = std::str::from_utf8(&field[at..end])
        .ok()?
        .parse::<f64>()
        .ok()?;
    Some((value, end))
}

fn hex_digit(byte: u8) -> Option<u64> {
    (byte as char).to_digit(16).map(u64::from)
}

/// `0x` hex digits with an optional fraction and `p` exponent, rounded once
/// to the nearest double, ties to even.
fn hex_float(field: &[u8], at: usize) -> Option<(f64, usize)> {
    if !(field.get(at) == Some(&b'0') && matches!(field.get(at + 1), Some(b'x' | b'X'))) {
        return None;
    }
    let mut i = at + 2;
    let mut mantissa: u64 = 0;
    let mut sticky = false;
    let mut exponent: i64 = 0;
    let mut seen = false;
    let mut point = false;
    while i < field.len() {
        let byte = field[i];
        if byte == b'.' && !point {
            point = true;
            i += 1;
            continue;
        }
        let Some(digit) = hex_digit(byte) else { break };
        seen = true;
        if mantissa >> 60 == 0 {
            mantissa = (mantissa << 4) | digit;
            if point {
                exponent -= 4;
            }
        } else {
            sticky |= digit != 0;
            if !point {
                exponent += 4;
            }
        }
        i += 1;
    }
    if !seen {
        return None;
    }
    if matches!(field.get(i), Some(b'p' | b'P')) {
        let mut j = i + 1;
        let negative = field.get(j) == Some(&b'-');
        if matches!(field.get(j), Some(b'+' | b'-')) {
            j += 1;
        }
        let stop = digit_run(field, j);
        if stop > j {
            let mut power: i64 = 0;
            for &d in &field[j..stop] {
                power = (power * 10 + i64::from(d - b'0')).min(1 << 40);
            }
            exponent += if negative { -power } else { power };
            i = stop;
        }
    }
    Some((scale(mantissa, sticky, exponent), i))
}

/// `mantissa * 2^exponent` (plus a sticky bit below it) as the nearest
/// double, ties to even, overflowing to infinity and through subnormals.
fn scale(mantissa: u64, sticky: bool, exponent: i64) -> f64 {
    if mantissa == 0 {
        return 0.0;
    }
    let width = 64 - i64::from(mantissa.leading_zeros());
    let top = width - 1 + exponent;
    if top > 1023 {
        return f64::INFINITY;
    }
    let lowest = if top < -1022 { -1074 } else { top - 52 };
    let shift = lowest - exponent;
    let (mut kept, round, rest) = if shift <= 0 {
        (mantissa << (-shift).min(63), false, false)
    } else if shift > 64 {
        (0, false, true)
    } else if shift == 64 {
        (0, mantissa >> 63 != 0, mantissa << 1 != 0)
    } else {
        let kept = mantissa >> shift;
        let round = (mantissa >> (shift - 1)) & 1 != 0;
        let rest = mantissa & ((1u64 << (shift - 1)) - 1) != 0;
        (kept, round, rest)
    };
    if round && (rest || sticky || kept & 1 != 0) {
        kept += 1;
    }
    let value = ldexp(kept as f64, lowest);
    if value.is_finite() {
        value
    } else {
        f64::INFINITY
    }
}

/// `x * 2^exp` in steps that stay inside the double's range, so a
/// subnormal power of two is not lost on the way.
fn ldexp(mut x: f64, mut exp: i64) -> f64 {
    while exp > 1000 {
        x *= 2f64.powi(1000);
        exp -= 1000;
    }
    while exp < -1000 {
        x *= 2f64.powi(-1000);
        exp += 1000;
    }
    x * 2f64.powi(exp as i32)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reads_numbers_like_strtod() {
        assert_eq!(strtod(b"  3.5e2x"), Some(350.0));
        assert_eq!(strtod(b"-0x1.8p3"), Some(-12.0));
        assert_eq!(strtod(b"0x"), Some(0.0));
        assert_eq!(strtod(b"Infinity"), Some(f64::INFINITY));
        assert!(strtod(b"nan(abc)").is_some_and(f64::is_nan));
        assert_eq!(strtod(b"."), None);
        assert_eq!(strtod(b"abc"), None);
        assert_eq!(strtod(b"0x1p-1074"), Some(f64::from_bits(1)));
        assert_eq!(strtod(b"0x1p1024"), Some(f64::INFINITY));
        assert_eq!(strtod(b"0x1.fffffffffffff8p0"), Some(2.0));
    }

    #[test]
    fn orders_numbers_exactly() {
        let order = |a: &[u8], b: &[u8]| leading_number(a).cmp(&leading_number(b));
        assert_eq!(order(b"10", b"9"), Ordering::Greater);
        assert_eq!(order(b"-1", b"-2"), Ordering::Greater);
        assert_eq!(order(b"-0", b"0"), Ordering::Equal);
        assert_eq!(order(b"1.50", b"1.5"), Ordering::Equal);
        assert_eq!(order(b" 007", b"7x"), Ordering::Equal);
        assert_eq!(
            order(b"100000000000000000001", b"100000000000000000000"),
            Ordering::Greater
        );
        assert_eq!(
            human_order(b"1K").0.cmp(&human_order(b"1500").0),
            Ordering::Greater
        );
    }

    #[test]
    fn number_words_order_as_numbers_do() {
        let word = |field: &[u8]| {
            let (negative, integer, fraction) = number_spans(field);
            number_word(
                negative,
                &field[integer.0..integer.1],
                &field[fraction.0..fraction.1],
            )
        };
        let mut fields: Vec<String> = [
            "",
            "-",
            "x",
            "0",
            "-0",
            "0.0",
            "-.000",
            "1",
            "-1",
            "9",
            "10",
            "-10",
            "1.5",
            "1.50",
            "1.05",
            "1.5001",
            "0.5",
            "-0.5",
            ".5",
            "-.5",
            "99.606",
            "99.61",
            "100",
            "007",
            "  42",
            "\t-3x",
            "12345678901234",
            "-12345678901234",
            "1234567.1234567",
            "0.00000000000001",
            "-0.00000000000001",
            "99999999999999",
            "10000000000000",
        ]
        .iter()
        .map(|field| (*field).to_owned())
        .collect();
        let mut state = 0x2545_f491_4f6c_dd1du64;
        for _ in 0..400 {
            state ^= state << 13;
            state ^= state >> 7;
            state ^= state << 17;
            let digits = format!("{state}");
            let (cut, point) = ((state % 9) as usize, (state % 7) as usize);
            let integer = &digits[..cut.min(digits.len())];
            let fraction = &digits[digits.len() - point.min(digits.len())..];
            let sign = if state % 3 == 0 { "-" } else { "" };
            fields.push(format!("{sign}{integer}.{fraction}"));
        }
        for a in &fields {
            for b in &fields {
                let (x, y) = (a.as_bytes(), b.as_bytes());
                let (Some(wx), Some(wy)) = (word(x), word(y)) else {
                    continue;
                };
                assert_eq!(
                    wx.cmp(&wy),
                    leading_number(x).cmp(&leading_number(y)),
                    "{a:?} against {b:?}"
                );
            }
        }
        assert!(word(b"123456789012345").is_none());
        assert!(word(b"1234567.12345678").is_none());
        assert!(word(b"-00012345678901234.000").is_some());
    }

    #[test]
    fn numeric_scans_preserve_signs_and_zeroes_across_slices() {
        let mut fields: Vec<Vec<u8>> = [
            "",
            "-",
            "+7",
            "  -0",
            "-.000",
            "000.00100x",
            "-00070.05000",
            "1.2.3",
            ".",
        ]
        .iter()
        .map(|field| field.as_bytes().to_vec())
        .collect();
        fields.push(
            format!(
                "{}-{}7.{}4{}x",
                " ".repeat(2000),
                "0".repeat(2000),
                "0".repeat(2000),
                "0".repeat(2000)
            )
            .into_bytes(),
        );
        fields.push(vec![b'0'; 9000]);
        fields.push(vec![b'9'; 9000]);
        for field in &fields {
            let expected = leading_number(field);
            for size in [1, 7, 256, 1024] {
                let mut scan = NumberScan::default();
                let mut calls = 0;
                loop {
                    let mut bytes = size;
                    if scan.step(field, &mut bytes) {
                        break;
                    }
                    calls += 1;
                    assert!(calls <= field.len() * 2 + 1);
                }
                let actual = scan.number(field);
                assert_eq!(actual.negative, expected.negative);
                assert_eq!(actual.integer, expected.integer);
                assert_eq!(actual.fraction, expected.fraction);
            }
        }
    }
}
