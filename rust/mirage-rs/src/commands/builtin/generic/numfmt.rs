use num_bigint::BigUint;
use num_traits::{ToPrimitive, Zero};
use serde::Deserialize;

use crate::commands::builtin::generic::cut::{Interval, Mode, intervals};
use crate::commands::builtin::utils::number::is_blank as blank;
use crate::workspace::executor::builtins::printf::number::render_float;
use crate::{Stream, StreamError, constants::OUTPUT, latin1, latin1_list, parse_config, quoted};

/// The most digits GNU prints an unscaled value with, its whole part and
/// its decimals together (a scaled one it prints with any number): its long double's digits and one, 34 where that is
/// binary128 (aarch64, whose pins this follows; x86-64 stops at 19).
const DIGITS: usize = 34;

/// The widest field mirage pads to, a bound GNU has not: past it a
/// padding or format width is refused, not allocated.
const WIDEST: usize = 1 << 20;

#[derive(Clone, Copy, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "kebab-case")]
enum Scale {
    None,
    Si,
    Iec,
    IecI,
    Auto,
}

/// --round's methods, which settle a value cut to the decimals it prints.
#[derive(Clone, Copy, Default, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "kebab-case")]
enum Round {
    Up,
    Down,
    #[default]
    FromZero,
    TowardsZero,
    Nearest,
}

/// --invalid's modes: stop at the first field that is no number, or copy
/// it and go on, saying so and failing at the end, saying so, or not.
#[derive(Clone, Copy, Default, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "kebab-case")]
enum Invalid {
    #[default]
    Abort,
    Fail,
    Warn,
    Ignore,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Config {
    to: Scale,
    from: Scale,
    #[serde(deserialize_with = "latin1")]
    suffix: Vec<u8>,
    #[serde(deserialize_with = "latin1_list")]
    operands: Vec<Vec<u8>>,
    /// Every --field as typed; `-` is every field, and none is field 1.
    #[serde(default, deserialize_with = "latin1_list")]
    fields: Vec<Vec<u8>>,
    /// Every -d as typed; the last is the one byte fields are cut at, and
    /// with none they are runs of blanks apart.
    #[serde(default, deserialize_with = "latin1_list")]
    delimiters: Vec<Vec<u8>>,
    /// Every --header as typed, its count of records copied as they are.
    #[serde(default, deserialize_with = "latin1_list")]
    headers: Vec<Vec<u8>>,
    #[serde(default)]
    zero_terminated: bool,
    /// --from-unit and --to-unit as typed, none for 1.
    #[serde(default, deserialize_with = "crate::latin1_opt")]
    from_unit: Option<Vec<u8>>,
    #[serde(default, deserialize_with = "crate::latin1_opt")]
    to_unit: Option<Vec<u8>>,
    #[serde(default)]
    round: Round,
    /// --grouping.
    #[serde(default)]
    grouping: bool,
    /// --padding as typed.
    #[serde(default, deserialize_with = "crate::latin1_opt")]
    padding: Option<Vec<u8>>,
    /// --format as typed.
    #[serde(default, deserialize_with = "crate::latin1_opt")]
    format: Option<Vec<u8>>,
    #[serde(default)]
    invalid: Invalid,
}

/// A --format: the text around its one directive, and the directive's
/// zero flag, grouping, left alignment, width and precision. GNU unescapes `%%`
/// before the directive and copies the text after it as it is.
#[derive(Default)]
struct Format {
    prefix: Vec<u8>,
    suffix: Vec<u8>,
    zero: bool,
    grouping: bool,
    left: bool,
    width: Option<usize>,
    precision: Option<u64>,
}

/// Leading digits as a count, saturating, and the rest.
fn count(text: &[u8]) -> (Option<usize>, &[u8]) {
    let len = text.iter().take_while(|b| b.is_ascii_digit()).count();
    let value = text[..len].iter().fold(0usize, |value, digit| {
        value
            .saturating_mul(10)
            .saturating_add(usize::from(digit - b'0'))
    });
    ((len > 0).then_some(value), &text[len..])
}

/// --format as GNU reads it (coreutils 9.7): any text, `%%` a `%`, then
/// one `%[0][' ][-][N][.[N]]f`, then text that holds no other directive.
fn format_of(typed: &[u8]) -> Result<Format, StreamError> {
    let shown = quoted(typed);
    let mut format = Format::default();
    let mut at = 0;
    loop {
        let Some(found) = memchr::memchr(b'%', &typed[at..]) else {
            return Err(refusal(format!("format '{shown}' has no % directive")));
        };
        format.prefix.extend_from_slice(&typed[at..at + found]);
        at += found + 1;
        match typed.get(at) {
            Some(b'%') => {
                format.prefix.push(b'%');
                at += 1;
            }
            Some(_) => break,
            None => return Err(refusal(format!("format '{shown}' ends in %"))),
        }
    }
    let mut rest = &typed[at..];
    while let Some((flag, tail)) = rest.split_first() {
        match flag {
            b'0' => format.zero = true,
            b'\'' => format.grouping = true,
            b' ' => {}
            _ => break,
        }
        rest = tail;
    }
    // A `-` is the width's sign, so with none the directive ends at it.
    if let Some(tail) = rest.strip_prefix(b"-")
        && tail.first().is_some_and(u8::is_ascii_digit)
    {
        format.left = true;
        rest = tail;
    }
    (format.width, rest) = count(rest);
    if let Some(tail) = rest.strip_prefix(b".") {
        let len = tail.iter().take_while(|b| b.is_ascii_digit()).count();
        let digits = std::str::from_utf8(&tail[..len]).unwrap_or_default();
        let precision = match len {
            0 => Some(0),
            _ => digits
                .parse::<u64>()
                .ok()
                .filter(|p| i64::try_from(*p).is_ok()),
        };
        let Some(precision) = precision else {
            return Err(refusal(format!("invalid precision in format '{shown}'")));
        };
        format.precision = Some(precision);
        rest = &tail[len..];
    }
    let Some(suffix) = rest.strip_prefix(b"f") else {
        return Err(refusal(format!(
            "invalid format '{shown}', directive must be %[0]['][-][N][.][N]f"
        )));
    };
    let mut scan = suffix;
    while let Some(found) = memchr::memchr(b'%', scan) {
        if scan.get(found + 1) != Some(&b'%') {
            return Err(refusal(format!(
                "format '{shown}' has too many % directives"
            )));
        }
        scan = &scan[found + 2..];
    }
    if format.width.is_some_and(|width| width > WIDEST) {
        return Err(refusal(format!(
            "invalid format '{shown}': width too large"
        )));
    }
    format.suffix = suffix.to_vec();
    Ok(format)
}

/// The decimals GNU prints a scaled value with: the precision as printf
/// takes it, a C int, so past `i32::MAX` it wraps and a negative one is
/// printf's default 6. GNU prints however many that is; mirage refuses
/// more than `WIDEST`, as it refuses so wide a field.
fn scaled_precision(typed: u64, shown: &str) -> Result<u64, StreamError> {
    let places = u64::try_from(typed as i32).unwrap_or(6);
    if places > WIDEST as u64 {
        return Err(refusal(format!(
            "invalid format '{shown}': precision too large"
        )));
    }
    Ok(places)
}

/// A --from-unit or --to-unit size as GNU reads it: blanks and a `+`,
/// digits (1 when there are none), then a unit letter, `i` after it for
/// powers of 1024, and nothing more; zero, or past what 64 bits hold, is
/// no size.
fn unit_size(typed: &[u8]) -> Result<u64, StreamError> {
    let invalid = || refusal(format!("invalid unit size: '{}'", quoted(typed)));
    let lead = typed.iter().take_while(|b| b.is_ascii_whitespace()).count();
    let text = &typed[lead..];
    let text = text.strip_prefix(b"+").unwrap_or(text);
    let digits = text.iter().take_while(|b| b.is_ascii_digit()).count();
    let mut size = if digits == 0 {
        BigUint::from(1_u8)
    } else {
        BigUint::parse_bytes(&text[..digits], 10).expect("digits")
    };
    match &text[digits..] {
        [] => {}
        [letter] => size *= BigUint::from(1000_u32).pow(unit_power(*letter).ok_or_else(invalid)?),
        [letter, b'i'] => {
            size *= BigUint::from(1024_u32).pow(unit_power(*letter).ok_or_else(invalid)?);
        }
        _ => return Err(invalid()),
    }
    size.to_u64().filter(|size| *size != 0).ok_or_else(invalid)
}

/// --padding as GNU reads it: blanks, a sign and digits, never zero; a
/// negative width pads on the right.
fn padding_of(typed: &[u8]) -> Result<i64, StreamError> {
    let invalid = || refusal(format!("invalid padding value '{}'", quoted(typed)));
    let lead = typed.iter().take_while(|b| b.is_ascii_whitespace()).count();
    let text = &typed[lead..];
    let (negative, text) = match text.split_first() {
        Some((b'-', rest)) => (true, rest),
        Some((b'+', rest)) => (false, rest),
        _ => (false, text),
    };
    let (Some(width), []) = count(text) else {
        return Err(invalid());
    };
    if width == 0 || width > WIDEST {
        return Err(invalid());
    }
    Ok(if negative {
        -(width as i64)
    } else {
        width as i64
    })
}

// SI spells kilo lowercase; every larger unit and all of IEC stay uppercase.
const IEC_UNITS: [&str; 11] = ["", "K", "M", "G", "T", "P", "E", "Z", "Y", "R", "Q"];
const SI_UNITS: [&str; 11] = ["", "k", "M", "G", "T", "P", "E", "Z", "Y", "R", "Q"];

/// A unit letter's power; only kilo has a lowercase spelling.
fn unit_power(byte: u8) -> Option<u32> {
    match byte {
        b'k' => Some(1),
        _ => IEC_UNITS[1..]
            .iter()
            .position(|unit| unit.as_bytes() == [byte])
            .map(|at| at as u32 + 1),
    }
}

/// A refusal of the options or a value, which exits 2 once input is read.
fn refusal(message: String) -> StreamError {
    StreamError {
        message: format!("numfmt: {message}"),
        status: 2,
    }
}

/// GNU's two shapes of suffix complaint: an unusable first character
/// quotes only the field, a usable unit followed by junk quotes the field
/// and then the junk (coreutils 9.7).
fn suffix_error(value: &[u8], junk: &[u8]) -> StreamError {
    if junk.is_empty() {
        return refusal(format!("invalid suffix in input: '{}'", quoted(value)));
    }
    refusal(format!(
        "invalid suffix in input '{}': '{}'",
        quoted(value),
        quoted(junk)
    ))
}

/// The whole numbers a value is worked out in, exactly: a `u128` while
/// every step fits in one, which most fields do, and a `BigUint` for the
/// field whose step does not. Each step of a `u128` answers None where it
/// would overflow.
trait Exact: Sized + Clone + Ord {
    fn of(value: u64) -> Self;
    /// `base` to the `exponent`.
    fn power(base: u32, exponent: usize) -> Option<Self>;
    /// The digits before a point and after it, as one whole number.
    fn from_digits(whole: &[u8], fraction: &[u8]) -> Option<Self>;
    fn times(&self, other: &Self) -> Option<Self>;
    fn plus_one(self) -> Option<Self>;
    fn over(&self, other: &Self) -> Self;
    /// `self - other`, which is never below zero where it is asked.
    fn minus(&self, other: &Self) -> Self;
    fn doubled(&self) -> Option<Self>;
    fn is_zero(&self) -> bool;
    fn is_odd(&self) -> bool;
    fn to_float(&self) -> Option<f64>;
    /// The decimal digits, appended to `out`.
    fn decimal(&self, out: &mut Vec<u8>);
    fn decimal_len(&self) -> usize;
}

impl Exact for u128 {
    fn of(value: u64) -> Self {
        u128::from(value)
    }

    fn power(base: u32, exponent: usize) -> Option<Self> {
        u128::from(base).checked_pow(u32::try_from(exponent).ok()?)
    }

    fn from_digits(whole: &[u8], fraction: &[u8]) -> Option<Self> {
        whole
            .iter()
            .chain(fraction)
            .try_fold(0_u128, |value, digit| {
                value.checked_mul(10)?.checked_add(u128::from(digit - b'0'))
            })
    }

    fn times(&self, other: &Self) -> Option<Self> {
        self.checked_mul(*other)
    }

    fn plus_one(self) -> Option<Self> {
        self.checked_add(1)
    }

    fn over(&self, other: &Self) -> Self {
        self / other
    }

    fn minus(&self, other: &Self) -> Self {
        self - other
    }

    fn doubled(&self) -> Option<Self> {
        self.checked_mul(2)
    }

    fn is_zero(&self) -> bool {
        *self == 0
    }

    fn is_odd(&self) -> bool {
        self & 1 == 1
    }

    fn to_float(&self) -> Option<f64> {
        BigUint::from(*self).to_f64()
    }

    fn decimal(&self, out: &mut Vec<u8>) {
        let mut digits = [0_u8; 39];
        let mut at = digits.len();
        let mut rest = *self;
        loop {
            at -= 1;
            digits[at] = b'0' + (rest % 10) as u8;
            rest /= 10;
            if rest == 0 {
                break;
            }
        }
        out.extend_from_slice(&digits[at..]);
    }

    fn decimal_len(&self) -> usize {
        self.checked_ilog10().map_or(1, |log| log as usize + 1)
    }
}

impl Exact for BigUint {
    fn of(value: u64) -> Self {
        BigUint::from(value)
    }

    fn power(base: u32, exponent: usize) -> Option<Self> {
        Some(BigUint::from(base).pow(exponent as u32))
    }

    fn from_digits(whole: &[u8], fraction: &[u8]) -> Option<Self> {
        BigUint::parse_bytes(&[whole, fraction].concat(), 10)
    }

    fn times(&self, other: &Self) -> Option<Self> {
        Some(self * other)
    }

    fn plus_one(self) -> Option<Self> {
        Some(self + 1_u8)
    }

    fn over(&self, other: &Self) -> Self {
        self / other
    }

    fn minus(&self, other: &Self) -> Self {
        self - other
    }

    fn doubled(&self) -> Option<Self> {
        Some(self << 1_usize)
    }

    fn is_zero(&self) -> bool {
        Zero::is_zero(self)
    }

    fn is_odd(&self) -> bool {
        self.bit(0)
    }

    fn to_float(&self) -> Option<f64> {
        self.to_f64()
    }

    fn decimal(&self, out: &mut Vec<u8>) {
        out.extend_from_slice(self.to_str_radix(10).as_bytes());
    }

    fn decimal_len(&self) -> usize {
        self.to_string().len()
    }
}

/// A field as `parse` read it: its sign, its digits before and after the
/// point, and the unit it is scaled by, as `(base, power)`.
struct Typed<'a> {
    negative: bool,
    whole: &'a [u8],
    fraction: &'a [u8],
    unit: Option<(u32, u32)>,
}

/// A value held exactly, `numerator / denominator`, and the decimals an
/// unscaled one was typed with, which `--to=none` prints it back at.
struct Value<E> {
    negative: bool,
    numerator: E,
    denominator: E,
    decimals: usize,
}

impl<E: Exact> Value<E> {
    /// The value `typed` holds in units of `from_unit`, counted in units
    /// of `to_unit`; None where a step does not fit in `E`.
    fn of(typed: &Typed, from_unit: u64, to_unit: u64) -> Option<Self> {
        let mut numerator = E::from_digits(typed.whole, typed.fraction)?;
        if let Some((base, power)) = typed.unit {
            numerator = numerator.times(&E::power(base, power as usize)?)?;
        }
        let numerator = numerator.times(&E::of(from_unit))?;
        let denominator = E::power(10, typed.fraction.len())?.times(&E::of(to_unit))?;
        Some(Value {
            negative: typed.negative && !numerator.is_zero(),
            numerator,
            denominator,
            decimals: if typed.unit.is_some() {
                0
            } else {
                typed.fraction.len()
            },
        })
    }
}

/// A unit suffix as `(base, power)` for `--from`: si and iec take the
/// bare letter, iec-i requires its `i`, auto takes either and lets the
/// `i` pick 1024, and nothing may follow. Under iec-i a unit not followed
/// by its `i` is the missing-`i` clause, whatever comes after it.
fn scale_of(value: &[u8], suffix: &[u8], from: Scale) -> Result<(u32, u32), StreamError> {
    let Some(power) = unit_power(suffix[0]) else {
        return Err(suffix_error(value, b""));
    };
    let tail = &suffix[1..];
    let (base, rest) = match from {
        Scale::IecI if tail.first() != Some(&b'i') => {
            return Err(refusal(format!(
                "missing 'i' suffix in input: '{}' (e.g Ki/Mi/Gi)",
                quoted(value)
            )));
        }
        Scale::IecI => (1024, &tail[1..]),
        Scale::Auto if tail.first() == Some(&b'i') => (1024, &tail[1..]),
        Scale::Auto | Scale::Si => (1000, tail),
        _ => (1024, tail),
    };
    if !rest.is_empty() {
        return Err(suffix_error(value, rest));
    }
    Ok((base, power))
}

/// One field: an optional `-`, digits with at most one point that a digit
/// follows (GNU reads no `+`, no bare trailing point and no exponent: `1e3`
/// is a number and the unknown suffix `e3`), then any unit. A real unit
/// with no `--from` is pointed at it, so the letter is checked before the
/// mode. A zero is unsigned, as GNU prints `-0` as `0`.
fn parse(value: &[u8], from: Scale) -> Result<Typed<'_>, StreamError> {
    let invalid = || refusal(format!("invalid number: '{}'", quoted(value)));
    let negative = value.first() == Some(&b'-');
    let digits_at = |at: usize| {
        value[at.min(value.len())..]
            .iter()
            .take_while(|b| b.is_ascii_digit())
            .count()
    };
    let start = usize::from(negative);
    let whole = digits_at(start);
    let point = start + whole;
    let fraction = if value.get(point) == Some(&b'.') {
        digits_at(point + 1)
    } else {
        0
    };
    let end = match (whole, fraction) {
        (_, 1..) => point + 1 + fraction,
        (1.., 0) => point,
        _ => return Err(invalid()),
    };
    let rest = &value[end..];
    if rest.first() == Some(&b'.') && fraction == 0 {
        return Err(invalid());
    }
    let spaced = rest.iter().take_while(|b| blank(**b)).count();
    if spaced > 0 && spaced == rest.len() && from == Scale::None {
        return Err(refusal(format!(
            "rejecting suffix in input: '{}' (consider using --from)",
            quoted(value)
        )));
    }
    let rest = &rest[spaced..];
    let mut unit = None;
    if !rest.is_empty() {
        if unit_power(rest[0]).is_none() {
            return Err(suffix_error(value, b""));
        }
        if from == Scale::None {
            return Err(refusal(format!(
                "rejecting suffix in input: '{}' (consider using --from)",
                quoted(value)
            )));
        }
        unit = Some(scale_of(value, rest, from)?);
    }
    Ok(Typed {
        negative,
        whole: &value[start..start + whole],
        fraction: &value[end - fraction..end],
        unit,
    })
}

/// `numerator / denominator` rounded half to even, as printf rounds.
fn half_even<E: Exact>(numerator: &E, denominator: &E) -> Option<E> {
    let kept = numerator.over(denominator);
    let twice = numerator.minus(&kept.times(denominator)?).doubled()?;
    Some(
        if twice > *denominator || twice == *denominator && kept.is_odd() {
            kept.plus_one()?
        } else {
            kept
        },
    )
}

/// The magnitude `numerator / denominator` of a value of sign `negative`,
/// to a whole number as --round says.
fn rounded<E: Exact>(numerator: &E, denominator: &E, round: Round, negative: bool) -> Option<E> {
    let kept = numerator.over(denominator);
    let rest = numerator.minus(&kept.times(denominator)?);
    let up = !rest.is_zero()
        && match round {
            Round::FromZero => true,
            Round::TowardsZero => false,
            Round::Up => !negative,
            Round::Down => negative,
            Round::Nearest => rest.doubled()? >= *denominator,
        };
    if up { kept.plus_one() } else { Some(kept) }
}

/// GNU's refusal of a value printed with more digits than it holds.
fn too_precise<E: Exact>(
    value: &Value<E>,
    numerator: &E,
    denominator: &E,
    places: u64,
) -> StreamError {
    let magnitude =
        numerator.to_float().unwrap_or(f64::MAX) / denominator.to_float().unwrap_or(1.0);
    let signed = if value.negative {
        -magnitude
    } else {
        magnitude
    };
    let general = render_float(signed, b'g', &[], None);
    let shown = String::from_utf8_lossy(&[general.prefix, general.body, general.suffix].concat())
        .into_owned();
    refusal(format!(
        "value/precision too large to be printed: '{shown}/{places}' (consider using --to)"
    ))
}

/// `places` decimals for a value whose whole part is `numerator /
/// denominator`, refused when its whole digits and those decimals are more
/// than GNU prints. A whole number has none to refuse: mirage prints every
/// digit of one, where GNU refuses to read one so long (`value too large
/// to be converted`).
fn within<E: Exact>(
    value: &Value<E>,
    numerator: &E,
    denominator: &E,
    places: u64,
) -> Result<usize, StreamError> {
    let whole = numerator.over(denominator).decimal_len();
    match usize::try_from(places) {
        Ok(fits) if fits == 0 || fits <= DIGITS.saturating_sub(whole) => Ok(fits),
        _ => Err(too_precise(value, numerator, denominator, places)),
    }
}

/// `scaled` with its last `places` digits after a point, zero-filled to
/// one whole digit at least.
fn fixed<E: Exact>(negative: bool, scaled: &E, places: usize, out: &mut Vec<u8>) {
    if negative {
        out.push(b'-');
    }
    let start = out.len();
    scaled.decimal(out);
    let shown = out.len() - start;
    if shown <= places {
        out.splice(start..start, std::iter::repeat_n(b'0', places + 1 - shown));
    }
    if places > 0 {
        out.insert(out.len() - places, b'.');
    }
}

/// A value as GNU numfmt prints it under `--to`, rounded as --round says
/// and with `precision` decimals when --format gives some; the length of
/// its number before the unit. `none` keeps the decimals it was typed with
/// and a scaled one is a whole number, in fixed notation (`1Y` is
/// twenty-five digits). A scale divides while it can, rounds keeping one
/// decimal below 10, which can carry it back over the base (999.4 is
/// 1.0k), and prints through printf, rounding half to even. Under a
/// precision it rounds to that many decimals, but to no more than three for
/// each time it divided, so `%.2f` shows 25.75 as 26.00. GNU reads into
/// a long double, so a value it cannot hold exactly may round up on the way
/// out (`1.10` prints as `1.11`); mirage keeps the value exact, as printf
/// does. None where a step does not fit in `E`.
fn format<E: Exact>(
    value: &Value<E>,
    to: Scale,
    round: Round,
    precision: Option<u64>,
    out: &mut Vec<u8>,
) -> Option<Result<usize, StreamError>> {
    let Value {
        negative,
        numerator,
        denominator,
        decimals,
    } = value;
    let start = out.len();
    if to == Scale::None {
        let typed = u64::try_from(*decimals).unwrap_or(u64::MAX);
        let places = match within(value, numerator, denominator, precision.unwrap_or(typed)) {
            Ok(places) => places,
            Err(refused) => return Some(Err(refused)),
        };
        let scaled = rounded(
            &numerator.times(&E::power(10, places)?)?,
            denominator,
            round,
            *negative,
        )?;
        fixed(*negative, &scaled, places, out);
        return Some(Ok(out.len() - start));
    }
    let (base, units) = match to {
        Scale::Si => (E::of(1000), SI_UNITS),
        _ => (E::of(1024), IEC_UNITS),
    };
    let ten = E::of(10);
    let top = units.len() - 1;
    let mut power = 0;
    let mut denominator = denominator.clone();
    while *numerator >= base.times(&denominator)? && power < top {
        denominator = denominator.times(&base)?;
        power += 1;
    }
    let shown = precision.map(|typed| usize::try_from(typed).unwrap_or(WIDEST));
    let places = match shown {
        // No finer than three decimals a step of the scale.
        Some(places) => places.min(3 * power),
        None => usize::from(*numerator < ten.times(&denominator)?),
    };
    let mut numerator = rounded(
        &numerator.times(&E::power(10, places)?)?,
        &denominator,
        round,
        *negative,
    )?;
    let mut denominator = E::power(10, places)?;
    if numerator >= base.times(&denominator)? && power < top {
        denominator = denominator.times(&base)?;
        power += 1;
    }
    let places = match shown {
        Some(places) => places,
        None => usize::from(power > 0 && numerator < ten.times(&denominator)?),
    };
    numerator = numerator.times(&E::power(10, places)?)?;
    let scaled = half_even(&numerator, &denominator)?;
    fixed(*negative, &scaled, places, out);
    let number = out.len() - start;
    out.extend_from_slice(units[power].as_bytes());
    if to == Scale::IecI && power > 0 {
        out.push(b'i');
    }
    Some(Ok(number))
}

struct Numfmt {
    config: Config,
    from_unit: u64,
    to_unit: u64,
    format: Option<Format>,
    /// The width a field is padded to, negative to pad on the right; 0 for
    /// none.
    padding: i64,
    /// Lines said of the fields --invalid let through, not yet taken.
    warnings: Vec<u8>,
    /// Whether --invalid=fail let a field through.
    invalid_seen: bool,
    fields: Vec<Interval>,
    delimiter: Option<u8>,
    header: u64,
    separator: u8,
    records: crate::commands::builtin::utils::records::Records,
    /// The next operand to convert.
    next: usize,
    /// Whether the last call stopped at its output window with records
    /// left to convert.
    again: bool,
    failed: bool,
    /// The field being converted, kept from one field to the next.
    field: Vec<u8>,
}

/// --header's count as GNU reads it: blanks, an optional `+` and digits
/// naming at least one record (coreutils 9.7).
fn header_count(value: &[u8]) -> Result<u64, StreamError> {
    let lead = value.iter().take_while(|b| b.is_ascii_whitespace()).count();
    let digits = value[lead..].strip_prefix(b"+").unwrap_or(&value[lead..]);
    std::str::from_utf8(digits)
        .ok()
        .filter(|text| !text.is_empty() && text.bytes().all(|b| b.is_ascii_digit()))
        .and_then(|text| text.parse::<u64>().ok())
        .filter(|count| *count > 0)
        .ok_or_else(|| refusal(format!("invalid header value '{}'", quoted(value))))
}

pub fn open(config: &[u8]) -> Result<Box<dyn Stream>, StreamError> {
    let config: Config = parse_config(config)?;
    let unit = |typed: &Option<Vec<u8>>| typed.as_deref().map_or(Ok(1), unit_size);
    let from_unit = unit(&config.from_unit)?;
    let to_unit = unit(&config.to_unit)?;
    let padding = config.padding.as_deref().map_or(Ok(0), padding_of)?;
    if config
        .delimiters
        .iter()
        .any(|delimiter| delimiter.len() > 1)
    {
        return Err(refusal(
            "the delimiter must be a single character".to_owned(),
        ));
    }
    let header = config
        .headers
        .iter()
        .try_fold(0, |_, value| header_count(value))?;
    let fields = match config.fields.as_slice() {
        [] => vec![Interval { first: 1, last: 1 }],
        [all] if all == b"-" => vec![Interval {
            first: 1,
            last: u64::MAX,
        }],
        [list] => intervals(list, Mode::Fields, "numfmt")?,
        _ => return Err(refusal("multiple field specifications".to_owned())),
    };
    if config.grouping && config.format.is_some() {
        return Err(refusal(
            "--grouping cannot be combined with --format".to_owned(),
        ));
    }
    let mut format = config.format.as_deref().map(format_of).transpose()?;
    if config.to != Scale::None {
        // The C locale's thousands separator is empty, so grouping groups
        // nothing, but a scale refuses it all the same.
        if config.grouping || format.as_ref().is_some_and(|layout| layout.grouping) {
            return Err(refusal("grouping cannot be combined with --to".to_owned()));
        }
        if let Some(layout) = format.as_mut() {
            let shown = quoted(config.format.as_deref().unwrap_or_default());
            layout.precision = layout
                .precision
                .map(|typed| scaled_precision(typed, &shown))
                .transpose()?;
        }
    }
    Ok(Box::new(Numfmt {
        from_unit,
        to_unit,
        format,
        padding,
        warnings: Vec::new(),
        invalid_seen: false,
        delimiter: config
            .delimiters
            .last()
            .map(|delimiter| delimiter.first().copied().unwrap_or(0)),
        separator: if config.zero_terminated { 0 } else { b'\n' },
        fields,
        header,
        config,
        records: crate::commands::builtin::utils::records::Records::default(),
        next: 0,
        again: false,
        failed: false,
        field: Vec::new(),
    }))
}

impl Numfmt {
    /// One field converted, past the `lead` blanks it starts with, and
    /// right-aligned to `width` where no option gives another. A field
    /// that is no number stops the run, or, under --invalid, goes out as it
    /// came, blanks and all, said of unless ignored, and fails the run at
    /// its end under `fail`.
    fn field(
        &mut self,
        field: &[u8],
        lead: usize,
        width: usize,
        out: &mut Vec<u8>,
    ) -> Result<(), StreamError> {
        let mode = self.config.invalid;
        match self.convert(&field[lead..], width, out) {
            Err(error) if mode != Invalid::Abort => {
                if mode != Invalid::Ignore {
                    self.warnings.extend_from_slice(error.message.as_bytes());
                    self.warnings.push(b'\n');
                }
                self.invalid_seen |= mode == Invalid::Fail;
                out.extend_from_slice(field);
                Ok(())
            }
            converted => converted,
        }
    }

    /// `typed` in units of --from-unit, counted in --to-unit's and set
    /// into `field` as `--to` says; None where a step does not fit in `E`.
    fn formatted<E: Exact>(
        &self,
        typed: &Typed,
        precision: Option<u64>,
        field: &mut Vec<u8>,
    ) -> Option<Result<usize, StreamError>> {
        let value = Value::<E>::of(typed, self.from_unit, self.to_unit)?;
        format(&value, self.config.to, self.config.round, precision, field)
    }

    /// One field with `--suffix` cut off its end when there, scaled by the
    /// units, then the number with the suffix after it, padded and set in
    /// --format's text. A format's width stands in for --padding, which
    /// stands in for `width`; with its zero flag the number is zero-filled to
    /// it before its unit, as printf fills it, and otherwise the whole field
    /// is padded with blanks.
    fn convert(
        &mut self,
        value: &[u8],
        width: usize,
        out: &mut Vec<u8>,
    ) -> Result<(), StreamError> {
        let mut field = std::mem::take(&mut self.field);
        field.clear();
        let converted = self.convert_into(value, width, &mut field, out);
        crate::release_capacity(&mut field);
        self.field = field;
        converted
    }

    fn convert_into(
        &self,
        value: &[u8],
        aligned: usize,
        field: &mut Vec<u8>,
        out: &mut Vec<u8>,
    ) -> Result<(), StreamError> {
        let suffix = &self.config.suffix;
        let number = value.strip_suffix(suffix.as_slice()).unwrap_or(value);
        let typed = parse(number, self.config.from)?;
        let layout = self.format.as_ref();
        let precision = layout.and_then(|layout| layout.precision);
        let digits = match self.formatted::<u128>(&typed, precision, field) {
            Some(digits) => digits,
            None => {
                field.clear();
                self.formatted::<BigUint>(&typed, precision, field)
                    .expect("a BigUint holds every step")
            }
        }?;
        let zero = layout
            .filter(|layout| layout.zero && !layout.left)
            .and_then(|layout| layout.width);
        if let Some(width) = zero {
            let sign = usize::from(field.first() == Some(&b'-'));
            let fill = width.saturating_sub(digits);
            field.splice(sign..sign, std::iter::repeat_n(b'0', fill));
        }
        field.extend_from_slice(suffix);
        let typed = layout
            .filter(|_| zero.is_none())
            .and_then(|layout| Some((layout.width?, layout.left)));
        let (width, left) = match typed {
            Some(spec) => spec,
            None if self.padding == 0 => (aligned, false),
            None => (self.padding.unsigned_abs() as usize, self.padding < 0),
        };
        let fill = width.saturating_sub(field.len());
        if let Some(layout) = layout {
            out.extend_from_slice(&layout.prefix);
        }
        if !left {
            out.resize(out.len() + fill, b' ');
        }
        out.extend_from_slice(field);
        if left {
            out.resize(out.len() + fill, b' ');
        }
        if let Some(layout) = layout {
            out.extend_from_slice(&layout.suffix);
        }
        Ok(())
    }

    /// Whether field `index` is selected; the ranges are sorted and
    /// apart, so a binary search finds the one that could hold it.
    fn selected(&self, index: u64) -> bool {
        let at = self.fields.partition_point(|range| range.last < index);
        self.fields
            .get(at)
            .is_some_and(|range| range.first <= index)
    }

    /// One record with its selected fields converted, as GNU cuts it
    /// (coreutils 9.7). At a -d byte every field is between two of them
    /// and a converted one loses its leading blanks. Otherwise one blank
    /// parts two fields and goes out as a space, any more lead the next
    /// field, and a converted field past the first, or that had them, is
    /// right-aligned to the width it came in. A selected field holding no
    /// number is refused, so is an empty record.
    fn record(&mut self, line: &[u8], out: &mut Vec<u8>) -> Result<(), StreamError> {
        if let Some(delimiter) = self.delimiter {
            for (index, field) in line.split(|b| *b == delimiter).enumerate() {
                if index > 0 {
                    out.push(delimiter);
                }
                if self.selected(index as u64 + 1) {
                    let lead = field.iter().take_while(|b| blank(**b)).count();
                    self.field(field, lead, 0, out)?;
                } else {
                    out.extend_from_slice(field);
                }
            }
            return Ok(());
        }
        let mut at = 0;
        let mut index = 1;
        loop {
            let lead = line[at..].iter().take_while(|b| blank(**b)).count();
            let end = at + lead + line[at + lead..].iter().take_while(|b| !blank(**b)).count();
            if self.selected(index) {
                let width = if index > 1 || lead > 0 { end - at } else { 0 };
                self.field(&line[at..end], lead, width, out)?;
            } else {
                out.extend_from_slice(&line[at..end]);
            }
            if end == line.len() {
                return Ok(());
            }
            out.push(b' ');
            at = end + 1;
            index += 1;
        }
    }

    /// A record, the header's ones copied as they are, and its separator
    /// when it had one.
    fn line(&mut self, line: &[u8], ended: bool, out: &mut Vec<u8>) -> Result<(), StreamError> {
        if self.header > 0 {
            self.header -= 1;
            out.extend_from_slice(line);
        } else {
            self.record(line, out)?;
        }
        if ended {
            out.push(self.separator);
        }
        Ok(())
    }

    /// The records or operands that fit one output window, the rest left
    /// for `drain`: a long `--suffix` on many short records would
    /// otherwise build all of their output in one call.
    fn step(&mut self, out: &mut Vec<u8>) -> Result<(), StreamError> {
        let start = out.len();
        self.again = false;
        if !self.config.operands.is_empty() {
            while self.next < self.config.operands.len() {
                if out.len() - start >= OUTPUT {
                    self.again = true;
                    return Ok(());
                }
                let value = std::mem::take(&mut self.config.operands[self.next]);
                self.next += 1;
                self.record(&value, out)?;
                out.push(self.separator);
            }
            return Ok(());
        }
        let mut records = std::mem::take(&mut self.records);
        let mut result = Ok(());
        while result.is_ok() {
            if out.len() - start >= OUTPUT {
                self.again = true;
                break;
            }
            match records.peek_span(self.separator) {
                crate::commands::builtin::utils::records::Take::Record((line, terminated)) => {
                    result = self.line(line, terminated, out);
                    records.advance();
                }
                _ => break,
            }
        }
        self.records = records;
        result
    }

    fn checked(&mut self, out: &mut Vec<u8>) -> Result<(), StreamError> {
        let result = self.step(out);
        self.failed = result.is_err();
        result
    }
}

impl Stream for Numfmt {
    fn feed(&mut self, input: &[u8], out: &mut Vec<u8>) -> Result<(), StreamError> {
        if self.failed || !self.config.operands.is_empty() {
            return Ok(());
        }
        self.records.push(input).map_err(|_| {
            StreamError::refusal(b"numfmt: error reading input: Cannot allocate memory", 1)
        })?;
        self.checked(out)
    }

    fn finish(&mut self, out: &mut Vec<u8>) -> Result<(), StreamError> {
        self.records.end();
        if self.failed {
            return Ok(());
        }
        self.checked(out)
    }

    fn busy(&self) -> bool {
        !self.failed && self.again
    }

    fn drain(&mut self, out: &mut Vec<u8>) -> Result<(), StreamError> {
        if self.failed {
            return Ok(());
        }
        self.checked(out)
    }

    fn status(&self) -> i32 {
        if self.invalid_seen { 2 } else { 0 }
    }

    fn take_stderr(&mut self, err: &mut Vec<u8>) {
        err.append(&mut self.warnings);
    }
}

#[cfg(test)]
mod tests {
    use super::{Round, Scale};

    fn numfmt(value: &str, to: &str, from: &str) -> Result<String, String> {
        let config = serde_json::json!({
            "to": to, "from": from, "suffix": "", "operands": [value],
        });
        let mut stream = super::open(config.to_string().as_bytes()).unwrap();
        let mut out = Vec::new();
        stream.finish(&mut out).map_err(|e| e.message)?;
        Ok(String::from_utf8(out).unwrap().trim_end().to_owned())
    }

    #[test]
    fn converts_as_gnu_does() {
        for (value, to, from, expected) in [
            ("1Y", "none", "si", "1000000000000000000000000"),
            ("1Q", "none", "iec", "1267650600228229401496703205376"),
            ("1.20", "none", "none", "1.20"),
            ("00012", "none", "none", "12"),
            ("1.0005K", "none", "si", "1001"),
            ("-0.0015K", "none", "si", "-2"),
            ("1k", "none", "iec", "1024"),
            ("1ki", "none", "auto", "1024"),
            ("1.5", "none", "iec-i", "1.5"),
            ("1000", "iec-i", "none", "1000"),
            ("1024", "iec-i", "none", "1.0Ki"),
            ("2.5", "si", "none", "2"),
            ("999.95", "si", "none", "1.0k"),
            ("-999.95", "si", "none", "-1.0k"),
            ("1023.95", "iec", "none", "1.0K"),
            ("1000.00000001", "si", "none", "1.1k"),
            ("1000000000000000000001", "si", "none", "1.1Z"),
            ("-0.04", "si", "none", "-0"),
            ("-0", "si", "none", "0"),
            ("-0.0", "none", "none", "0.0"),
            ("-0K", "none", "si", "0"),
        ] {
            assert_eq!(
                numfmt(value, to, from).as_deref(),
                Ok(expected),
                "{value} {to} {from}"
            );
        }
    }

    /// What `value` prints as in `E`: its number's length and the field,
    /// a refusal's message, or None where a step does not fit.
    fn formatted_in<E: super::Exact>(
        typed: &super::Typed,
        (from_unit, to_unit): (u64, u64),
        to: super::Scale,
        round: super::Round,
        precision: Option<u64>,
    ) -> Option<Result<(usize, Vec<u8>), String>> {
        let value = super::Value::<E>::of(typed, from_unit, to_unit)?;
        let mut field = Vec::new();
        let result = super::format(&value, to, round, precision, &mut field)?;
        Some(
            result
                .map(|digits| (digits, field))
                .map_err(|err| err.message),
        )
    }

    #[test]
    fn a_u128_prints_every_value_it_holds_as_a_biguint_does() {
        let values = [
            "0",
            "1",
            "-1",
            "-0.04",
            "0.0015",
            "999.95",
            "1023.95",
            "1000.00000001",
            "18446744073709551615",
            "18446744073709551616",
            "170141183460469231731687303715884105727.5",
            "340282366920938463463374607431768211455",
            "340282366920938463463374607431768211456",
            "1.5K",
            "-2.25M",
            "1Q",
            "12345678901234567890.123456789",
        ];
        let (mut held, mut outgrown) = (0, 0);
        for value in values {
            for from in [Scale::None, Scale::Si, Scale::Iec, Scale::Auto] {
                let Ok(typed) = super::parse(value.as_bytes(), from) else {
                    continue;
                };
                for to in [Scale::None, Scale::Si, Scale::Iec, Scale::IecI] {
                    for round in [
                        Round::Up,
                        Round::Down,
                        Round::FromZero,
                        Round::TowardsZero,
                        Round::Nearest,
                    ] {
                        for precision in [None, Some(0), Some(1), Some(3), Some(30)] {
                            for units in [(1, 1), (1024, 1), (1, 1000), (u64::MAX, 3)] {
                                let big = formatted_in::<num_bigint::BigUint>(
                                    &typed, units, to, round, precision,
                                )
                                .expect("a BigUint holds every step");
                                match formatted_in::<u128>(&typed, units, to, round, precision) {
                                    Some(small) => {
                                        held += 1;
                                        assert_eq!(small, big, "{value} {units:?} {precision:?}");
                                    }
                                    None => outgrown += 1,
                                }
                            }
                        }
                    }
                }
            }
        }
        assert!(held > 0 && outgrown > 0, "{held} held, {outgrown} outgrown");
    }

    #[test]
    fn a_value_past_what_a_u128_holds_prints_whole() {
        let past = "340282366920938463463374607431768211456";
        assert_eq!(numfmt(past, "none", "none").as_deref(), Ok(past));
        let (out, refusal) = records(
            serde_json::json!({"to": "none", "from": "iec", "from_unit": "8Ei"}),
            &[b"1Q\n"],
        );
        assert_eq!(refusal, None);
        assert_eq!(out, b"11692013098647223345629478661730264157247460343808\n");
    }

    #[test]
    fn refuses_as_gnu_does() {
        let refused = |message: &str| Err(format!("numfmt: {message}"));
        for (value, from, expected) in [
            (
                "1KiB",
                "iec",
                refused("invalid suffix in input '1KiB': 'iB'"),
            ),
            (
                "1KiB",
                "auto",
                refused("invalid suffix in input '1KiB': 'B'"),
            ),
            ("1m", "si", refused("invalid suffix in input: '1m'")),
            ("1e3", "none", refused("invalid suffix in input: '1e3'")),
            (
                "1K",
                "iec-i",
                refused("missing 'i' suffix in input: '1K' (e.g Ki/Mi/Gi)"),
            ),
            (
                "1K\u{c3}\u{a9}",
                "iec-i",
                refused("missing 'i' suffix in input: '1K\\303\\251' (e.g Ki/Mi/Gi)"),
            ),
            (
                "1Kii",
                "iec-i",
                refused("invalid suffix in input '1Kii': 'i'"),
            ),
            ("1iK", "iec-i", refused("invalid suffix in input: '1iK'")),
            (
                "1k",
                "none",
                refused("rejecting suffix in input: '1k' (consider using --from)"),
            ),
            ("+1", "si", refused("invalid number: '+1'")),
            ("1.", "none", refused("invalid number: '1.'")),
            ("x\\", "none", refused("invalid number: 'x\\\\'")),
            (
                "1K\\",
                "si",
                refused("invalid suffix in input '1K\\\\': '\\\\'"),
            ),
        ] {
            assert_eq!(numfmt(value, "none", from), expected, "{value} {from}");
        }
    }

    fn records(options: serde_json::Value, input: &[&[u8]]) -> (Vec<u8>, Option<String>) {
        let mut config = serde_json::json!({
            "to": "si", "from": "none", "suffix": "", "operands": [],
        });
        config
            .as_object_mut()
            .unwrap()
            .extend(options.as_object().unwrap().clone());
        let mut stream = super::open(config.to_string().as_bytes()).unwrap();
        let mut out = Vec::new();
        for chunk in input {
            if let Err(err) = stream.feed(chunk, &mut out) {
                return (out, Some(err.message));
            }
        }
        let err = stream.finish(&mut out).err().map(|err| err.message);
        (out, err)
    }

    /// The operands' output, the stream's warnings and status, and its
    /// refusal, under `options` over `to: none`.
    fn converted(
        options: serde_json::Value,
        operands: &[&str],
    ) -> (String, String, i32, Option<String>) {
        let mut config = serde_json::json!({
            "to": "none", "from": "none", "suffix": "", "operands": operands,
        });
        config
            .as_object_mut()
            .unwrap()
            .extend(options.as_object().unwrap().clone());
        let mut stream = match super::open(config.to_string().as_bytes()) {
            Ok(stream) => stream,
            Err(err) => return (String::new(), String::new(), 1, Some(err.message)),
        };
        let mut out = Vec::new();
        let refusal = stream.finish(&mut out).err().map(|err| err.message);
        while stream.busy() {
            stream.drain(&mut out).unwrap();
        }
        let mut warnings = Vec::new();
        stream.take_stderr(&mut warnings);
        let text = |bytes: Vec<u8>| String::from_utf8(bytes).unwrap();
        (text(out), text(warnings), stream.status(), refusal)
    }

    #[test]
    fn units_rounding_padding_and_formats_match_gnu() {
        use serde_json::json;
        for (options, operand, expected) in [
            (json!({"from_unit": "1024"}), "1.5", "1536.0\n"),
            (json!({"from_unit": "Ki"}), "1", "1024\n"),
            (json!({"from_unit": " +5"}), "1", "5\n"),
            (json!({"from_unit": "1000", "to": "si"}), "1500", "1.5M\n"),
            (json!({"to_unit": "1000"}), "1499", "2\n"),
            (json!({"to_unit": "1000"}), "1.5", "0.1\n"),
            (json!({"to_unit": "10"}), "1.55", "0.16\n"),
            (json!({"from_unit": "10", "to_unit": "3"}), "1", "4\n"),
            (json!({"to_unit": "1000"}), "-1500", "-2\n"),
            (
                json!({"to_unit": "1000", "round": "towards-zero"}),
                "1999",
                "1\n",
            ),
            (
                json!({"to_unit": "1000", "round": "nearest"}),
                "2500",
                "3\n",
            ),
            (json!({"round": "up", "to": "si"}), "1001", "1.1k\n"),
            (json!({"round": "down", "to": "si"}), "1999", "1.9k\n"),
            (json!({"round": "up", "to": "si"}), "-1001", "-1.0k\n"),
            (json!({"round": "down", "to": "si"}), "-1001", "-1.1k\n"),
            (json!({"round": "nearest", "to": "si"}), "1250", "1.3k\n"),
            (json!({"round": "nearest", "to": "si"}), "1049", "1.0k\n"),
            (json!({"round": "up", "to": "si"}), "9999", "10k\n"),
            (json!({"round": "down", "to": "si"}), "999999", "999k\n"),
            (json!({"padding": "10"}), "1000", "      1000\n"),
            (json!({"padding": "-10"}), "1000", "1000      \n"),
            (json!({"padding": "3"}), "123456", "123456\n"),
            (
                json!({"padding": "5", "suffix": "B", "to": "si"}),
                "1500",
                "1.5kB\n",
            ),
            (json!({"format": "%.3f"}), "1000", "1000.000\n"),
            (json!({"format": "%f"}), "1.50", "1.50\n"),
            (json!({"format": "%010f"}), "1000", "0000001000\n"),
            (json!({"format": "%-10f"}), "1000", "1000      \n"),
            (json!({"format": "%0-10f"}), "5", "5         \n"),
            (json!({"format": "%'05f"}), "5", "00005\n"),
            (json!({"format": "x%fy"}), "5", "x5y\n"),
            (json!({"format": "%%%f%%"}), "5", "%5%%\n"),
            (json!({"format": "%.f"}), "1234.5", "1235\n"),
            (json!({"format": "%.2f"}), "0.125", "0.13\n"),
            (
                json!({"format": "%.2f", "round": "down"}),
                "0.125",
                "0.12\n",
            ),
            (json!({"format": "%.1f"}), "-0.04", "-0.1\n"),
            (json!({"format": "%05.1f"}), "-5", "-05.0\n"),
            (json!({"format": "%.3f", "to": "si"}), "1234567", "1.235M\n"),
            (json!({"format": "%.0f", "to": "si"}), "1499", "2k\n"),
            (
                json!({"format": "%.4f", "to": "iec"}),
                "1000",
                "1000.0000\n",
            ),
            (
                json!({"format": "%08.1f", "to": "si"}),
                "1500",
                "000001.5k\n",
            ),
            (
                json!({"format": "%010.2f", "to": "si"}),
                "-1500",
                "-000001.50k\n",
            ),
            (
                json!({"format": "%10.1f", "to": "iec"}),
                "1048576",
                "      1.0M\n",
            ),
            (
                json!({"format": "x%-6.1fy", "to": "si"}),
                "1500",
                "x1.5k  y\n",
            ),
            (
                json!({"format": "%8.1f", "suffix": "B", "to": "si"}),
                "1500",
                "   1.5kB\n",
            ),
            (json!({"format": "%3f", "padding": "10"}), "1", "  1\n"),
        ] {
            let (out, _, status, refusal) = converted(options.clone(), &[operand]);
            assert_eq!(
                (out.as_str(), status, refusal),
                (expected, 0, None),
                "{options} {operand}"
            );
        }
    }

    #[test]
    fn bad_options_and_fields_are_refused_or_let_through_as_gnu_does() {
        use serde_json::json;
        for (options, expected) in [
            (json!({"from_unit": "0"}), "numfmt: invalid unit size: '0'"),
            (
                json!({"from_unit": "KiB"}),
                "numfmt: invalid unit size: 'KiB'",
            ),
            (
                json!({"to_unit": "16Ei"}),
                "numfmt: invalid unit size: '16Ei'",
            ),
            (
                json!({"from_unit": "1i"}),
                "numfmt: invalid unit size: '1i'",
            ),
            (json!({"padding": "0"}), "numfmt: invalid padding value '0'"),
            (json!({"padding": ""}), "numfmt: invalid padding value ''"),
            (
                json!({"format": "abc"}),
                "numfmt: format 'abc' has no % directive",
            ),
            (json!({"format": "%"}), "numfmt: format '%' ends in %"),
            (
                json!({"format": "%f%f"}),
                "numfmt: format '%f%f' has too many % directives",
            ),
            (
                json!({"format": "%-'5f"}),
                "numfmt: invalid format '%-\\'5f', directive must be %[0]['][-][N][.][N]f",
            ),
        ] {
            let (_, _, _, refusal) = converted(options.clone(), &["1"]);
            assert_eq!(refusal.as_deref(), Some(expected), "{options}");
        }
        let (out, _, _, refusal) = converted(json!({"format": "%.34f"}), &["1"]);
        assert_eq!(out, "");
        assert_eq!(
            refusal.as_deref(),
            Some("numfmt: value/precision too large to be printed: '1/34' (consider using --to)")
        );
        let (out, _, _, _) = converted(json!({"format": "%.33f"}), &["1"]);
        assert_eq!(out.len(), 36);
        for format in ["%.999999999999999999999f", "%.9223372036854775808f"] {
            for to in ["none", "si"] {
                let (_, _, _, refusal) = converted(json!({"format": format, "to": to}), &["1"]);
                let said = format!("numfmt: invalid precision in format '{format}'");
                assert_eq!(refusal, Some(said), "{format} {to}");
            }
        }
        let options = json!({"format": "%.9223372036854775807f"});
        let (_, _, _, refusal) = converted(options, &["1"]);
        assert_eq!(
            refusal.as_deref(),
            Some(
                "numfmt: value/precision too large to be printed: \
                 '1/9223372036854775807' (consider using --to)"
            )
        );
        // A scaled value takes printf's int precision, and as many digits.
        for (format, value, expected) in [
            ("%.9223372036854775807f", "1", "1.000000\n"),
            ("%.4294967301f", "1", "1.00000\n"),
            (
                "%.40f",
                "1500",
                "1.5000000000000000000000000000000000000000k\n",
            ),
        ] {
            let (out, _, _, _) = converted(json!({"format": format, "to": "si"}), &[value]);
            assert_eq!(out, expected, "{format}");
        }
        let (_, _, _, refusal) = converted(json!({"format": "%.2147483647f", "to": "si"}), &["1"]);
        assert_eq!(
            refusal.as_deref(),
            Some("numfmt: invalid format '%.2147483647f': precision too large")
        );
        let invalid = ["abc", "12", "def"];
        let said = "numfmt: invalid number: 'abc'\nnumfmt: invalid number: 'def'\n";
        assert_eq!(
            converted(json!({"invalid": "fail"}), &invalid),
            ("abc\n12\ndef\n".into(), said.into(), 2, None)
        );
        assert_eq!(
            converted(json!({"invalid": "warn", "padding": "6"}), &invalid),
            ("abc\n    12\ndef\n".into(), said.into(), 0, None)
        );
        assert_eq!(
            converted(json!({"invalid": "ignore"}), &invalid),
            ("abc\n12\ndef\n".into(), String::new(), 0, None)
        );
        let split = json!({"invalid": "warn", "delimiters": [":"], "fields": ["2"]});
        assert_eq!(
            converted(split, &["a:  nope:b", "a:\t 2000:b"]),
            (
                "a:  nope:b\na:2000:b\n".into(),
                "numfmt: invalid number: 'nope'\n".into(),
                0,
                None
            )
        );
        let (out, _, _, refusal) = converted(json!({"invalid": "abort"}), &invalid);
        assert_eq!(
            (out.as_str(), refusal.as_deref()),
            ("", Some("numfmt: invalid number: 'abc'"))
        );
    }

    #[test]
    fn records_split_into_fields_as_gnu_cuts_them() {
        let all = serde_json::json!({"fields": ["-"]});
        for (options, input, expected, refusal) in [
            (
                all.clone(),
                &b"  1000   2000\n"[..],
                &b"  1.0k   2.0k\n"[..],
                None,
            ),
            (
                serde_json::json!({}),
                b"1000\t\t2000\n",
                b"1.0k \t2000\n",
                None,
            ),
            (
                serde_json::json!({"fields": ["2"]}),
                b"1000\t\t2000\n",
                b"1000  2.0k\n",
                None,
            ),
            (
                serde_json::json!({}),
                b"   123456789 x\n",
                b"        124M x\n",
                None,
            ),
            (serde_json::json!({}), b"1000000 2\n", b"1.0M 2\n", None),
            (
                all.clone(),
                b"1  2  \n",
                b"1  2 ",
                Some("invalid number: ''"),
            ),
            (
                serde_json::json!({}),
                b"100\n\n200\n",
                b"100\n",
                Some("invalid number: ''"),
            ),
            (serde_json::json!({}), b"1000\n20", b"1.0k\n20", None),
            (
                serde_json::json!({"fields": ["1,3"]}),
                b"1000 2000 3000\n",
                b"1.0k 2000 3.0k\n",
                None,
            ),
            (
                serde_json::json!({"delimiters": [","], "fields": ["-"]}),
                b" 1000, 2000\n",
                b"1.0k,2.0k\n",
                None,
            ),
            (
                serde_json::json!({"delimiters": [","], "fields": ["2"]}),
                b"1000, 2000 \n",
                b"1000,",
                Some("rejecting suffix in input: '2000 ' (consider using --from)"),
            ),
            (
                serde_json::json!({"headers": ["1"]}),
                b"h1 h2\n1000 2000\n",
                b"h1 h2\n1.0k 2000\n",
                None,
            ),
            (
                serde_json::json!({"zero_terminated": true}),
                b"1000\n2000\0",
                b"1.0k 2000\0",
                None,
            ),
        ] {
            let (out, err) = records(options, &[input]);
            assert_eq!(
                (out.as_slice(), err.as_deref()),
                (expected, refusal.map(|r| format!("numfmt: {r}")).as_deref()),
                "{input:?}"
            );
        }
    }

    #[test]
    fn options_are_refused_in_gnus_words() {
        let opened = |options: serde_json::Value| {
            let mut config = serde_json::json!({
                "to": "si", "from": "none", "suffix": "", "operands": [],
            });
            config
                .as_object_mut()
                .unwrap()
                .extend(options.as_object().unwrap().clone());
            super::open(config.to_string().as_bytes())
                .err()
                .map(|err| err.message)
        };
        let hint = "\nTry 'numfmt --help' for more information.";
        for (options, expected) in [
            (
                serde_json::json!({"fields": ["0"]}),
                format!("numfmt: fields are numbered from 1{hint}"),
            ),
            (
                serde_json::json!({"fields": ["3-2"]}),
                format!("numfmt: invalid decreasing range{hint}"),
            ),
            (
                serde_json::json!({"fields": ["1", "2"]}),
                "numfmt: multiple field specifications".to_owned(),
            ),
            (
                serde_json::json!({"delimiters": ["ab", ","]}),
                "numfmt: the delimiter must be a single character".to_owned(),
            ),
            (
                serde_json::json!({"headers": ["0"]}),
                "numfmt: invalid header value '0'".to_owned(),
            ),
            (
                serde_json::json!({"headers": ["-1"]}),
                "numfmt: invalid header value '-1'".to_owned(),
            ),
        ] {
            assert_eq!(opened(options).as_deref(), Some(expected.as_str()));
        }
        assert_eq!(
            opened(serde_json::json!({"headers": [" 1"], "delimiters": [""]})),
            None
        );
    }

    #[test]
    fn a_record_split_over_many_feeds_is_searched_once() {
        let config = r#"{"to":"si","from":"none","suffix":"","operands":[]}"#;
        let mut stream = super::open(config.as_bytes()).unwrap();
        let mut out = Vec::new();
        stream.feed(b"1000", &mut out).unwrap();
        for _ in 0..1000 {
            stream.feed(b" xxxxxxxx", &mut out).unwrap();
        }
        stream.feed(b"\n2000\n", &mut out).unwrap();
        assert!(out.starts_with(b"1.0k xxxxxxxx") && out.ends_with(b"xxxxxxxx\n2.0k\n"));
        assert_eq!(out.len(), 4 + 9 * 1000 + 1 + 5);
    }

    #[test]
    fn a_long_suffix_on_many_records_comes_out_a_window_at_a_time() {
        let suffix = "B".repeat(super::OUTPUT);
        let operands: Vec<String> = (0..8).map(|i| i.to_string()).collect();
        for operands in [operands, Vec::new()] {
            let config = serde_json::json!({
                "to": "none", "from": "none", "suffix": suffix, "operands": operands,
            });
            let mut stream = super::open(config.to_string().as_bytes()).unwrap();
            let mut total = Vec::new();
            let mut window = |stream: &mut Box<dyn crate::Stream>, out: &mut Vec<u8>| loop {
                assert!(out.len() <= 2 * super::OUTPUT);
                total.append(out);
                if !stream.busy() {
                    break;
                }
                stream.drain(out).unwrap();
            };
            let mut out = Vec::new();
            stream.feed(b"0\n1\n2\n3\n4\n5\n6\n7\n", &mut out).unwrap();
            window(&mut stream, &mut out);
            stream.finish(&mut out).unwrap();
            window(&mut stream, &mut out);
            let expected: String = (0..8).map(|i| format!("{i}{suffix}\n")).collect();
            assert_eq!(total, expected.as_bytes());
        }
    }
}
