// Adapted from jq 1.8.2 (MIT), src/builtin.c, src/jv.c, src/jv_aux.c and src/jv_print.c. See licenses/third_party/jq.txt.

use std::borrow::Borrow;
use std::cell::{Cell, RefCell};
use std::cmp::Ordering;
use std::collections::{HashMap, HashSet};
use std::fmt::{self, Write};
use std::hash::{BuildHasher, Hash, Hasher};
use std::ops::Deref;
use std::sync::atomic::{self, AtomicU64};
use std::sync::{Arc, LazyLock};

use foldhash::fast::{FixedState, RandomState};

use super::meter::{self, Charge};

/// jq's MAX_CMP_DEPTH, MAX_PRINT_DEPTH and MAX_PARSING_DEPTH.
pub(crate) const MAX_DEPTH: usize = 10000;

/// A comparison or a parse that went past [`MAX_DEPTH`].
#[derive(Debug)]
pub(crate) struct TooDeep;

/// A jq number: its double, and the literal it was read from, which jq
/// 1.8 prints back as written (`1.000`, `1E+2`) until arithmetic
/// replaces it. A literal the double prints the same is [`PRINTED`].
#[derive(Clone, Debug)]
pub(crate) struct Number {
    value: f64,
    literal: Option<Arc<Text>>,
}

/// How a number is stored, which decides what it equals.
#[derive(Clone, Copy, PartialEq)]
pub(crate) enum NumberForm {
    Computed,
    /// A literal whose double prints back as written.
    RoundTrip,
    /// Any other literal, such as `1.0`.
    Literal,
}

/// The literal of a number its double prints back as written: one shared
/// empty text, so such a number holds no text of its own. No literal read
/// from text is empty.
static PRINTED: LazyLock<Arc<Text>> = LazyLock::new(|| {
    let _suspended = meter::suspend();
    Arc::new(Text::new("".into()))
});

impl Number {
    pub(crate) fn new(value: f64) -> Self {
        Self {
            value,
            literal: None,
        }
    }

    /// A number read from `text`, a JSON number literal.
    pub(crate) fn literal(text: &str) -> Self {
        let literal = if prints_as_written(text) {
            Arc::clone(&PRINTED)
        } else {
            Arc::new(Text::new(canonical(text).into_boxed_str()))
        };
        Self {
            value: text.parse::<f64>().unwrap_or(f64::NAN),
            literal: Some(literal),
        }
    }

    /// The number `text` is when it spells a plain decimal as decNumber
    /// spells it, found in one pass; None for any other text, which
    /// [`number_token`] reads.
    pub(crate) fn plain(text: &[u8]) -> Option<Self> {
        let decimal = PlainDecimal::read(text)?;
        let value = decimal.exact_value();
        if let Some(value) = value.filter(|_| decimal.prints_as_written()) {
            return Some(Self {
                value,
                literal: Some(Arc::clone(&PRINTED)),
            });
        }
        let text = std::str::from_utf8(text).ok()?;
        Some(Self {
            value: value.or_else(|| text.parse().ok())?,
            literal: Some(Arc::new(Text::new(text.into()))),
        })
    }

    pub(crate) fn value(&self) -> f64 {
        self.value
    }

    pub(crate) fn form(&self) -> NumberForm {
        match &self.literal {
            None => NumberForm::Computed,
            Some(text) if text.is_empty() => NumberForm::RoundTrip,
            Some(_) => NumberForm::Literal,
        }
    }

    /// decNumber's minus: a literal keeps its digits, and zero its sign
    /// dropped.
    pub(crate) fn negate(&self) -> Self {
        let value = -self.value;
        let literal = self.literal.as_ref().map(|text| {
            let text = spelled(text, self.value);
            let negated: Box<str> = if text
                .bytes()
                .take_while(|byte| *byte != b'E')
                .all(|byte| matches!(byte, b'-' | b'0' | b'.'))
            {
                text.trim_start_matches('-').into()
            } else if let Some(rest) = text.strip_prefix('-') {
                rest.into()
            } else {
                format!("-{text}").into_boxed_str()
            };
            if *negated == *printed(value) {
                Arc::clone(&PRINTED)
            } else {
                Arc::new(Text::new(negated))
            }
        });
        Self { value, literal }
    }
}

/// The most digits a decimal reads back from its double with.
const EXACT_DIGITS: usize = 15;

/// What one pass over a decimal in decNumber's own spelling finds: a sign,
/// an integer part with no zero leading it, and a fraction of at most six
/// places after a zero integer part.
struct PlainDecimal {
    negative: bool,
    /// Its digits as one integer, while they are few enough to be exact.
    digits: u64,
    count: usize,
    places: usize,
    /// The zeros after the point, when the integer part is zero.
    leading: usize,
    ends_in_zero: bool,
}

impl PlainDecimal {
    fn read(text: &[u8]) -> Option<Self> {
        let negative = text.first() == Some(&b'-');
        let body = &text[usize::from(negative)..];
        let mut decimal = Self {
            negative,
            digits: 0,
            count: 0,
            places: 0,
            leading: 0,
            ends_in_zero: false,
        };
        let mut point = None;
        for (at, &byte) in body.iter().enumerate() {
            match byte {
                b'0'..=b'9' => {
                    if decimal.count < EXACT_DIGITS {
                        decimal.digits = decimal.digits * 10 + u64::from(byte - b'0');
                    }
                    decimal.count += 1;
                    if decimal.digits == 0 && point.is_some() {
                        decimal.leading += 1;
                    }
                }
                b'.' if point.is_none() && at > 0 => point = Some(at),
                _ => return None,
            }
        }
        let integer = point.unwrap_or(body.len());
        decimal.places = decimal.count - integer;
        decimal.ends_in_zero = body.last() == Some(&b'0');
        let zero = body.first() == Some(&b'0');
        let canonical = decimal.count > 0
            && (!zero || integer == 1)
            && (point.is_none() || decimal.places > 0)
            && (!zero || decimal.places <= 6);
        canonical.then_some(decimal)
    }

    /// Its double, while its digits and the power of ten under them are both
    /// exact, so one division rounds it.
    fn exact_value(&self) -> Option<f64> {
        const POWERS: [f64; EXACT_DIGITS + 1] = [
            1e0, 1e1, 1e2, 1e3, 1e4, 1e5, 1e6, 1e7, 1e8, 1e9, 1e10, 1e11, 1e12, 1e13, 1e14, 1e15,
        ];
        let value =
            (self.count <= EXACT_DIGITS).then(|| self.digits as f64 / POWERS[self.places])?;
        Some(if self.negative { -value } else { value })
    }

    /// Whether its double prints as it is written, as [`prints_as_written`]
    /// tells of any literal.
    fn prints_as_written(&self) -> bool {
        self.count <= EXACT_DIGITS && (self.places == 0 || !self.ends_in_zero) && self.leading <= 3
    }
}

/// A number's literal spelled out: the double's own spelling for one
/// that prints the same.
fn spelled(literal: &Arc<Text>, value: f64) -> Arc<Text> {
    if literal.is_empty() {
        Arc::new(Text::new(printed(value).into_boxed_str()))
    } else {
        Arc::clone(literal)
    }
}

/// How jq prints `x` computed.
fn printed(x: f64) -> String {
    let mut out = String::new();
    format_double(x, &mut out);
    out
}

/// Whether `text` is how both decNumber and jq's printer spell the double
/// it reads as: a plain decimal of at most fifteen digits, with no zero
/// leading its integer part or ending its fraction, and at most three
/// zeros after the point before the first digit of a fraction under one.
/// Fifteen digits read back as written, so the double's shortest
/// spelling is the text.
fn prints_as_written(text: &str) -> bool {
    let body = text.strip_prefix('-').unwrap_or(text);
    let (int, frac) = body.split_once('.').unwrap_or((body, ""));
    let leading = if int == "0" {
        frac.bytes().take_while(|b| *b == b'0').count()
    } else {
        0
    };
    !int.is_empty()
        && int.bytes().all(|b| b.is_ascii_digit())
        && (int == "0" || !int.starts_with('0'))
        && (int.len() == body.len()
            || (!frac.is_empty()
                && frac.bytes().all(|b| b.is_ascii_digit())
                && !frac.ends_with('0')))
        && leading <= 3
        && int.len() + frac.len() <= 15
}

/// decNumber's to-scientific-string of a JSON number literal.
fn canonical(text: &str) -> String {
    if is_canonical(text) {
        let out = text.to_string();
        let _out_charge = Charge::open(out.capacity());
        return out;
    }
    respelled(text)
}

fn respelled(text: &str) -> String {
    let (negative, rest) = match text.strip_prefix('-') {
        Some(rest) => (true, rest),
        None => (false, text.strip_prefix('+').unwrap_or(text)),
    };
    let (mantissa, exponent) = match rest.find(['e', 'E']) {
        Some(at) => (&rest[..at], &rest[at + 1..]),
        None => (rest, "0"),
    };
    let (int, frac) = mantissa.split_once('.').unwrap_or((mantissa, ""));
    let exponent: i64 = exponent.parse().unwrap_or(if exponent.starts_with('-') {
        i64::MIN / 4
    } else {
        i64::MAX / 4
    });
    let mut digits: String = int.chars().chain(frac.chars()).collect();
    let _digits_charge = Charge::open(digits.capacity());
    let stripped = digits.trim_start_matches('0').len();
    digits.drain(..digits.len() - stripped);
    if digits.is_empty() {
        digits.push('0');
    }
    let exp = exponent.saturating_sub(frac.len() as i64);
    let n = digits.len() as i64;
    let adjusted = exp.saturating_add(n - 1);
    let mut out = String::new();
    if negative {
        out.push('-');
    }
    if exp <= 0 && adjusted >= -6 {
        if exp == 0 {
            out.push_str(&digits);
        } else {
            let point = n + exp;
            if point > 0 {
                out.push_str(&digits[..point as usize]);
                out.push('.');
                out.push_str(&digits[point as usize..]);
            } else {
                out.push_str("0.");
                out.extend(std::iter::repeat_n('0', (-point) as usize));
                out.push_str(&digits);
            }
        }
    } else {
        out.push_str(&digits[..1]);
        if n > 1 {
            out.push('.');
            out.push_str(&digits[1..]);
        }
        out.push('E');
        if adjusted >= 0 {
            out.push('+');
        }
        out.push_str(&adjusted.to_string());
    }
    let _out_charge = Charge::open(out.capacity());
    out
}

/// Whether `text` is already decNumber's spelling of itself: a plain
/// decimal with no exponent, no leading zero, and at most six places
/// after a zero integer part.
fn is_canonical(text: &str) -> bool {
    let digits = text.strip_prefix('-').unwrap_or(text);
    let (int, frac) = match digits.split_once('.') {
        Some((int, frac)) => (int, Some(frac)),
        None => (digits, None),
    };
    !int.is_empty()
        && int.bytes().all(|b| b.is_ascii_digit())
        && (int == "0" || !int.starts_with('0'))
        && frac.is_none_or(|frac| {
            !frac.is_empty()
                && frac.bytes().all(|b| b.is_ascii_digit())
                && (int != "0" || frac.len() <= 6)
        })
}

/// jvp_dtoa_fmt: the shortest digits that read back as `x`, laid out the
/// way jq prints a computed number.
pub(crate) fn format_double(x: f64, out: &mut String) {
    if x.is_nan() {
        out.push_str("null");
        return;
    }
    let x = x.clamp(-f64::MAX, f64::MAX);
    if x.is_sign_negative() {
        out.push('-');
    }
    if x == 0.0 {
        out.push('0');
        return;
    }
    let x = x.abs();
    if x < 1e15 && x.fract() == 0.0 {
        let _ = write!(out, "{}", x as u64);
        return;
    }
    let mut sci = Scratch::default();
    let _ = write!(sci, "{x:e}");
    let sci = sci.as_str();
    let (mantissa, exp) = sci.split_once('e').unwrap_or((sci, "0"));
    let (lead, rest) = mantissa.split_at(1);
    let rest = rest.strip_prefix('.').unwrap_or(rest);
    let decpt = exp.parse::<i32>().unwrap_or(0) + 1;
    let nd = 1 + rest.len() as i32;
    if decpt <= -4 || decpt > nd + 15 {
        out.push_str(lead);
        if nd > 1 {
            out.push('.');
            out.push_str(rest);
        }
        let e = decpt - 1;
        let _ = write!(out, "e{}{:02}", if e < 0 { '-' } else { '+' }, e.abs());
    } else if decpt <= 0 {
        out.push_str("0.");
        out.extend(std::iter::repeat_n('0', (-decpt) as usize));
        out.push_str(lead);
        out.push_str(rest);
    } else if decpt >= nd {
        out.push_str(lead);
        out.push_str(rest);
        out.extend(std::iter::repeat_n('0', (decpt - nd) as usize));
    } else {
        out.push_str(lead);
        out.push_str(&rest[..decpt as usize - 1]);
        out.push('.');
        out.push_str(&rest[decpt as usize - 1..]);
    }
}

/// Room on the stack for a double's shortest `{:e}` spelling.
#[derive(Default)]
struct Scratch {
    bytes: [u8; 32],
    len: usize,
}

impl Scratch {
    fn as_str(&self) -> &str {
        std::str::from_utf8(&self.bytes[..self.len]).expect("formatting writes UTF-8")
    }
}

impl fmt::Write for Scratch {
    fn write_str(&mut self, text: &str) -> fmt::Result {
        let end = self.len + text.len();
        self.bytes
            .get_mut(self.len..end)
            .ok_or(fmt::Error)?
            .copy_from_slice(text.as_bytes());
        self.len = end;
        Ok(())
    }
}

const BASE: usize = 16;
/// Up to this many fields an object keeps no index: a lookup scans them,
/// which costs about what hashing the key does and saves the table.
const SCAN: usize = 8;
/// The bytes a digest reads at each end of a string.
const DIGESTED_BYTES: usize = 64;
/// The usual `width` of a digest.
pub(crate) const DIGESTED_ITEMS: usize = 8;
/// How many fields of the wanted object a digest of an item reads.
const DIGESTED_FIELDS: usize = 64;
/// The most distinct keys a parse shares between the objects it builds.
const SHARED_KEYS: usize = 4096;
/// The longest key a parse shares, so the keys it keeps hold at most
/// [`SHARED_KEYS`] times this many bytes.
const SHARED_KEY_BYTES: usize = 64;
const INDEX: usize = 32;
/// The longest number literal read whole; a longer one is read a byte a
/// step.
pub(crate) const LITERAL: usize = 4096;

fn list_bytes(len: usize) -> usize {
    BASE + len * std::mem::size_of::<Value>()
}

/// A string's text, charged to the meter current when it was made.
pub(crate) struct Text {
    text: String,
    charge: Charge,
}

impl Text {
    pub(crate) fn new(text: Box<str>) -> Self {
        let charge = Charge::open(BASE + text.len());
        Self {
            text: text.into_string(),
            charge,
        }
    }

    /// Append `more` in place, the buffer growing as a `String` grows and
    /// charged for its capacity, so a string a `reduce` grows is not copied
    /// on every step.
    pub(crate) fn push_str(&mut self, more: &str) {
        self.text.push_str(more);
        self.charge.set(BASE + self.text.capacity());
    }

    pub(crate) fn as_str(&self) -> &str {
        &self.text
    }
}

impl Deref for Text {
    type Target = str;
    fn deref(&self) -> &str {
        &self.text
    }
}

impl fmt::Display for Text {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(&self.text)
    }
}

impl fmt::Debug for Text {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        fmt::Debug::fmt(&self.text, f)
    }
}

impl PartialEq for Text {
    fn eq(&self, other: &Self) -> bool {
        self.text == other.text
    }
}

impl Eq for Text {}

impl PartialEq<str> for Text {
    fn eq(&self, other: &str) -> bool {
        &*self.text == other
    }
}

impl PartialOrd for Text {
    fn partial_cmp(&self, other: &Self) -> Option<Ordering> {
        Some(self.cmp(other))
    }
}

impl Ord for Text {
    fn cmp(&self, other: &Self) -> Ordering {
        self.text.cmp(&other.text)
    }
}

impl Hash for Text {
    fn hash<H: Hasher>(&self, state: &mut H) {
        self.text.hash(state);
    }
}

#[derive(Clone, Debug, Eq, Hash, PartialEq)]
pub(crate) struct Key(Arc<Text>);

impl Key {
    pub(crate) fn text(&self) -> Arc<Text> {
        Arc::clone(&self.0)
    }
}

impl Deref for Key {
    type Target = str;

    fn deref(&self) -> &str {
        &self.0
    }
}

impl Borrow<str> for Key {
    fn borrow(&self) -> &str {
        self
    }
}

impl From<Arc<Text>> for Key {
    fn from(text: Arc<Text>) -> Self {
        Self(text)
    }
}

impl From<&str> for Key {
    fn from(text: &str) -> Self {
        Self(Arc::new(Text::new(text.into())))
    }
}

impl From<String> for Key {
    fn from(text: String) -> Self {
        Self(Arc::new(Text::new(text.into_boxed_str())))
    }
}

/// The keys a parse made so far, which the next object to use one shares.
#[derive(Default)]
pub(crate) struct Keys(HashSet<Key, RandomState>);

impl Keys {
    /// The key spelled `text`: the one made before, else a new one, kept
    /// while there is room and it is short.
    pub(crate) fn key(&mut self, text: &str) -> Key {
        if let Some(key) = self.0.get(text) {
            return key.clone();
        }
        let key = Key::from(text);
        if self.0.len() < SHARED_KEYS && key.len() <= SHARED_KEY_BYTES {
            self.0.insert(key.clone());
        }
        key
    }

    /// The bytes its table holds.
    pub(crate) fn bytes(&self) -> usize {
        self.0.capacity() * INDEX
    }

    pub(crate) fn clear(&mut self) {
        self.0.clear();
    }
}

/// An array's items, charged to the meter current when the list was made
/// and kept in step as it grows. Dropping the last reference to a deep
/// value tears it down with a loop, not recursion, so nesting cannot
/// overflow the stack.
pub(crate) struct List {
    items: Vec<Value>,
    charge: Charge,
}

impl List {
    pub(crate) fn new(items: Vec<Value>) -> Self {
        let charge = Charge::open(list_bytes(items.capacity()));
        Self { items, charge }
    }

    fn recharge(&mut self) {
        self.charge.set(list_bytes(self.items.capacity()));
    }

    pub(crate) fn push(&mut self, value: Value) {
        self.items.push(value);
        self.recharge();
    }

    pub(crate) fn extend(&mut self, values: impl IntoIterator<Item = Value>) {
        self.items.extend(values);
        self.recharge();
    }

    pub(crate) fn truncate(&mut self, len: usize) {
        self.items.truncate(len);
        self.recharge();
    }

    /// Set item `at`, padding with null up to it as jv_array_set does.
    pub(crate) fn set(&mut self, at: usize, value: Value) {
        if at >= self.items.len() {
            self.items.resize(at + 1, Value::Null);
        }
        self.items[at] = value;
        self.recharge();
    }
}

impl Default for List {
    fn default() -> Self {
        Self::new(Vec::new())
    }
}

impl Clone for List {
    fn clone(&self) -> Self {
        Self::new(self.items.clone())
    }
}

impl fmt::Debug for List {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        fmt::Debug::fmt(&self.items, f)
    }
}

impl Deref for List {
    type Target = Vec<Value>;
    fn deref(&self) -> &Vec<Value> {
        &self.items
    }
}

impl Drop for List {
    fn drop(&mut self) {
        if weigh_items(&self.items, &mut { LIGHT }, true) {
            return;
        }
        let items = std::mem::take(&mut self.items);
        if let Some(items) = defer(items, &mut self.charge).and_then(shallow) {
            teardown(items);
        }
    }
}

/// An object's fields in insertion order, which jq prints them in,
/// charged like a list plus its index slots. Keys share their text's charge.
pub(crate) struct Object {
    entries: Vec<(Key, Value)>,
    /// Where each key is, once the object holds more than [`SCAN`] fields;
    /// boxed, so an object without one holds a pointer, not a table.
    #[allow(clippy::box_collection)]
    index: Option<Box<HashMap<Key, usize>>>,
    charge: Charge,
}

impl Default for Object {
    fn default() -> Self {
        Self::with_capacity(0)
    }
}

impl Clone for Object {
    fn clone(&self) -> Self {
        let mut object = Self {
            entries: self.entries.clone(),
            index: self.index.clone(),
            charge: Charge::open(0),
        };
        object.recharge();
        object
    }
}

impl fmt::Debug for Object {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_map().entries(self.iter()).finish()
    }
}

impl Drop for Object {
    fn drop(&mut self) {
        if weigh_fields(&self.entries, &mut { LIGHT }, true) {
            return;
        }
        let deferred = DEFERRED.with(|cell| {
            let mut cell = cell.borrow_mut();
            let Some(sink) = cell.as_mut() else {
                return false;
            };
            sink.push(Retirement::Object {
                entries: std::mem::take(&mut self.entries).into_iter(),
                index: self.index.take().map(|index| index.into_iter()),
                _charge: std::mem::replace(&mut self.charge, Charge::open(0)),
            });
            true
        });
        if !deferred {
            self.index = None;
            if let Some(entries) = shallow(std::mem::take(&mut self.entries)) {
                teardown(entries.into_iter().map(|(_, v)| v).collect());
            }
        }
    }
}

thread_local! {
    /// While a run defers them, the children a container's last reference
    /// held, which its run frees a bounded number of nodes at a time.
    static DEFERRED: RefCell<Option<Vec<Retirement>>> = const { RefCell::new(None) };
    /// How many containers this thread is dropping inside one another.
    static DROPPING: Cell<usize> = const { Cell::new(0) };
}

/// How many containers a drop frees inside one another before a deeper
/// one is torn down with a loop.
const DROP_DEPTH: usize = 32;

/// Drop a container's children in place while few containers are being
/// dropped around it, so a shallow value frees without a stack of its own;
/// the children back when the drop is already that deep.
fn shallow<T>(children: Vec<T>) -> Option<Vec<T>> {
    DROPPING.with(|depth| {
        let at = depth.get();
        if at >= DROP_DEPTH {
            return Some(children);
        }
        depth.set(at + 1);
        drop(children);
        depth.set(at);
        None
    })
}

/// A list's items for the run deferring them, with the charge they keep;
/// the items back when no run defers them.
fn defer(items: Vec<Value>, charge: &mut Charge) -> Option<Vec<Value>> {
    DEFERRED.with(|cell| {
        let mut cell = cell.borrow_mut();
        let Some(sink) = cell.as_mut() else {
            return Some(items);
        };
        sink.push(Retirement::Values {
            values: items,
            _charge: std::mem::replace(charge, Charge::open(0)),
        });
        None
    })
}

/// Containers whose last reference drops while this is held leave their
/// children to the run, which `collect` and `finish` hand them to, so a run
/// that drops a large value does not free it in one step.
pub(crate) struct Deferring {
    previous: Option<Vec<Retirement>>,
    restored: bool,
}

/// Defer into `sink`, an emptied list kept from an earlier deferral.
pub(crate) fn deferring_into(sink: Vec<Retirement>) -> Deferring {
    Deferring {
        previous: DEFERRED.with(|cell| cell.borrow_mut().replace(sink)),
        restored: false,
    }
}

impl Deferring {
    /// Move the children deferred so far onto `into`.
    pub(crate) fn collect(&self, into: &mut Vec<Retirement>) {
        DEFERRED.with(|cell| {
            if let Some(sink) = cell.borrow_mut().as_mut() {
                into.append(sink);
            }
        });
    }

    /// The children deferred while this was held.
    pub(crate) fn finish(mut self) -> Vec<Retirement> {
        self.restore().unwrap_or_default()
    }

    fn restore(&mut self) -> Option<Vec<Retirement>> {
        self.restored = true;
        let previous = self.previous.take();
        DEFERRED.with(|cell| std::mem::replace(&mut *cell.borrow_mut(), previous))
    }
}

impl Drop for Deferring {
    fn drop(&mut self) {
        if !self.restored {
            drop(self.restore());
        }
    }
}

/// The most a value may weigh for one step to print it or free it whole: a
/// heavier one is taken apart a node a step. Each value and field name
/// weighs one, and one more for every 64 bytes of its text.
const LIGHT: usize = 64;

impl Value {
    /// What this value weighs, when it is light enough to print in a step.
    pub(crate) fn light(&self) -> Option<usize> {
        let mut left = LIGHT;
        self.weigh(&mut left, false).then(|| LIGHT - left)
    }

    /// What this value weighs, when dropping it frees little enough for a
    /// step: no container inside it is shared, so nothing it holds is
    /// weighed only once and freed elsewhere.
    fn light_to_drop(&self) -> Option<usize> {
        let mut left = LIGHT;
        self.weigh(&mut left, true).then(|| LIGHT - left)
    }

    /// Take what this value weighs from `left`; false once that runs out,
    /// or at a shared container when it must be `owned`.
    fn weigh(&self, left: &mut usize, owned: bool) -> bool {
        match self {
            Self::Null | Self::False | Self::True => weigh_text(0, left),
            Self::Number(n) => weigh_text(n.literal.as_ref().map_or(0, |text| text.len()), left),
            Self::String(text) => weigh_text(text.len(), left),
            Self::Array(items) => {
                (!owned || Arc::strong_count(items) == 1)
                    && weigh_text(0, left)
                    && weigh_items(items, left, owned)
            }
            Self::Object(fields) => {
                (!owned || Arc::strong_count(fields) == 1)
                    && weigh_text(0, left)
                    && weigh_fields(&fields.entries, left, owned)
            }
        }
    }

    /// Write this light value as jq's compact dump.
    pub(crate) fn write(&self, out: &mut String) {
        match self {
            Self::Null => out.push_str("null"),
            Self::False => out.push_str("false"),
            Self::True => out.push_str("true"),
            Self::Number(n) => match &n.literal {
                Some(text) if !text.is_empty() => out.push_str(text),
                _ => format_double(n.value, out),
            },
            Self::String(text) => {
                out.push('"');
                write_escaped(text, out, true);
                out.push('"');
            }
            Self::Array(items) => {
                out.push('[');
                for (at, item) in items.iter().enumerate() {
                    if at > 0 {
                        out.push(',');
                    }
                    item.write(out);
                }
                out.push(']');
            }
            Self::Object(fields) => {
                out.push('{');
                for (at, (key, value)) in fields.entries.iter().enumerate() {
                    if at > 0 {
                        out.push(',');
                    }
                    out.push('"');
                    write_escaped(key, out, true);
                    out.push_str("\":");
                    value.write(out);
                }
                out.push('}');
            }
        }
    }
}

fn weigh_text(bytes: usize, left: &mut usize) -> bool {
    match left.checked_sub(1 + bytes / 64) {
        Some(rest) => {
            *left = rest;
            true
        }
        None => false,
    }
}

fn weigh_items(items: &[Value], left: &mut usize, owned: bool) -> bool {
    items.len() <= *left && items.iter().all(|item| item.weigh(left, owned))
}

fn weigh_fields(entries: &[(Key, Value)], left: &mut usize, owned: bool) -> bool {
    entries.len() <= *left
        && entries
            .iter()
            .all(|(key, value)| weigh_text(key.len(), left) && value.weigh(left, owned))
}

/// Take a value apart one level: the children its last reference held,
/// so a caller can free a deep or wide value a bounded number of nodes at
/// a time.
pub(crate) enum Retirement {
    /// One value, held without a list of its own.
    Value(Option<Value>),
    Values {
        values: Vec<Value>,
        _charge: Charge,
    },
    Object {
        entries: std::vec::IntoIter<(Key, Value)>,
        index: Option<std::collections::hash_map::IntoIter<Key, usize>>,
        _charge: Charge,
    },
}

impl Retirement {
    pub(crate) fn value(value: Value) -> Self {
        Self::Value(Some(value))
    }

    pub(crate) fn values(values: Vec<Value>) -> Self {
        let charge = Charge::open(values.capacity() * std::mem::size_of::<Value>());
        Self::Values {
            values,
            _charge: charge,
        }
    }

    pub(crate) fn next(&mut self) -> Option<Value> {
        match self {
            Self::Value(value) => value.take(),
            Self::Values { values, .. } => values.pop(),
            Self::Object { entries, index, .. } => entries
                .next_back()
                .map(|(_, value)| value)
                .or_else(|| index.as_mut()?.next().map(|_| Value::Null)),
        }
    }

    /// Free `value` whole when that takes a step at most, and say what it
    /// weighed; the value back when it is heavier.
    pub(crate) fn free(value: Value) -> Result<usize, Value> {
        let shared = match &value {
            Value::Array(items) => Arc::strong_count(items) > 1,
            Value::Object(fields) => Arc::strong_count(fields) > 1,
            _ => true,
        };
        if shared {
            return Ok(1);
        }
        value.light_to_drop().ok_or(value)
    }

    pub(crate) fn split(value: Value) -> Option<Self> {
        match value {
            Value::Array(items) => Arc::try_unwrap(items).ok().map(|mut list| Self::Values {
                values: std::mem::take(&mut list.items),
                _charge: std::mem::replace(&mut list.charge, Charge::open(0)),
            }),
            Value::Object(fields) => Arc::try_unwrap(fields).ok().map(|mut fields| Self::Object {
                entries: std::mem::take(&mut fields.entries).into_iter(),
                index: fields.index.take().map(|index| index.into_iter()),
                _charge: std::mem::replace(&mut fields.charge, Charge::open(0)),
            }),
            _ => None,
        }
    }
}

fn teardown(mut stack: Vec<Value>) {
    while let Some(value) = stack.pop() {
        match value {
            Value::Array(items) => {
                if let Ok(mut list) = Arc::try_unwrap(items) {
                    stack.append(&mut list.items);
                }
            }
            Value::Object(fields) => {
                if let Ok(mut object) = Arc::try_unwrap(fields) {
                    object.index = None;
                    stack.extend(object.entries.drain(..).map(|(_, v)| v));
                }
            }
            _ => {}
        }
    }
}

impl Object {
    /// An empty object with room for `capacity` fields.
    pub(crate) fn with_capacity(capacity: usize) -> Self {
        Self::small(Vec::with_capacity(capacity))
    }

    /// An object of at most [`SCAN`] fields, no two of one name.
    pub(crate) fn small(entries: Vec<(Key, Value)>) -> Self {
        debug_assert!(entries.len() <= SCAN);
        let charge = Charge::open(Self::bytes(&entries, None));
        Self {
            entries,
            index: None,
            charge,
        }
    }

    fn bytes(entries: &Vec<(Key, Value)>, index: Option<&HashMap<Key, usize>>) -> usize {
        BASE + entries.capacity() * std::mem::size_of::<(Key, Value)>()
            + index.map_or(0, |index| index.capacity() * INDEX)
    }

    fn recharge(&mut self) {
        self.charge
            .set(Self::bytes(&self.entries, self.index.as_deref()));
    }

    /// Its index, while it holds one.
    fn index(&self) -> Option<&HashMap<Key, usize>> {
        self.index.as_deref().filter(|index| !index.is_empty())
    }

    pub(crate) fn len(&self) -> usize {
        self.entries.len()
    }

    /// Where `key` is: found by a scan while the object has no index.
    fn position(&self, key: &str) -> Option<usize> {
        match self.index() {
            None => self.entries.iter().position(|(k, _)| &**k == key),
            Some(index) => index.get(key).copied(),
        }
    }

    pub(crate) fn get(&self, key: &str) -> Option<&Value> {
        self.position(key).map(|at| &self.entries[at].1)
    }

    pub(crate) fn insert(&mut self, key: Key, value: Value) {
        if let Some(at) = self.position(&key) {
            self.entries[at].1 = value;
            return;
        }
        if self.entries.len() == SCAN {
            self.index = Some(Box::new(
                self.entries
                    .iter()
                    .enumerate()
                    .map(|(at, (k, _))| (k.clone(), at))
                    .collect(),
            ));
        }
        if let Some(index) = self.index.as_mut().filter(|index| !index.is_empty()) {
            index.insert(key.clone(), self.entries.len());
        }
        self.entries.push((key, value));
        self.recharge();
    }

    /// Drop each of `keys`, in one pass over the fields however many go.
    pub(crate) fn remove_all<'a>(&mut self, keys: impl IntoIterator<Item = &'a str>) {
        let mut gone: Vec<usize> = match self.index.as_mut().filter(|index| !index.is_empty()) {
            None => keys
                .into_iter()
                .filter_map(|key| self.entries.iter().position(|(k, _)| &**k == key))
                .collect(),
            Some(index) => keys
                .into_iter()
                .filter_map(|key| index.remove(key))
                .collect(),
        };
        if gone.is_empty() {
            return;
        }
        gone.sort_unstable();
        gone.dedup();
        let mut at = 0;
        let mut skip = gone.iter().peekable();
        self.entries.retain(|_| {
            let keep = skip.next_if_eq(&&at).is_none();
            at += 1;
            keep
        });
        for slot in self.index.iter_mut().flat_map(|index| index.values_mut()) {
            *slot -= gone.partition_point(|&g| g < *slot);
        }
        self.recharge();
    }

    pub(crate) fn iter(&self) -> impl Iterator<Item = (&Key, &Value)> {
        self.entries.iter().map(|(k, v)| (k, v))
    }

    pub(crate) fn entry(&self, at: usize) -> Option<(&Key, &Value)> {
        self.entries.get(at).map(|(k, v)| (k, v))
    }

    /// Sums the digests of its fields, so their order does not matter.
    fn digest(&self, (depth, width): (usize, usize), budget: &mut u64) -> u64 {
        let depth = if self.len() > width { 0 } else { depth };
        let mut sum = 0u64;
        for (key, value) in self.iter() {
            let mut hasher = FixedState::default().build_hasher();
            digest_text(key, &mut hasher);
            value.digest((depth, width), budget).hash(&mut hasher);
            sum = sum.wrapping_add(hasher.finish());
        }
        sum
    }

    pub(crate) fn sorted_keys(&self) -> Vec<&Key> {
        let mut keys: Vec<&Key> = self.entries.iter().map(|(k, _)| k).collect();
        keys.sort_unstable_by(|a, b| a.as_bytes().cmp(b.as_bytes()));
        keys
    }
}

/// The most bytes a string keeps in its value, with no text of its own.
const INLINE: usize = 14;

/// The identities [`identity`] hands each thread at a time.
const IDENTITY_BLOCK: u64 = 1 << 16;

/// The first identity no thread holds yet.
static IDENTITIES: AtomicU64 = AtomicU64::new(0);

thread_local! {
    /// This thread's next identity and the end of its block.
    static NEXT_IDENTITY: Cell<(u64, u64)> = const { Cell::new((0, 0)) };
}

/// An identity no other string has: what jq's pointer is to a string kept
/// in its value. A thread takes a block of them at once, so it numbers its
/// strings without contention and no two threads hand out the same one.
fn identity() -> [u8; 8] {
    NEXT_IDENTITY.with(|next| {
        let (mut at, mut end) = next.get();
        if at == end {
            at = IDENTITIES.fetch_add(IDENTITY_BLOCK, atomic::Ordering::Relaxed);
            end = at + IDENTITY_BLOCK;
        }
        next.set((at + 1, end));
        at.to_ne_bytes()
    })
}

/// A string short enough to keep in its value, with the identity its
/// copies share. The identity is bytes, so the string packs into one
/// [`Value`] with its length and text.
#[derive(Clone, Copy)]
pub(crate) struct Inline {
    identity: [u8; 8],
    len: u8,
    bytes: [u8; INLINE],
}

/// A jq string. One read from text and at most [`INLINE`] bytes long is
/// kept in the value itself with an identity of its own; any other, and
/// every string an operation makes, holds a [`Text`] its copies share. jq
/// compares strings by pointer, so a copy is identical to its string and a
/// string read or made anew is identical to no other.
#[derive(Clone)]
pub(crate) enum Str {
    Inline(Inline),
    Shared(Arc<Text>),
}

impl Str {
    /// A string read from text: kept in its value when it is short.
    pub(crate) fn parsed(text: &str) -> Self {
        if text.len() > INLINE {
            return Self::from(text);
        }
        let mut bytes = [0; INLINE];
        bytes[..text.len()].copy_from_slice(text.as_bytes());
        Self::Inline(Inline {
            identity: identity(),
            len: text.len() as u8,
            bytes,
        })
    }

    /// A string read from text whose buffer it may take: kept in its value
    /// when it is short, else its text without a copy.
    pub(crate) fn parsed_owned(text: String) -> Self {
        if text.len() > INLINE {
            Self::from(text)
        } else {
            Self::parsed(&text)
        }
    }

    pub(crate) fn as_str(&self) -> &str {
        match self {
            Self::Inline(inline) => std::str::from_utf8(&inline.bytes[..usize::from(inline.len)])
                .expect("an inline string holds UTF-8"),
            Self::Shared(text) => text.as_str(),
        }
    }

    /// Its text as a [`Text`], made for a string kept in its value.
    pub(crate) fn text(&self) -> Arc<Text> {
        match self {
            Self::Inline(_) => Arc::new(Text::new(self.as_str().into())),
            Self::Shared(text) => Arc::clone(text),
        }
    }

    /// jv_identical: the same text, or the same string kept in its value.
    fn identical(&self, other: &Self) -> bool {
        match (self, other) {
            (Self::Inline(a), Self::Inline(b)) => a.identity == b.identity,
            (Self::Shared(a), Self::Shared(b)) => Arc::ptr_eq(a, b),
            _ => false,
        }
    }

    /// Append `more`: in place while its text has no other holder, else in
    /// a joined copy.
    pub(crate) fn push_str(&mut self, more: &str) {
        match self {
            Self::Shared(text) => match Arc::get_mut(text) {
                Some(text) => text.push_str(more),
                None => self.join(more),
            },
            Self::Inline(_) => self.join(more),
        }
    }

    fn join(&mut self, more: &str) {
        let mut joined = String::with_capacity(self.len() + more.len());
        joined.push_str(self);
        joined.push_str(more);
        *self = joined.into();
    }
}

impl From<&str> for Str {
    fn from(text: &str) -> Self {
        Self::Shared(Arc::new(Text::new(text.into())))
    }
}

impl From<Box<str>> for Str {
    fn from(text: Box<str>) -> Self {
        Self::Shared(Arc::new(Text::new(text)))
    }
}

impl From<String> for Str {
    fn from(text: String) -> Self {
        Self::Shared(Arc::new(Text::new(text.into_boxed_str())))
    }
}

impl From<Arc<Text>> for Str {
    fn from(text: Arc<Text>) -> Self {
        Self::Shared(text)
    }
}

impl From<std::borrow::Cow<'_, str>> for Str {
    fn from(text: std::borrow::Cow<'_, str>) -> Self {
        match text {
            std::borrow::Cow::Borrowed(text) => Self::from(text),
            std::borrow::Cow::Owned(text) => Self::from(text),
        }
    }
}

impl From<Str> for Key {
    fn from(text: Str) -> Self {
        Self(text.text())
    }
}

impl Deref for Str {
    type Target = str;
    fn deref(&self) -> &str {
        self.as_str()
    }
}

impl fmt::Display for Str {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(self)
    }
}

impl fmt::Debug for Str {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        fmt::Debug::fmt(self.as_str(), f)
    }
}

impl PartialEq for Str {
    fn eq(&self, other: &Self) -> bool {
        self.as_str() == other.as_str()
    }
}

impl Eq for Str {}

impl PartialEq<str> for Str {
    fn eq(&self, other: &str) -> bool {
        self.as_str() == other
    }
}

#[derive(Clone, Debug)]
pub(crate) enum Value {
    Null,
    False,
    True,
    Number(Number),
    String(Str),
    Array(Arc<List>),
    Object(Arc<Object>),
}

/// A string kept in its value leaves a value the size of a number's.
const _: () = assert!(std::mem::size_of::<Value>() == 24);

impl Value {
    pub(crate) fn number(value: f64) -> Self {
        Self::Number(Number::new(value))
    }

    pub(crate) fn string(text: impl Into<Str>) -> Self {
        Self::String(text.into())
    }

    /// A string read from text, kept in the value when it is short.
    pub(crate) fn parsed(text: &str) -> Self {
        Self::String(Str::parsed(text))
    }

    /// A string read from text whose buffer it may take, kept in the value
    /// when it is short.
    pub(crate) fn parsed_owned(text: String) -> Self {
        Self::String(Str::parsed_owned(text))
    }

    pub(crate) fn array(items: Vec<Value>) -> Self {
        Self::Array(Arc::new(List::new(items)))
    }

    pub(crate) fn object(object: Object) -> Self {
        Self::Object(Arc::new(object))
    }

    pub(crate) fn bool(b: bool) -> Self {
        if b { Self::True } else { Self::False }
    }

    pub(crate) fn kind(&self) -> &'static str {
        match self {
            Self::Null => "null",
            Self::False | Self::True => "boolean",
            Self::Number(_) => "number",
            Self::String(_) => "string",
            Self::Array(_) => "array",
            Self::Object(_) => "object",
        }
    }

    fn rank(&self) -> u8 {
        match self {
            Self::Null => 0,
            Self::False => 1,
            Self::True => 2,
            Self::Number(_) => 3,
            Self::String(_) => 4,
            Self::Array(_) => 5,
            Self::Object(_) => 6,
        }
    }

    /// A hash that equal values share. It reads `depth` levels of the value, up
    /// to `width` items of an array and the fields of an object that has no more
    /// than 8 times as many, and spends `budget` on it. It does not look inside
    /// the values of an object that has more fields than `width`.
    pub(crate) fn digest(&self, (depth, width): (usize, usize), budget: &mut u64) -> u64 {
        *budget = budget.saturating_sub(1);
        let mut hasher = FixedState::default().build_hasher();
        self.rank().hash(&mut hasher);
        match self {
            Self::Null | Self::False | Self::True => {}
            // Adding zero turns -0 into 0.
            Self::Number(number) => (number.value + 0.0).to_bits().hash(&mut hasher),
            Self::String(text) => digest_text(text, &mut hasher),
            Self::Array(items) => {
                items.len().hash(&mut hasher);
                if depth > 0 {
                    for item in items.iter().take(width) {
                        item.digest((depth - 1, width), budget).hash(&mut hasher);
                    }
                }
            }
            Self::Object(fields) => {
                fields.len().hash(&mut hasher);
                if depth > 0 && fields.len() <= 8 * width {
                    fields.digest((depth - 1, width), budget).hash(&mut hasher);
                }
            }
        }
        hasher.finish()
    }

    /// The digest of only the fields `shape` has too, between objects.
    pub(crate) fn digest_like(&self, shape: &Value, depth: usize, budget: &mut u64) -> u64 {
        let (Self::Object(fields), Self::Object(shape)) = (self, shape) else {
            return self.digest((depth, DIGESTED_ITEMS), budget);
        };
        *budget = budget.saturating_sub(1);
        let mut hasher = FixedState::default().build_hasher();
        if depth > 0 {
            for (key, shape) in shape.iter().take(DIGESTED_FIELDS) {
                let value = fields.get(key);
                value
                    .map(|value| value.digest_like(shape, depth - 1, budget))
                    .hash(&mut hasher);
            }
        }
        hasher.finish()
    }

    pub(crate) fn truthy(&self) -> bool {
        !matches!(self, Self::Null | Self::False)
    }

    pub(crate) fn as_f64(&self) -> Option<f64> {
        match self {
            Self::Number(n) => Some(n.value()),
            _ => None,
        }
    }

    /// jv_identical: the same container, or the same scalar.
    pub(crate) fn identical(&self, other: &Value) -> bool {
        match (self, other) {
            (Self::Null, Self::Null) | (Self::False, Self::False) | (Self::True, Self::True) => {
                true
            }
            (Self::Number(a), Self::Number(b)) => a.value().to_bits() == b.value().to_bits(),
            (Self::String(a), Self::String(b)) => a.identical(b),
            (Self::Array(a), Self::Array(b)) => Arc::ptr_eq(a, b),
            (Self::Object(a), Self::Object(b)) => Arc::ptr_eq(a, b),
            _ => false,
        }
    }

    /// jv_equal.
    pub(crate) fn equals(&self, other: &Value) -> bool {
        self.try_equals(other).unwrap_or(false)
    }

    /// Whether the two are equal, if that can be told at once.
    pub(crate) fn quick_equals(&self, other: &Value) -> Option<bool> {
        if let (Self::String(a), Self::String(b)) = (self, other)
            && (a.len() != b.len() || a.len() <= 64)
        {
            return Some(a.as_str() == b.as_str());
        }
        same(self, other)
            .or_else(|| scalar_order(self, other))
            .map(|order| order == Ordering::Equal)
    }

    pub(crate) fn try_equals(&self, other: &Value) -> Result<bool, TooDeep> {
        if let Some(equal) = self.quick_equals(other) {
            return Ok(equal);
        }
        let _recording = meter::record_only();
        let mut budget = u64::MAX;
        Comparing::equality(self.clone(), other.clone())
            .run(&mut budget)
            .expect("an unbounded comparison finishes")
            .map(|order| order == Ordering::Equal)
    }

    /// jq's compact dump, as `tojson` and the main loop print it.
    pub(crate) fn dump(&self) -> String {
        let _recording = meter::record_only();
        let mut budget = u64::MAX;
        Dumping::begin(self.clone())
            .run(&mut budget)
            .unwrap_or_else(|| unreachable!("an unbounded budget finishes the dump"))
    }

    /// jv_dump_string_trunc with jq's 30-byte buffer, as error messages
    /// quote a value.
    pub(crate) fn dump_trunc(&self) -> String {
        let _recording = meter::record_only();
        const BUF: usize = 30;
        let text = match self {
            Value::String(s) if s.len() > BUF => {
                Value::string(s.chars().take(BUF).collect::<String>()).dump()
            }
            other => {
                let mut dumping = Dumping::begin(other.clone());
                loop {
                    if let Some(text) = dumping.run(&mut 1) {
                        break text;
                    }
                    if dumping.written() >= BUF {
                        break std::mem::take(&mut dumping.out);
                    }
                }
            }
        };
        if text.len() < BUF {
            return text;
        }
        let delim = match text.as_bytes()[0] {
            b'"' => Some('"'),
            b'[' => Some(']'),
            b'{' => Some('}'),
            _ => None,
        };
        let mut l = BUF - if delim.is_some() { 5 } else { 4 };
        while !text.is_char_boundary(l) {
            l -= 1;
        }
        let mut out = text[..l].to_string();
        out.push_str("...");
        out.extend(delim);
        out
    }
}

fn digest_text(text: &str, hasher: &mut impl Hasher) {
    let bytes = text.as_bytes();
    bytes.len().hash(hasher);
    bytes[..bytes.len().min(DIGESTED_BYTES)].hash(hasher);
    bytes[bytes.len().saturating_sub(DIGESTED_BYTES)..].hash(hasher);
}

/// Write `text` as the inside of a JSON string: what needs no escape a run
/// at a time.
fn write_escaped(text: &str, out: &mut String, escape_del: bool) {
    let mut plain = 0;
    for (at, byte) in text.bytes().enumerate() {
        if byte < 0x20 || matches!(byte, b'"' | b'\\') || escape_del && byte == 0x7f {
            out.push_str(&text[plain..at]);
            write_character(char::from(byte), out, escape_del);
            plain = at + 1;
        }
    }
    out.push_str(&text[plain..]);
}

fn write_character(ch: char, out: &mut String, escape_del: bool) {
    match ch {
        '"' => out.push_str("\\\""),
        '\\' => out.push_str("\\\\"),
        '\n' => out.push_str("\\n"),
        '\t' => out.push_str("\\t"),
        '\r' => out.push_str("\\r"),
        '\u{8}' => out.push_str("\\b"),
        '\u{c}' => out.push_str("\\f"),
        c if (c as u32) < 0x20 || escape_del && c as u32 == 0x7f => {
            out.push_str(&format!("\\u{:04x}", c as u32));
        }
        c => out.push(c),
    }
}

enum Piece {
    Value(Value, usize),
    Array(Arc<List>, usize, usize),
    Object(Arc<Object>, usize, usize),
    String(Str, usize),
    Raw(Str, usize),
    Key(Key, usize),
    Static(&'static str),
}

/// A compact dump in progress, retaining one cursor per open container
/// and string so even a single large value yields between pieces.
pub(crate) struct Dumping {
    stack: Vec<Piece>,
    retired: Vec<Value>,
    escape_del: bool,
    out: String,
    charge: Charge,
}

impl Dumping {
    pub(crate) fn begin(value: Value) -> Self {
        Self {
            stack: vec![Piece::Value(value, 0)],
            retired: Vec::new(),
            escape_del: true,
            out: String::new(),
            charge: Charge::open(0),
        }
    }

    pub(crate) fn raw(text: Str) -> Self {
        let mut dumping = Self::begin(Value::Null);
        dumping.stack[0] = Piece::Raw(text, 0);
        dumping
    }

    pub(crate) fn halt(text: Option<String>, string: bool, code: Option<f64>) -> Self {
        let mut dumping = Self::begin(Value::Null);
        dumping.escape_del = false;
        dumping.out = format!(
            "{{\"code\":{},\"message\":",
            serde_json::to_string(&code).expect("an optional float serializes")
        );
        dumping.stack[0] = Piece::Static(if string {
            ",\"string\":true}"
        } else {
            ",\"string\":false}"
        });
        match text {
            Some(text) => dumping.stack.push(Piece::Value(Value::string(text), 0)),
            None => dumping.stack.push(Piece::Static("null")),
        }
        dumping.recharge();
        dumping
    }

    fn recharge(&mut self) {
        self.charge.set(
            self.out.capacity()
                + self.stack.capacity() * std::mem::size_of::<Piece>()
                + self.retired.capacity() * std::mem::size_of::<Value>(),
        );
    }

    pub(crate) fn written(&self) -> usize {
        self.out.len()
    }

    /// The values a finished dump walked, left for the run to free; the
    /// dump back while it has more to write.
    pub(crate) fn into_retired(mut self) -> Result<Vec<Value>, Self> {
        if self.stack.is_empty() {
            Ok(std::mem::take(&mut self.retired))
        } else {
            Err(self)
        }
    }

    pub(crate) fn retire(&mut self) -> Option<Value> {
        self.stack
            .pop()
            .map(|piece| match piece {
                Piece::Value(value, _) => value,
                Piece::Array(items, ..) => Value::Array(items),
                Piece::Object(fields, ..) => Value::Object(fields),
                Piece::String(text, _) => Value::String(text),
                Piece::Key(..) | Piece::Raw(..) | Piece::Static(_) => Value::Null,
            })
            .or_else(|| self.retired.pop())
    }

    pub(crate) fn run(&mut self, budget: &mut u64) -> Option<String> {
        while *budget > 0 {
            let Some(piece) = self.stack.pop() else {
                break;
            };
            let before = self.out.len();
            self.write(piece);
            self.charge.set(
                self.out.capacity()
                    + self.stack.capacity() * std::mem::size_of::<Piece>()
                    + self.retired.capacity() * std::mem::size_of::<Value>(),
            );
            *budget = budget.saturating_sub(1 + (self.out.len() - before) as u64 / 64);
            if meter::should_pause() {
                *budget = 0;
                return None;
            }
        }
        if self.stack.is_empty() {
            self.charge.set(
                self.stack.capacity() * std::mem::size_of::<Piece>()
                    + self.retired.capacity() * std::mem::size_of::<Value>(),
            );
            Some(std::mem::take(&mut self.out))
        } else {
            None
        }
    }

    fn string_piece(&mut self, text: &str, at: usize, key: bool) -> Option<usize> {
        let mut end = (at + 64).min(text.len());
        while !text.is_char_boundary(end) {
            end += 1;
        }
        write_escaped(&text[at..end], &mut self.out, self.escape_del);
        if end == text.len() {
            self.out.push('"');
            if key {
                self.out.push(':');
            }
            None
        } else {
            Some(end)
        }
    }

    fn write(&mut self, piece: Piece) {
        match piece {
            Piece::Static(text) => self.out.push_str(text),
            Piece::Raw(text, at) => {
                let mut end = (at + 64).min(text.len());
                while !text.is_char_boundary(end) {
                    end -= 1;
                }
                self.out.push_str(&text[at..end]);
                if end < text.len() {
                    self.stack.push(Piece::Raw(text, end));
                }
            }
            Piece::String(text, at) => {
                if let Some(at) = self.string_piece(&text, at, false) {
                    self.stack.push(Piece::String(text, at));
                }
            }
            Piece::Key(key, at) => {
                if at == 0 {
                    self.out.push('"');
                }
                if let Some(at) = self.string_piece(&key, at, true) {
                    self.stack.push(Piece::Key(key, at));
                }
            }
            Piece::Array(items, at, depth) => {
                if let Some(item) = items.get(at).cloned() {
                    if at > 0 {
                        self.out.push(',');
                    }
                    self.stack.push(Piece::Array(items, at + 1, depth));
                    self.stack.push(Piece::Value(item, depth));
                } else {
                    self.out.push(']');
                    self.retired.push(Value::Array(items));
                }
            }
            Piece::Object(fields, at, depth) => {
                if let Some((key, value)) = fields.entries.get(at) {
                    let key = key.clone();
                    let value = value.clone();
                    if at > 0 {
                        self.out.push(',');
                    }
                    self.stack.push(Piece::Object(fields, at + 1, depth));
                    self.stack.push(Piece::Value(value, depth));
                    self.stack.push(Piece::Key(key, 0));
                } else {
                    self.out.push('}');
                    self.retired.push(Value::Object(fields));
                }
            }
            Piece::Value(value, depth) if depth > MAX_DEPTH => {
                self.out.push_str("<skipped: too deep>");
                self.retired.push(value);
            }
            Piece::Value(value, depth) => match value {
                Value::Null => self.out.push_str("null"),
                Value::False => self.out.push_str("false"),
                Value::True => self.out.push_str("true"),
                Value::Number(n) => match n.literal {
                    Some(text) if !text.is_empty() => self.stack.push(Piece::Raw(text.into(), 0)),
                    _ => format_double(n.value, &mut self.out),
                },
                Value::String(text) => {
                    self.out.push('"');
                    self.stack.push(Piece::String(text, 0));
                }
                Value::Array(items) => {
                    self.out.push('[');
                    self.stack.push(Piece::Array(items, 0, depth + 1));
                }
                Value::Object(fields) => {
                    self.out.push('{');
                    self.stack.push(Piece::Object(fields, 0, depth + 1));
                }
            },
        }
    }
}

fn compare_numbers(a: f64, b: f64) -> Ordering {
    if a.is_nan() {
        return if b.is_nan() {
            Ordering::Equal
        } else {
            Ordering::Less
        };
    }
    if b.is_nan() {
        return Ordering::Greater;
    }
    a.partial_cmp(&b).unwrap_or(Ordering::Equal)
}

/// What an equality test finds at once: numbers of two values differ, and
/// a value identical to the other equals it.
fn same(a: &Value, b: &Value) -> Option<Ordering> {
    match (a, b) {
        (Value::Number(x), Value::Number(y)) => (x.value != y.value).then_some(Ordering::Greater),
        _ => a.identical(b).then_some(Ordering::Equal),
    }
}

/// The order of two values that hold no more to compare: of two types, or
/// numbers their doubles tell apart or whose literals say no more.
fn scalar_order(a: &Value, b: &Value) -> Option<Ordering> {
    let order = a.rank().cmp(&b.rank());
    if order != Ordering::Equal {
        return Some(order);
    }
    match (a, b) {
        (Value::Number(a), Value::Number(b)) => {
            let order = compare_numbers(a.value, b.value);
            let literal = match (&a.literal, &b.literal) {
                (Some(x), Some(y)) => !(x.is_empty() && y.is_empty()),
                _ => false,
            };
            (order != Ordering::Equal || a.value.is_nan() || !literal).then_some(order)
        }
        (Value::String(_) | Value::Array(_) | Value::Object(_), _) => None,
        _ => Some(Ordering::Equal),
    }
}

/// jq's value order, with the same cursor used by sliced comparisons.
pub(crate) fn try_compare(a: &Value, b: &Value) -> Result<Ordering, TooDeep> {
    if let Some(order) = scalar_order(a, b) {
        return Ok(order);
    }
    let _recording = meter::record_only();
    let mut budget = u64::MAX;
    Comparing::begin(a.clone(), b.clone())
        .run(&mut budget)
        .expect("an unbounded comparison finishes")
}

fn bytes_piece(a: &[u8], b: &[u8], at: &mut usize) -> Option<Ordering> {
    let end = (*at + 64).min(a.len()).min(b.len());
    let order = a[*at..end].cmp(&b[*at..end]);
    *at = end;
    if order != Ordering::Equal {
        Some(order)
    } else if end == a.len().min(b.len()) {
        Some(a.len().cmp(&b.len()))
    } else {
        None
    }
}

struct KeySorting {
    fields: Arc<Object>,
    order: Vec<usize>,
    merged: Vec<usize>,
    width: usize,
    start: usize,
    i: usize,
    j: usize,
    slot: usize,
    bytes: usize,
    charge: Charge,
}

impl KeySorting {
    fn begin(fields: Arc<Object>) -> Self {
        Self {
            fields,
            order: Vec::new(),
            merged: Vec::new(),
            width: 1,
            start: 0,
            i: 0,
            j: 1,
            slot: 0,
            bytes: 0,
            charge: Charge::open(0),
        }
    }

    fn step(&mut self) -> bool {
        let n = self.fields.len();
        if self.order.len() < n {
            self.order.push(self.order.len());
            self.merged.push(0);
            self.charge.set(
                (self.order.capacity() + self.merged.capacity()) * std::mem::size_of::<usize>(),
            );
            return false;
        }
        if self.width >= n {
            return true;
        }
        let mid = (self.start + self.width).min(n);
        let end = (self.start + 2 * self.width).min(n);
        if self.slot < end {
            let left = if self.i >= mid {
                false
            } else if self.j >= end {
                true
            } else {
                let a = &self.fields.entries[self.order[self.i]].0;
                let b = &self.fields.entries[self.order[self.j]].0;
                let Some(order) = bytes_piece(a.as_bytes(), b.as_bytes(), &mut self.bytes) else {
                    return false;
                };
                order != Ordering::Greater
            };
            self.bytes = 0;
            let from = if left { &mut self.i } else { &mut self.j };
            self.merged[self.slot] = self.order[*from];
            *from += 1;
            self.slot += 1;
        } else {
            self.start = end;
            if end == n {
                std::mem::swap(&mut self.order, &mut self.merged);
                self.width *= 2;
                self.start = 0;
            }
            self.i = self.start;
            self.j = (self.start + self.width).min(n);
            self.slot = self.start;
        }
        false
    }
}

struct DecimalScan {
    text: Arc<Text>,
    at: usize,
    negative: bool,
    first: usize,
    digits: usize,
    trailing: usize,
    fractional: usize,
    dot: bool,
    exponent: i64,
    exponent_negative: bool,
    in_exponent: bool,
}

impl DecimalScan {
    fn begin(text: Arc<Text>) -> Self {
        Self {
            text,
            at: 0,
            negative: false,
            first: 0,
            digits: 0,
            trailing: 0,
            fractional: 0,
            dot: false,
            exponent: 0,
            exponent_negative: false,
            in_exponent: false,
        }
    }

    fn step(&mut self) -> bool {
        let Some(byte) = self.text.as_bytes().get(self.at).copied() else {
            return true;
        };
        if self.in_exponent {
            match byte {
                b'-' => self.exponent_negative = true,
                b'0'..=b'9' => {
                    self.exponent = self
                        .exponent
                        .saturating_mul(10)
                        .saturating_add(i64::from(byte - b'0'))
                }
                _ => {}
            }
        } else {
            match byte {
                b'-' => self.negative = true,
                b'.' => self.dot = true,
                b'E' | b'e' => self.in_exponent = true,
                b'0'..=b'9' => {
                    self.fractional += usize::from(self.dot);
                    if self.digits != 0 || byte != b'0' {
                        if self.digits == 0 {
                            self.first = self.at;
                        }
                        self.digits += 1;
                        self.trailing = if byte == b'0' { self.trailing + 1 } else { 0 };
                    }
                }
                _ => {}
            }
        }
        self.at += 1;
        false
    }

    fn sign(&self) -> i8 {
        if self.digits == 0 {
            0
        } else if self.negative {
            -1
        } else {
            1
        }
    }
    fn adjusted(&self) -> i64 {
        let exp = if self.exponent_negative {
            -self.exponent
        } else {
            self.exponent
        };
        exp.saturating_sub(self.fractional as i64)
            .saturating_add(self.digits as i64)
    }
}

struct DecimalComparing {
    a: DecimalScan,
    b: DecimalScan,
    x: usize,
    y: usize,
    at: usize,
}

impl DecimalComparing {
    fn step(&mut self) -> Option<Ordering> {
        if !self.a.step() {
            return None;
        }
        if !self.b.step() {
            return None;
        }
        let order = self.a.sign().cmp(&self.b.sign());
        if order != Ordering::Equal || self.a.sign() == 0 {
            return Some(order);
        }
        let order = self.a.adjusted().cmp(&self.b.adjusted());
        if order != Ordering::Equal {
            return Some(if self.a.negative {
                order.reverse()
            } else {
                order
            });
        }
        if self.at == 0 {
            self.x = self.a.first;
            self.y = self.b.first;
        }
        let len_a = self.a.digits - self.a.trailing;
        let len_b = self.b.digits - self.b.trailing;
        if self.at >= len_a.max(len_b) {
            return Some(Ordering::Equal);
        }
        if self.a.text.as_bytes().get(self.x) == Some(&b'.') {
            self.x += 1;
        }
        if self.b.text.as_bytes().get(self.y) == Some(&b'.') {
            self.y += 1;
        }
        let a = if self.at < len_a {
            self.a.text.as_bytes()[self.x]
        } else {
            b'0'
        };
        let b = if self.at < len_b {
            self.b.text.as_bytes()[self.y]
        } else {
            b'0'
        };
        self.x += 1;
        self.y += 1;
        self.at += 1;
        let order = a.cmp(&b);
        if order == Ordering::Equal {
            None
        } else {
            Some(if self.a.negative {
                order.reverse()
            } else {
                order
            })
        }
    }
}

struct ObjectComparing {
    a: KeySorting,
    b: KeySorting,
    keys: usize,
    bytes: usize,
    at: usize,
    depth: usize,
}

enum ComparePiece {
    Value(Value, Value, usize),
    Array(Arc<List>, Arc<List>, usize, usize),
    String(Str, Str, usize),
    Number(Box<DecimalComparing>),
    Object(Box<ObjectComparing>),
}

pub(crate) struct Comparing {
    stack: Vec<ComparePiece>,
    answer: Option<Result<Ordering, TooDeep>>,
    equality: bool,
    charge: Charge,
}

impl Comparing {
    pub(crate) fn begin(a: Value, b: Value) -> Self {
        Self {
            stack: vec![ComparePiece::Value(a, b, 0)],
            answer: None,
            equality: false,
            charge: Charge::open(std::mem::size_of::<ComparePiece>()),
        }
    }

    pub(crate) fn equality(a: Value, b: Value) -> Self {
        let mut comparing = Self::begin(a, b);
        comparing.equality = true;
        comparing
    }

    pub(crate) fn retire(&mut self) -> Option<Value> {
        self.stack.pop().map(|piece| match piece {
            ComparePiece::Value(a, b, _) => Value::array(vec![a, b]),
            ComparePiece::Array(a, b, ..) => Value::array(vec![Value::Array(a), Value::Array(b)]),
            ComparePiece::String(a, b, _) => Value::array(vec![Value::String(a), Value::String(b)]),
            ComparePiece::Number(n) => {
                Value::array(vec![Value::string(n.a.text), Value::string(n.b.text)])
            }
            ComparePiece::Object(o) => {
                Value::array(vec![Value::Object(o.a.fields), Value::Object(o.b.fields)])
            }
        })
    }

    pub(crate) fn run(&mut self, budget: &mut u64) -> Option<Result<Ordering, TooDeep>> {
        while *budget > 0 {
            *budget -= 1;
            if self.answer.is_some() {
                if self.stack.pop().is_none() {
                    return self.answer.take();
                }
                continue;
            }
            let Some(piece) = self.stack.pop() else {
                return Some(Ok(Ordering::Equal));
            };
            match self.step(piece) {
                Ok(Some(order)) if order != Ordering::Equal => self.answer = Some(Ok(order)),
                Err(deep) => self.answer = Some(Err(deep)),
                _ => {}
            }
            self.charge
                .set(self.stack.capacity() * std::mem::size_of::<ComparePiece>());
            if meter::should_pause() {
                *budget = 0;
                return None;
            }
        }
        None
    }

    fn step(&mut self, piece: ComparePiece) -> Result<Option<Ordering>, TooDeep> {
        match piece {
            ComparePiece::Value(a, b, depth) => {
                if self.equality {
                    if let Some(order) = same(&a, &b) {
                        return Ok(Some(order));
                    }
                }
                if depth > MAX_DEPTH {
                    return Err(TooDeep);
                }
                if let Some(order) = scalar_order(&a, &b) {
                    return Ok(Some(order));
                }
                match (a, b) {
                    (Value::Number(a), Value::Number(b)) => {
                        if let (Some(x), Some(y)) = (&a.literal, &b.literal) {
                            self.stack
                                .push(ComparePiece::Number(Box::new(DecimalComparing {
                                    a: DecimalScan::begin(spelled(x, a.value)),
                                    b: DecimalScan::begin(spelled(y, b.value)),
                                    x: 0,
                                    y: 0,
                                    at: 0,
                                })));
                        }
                    }
                    (Value::String(a), Value::String(b)) => {
                        self.stack.push(ComparePiece::String(a, b, 0))
                    }
                    (Value::Array(a), Value::Array(b)) => {
                        self.stack.push(ComparePiece::Array(a, b, 0, depth))
                    }
                    (Value::Object(a), Value::Object(b)) => {
                        self.stack
                            .push(ComparePiece::Object(Box::new(ObjectComparing {
                                a: KeySorting::begin(a),
                                b: KeySorting::begin(b),
                                keys: 0,
                                bytes: 0,
                                at: 0,
                                depth,
                            })))
                    }
                    _ => {}
                }
            }
            ComparePiece::String(a, b, mut at) => {
                if let Some(order) = bytes_piece(a.as_bytes(), b.as_bytes(), &mut at) {
                    return Ok(Some(order));
                }
                self.stack.push(ComparePiece::String(a, b, at));
            }
            ComparePiece::Number(mut n) => {
                if let Some(order) = n.step() {
                    return Ok(Some(order));
                }
                self.stack.push(ComparePiece::Number(n));
            }
            ComparePiece::Array(a, b, at, depth) => {
                if at == a.len().min(b.len()) {
                    return Ok(Some(a.len().cmp(&b.len())));
                }
                let (x, y) = (a[at].clone(), b[at].clone());
                self.stack.push(ComparePiece::Array(a, b, at + 1, depth));
                self.stack.push(ComparePiece::Value(x, y, depth + 1));
            }
            ComparePiece::Object(mut o) => {
                if !o.a.step() || !o.b.step() {
                    self.stack.push(ComparePiece::Object(o));
                    return Ok(None);
                }
                if o.keys < o.a.order.len().min(o.b.order.len()) {
                    let a = &o.a.fields.entries[o.a.order[o.keys]].0;
                    let b = &o.b.fields.entries[o.b.order[o.keys]].0;
                    if let Some(order) = bytes_piece(a.as_bytes(), b.as_bytes(), &mut o.bytes) {
                        if order != Ordering::Equal {
                            return Ok(Some(order));
                        }
                        o.bytes = 0;
                        o.keys += 1;
                    }
                    self.stack.push(ComparePiece::Object(o));
                    return Ok(None);
                }
                let order = o.a.order.len().cmp(&o.b.order.len());
                if order != Ordering::Equal {
                    return Ok(Some(order));
                }
                if o.at == o.keys {
                    return Ok(Some(Ordering::Equal));
                }
                let a = o.a.fields.entries[o.a.order[o.at]].1.clone();
                let b = o.b.fields.entries[o.b.order[o.at]].1.clone();
                let depth = o.depth;
                o.at += 1;
                self.stack.push(ComparePiece::Object(o));
                self.stack.push(ComparePiece::Value(a, b, depth + 1));
            }
        }
        Ok(None)
    }
}

enum Open {
    Array(List),
    Object(Object, Option<Key>),
}

enum ReadPhase {
    Value,
    Key,
    Colon,
    Separator,
    Close(Value),
    End(Value),
}

/// A number literal longer than a page read a byte a step, as
/// decNumber reads it: its double and its canonical literal.
pub(crate) struct NumberReading {
    start: usize,
    end: usize,
    at: usize,
    first: Option<usize>,
    digits: usize,
    fractional: usize,
    dot: bool,
    exponent: bool,
    exp_negative: bool,
    exp: i64,
    overflow: bool,
    exponent_at: usize,
    exponent_digits: usize,
    mantissa_digits: usize,
    special: bool,
    prefix: String,
    sticky: bool,
    out: String,
    build: bool,
    scientific: bool,
    point: i64,
    adjusted: i64,
    copied: usize,
    charge: Charge,
}

impl NumberReading {
    pub(crate) fn begin(start: usize, end: usize) -> Self {
        Self {
            start,
            end,
            at: start,
            first: None,
            digits: 0,
            fractional: 0,
            dot: false,
            exponent: false,
            exp_negative: false,
            exp: 0,
            overflow: false,
            exponent_at: 0,
            exponent_digits: 0,
            mantissa_digits: 0,
            special: false,
            prefix: String::new(),
            sticky: false,
            out: String::new(),
            build: false,
            scientific: false,
            point: 0,
            adjusted: 0,
            copied: 0,
            charge: Charge::open(0),
        }
    }

    pub(crate) fn step(&mut self, bytes: &[u8]) -> Result<Option<Value>, String> {
        if self.end - self.start <= LITERAL {
            let token =
                std::str::from_utf8(&bytes[self.start..self.end]).map_err(|_| "Invalid literal")?;
            let token = token.split('\0').next().unwrap_or(token);
            return number_token(token)
                .map(Some)
                .ok_or_else(|| format!("Invalid literal at offset {}", self.start));
        }
        if self.at == self.start {
            let body = self.start + usize::from(bytes[self.start] == b'-');
            let body = body + usize::from(bytes.get(body) == Some(&b'+'));
            let tail = &bytes[body..self.end];
            let prefix = if tail
                .get(..4)
                .is_some_and(|word| word.eq_ignore_ascii_case(b"snan"))
            {
                4
            } else if tail
                .get(..3)
                .is_some_and(|word| word.eq_ignore_ascii_case(b"nan"))
            {
                3
            } else {
                0
            };
            if prefix != 0 {
                self.special = true;
                self.at = body + prefix;
            }
        }
        if self.special {
            if self.at == self.end || bytes[self.at] == 0 {
                return Ok(Some(Value::number(f64::NAN)));
            }
            if bytes[self.at] != b'0' {
                return Err(format!("Invalid literal at offset {}", self.start));
            }
            self.at += 1;
            return Ok(None);
        }
        if !self.build {
            if self.at < self.end {
                let byte = bytes[self.at];
                if byte == 0 {
                    self.end = self.at;
                    return Ok(None);
                }
                if self.exponent {
                    match byte {
                        b'-' if self.at == self.exponent_at => self.exp_negative = true,
                        b'+' if self.at == self.exponent_at => {}
                        b'0'..=b'9' => {
                            self.exponent_digits += 1;
                            match self
                                .exp
                                .checked_mul(10)
                                .and_then(|exp| exp.checked_add(i64::from(byte - b'0')))
                            {
                                Some(exp) => self.exp = exp,
                                None => self.overflow = true,
                            }
                        }
                        _ => return Err(format!("Invalid literal at offset {}", self.start)),
                    }
                } else {
                    match byte {
                        b'-' | b'+' if self.at == self.start => {}
                        b'.' if !self.dot => self.dot = true,
                        b'e' | b'E' if self.mantissa_digits > 0 => {
                            self.exponent = true;
                            self.exponent_at = self.at + 1;
                        }
                        b'0'..=b'9' => {
                            self.mantissa_digits += 1;
                            self.fractional += usize::from(self.dot);
                            if byte != b'0' || self.first.is_some() {
                                self.first.get_or_insert(self.at);
                                self.digits += 1;
                                if self.prefix.len() < 2048 {
                                    self.prefix.push(char::from(byte));
                                } else {
                                    self.sticky |= byte != b'0';
                                }
                            }
                        }
                        _ => return Err(format!("Invalid literal at offset {}", self.start)),
                    }
                }
                self.at += 1;
            } else {
                if self.mantissa_digits == 0 || (self.exponent && self.exponent_digits == 0) {
                    return Err(format!("Invalid literal at offset {}", self.start));
                }
                let exp = if self.overflow {
                    if self.exp_negative {
                        i64::MIN / 4
                    } else {
                        i64::MAX / 4
                    }
                } else if self.exp_negative {
                    -self.exp
                } else {
                    self.exp
                };
                self.exp = exp.saturating_sub(self.fractional as i64);
                self.digits = self.digits.max(1);
                self.adjusted = self.exp.saturating_add(self.digits as i64 - 1);
                self.scientific = self.exp > 0 || self.adjusted < -6;
                self.point = (self.digits as i64).saturating_add(self.exp);
                self.at = self.first.unwrap_or(self.end);
                if bytes[self.start] == b'-' {
                    self.out.push('-');
                }
                if !self.scientific && self.point <= 0 {
                    self.out.push_str("0.");
                    for _ in 0..-self.point {
                        self.out.push('0');
                    }
                }
                self.build = true;
            }
        } else if self.copied < self.digits {
            if (self.scientific && self.copied == 1)
                || (!self.scientific && self.point > 0 && self.copied as i64 == self.point)
            {
                self.out.push('.');
            }
            if bytes.get(self.at) == Some(&b'.') {
                self.at += 1;
            }
            let byte = if self.first.is_none() {
                b'0'
            } else {
                bytes[self.at]
            };
            self.out.push(char::from(byte));
            self.at += 1;
            self.copied += 1;
        } else {
            if self.scientific {
                self.out.push('E');
                if self.adjusted >= 0 {
                    self.out.push('+');
                }
                let exponent = self.adjusted.to_string();
                let _charge = Charge::open(exponent.capacity());
                self.out.push_str(&exponent);
                self.charge
                    .set(self.out.capacity() + self.prefix.capacity());
            }
            if self.prefix.is_empty() {
                self.prefix.push('0');
            }
            if self.sticky {
                self.prefix.push('1');
            }
            self.charge
                .set(self.out.capacity() + self.prefix.capacity());
            let exponent = self
                .exp
                .saturating_add(self.digits as i64 - self.prefix.len() as i64);
            let value = {
                let short = format!(
                    "{}{}e{exponent}",
                    if bytes[self.start] == b'-' { "-" } else { "" },
                    self.prefix
                );
                let _charge = Charge::open(short.capacity());
                short.parse::<f64>().unwrap_or(f64::NAN)
            };
            let literal = std::mem::take(&mut self.out).into_boxed_str();
            self.charge.set(self.prefix.capacity());
            let literal = Arc::new(Text::new(literal));
            return Ok(Some(Value::Number(Number {
                value,
                literal: Some(literal),
            })));
        }
        self.charge
            .set(self.out.capacity() + self.prefix.capacity());
        Ok(None)
    }
}

struct StringReading {
    key: bool,
    out: String,
    fault: Option<&'static str>,
}

pub(crate) struct Parsing {
    text: Vec<u8>,
    at: usize,
    stack: Vec<Open>,
    after_comma: bool,
    phase: ReadPhase,
    string: Option<StringReading>,
    number: Option<usize>,
    numeric: Option<NumberReading>,
    validation_at: usize,
    keys: Keys,
    charge: Charge,
}

pub(crate) fn parse_json(text: &str) -> Result<Value, String> {
    let _recording = meter::record_only();
    let mut budget = u64::MAX;
    Parsing::begin(text.to_string())
        .run(&mut budget)
        .unwrap_or_else(|| unreachable!("an unbounded budget finishes the parse"))
}

impl Parsing {
    pub(crate) fn begin(text: String) -> Self {
        Self::from_bytes(text.into_bytes())
    }

    pub(crate) fn from_bytes(text: Vec<u8>) -> Self {
        let charge = Charge::open(text.capacity());
        let validation_at = text.len();
        Self {
            text,
            at: 0,
            stack: Vec::new(),
            after_comma: false,
            phase: ReadPhase::Value,
            string: None,
            number: None,
            numeric: None,
            validation_at,
            keys: Keys::default(),
            charge,
        }
    }

    pub(crate) fn document(text: Vec<u8>) -> Self {
        let mut parsing = Self::from_bytes(text);
        parsing.validation_at = 0;
        parsing
    }

    fn validate(&mut self, budget: &mut u64) -> Result<bool, String> {
        while self.validation_at < self.text.len() && *budget > 0 {
            *budget -= 1;
            let end = (self.validation_at + 4096).min(self.text.len());
            match std::str::from_utf8(&self.text[self.validation_at..end]) {
                Ok(_) => self.validation_at = end,
                Err(error) if error.error_len().is_none() && end < self.text.len() => {
                    self.validation_at += error.valid_up_to()
                }
                Err(_) => return Err("jq_eval: document is not UTF-8".into()),
            }
        }
        Ok(self.validation_at == self.text.len())
    }

    pub(crate) fn retire(&mut self) -> Option<Value> {
        if let ReadPhase::Close(value) | ReadPhase::End(value) =
            std::mem::replace(&mut self.phase, ReadPhase::Value)
        {
            return Some(value);
        }
        self.stack.pop().map(|open| match open {
            Open::Array(items) => Value::Array(Arc::new(items)),
            Open::Object(fields, _) => Value::object(fields),
        })
    }

    fn recharge(&mut self) {
        self.charge.set(
            self.text.capacity()
                + self.stack.capacity() * std::mem::size_of::<Open>()
                + self.keys.bytes()
                + self
                    .string
                    .as_ref()
                    .map_or(0, |string| string.out.capacity()),
        );
    }

    pub(crate) fn run(&mut self, budget: &mut u64) -> Option<Result<Value, String>> {
        match self.validate(budget) {
            Ok(true) => {}
            Ok(false) => return None,
            Err(message) => return Some(Err(message)),
        }
        while *budget > 0 {
            *budget -= 1;
            let step = self.step();
            self.recharge();
            if meter::should_pause() {
                if let Ok(Some(value)) = step {
                    self.phase = ReadPhase::End(value);
                }
                *budget = 0;
                return None;
            }
            match step {
                Ok(None) => {}
                result => return Some(result.map(|value| value.expect("a completed document"))),
            }
        }
        None
    }

    fn step(&mut self) -> Result<Option<Value>, String> {
        if let Some(mut numeric) = self.numeric.take() {
            match numeric.step(&self.text)? {
                Some(value) => self.phase = ReadPhase::Close(value),
                None => self.numeric = Some(numeric),
            }
            return Ok(None);
        }
        if let Some(mut string) = self.string.take() {
            if self.string_step(&mut string)? {
                if string.key {
                    self.recharge();
                    let key = self.keys.key(&string.out);
                    if let Some(Open::Object(_, slot)) = self.stack.last_mut() {
                        *slot = Some(key);
                    }
                    self.phase = ReadPhase::Colon;
                } else {
                    self.recharge();
                    self.phase = ReadPhase::Close(Value::parsed_owned(string.out));
                }
            } else {
                self.string = Some(string);
            }
            return Ok(None);
        }
        if let Some(start) = self.number {
            if self.text.get(self.at).is_some_and(|byte| {
                !matches!(
                    byte,
                    b'[' | b']' | b'{' | b'}' | b',' | b':' | b'"' | b' ' | b'\t' | b'\n' | b'\r'
                )
            }) {
                self.at += 1;
            } else {
                self.numeric = Some(NumberReading::begin(start, self.at));
                self.number = None;
            }
            return Ok(None);
        }
        let phase = std::mem::replace(&mut self.phase, ReadPhase::Value);
        if let ReadPhase::Close(value) = phase {
            match self.stack.last_mut() {
                None => self.phase = ReadPhase::End(value),
                Some(Open::Array(items)) => {
                    items.push(value);
                    self.phase = ReadPhase::Separator;
                }
                Some(Open::Object(object, key)) => {
                    let key = key.take().ok_or("Object keys must be strings")?;
                    object.insert(key, value);
                    self.phase = ReadPhase::Separator;
                }
            }
            return Ok(None);
        }
        if self
            .text
            .get(self.at)
            .is_some_and(|b| matches!(b, b' ' | b'\t' | b'\n' | b'\r'))
        {
            self.at += 1;
            self.phase = phase;
            return Ok(None);
        }
        match phase {
            ReadPhase::End(value) => {
                if self.at == self.text.len() {
                    return Ok(Some(value));
                }
                self.phase = ReadPhase::End(value);
                return Err(format!(
                    "Unexpected extra JSON values at offset {}",
                    self.at
                ));
            }
            ReadPhase::Colon => {
                if self.text.get(self.at) != Some(&b':') {
                    return Err(format!(
                        "Objects must consist of key:value pairs at offset {}",
                        self.at
                    ));
                }
                self.at += 1;
                self.after_comma = false;
            }
            ReadPhase::Key => match self.text.get(self.at) {
                Some(b'}') if self.after_comma => {
                    return Err(format!(
                        "Expected another key-value pair{}",
                        place(&self.text, self.at)
                    ));
                }
                Some(b'}') => {
                    self.at += 1;
                    self.close_container();
                }
                Some(b'"') => {
                    self.at += 1;
                    self.string = Some(StringReading {
                        key: true,
                        out: String::new(),
                        fault: None,
                    });
                }
                _ => return Err(format!("Object keys must be strings at offset {}", self.at)),
            },
            ReadPhase::Separator => match self.text.get(self.at) {
                Some(b',') => {
                    self.at += 1;
                    self.after_comma = true;
                    self.phase = if matches!(self.stack.last(), Some(Open::Object(..))) {
                        ReadPhase::Key
                    } else {
                        ReadPhase::Value
                    };
                }
                Some(b']') if matches!(self.stack.last(), Some(Open::Array(_))) => {
                    self.at += 1;
                    self.close_container();
                }
                Some(b'}') if matches!(self.stack.last(), Some(Open::Object(..))) => {
                    self.at += 1;
                    self.close_container();
                }
                _ => {
                    return Err(format!(
                        "Expected separator between values at offset {}",
                        self.at
                    ));
                }
            },
            ReadPhase::Value => match self.text.get(self.at) {
                None => return Err("Unfinished JSON term".into()),
                Some(b']') if self.after_comma => {
                    return Err(format!(
                        "Expected another array element{}",
                        place(&self.text, self.at)
                    ));
                }
                Some(b']') if matches!(self.stack.last(), Some(Open::Array(items)) if items.is_empty()) =>
                {
                    self.at += 1;
                    self.close_container();
                }
                Some(b'[' | b'{') => {
                    if self.stack.len() >= MAX_DEPTH {
                        return Err("Exceeds depth limit for parsing".into());
                    }
                    let object = self.text[self.at] == b'{';
                    self.at += 1;
                    self.after_comma = false;
                    if object {
                        self.stack.push(Open::Object(Object::default(), None));
                        self.phase = ReadPhase::Key;
                    } else {
                        self.stack.push(Open::Array(List::default()));
                    }
                }
                Some(b'"') => {
                    self.at += 1;
                    self.string = Some(StringReading {
                        key: false,
                        out: String::new(),
                        fault: None,
                    });
                }
                Some(b't') if self.text[self.at..].starts_with(b"true") => {
                    self.at += 4;
                    self.phase = ReadPhase::Close(Value::True);
                }
                Some(b'f') if self.text[self.at..].starts_with(b"false") => {
                    self.at += 5;
                    self.phase = ReadPhase::Close(Value::False);
                }
                Some(b'n') if self.text[self.at..].starts_with(b"null") => {
                    self.at += 4;
                    self.phase = ReadPhase::Close(Value::Null);
                }
                Some(
                    b'-' | b'+' | b'.' | b'0'..=b'9' | b'n' | b'N' | b'i' | b'I' | b's' | b'S',
                ) => self.number = Some(self.at),
                Some(_) => return Err(format!("Invalid literal at offset {}", self.at)),
            },
            ReadPhase::Close(_) => unreachable!(),
        }
        Ok(None)
    }

    fn close_container(&mut self) {
        let value = match self.stack.pop().expect("an open container") {
            Open::Array(items) => Value::Array(Arc::new(items)),
            Open::Object(fields, _) => Value::object(fields),
        };
        self.phase = ReadPhase::Close(value);
    }

    fn string_step(&mut self, string: &mut StringReading) -> Result<bool, String> {
        let bytes = &self.text;
        match bytes.get(self.at).copied() {
            None => return Err("Unfinished string".into()),
            Some(b'"') => {
                if let Some(fault) = string.fault {
                    return Err(format!("{fault}{}", place(bytes, self.at)));
                }
                self.at += 1;
                return Ok(true);
            }
            Some(byte) if byte < 0x20 => {
                string.fault.get_or_insert(
                    "Invalid string: control characters from U+0000 through U+001F must be escaped",
                );
                self.at += 1;
            }
            Some(b'\\') => {
                let escape = bytes.get(self.at + 1).copied();
                self.at += 2;
                match escape {
                    Some(b'n') => string.out.push('\n'),
                    Some(b't') => string.out.push('\t'),
                    Some(b'r') => string.out.push('\r'),
                    Some(b'b') => string.out.push('\u{8}'),
                    Some(b'f') => string.out.push('\u{c}'),
                    Some(b'/') => string.out.push('/'),
                    Some(b'\\') => string.out.push('\\'),
                    Some(b'"') => string.out.push('"'),
                    Some(b'u') => {
                        let unit = hex4(bytes, self.at)?;
                        self.at += 4;
                        let point = if (0xD800..0xDC00).contains(&unit)
                            && bytes.get(self.at) == Some(&b'\\')
                            && bytes.get(self.at + 1) == Some(&b'u')
                        {
                            let low = hex4(bytes, self.at + 2)?;
                            if (0xDC00..0xE000).contains(&low) {
                                self.at += 6;
                                0x10000 + ((unit - 0xD800) << 10) + (low - 0xDC00)
                            } else {
                                string
                                    .fault
                                    .get_or_insert("Invalid \\uXXXX\\uXXXX surrogate pair escape");
                                0xFFFD
                            }
                        } else if (0xD800..0xDC00).contains(&unit) {
                            string
                                .fault
                                .get_or_insert("Invalid \\uXXXX\\uXXXX surrogate pair escape");
                            0xFFFD
                        } else {
                            unit
                        };
                        string.out.push(char::from_u32(point).unwrap_or('\u{FFFD}'));
                    }
                    _ => return Err("Invalid escape".into()),
                }
            }
            Some(byte) => {
                let count = match byte {
                    0..=0x7f => 1,
                    0xc2..=0xdf => 2,
                    0xe0..=0xef => 3,
                    _ => 4,
                };
                let text = std::str::from_utf8(&bytes[self.at..(self.at + count).min(bytes.len())])
                    .map_err(|_| "Invalid string")?;
                string.out.push_str(text);
                self.at += count;
            }
        }
        Ok(false)
    }
}

/// A number as jq's reader spells it: a decimal literal (a sign, leading
/// zeros and a bare point allowed), `nan` or `Infinity`. The reader stops
/// a token at a NUL.
pub(crate) fn number_token(token: &str) -> Option<Value> {
    let (negative, body) = match token.strip_prefix('-') {
        Some(rest) => (true, rest),
        None => (false, token),
    };
    let word = body.strip_prefix('+').unwrap_or(body);
    let nan = ["snan", "nan"]
        .into_iter()
        .find_map(|prefix| {
            word.get(..prefix.len())
                .filter(|start| start.eq_ignore_ascii_case(prefix))
                .map(|_| &word[prefix.len()..])
        })
        .is_some_and(|rest| rest.bytes().all(|b| b == b'0'));
    if nan {
        return Some(Value::number(f64::NAN));
    }
    if word.eq_ignore_ascii_case("inf") || word.eq_ignore_ascii_case("infinity") {
        return Some(Value::number(if negative {
            f64::NEG_INFINITY
        } else {
            f64::INFINITY
        }));
    }
    let digits = body.strip_prefix('+').unwrap_or(body);
    let (mantissa, exponent) = match digits.find(['e', 'E']) {
        Some(at) => (&digits[..at], Some(&digits[at + 1..])),
        None => (digits, None),
    };
    let (int, frac) = mantissa.split_once('.').unwrap_or((mantissa, ""));
    let valid = (!int.is_empty() || !frac.is_empty())
        && int.bytes().all(|b| b.is_ascii_digit())
        && frac.bytes().all(|b| b.is_ascii_digit())
        && exponent.is_none_or(|e| {
            let e = e.strip_prefix(['+', '-']).unwrap_or(e);
            !e.is_empty() && e.bytes().all(|b| b.is_ascii_digit())
        });
    valid.then(|| Value::Number(Number::literal(token)))
}

/// " at line L, column C" for byte `at`, as jv_parse places an error.
fn place(bytes: &[u8], at: usize) -> String {
    let before = &bytes[..at.min(bytes.len())];
    let line = before.iter().filter(|b| **b == b'\n').count() + 1;
    let start = before
        .iter()
        .rposition(|b| *b == b'\n')
        .map_or(0, |p| p + 1);
    format!(" at line {line}, column {}", at - start + 1)
}

fn hex4(bytes: &[u8], at: usize) -> Result<u32, String> {
    let digits = bytes.get(at..at + 4).ok_or("Invalid \\uXXXX escape")?;
    let text = std::str::from_utf8(digits).map_err(|_| "Invalid \\uXXXX escape")?;
    u32::from_str_radix(text, 16).map_err(|_| "Invalid \\uXXXX escape".into())
}

pub(super) struct StringBuffer {
    pub(super) text: String,
    pub(super) charge: Charge,
}

impl From<String> for StringBuffer {
    fn from(text: String) -> Self {
        let charge = Charge::open(text.capacity());
        Self { text, charge }
    }
}

impl StringBuffer {
    pub(super) fn with_capacity(capacity: usize) -> Self {
        String::with_capacity(capacity).into()
    }

    pub(super) fn push(&mut self, ch: char) {
        let capacity = self.text.capacity();
        self.text.push(ch);
        if self.text.capacity() != capacity {
            self.charge.set(self.text.capacity());
        }
    }

    pub(super) fn push_str(&mut self, text: &str) {
        let capacity = self.text.capacity();
        self.text.push_str(text);
        if self.text.capacity() != capacity {
            self.charge.set(self.text.capacity());
        }
    }

    pub(super) fn into_value(mut self) -> Value {
        self.charge.set(0);
        Value::string(self.text)
    }
}

#[cfg(test)]
mod tests {
    use super::super::meter::{self, Meter};
    use super::*;

    /// `format_double` as it was before it kept off the heap, the
    /// reference the fast paths are checked against.
    fn formatted(x: f64) -> String {
        let mut out = String::new();
        if x.is_nan() {
            return "null".into();
        }
        let x = x.clamp(-f64::MAX, f64::MAX);
        if x.is_sign_negative() {
            out.push('-');
        }
        if x == 0.0 {
            out.push('0');
            return out;
        }
        let sci = format!("{:e}", x.abs());
        let (mantissa, exp) = sci.split_once('e').unwrap_or((&sci, "0"));
        let digits: String = mantissa.chars().filter(|c| *c != '.').collect();
        let decpt = exp.parse::<i32>().unwrap_or(0) + 1;
        let nd = digits.len() as i32;
        if decpt <= -4 || decpt > nd + 15 {
            out.push_str(&digits[..1]);
            if nd > 1 {
                out.push('.');
                out.push_str(&digits[1..]);
            }
            out.push('e');
            let e = decpt - 1;
            out.push(if e < 0 { '-' } else { '+' });
            out.push_str(&format!("{:02}", e.abs()));
        } else if decpt <= 0 {
            out.push_str("0.");
            out.extend(std::iter::repeat_n('0', (-decpt) as usize));
            out.push_str(&digits);
        } else if decpt >= nd {
            out.push_str(&digits);
            out.extend(std::iter::repeat_n('0', (decpt - nd) as usize));
        } else {
            out.push_str(&digits[..decpt as usize]);
            out.push('.');
            out.push_str(&digits[decpt as usize..]);
        }
        out
    }

    #[test]
    fn doubles_print_as_the_heap_spelling_did() {
        let mut state = 0x9e37_79b9_7f4a_7c15_u64;
        let mut values = vec![
            0.0,
            -0.0,
            1.0,
            -1.0,
            1e15,
            1e15 - 1.0,
            999_999_999_999_999.0,
            1e16,
            1e17,
            0.1,
            1e-4,
            1e-5,
            123.456,
            f64::MAX,
            f64::MIN_POSITIVE,
            5e-324,
            f64::INFINITY,
            f64::NEG_INFINITY,
            f64::NAN,
            1_600_000_000.0,
            2f64.powi(53),
            2f64.powi(53) + 2.0,
        ];
        for _ in 0..300_000 {
            state ^= state << 13;
            state ^= state >> 7;
            state ^= state << 17;
            values.push(f64::from_bits(state));
            values.push((state % 2_000_000_000_000_000) as f64 - 1e15);
            values.push((state % 100_000_000) as f64 / 10f64.powi((state >> 40) as i32 % 12));
        }
        for x in values {
            assert_eq!(printed(x), formatted(x), "{:?}", x.to_bits());
        }
    }

    #[test]
    fn a_literal_printed_the_same_is_both_spellings() {
        let mut texts: Vec<String> = [
            "0",
            "-0",
            "7",
            "-7",
            "10",
            "1600000000",
            "323.833",
            "0.5",
            "0.0001",
            "0.00012",
            "123456789012345",
            "999999999999999",
            "0.100000000000001",
            "12.5",
            "-0.001",
        ]
        .iter()
        .map(|text| text.to_string())
        .collect();
        let mut state = 0x2545_f491_4f6c_dd1d_u64;
        for _ in 0..200_000 {
            state ^= state << 13;
            state ^= state >> 7;
            state ^= state << 17;
            let digits = format!("{:020}", state % 100_000_000_000_000_000_000_u128 as u64);
            let length = 1 + (state >> 3) as usize % 17;
            let point = (state >> 9) as usize % (length + 2);
            let zeros = (state >> 15) as usize % 6;
            let mut text = String::new();
            if state & 1 == 1 {
                text.push('-');
            }
            let digits = &digits[digits.len() - length..];
            if point > length {
                text.push_str("0.");
                text.extend(std::iter::repeat_n('0', zeros));
                text.push_str(digits);
            } else {
                text.push_str(&digits[..point.max(1)]);
                if point.max(1) < length {
                    text.push('.');
                    text.push_str(&digits[point.max(1)..]);
                }
            }
            texts.push(text);
        }
        let mut kept = 0;
        for text in &texts {
            if prints_as_written(text) {
                kept += 1;
                let value = text.parse::<f64>().unwrap();
                assert_eq!(printed(value), *text, "printed");
                assert_eq!(respelled(text), *text, "respelled");
            }
        }
        assert!(kept > 50_000, "{kept}");
        for text in [
            "1.0",
            "0.00001",
            "1e2",
            "100000000000000000",
            "1234567890123456",
            "01",
        ] {
            assert!(!prints_as_written(text), "{text}");
        }
    }

    #[test]
    fn a_number_printed_the_same_holds_no_text() {
        let meter = Arc::new(Meter::default());
        let _installed = meter::install(&meter);
        let numbers: Vec<Number> = (0..1000)
            .map(|i| Number::literal(&(1_600_000_000 + i).to_string()))
            .collect();
        assert_eq!(meter.live(), 0);
        assert!(
            numbers
                .iter()
                .all(|n| n.literal.as_ref().is_some_and(|t| t.is_empty()))
        );
        let kept = Number::literal("1.000");
        assert!(meter.live() > 0);
        drop((numbers, kept));
        assert_eq!(meter.live(), 0);
    }

    #[test]
    fn a_literal_kept_as_written_is_its_own_spelling() {
        let mut kept = 0;
        for sign in ["", "-", "+"] {
            for int in ["", "0", "00", "1", "10", "007", "12345678901234567890"] {
                for frac in [
                    None,
                    Some(""),
                    Some("0"),
                    Some("5"),
                    Some("000"),
                    Some("000001"),
                    Some("0000001"),
                    Some("100000"),
                    Some("1000000"),
                    Some("25"),
                ] {
                    for exponent in ["", "e0", "E+2", "e-7"] {
                        let text = match frac {
                            Some(frac) => format!("{sign}{int}.{frac}{exponent}"),
                            None => format!("{sign}{int}{exponent}"),
                        };
                        if is_canonical(&text) {
                            kept += 1;
                            assert_eq!(respelled(&text), text);
                        }
                    }
                }
            }
        }
        assert!(kept > 20, "{kept}");
    }

    #[test]
    fn pending_tasks_stop_on_memory_even_with_the_maximum_step_budget() {
        let source = Value::string("\n".repeat(10000));
        let meter = Arc::new(Meter::limited(4096));
        let _installed = meter::install(&meter);
        let mut dump = Dumping::begin(source);
        let mut budget = u64::MAX;
        assert!(dump.run(&mut budget).is_none());
        assert_eq!(budget, 0);
        assert!(meter.exceeded());
        assert!(dump.written() < 20002);
        drop(dump);
        assert_eq!(meter.live(), 0);
        meter.reset();
        let mut parsing = Parsing::begin(format!("\"{}\"", "x".repeat(5000)));
        let mut budget = u64::MAX;
        assert!(parsing.run(&mut budget).is_none());
        assert_eq!(budget, 0);
        assert!(meter.exceeded());
        drop(parsing);
        assert_eq!(meter.live(), 0);
        let meter = Arc::new(Meter::limited(8));
        let _installed = meter::install(&meter);
        let mut comparing = Comparing::begin(Value::number(1.0), Value::number(2.0));
        let mut budget = u64::MAX;
        assert!(comparing.run(&mut budget).is_none());
        assert_eq!(budget, 0);
        assert!(meter.exceeded());
        drop(comparing);
        assert_eq!(meter.live(), 0);
    }

    #[test]
    fn dumps_advance_one_container_or_scalar_piece() {
        let mut dump = Dumping::begin(Value::array(vec![Value::Null; 100_000]));
        assert!(dump.run(&mut 1).is_none());
        assert_eq!(dump.out, "[");
        assert_eq!(dump.stack.len(), 1);
        assert!(dump.run(&mut 1).is_none());
        assert!(dump.stack.len() <= 2);
        let mut dump = Dumping::begin(Value::string("é".repeat(100_000)));
        assert!(dump.run(&mut 1).is_none());
        assert!(dump.run(&mut 1).is_none());
        assert!(dump.written() <= 65);
        let mut dump = Dumping::begin(Value::Number(Number::literal(&"1".repeat(100_000))));
        assert!(dump.run(&mut 1).is_none());
        assert!(dump.run(&mut 1).is_none());
        assert_eq!(dump.written(), 64);
    }

    #[test]
    fn readers_yield_inside_whitespace_strings_and_numbers() {
        let mut parsing = Parsing::begin(format!("{}null", " ".repeat(100_000)));
        assert!(parsing.run(&mut 1).is_none());
        assert_eq!(parsing.at, 1);
        let mut parsing = Parsing::begin(format!("\"{}\"", "x".repeat(100_000)));
        assert!(parsing.run(&mut 1).is_none());
        assert!(parsing.run(&mut 1).is_none());
        assert_eq!(parsing.at, 2);
        let mut parsing = Parsing::begin("1".repeat(100_000));
        assert!(parsing.run(&mut 1).is_none());
        assert!(parsing.run(&mut 1).is_none());
        assert_eq!(parsing.at, 1);
        while parsing.numeric.is_none() {
            assert!(parsing.run(&mut 1).is_none());
        }
        assert!(parsing.run(&mut 1).is_none());
        assert_eq!(parsing.numeric.as_ref().unwrap().at, 1);
    }

    #[test]
    fn long_number_cursors_preserve_literals_and_double_rounding() {
        let zeros = "0".repeat(5000);
        for text in [
            format!("1{zeros}"),
            format!("-1.{zeros}1e-20"),
            format!("0.{zeros}1"),
            format!("1{}e-5000", "2".repeat(5000)),
            format!("0{zeros}.00e-99999999999999999999"),
            format!("1.{}1", "0".repeat(5000)),
            format!("nan{zeros}"),
        ] {
            let expected = number_token(&text).unwrap();
            let mut parsing = Parsing::begin(text.clone());
            let actual = loop {
                if let Some(result) = parsing.run(&mut 7) {
                    break result.unwrap();
                }
            };
            assert_eq!(actual.dump(), expected.dump(), "{text}");
            let (Value::Number(actual), Value::Number(expected)) = (actual, expected) else {
                unreachable!()
            };
            assert!(
                actual.value.is_nan() && expected.value.is_nan()
                    || actual.value.to_bits() == expected.value.to_bits(),
                "{text}"
            );
        }
        for suffix in ["e--1", "e+1-2", "e+", "e", "e1+2", "e.2"] {
            let mut parsing = Parsing::begin(format!("{}{suffix}", "1".repeat(5000)));
            let result = loop {
                if let Some(result) = parsing.run(&mut 7) {
                    break result;
                }
            };
            assert!(result.is_err(), "{suffix}");
        }
    }

    #[test]
    fn comparisons_yield_inside_long_strings_arrays_objects_and_numbers() {
        let arrays = Value::array(vec![Value::Null; 100_000]);
        let mut comparing = Comparing::begin(arrays.clone(), arrays);
        assert!(comparing.run(&mut 1).is_none());
        assert_eq!(comparing.stack.len(), 1);
        let text = Value::string("x".repeat(100_000));
        let mut comparing = Comparing::begin(text.clone(), text);
        assert!(comparing.run(&mut 1).is_none());
        assert!(comparing.run(&mut 1).is_none());
        assert!(matches!(
            comparing.stack.last(),
            Some(ComparePiece::String(_, _, 64))
        ));
        let number = Value::Number(Number::literal(&"1".repeat(100_000)));
        let mut comparing = Comparing::begin(number.clone(), number);
        assert!(comparing.run(&mut 1).is_none());
        assert!(comparing.run(&mut 1).is_none());
        let mut fields = Object::default();
        for at in 0..10_000 {
            fields.insert(at.to_string().into(), Value::Null);
        }
        let fields = Value::object(fields);
        let mut comparing = Comparing::begin(fields.clone(), fields);
        assert!(comparing.run(&mut 1).is_none());
        assert!(comparing.run(&mut 1).is_none());
        let Some(ComparePiece::Object(object)) = comparing.stack.last() else {
            unreachable!()
        };
        assert_eq!(object.a.order.len(), 1);
    }

    #[test]
    fn sliced_comparisons_preserve_nested_and_decimal_order() {
        let values = [
            "null",
            "false",
            "true",
            "0",
            "-0",
            "1.000",
            "1.001",
            "1e100",
            "1.0e100",
            "1.01e100",
            "\"ab\"",
            "\"abc\"",
            "[1,2]",
            "[1,2,3]",
            "{\"b\":0,\"a\":1}",
            "{\"a\":1,\"b\":2}",
            "{\"a\":0,\"c\":0}",
        ];
        for a in values {
            for b in values {
                let (a, b) = (parse_json(a).unwrap(), parse_json(b).unwrap());
                let expected = try_compare(&a, &b).unwrap();
                for budget in [1, 7, 128] {
                    let mut comparing = Comparing::begin(a.clone(), b.clone());
                    let actual = loop {
                        if let Some(result) = comparing.run(&mut budget.clone()) {
                            break result.unwrap();
                        }
                    };
                    assert_eq!(actual, expected, "{} / {}", a.dump(), b.dump());
                }
            }
        }
    }

    #[test]
    fn object_and_array_retirement_keep_storage_charged_until_freed() {
        let meter = Arc::new(Meter::default());
        let _installed = meter::install(&meter);
        let mut fields = Object::default();
        for at in 0..10_000 {
            fields.insert(at.to_string().into(), Value::Null);
        }
        let before = meter.live();
        let mut retirement = Retirement::split(Value::object(fields)).unwrap();
        assert_eq!(meter.live(), before);
        assert!(retirement.next().is_some());
        let Retirement::Object { entries, index, .. } = &retirement else {
            unreachable!()
        };
        assert_eq!(entries.len(), 9999);
        assert_eq!(index.as_ref().map(ExactSizeIterator::len), Some(10000));
        drop(retirement);
        assert_eq!(meter.live(), 0);
        let array = Value::array(vec![Value::Null; 10000]);
        let before = meter.live();
        let mut retirement = Retirement::split(array).unwrap();
        assert_eq!(meter.live(), before);
        assert!(retirement.next().is_some());
        assert_eq!(meter.live(), before);
        drop(retirement);
        assert_eq!(meter.live(), 0);
    }

    #[test]
    fn a_plain_decimal_is_the_number_its_literal_makes() {
        let mut texts: Vec<String> = [
            "0",
            "-0",
            "0.0",
            "-0.0",
            "0.5",
            "0.0001",
            "0.00012",
            "0.000001",
            "0.0000001",
            "1.0",
            "10",
            "100.0",
            "1.10",
            "123456789012345",
            "1234567890123456",
            "12345678901234567890",
            "0.1234567890123456",
            "9.007199254740993",
            "9007199254740993",
            "01",
            "1.",
            ".5",
            "-",
            "",
            "1e5",
            "1E+2",
            "+1",
            "1.2.3",
            "-01",
            "nan",
            "1 ",
        ]
        .map(String::from)
        .into();
        let mut state = 0x9E37_79B9_7F4A_7C15_u64;
        for _ in 0..20_000 {
            state ^= state << 13;
            state ^= state >> 7;
            state ^= state << 17;
            let digits = (state >> 5) % 10_u64.pow((state % 19) as u32 + 1);
            let places = (state >> 40) as usize % 8;
            let sign = if state & 16 == 0 { "" } else { "-" };
            let text = format!("{digits:0width$}", width = places + 1);
            let (integer, fraction) = text.split_at(text.len() - places);
            texts.push(if places == 0 {
                format!("{sign}{integer}")
            } else {
                format!("{sign}{integer}.{fraction}")
            });
        }
        let mut plain = 0;
        for text in texts {
            let Some(got) = Number::plain(text.as_bytes()) else {
                continue;
            };
            plain += 1;
            let want = Number::literal(&text);
            assert_eq!(got.value.to_bits(), want.value.to_bits(), "{text}");
            assert_eq!(
                got.literal.unwrap()[..],
                want.literal.unwrap()[..],
                "{text}"
            );
        }
        assert!(plain > 19_000, "{plain} read as plain decimals");
    }

    #[test]
    fn only_a_small_value_it_holds_alone_is_light_to_drop() {
        let zeros = |count| Value::array(vec![Value::number(0.0); count]);
        assert_eq!(zeros(LIGHT - 1).light_to_drop(), Some(LIGHT));
        assert_eq!(zeros(LIGHT).light_to_drop(), None);
        assert_eq!(Value::string("x".repeat(64 * LIGHT)).light(), None);
        let shared = zeros(1);
        let pair = Value::array(vec![shared.clone(), shared]);
        assert_eq!(pair.light(), Some(5));
        assert_eq!(pair.light_to_drop(), None);
        let mut deep = Value::Null;
        for _ in 0..100_000 {
            deep = Value::array(vec![deep]);
        }
        assert_eq!(deep.light(), None);
    }

    #[test]
    fn deferred_drops_hand_their_children_to_the_run_still_charged() {
        let meter = Arc::new(Meter::default());
        let _installed = meter::install(&meter);
        let child = Value::array(vec![Value::Null; 100]);
        let Value::Array(held) = &child else {
            unreachable!()
        };
        let mut fields = Object::default();
        fields.insert("a".into(), child.clone());
        let list = Value::array(vec![child.clone(), Value::object(fields)]);
        let before = meter.live();
        let deferred = deferring_into(Vec::new());
        drop(list);
        let mut retired = deferred.finish();
        assert_eq!(Arc::strong_count(held), 3);
        assert_eq!(meter.live(), before);
        while let Some(chunk) = retired.last_mut() {
            match chunk.next() {
                Some(value) => retired.extend(Retirement::split(value)),
                None => drop(retired.pop()),
            }
        }
        assert_eq!(Arc::strong_count(held), 1);
        drop(child);
        assert_eq!(meter.live(), 0);
    }

    #[test]
    fn error_previews_stop_before_dumping_a_large_value() {
        let input = Value::array((0..100000).map(|n| Value::number(f64::from(n))).collect());
        let full = input.dump();
        let expected = format!("{}...]", &full[..25]);
        let number = Value::Number(Number::literal(&"1".repeat(100000)));
        let meter = Arc::new(Meter::limited(1024));
        let _installed = meter::install(&meter);
        assert_eq!(input.dump_trunc(), expected);
        assert!(!meter.exceeded());
        assert_eq!(meter.live(), 0);
        let preview = number.dump_trunc();
        assert_eq!(preview.len(), 29);
        assert!(!meter.exceeded());
        assert_eq!(meter.live(), 0);
    }

    #[test]
    fn scalar_buffer_transfers_do_not_charge_one_allocation_twice() {
        let meter = Arc::new(Meter::limited(250000));
        let _installed = meter::install(&meter);
        let mut text = String::with_capacity(100002);
        text.push('"');
        text.push_str(&"x".repeat(100000));
        text.push('"');
        let mut parsing = Parsing::begin(text);
        let value = loop {
            if let Some(result) = parsing.run(&mut 128) {
                break result.unwrap();
            }
            assert!(!meter.exceeded(), "{} retained bytes", meter.live());
        };
        assert!(!meter.exceeded());
        drop(value);
        drop(parsing);
        assert_eq!(meter.live(), 0);
    }

    #[test]
    fn numeric_buffer_transfer_preserves_the_literal_within_the_cap() {
        let meter = Arc::new(Meter::limited(22000));
        let _installed = meter::install(&meter);
        let mut parsing = Parsing::begin("1".repeat(5000));
        let value = loop {
            let result = parsing.run(&mut 1);
            assert!(!meter.exceeded(), "{} retained bytes", meter.live());
            if let Some(result) = result {
                break result.unwrap();
            }
        };
        drop(parsing);
        assert_eq!(value.dump(), "1".repeat(5000));
        assert!(!meter.exceeded());
        drop(value);
        assert_eq!(meter.live(), 0);
    }

    #[test]
    fn long_number_final_scratch_latches_its_peak_before_release() {
        let prepare = || {
            let mut parsing = Parsing::begin(format!("1{}", "0".repeat(4999)));
            while !parsing
                .numeric
                .as_ref()
                .is_some_and(|number| number.build && number.copied == number.digits)
            {
                assert!(parsing.run(&mut 1).is_none());
            }
            parsing
        };
        let meter = Arc::new(Meter::default());
        let installed = meter::install(&meter);
        let parsing = prepare();
        let retained = meter.live();
        drop(parsing);
        assert_eq!(meter.live(), 0);
        drop(installed);
        for budget in [7, u64::MAX] {
            for (limit, exceeded) in [(retained, true), (retained + 20000, false)] {
                let meter = Arc::new(Meter::limited(limit));
                let _installed = meter::install(&meter);
                let mut parsing = prepare();
                assert!(!meter.exceeded(), "input and retained buffers fit");
                let mut budget = budget;
                let result = parsing.run(&mut budget);
                assert_eq!(
                    meter.exceeded(),
                    exceeded,
                    "{retained} retained bytes, limit {limit}"
                );
                assert!(meter.live() <= retained, "final scratch was released");
                drop(result);
                drop(parsing);
                assert_eq!(meter.live(), 0);
                assert_eq!(meter.exceeded(), exceeded);
                meter.reset();
                assert!(!meter.exceeded());
            }
        }
    }

    #[test]
    fn parser_dump_and_number_buffers_charge_and_release() {
        let meter = Arc::new(Meter::default());
        let _installed = meter::install(&meter);
        let mut parsing = Parsing::begin(format!("\"{}\"", "x".repeat(10000)));
        let input = meter.live();
        assert!(parsing.run(&mut 5000).is_none());
        assert!(meter.live() > input);
        drop(parsing);
        assert_eq!(meter.live(), 0);
        let mut dump = Dumping::begin(Value::array(vec![Value::Null; 10000]));
        let input = meter.live();
        assert!(dump.run(&mut 1000).is_none());
        assert!(meter.live() > input);
        drop(dump);
        assert_eq!(meter.live(), 0);
        let number = Number::literal(&"1".repeat(10000));
        assert!(meter.live() >= 10000);
        let shared = number.clone();
        let input = meter.live();
        drop(number);
        assert_eq!(meter.live(), input);
        drop(shared);
        assert_eq!(meter.live(), 0);
    }

    #[test]
    fn a_short_parsed_string_is_kept_in_its_value_uncharged() {
        let meter = Arc::new(Meter::default());
        let _installed = meter::install(&meter);
        let cases = [
            (String::new(), true),
            ("x".repeat(INLINE), true),
            ("x".repeat(INLINE + 1), false),
            ("é".repeat(INLINE / 2), true),
            (format!("{}é", "x".repeat(INLINE - 1)), false),
            (format!("{}😀", "x".repeat(INLINE - 4)), true),
            (format!("{}😀", "x".repeat(INLINE - 3)), false),
        ];
        for (text, inline) in cases {
            let value = Str::parsed(&text);
            assert_eq!(matches!(value, Str::Inline(_)), inline, "{text:?}");
            assert_eq!(value.as_str(), text);
            assert_eq!(meter.live() == 0, inline, "{text:?}");
            drop(value);
            assert_eq!(meter.live(), 0);
        }
    }

    #[test]
    fn strings_are_identical_as_jq_compares_them() {
        for made in [
            Str::from("x"),
            Str::from(String::from("x")),
            Str::from(Box::<str>::from("x")),
            Str::from(std::borrow::Cow::Borrowed("x")),
        ] {
            assert!(matches!(made, Str::Shared(_)), "an operation's string");
        }
        let made = Value::string("x");
        assert!(made.identical(&made.clone()), "a copy is the same string");
        assert!(
            !made.identical(&Value::string("x")),
            "a new string is another"
        );
        let parsed = Value::parsed("x");
        assert!(matches!(&parsed, Value::String(Str::Inline(_))));
        assert!(
            parsed.identical(&parsed.clone()),
            "a copy is the same string"
        );
        assert!(
            !parsed.identical(&Value::parsed("x")),
            "a string read again is another"
        );
        assert!(!parsed.identical(&made));
        let long = "x".repeat(INLINE + 1);
        assert!(!Value::parsed(&long).identical(&Value::parsed(&long)));
        let owned = Value::parsed_owned(long.clone());
        assert!(owned.identical(&owned.clone()));
        assert!(!owned.identical(&Value::parsed_owned(long)));
    }

    #[test]
    fn identities_are_unique_across_threads() {
        let identities = |count: usize| (0..count).map(|_| identity()).collect::<Vec<_>>();
        let mut all = identities(3 * IDENTITY_BLOCK as usize / 2);
        let other = std::thread::spawn(move || identities(3 * IDENTITY_BLOCK as usize / 2));
        all.extend(other.join().unwrap());
        let count = all.len();
        all.sort_unstable();
        all.dedup();
        assert_eq!(all.len(), count);
    }

    #[test]
    fn a_long_string_read_from_its_own_buffer_takes_it() {
        let text = "x".repeat(INLINE + 100);
        let at = text.as_ptr();
        let Value::String(Str::Shared(shared)) = Value::parsed_owned(text) else {
            panic!("a long string holds a text")
        };
        assert_eq!(shared.as_str().as_ptr(), at, "the buffer, not a copy");
        let Value::String(Str::Inline(_)) = Value::parsed_owned("short".to_string()) else {
            panic!("a short string is kept in its value")
        };
    }

    /// Where a shared string's text lives.
    fn shared_text(text: &Str) -> *const Text {
        let Str::Shared(text) = text else {
            panic!("a shared text")
        };
        Arc::as_ptr(text)
    }

    #[test]
    fn appending_grows_a_text_in_place_only_while_no_copy_holds_it() {
        let base = "x".repeat(20);
        let mut text = Str::from(base.as_str());
        let before = shared_text(&text);
        text.push_str("y");
        assert_eq!(shared_text(&text), before, "no copy holds it");
        let copy = text.clone();
        text.push_str("z");
        assert_ne!(shared_text(&text), before);
        assert_eq!(copy.as_str(), format!("{base}y"));
        assert_eq!(text.as_str(), format!("{base}yz"));
        let mut short = Str::parsed("ab");
        short.push_str("c");
        assert!(matches!(short, Str::Shared(_)), "an operation's string");
        assert_eq!(short.as_str(), "abc");
    }

    #[test]
    fn a_parse_shares_its_short_keys_while_there_is_room() {
        let mut keys = Keys::default();
        let short = "k".repeat(SHARED_KEY_BYTES);
        let long = "k".repeat(SHARED_KEY_BYTES + 1);
        assert!(Arc::ptr_eq(
            &keys.key(&short).text(),
            &keys.key(&short).text()
        ));
        assert!(!Arc::ptr_eq(
            &keys.key(&long).text(),
            &keys.key(&long).text()
        ));
        while keys.0.len() < SHARED_KEYS {
            let spelling = keys.0.len().to_string();
            keys.key(&spelling);
        }
        assert!(Arc::ptr_eq(
            &keys.key(&short).text(),
            &keys.key(&short).text()
        ));
        assert!(!Arc::ptr_eq(
            &keys.key("past").text(),
            &keys.key("past").text()
        ));
    }

    #[test]
    fn deep_values_dropped_outside_a_run_free_without_recursion() {
        let meter = Arc::new(Meter::default());
        let _installed = meter::install(&meter);
        let mut array = Value::Null;
        let mut object = Value::Null;
        for _ in 0..100_000 {
            array = Value::array(vec![array]);
            let mut fields = Object::default();
            fields.insert("a".into(), object);
            object = Value::object(fields);
        }
        drop(array);
        drop(object);
        assert_eq!(meter.live(), 0);
    }
}
