// Adapted from jq 1.8.2 (MIT), src/builtin.c, src/jv.c and src/jv_aux.c. See licenses/third_party/jq.txt.

use std::borrow::Cow;
use std::cmp::Ordering;
use std::ops::{Deref, Range};
use std::sync::Arc;

use memchr::memmem::Finder;

use super::fault::{Answer, Fault, array_limit, array_too_long, fail, type_error};
use super::meter::Limits;
use super::meter::{self, Charge};
use super::parse::parse_value;
use super::value::StringBuffer;
use super::value::{
    Comparing, DIGESTED_ITEMS, Key, List, MAX_DEPTH, Number, NumberForm, Object, Str, TooDeep,
    Value, try_compare,
};

const PATH_DEPTH: usize = 10000;
const INDEX_MAX: f64 = (i32::MAX >> 2) as f64;

/// How jq binds a builtin: a C function takes its arguments inline, a
/// jq-coded one as closures, which are compiled after the body calling
/// it.
#[derive(Clone, Copy, PartialEq)]
pub(crate) enum Kind {
    Native,
    Jq,
}

macro_rules! builtins {
    (@kind $variant:ident) => { Kind::Native };
    (@kind) => { Kind::Jq };
    ($($name:literal / $arity:literal $(=> $variant:ident)?),* $(,)?) => {
        #[derive(Clone, Copy, Debug, PartialEq)]
        pub(crate) enum Cfunc { $($($variant,)?)* }

        pub(crate) fn lookup(name: &str, arity: usize) -> Option<Cfunc> {
            match (name, arity) {
                $($(($name, $arity) => Some(Cfunc::$variant),)?)*
                _ => None,
            }
        }

        pub(crate) const BUILTINS: &[(&str, usize, Kind)] = &[
            $(($name, $arity, builtins!(@kind $($variant)?)),)*
        ];
    };
}

// jq 1.8.2 lists builtins in binding order. A native entry names its
// implementation. Entries without a native implementation are jq-coded.
builtins! {
    "have_literal_numbers" / 0 => HaveLiteralNumbers,
    "have_decnum" / 0 => HaveDecnum,
    "input_line_number" / 0 => InputLineNumber,
    "input_filename" / 0 => InputFilename,
    "now" / 0 => Now,
    "localtime" / 0 => Localtime,
    "gmtime" / 0 => Gmtime,
    "mktime" / 0 => Mktime,
    "strflocaltime" / 1 => StrfLocaltime,
    "strftime" / 1 => Strftime,
    "strptime" / 1 => Strptime,
    "stderr" / 0 => Stderr,
    "debug" / 0 => Debug,
    "input" / 0 => Input,
    "modulemeta" / 0 => ModuleMeta,
    "_match_impl" / 3 => MatchImpl,
    "get_jq_origin" / 0 => GetJqOrigin,
    "get_prog_origin" / 0 => GetProgOrigin,
    "get_search_list" / 0 => GetSearchList,
    "halt_error" / 1 => HaltError,
    "halt" / 0 => Halt,
    "env" / 0 => Env,
    "format" / 1 => Format,
    "error" / 0 => Error,
    "_max_by_impl" / 1 => MaxByImpl,
    "_min_by_impl" / 1 => MinByImpl,
    "max" / 0 => Max,
    "min" / 0 => Min,
    "bsearch" / 1 => Bsearch,
    "_unique_by_impl" / 1 => UniqueByImpl,
    "unique" / 0 => Unique,
    "_group_by_impl" / 1 => GroupByImpl,
    "_sort_by_impl" / 1 => SortByImpl,
    "sort" / 0 => Sort,
    "nan" / 0 => Nan,
    "infinite" / 0 => Infinite,
    "isnormal" / 0 => IsNormal,
    "isnan" / 0 => IsNan,
    "isinfinite" / 0 => IsInfinite,
    "type" / 0 => Type,
    "utf8bytelength" / 0 => Utf8ByteLength,
    "length" / 0 => Length,
    "contains" / 1 => Contains,
    "has" / 1 => Has,
    "delpaths" / 1 => DelPaths,
    "getpath" / 1 => GetPath,
    "setpath" / 2 => SetPath,
    "rtrim" / 0 => RTrim,
    "ltrim" / 0 => LTrim,
    "trim" / 0 => Trim,
    "_strindices" / 1 => StrIndices,
    "implode" / 0 => Implode,
    "explode" / 0 => Explode,
    "split" / 1 => Split,
    "endswith" / 1 => EndsWith,
    "startswith" / 1 => StartsWith,
    "keys_unsorted" / 0 => KeysUnsorted,
    "keys" / 0 => Keys,
    "tostring" / 0 => ToString,
    "toboolean" / 0 => ToBoolean,
    "tonumber" / 0 => ToNumber,
    "fromjson" / 0 => FromJson,
    "tojson" / 0 => ToJson,
    "_negate" / 0 => Negate,
    "_greatereq" / 2 => GreaterEq,
    "_greater" / 2 => Greater,
    "_lesseq" / 2 => LessEq,
    "_less" / 2 => Less,
    "_notequal" / 2 => NotEqual,
    "_equal" / 2 => Equal,
    "_mod" / 2 => Mod,
    "_divide" / 2 => Divide,
    "_multiply" / 2 => Multiply,
    "_minus" / 2 => Minus,
    "_plus" / 2 => Plus,
    "lgamma_r" / 0 => LgammaR,
    "frexp" / 0 => Frexp,
    "modf" / 0 => Modf,
    "ldexp" / 2 => Ldexp,
    "trunc" / 0 => Trunc,
    "significand" / 0 => Significand,
    "scalbln" / 2 => Scalbln,
    "scalb" / 2 => Scalb,
    "round" / 0 => Round,
    "rint" / 0 => Rint,
    "nexttoward" / 2 => NextToward,
    "nextafter" / 2 => NextAfter,
    "nearbyint" / 0 => NearbyInt,
    "logb" / 0 => Logb,
    "log1p" / 0 => Log1p,
    "lgamma" / 0 => Lgamma,
    "gamma" / 0 => Gamma,
    "fmod" / 2 => Fmod,
    "fmin" / 2 => Fmin,
    "fmax" / 2 => Fmax,
    "fma" / 3 => Fma,
    "fdim" / 2 => Fdim,
    "fabs" / 0 => Fabs,
    "expm1" / 0 => Expm1,
    "exp10" / 0 => Exp10,
    "erfc" / 0 => Erfc,
    "erf" / 0 => Erf,
    "drem" / 2 => Drem,
    "copysign" / 2 => Copysign,
    "ceil" / 0 => Ceil,
    "yn" / 2 => Yn,
    "jn" / 2 => Jn,
    "y1" / 0 => Y1,
    "y0" / 0 => Y0,
    "tgamma" / 0 => Tgamma,
    "tanh" / 0 => Tanh,
    "tan" / 0 => Tan,
    "sqrt" / 0 => Sqrt,
    "sinh" / 0 => Sinh,
    "sin" / 0 => Sin,
    "remainder" / 2 => Remainder,
    "pow" / 2 => Pow,
    "log2" / 0 => Log2,
    "log10" / 0 => Log10,
    "log" / 0 => Log,
    "j1" / 0 => J1,
    "j0" / 0 => J0,
    "hypot" / 2 => Hypot,
    "floor" / 0 => Floor,
    "exp2" / 0 => Exp2,
    "exp" / 0 => Exp,
    "cosh" / 0 => Cosh,
    "cos" / 0 => Cos,
    "cbrt" / 0 => Cbrt,
    "atanh" / 0 => Atanh,
    "atan2" / 2 => Atan2,
    "atan" / 0 => Atan,
    "asinh" / 0 => Asinh,
    "asin" / 0 => Asin,
    "acosh" / 0 => Acosh,
    "acos" / 0 => Acos,
    "empty" / 0,
    "not" / 0,
    "path" / 1,
    "last" / 1,
    "range" / 2,
    "halt_error" / 0,
    "error" / 1,
    "map" / 1,
    "select" / 1,
    "sort_by" / 1,
    "group_by" / 1,
    "unique_by" / 1,
    "max_by" / 1,
    "min_by" / 1,
    "add" / 1,
    "add" / 0,
    "del" / 1,
    "abs" / 0,
    "_assign" / 2,
    "_modify" / 2,
    "map_values" / 1,
    "recurse" / 1,
    "recurse" / 2,
    "recurse" / 0,
    "to_entries" / 0,
    "from_entries" / 0,
    "with_entries" / 1,
    "reverse" / 0,
    "indices" / 1,
    "index" / 1,
    "rindex" / 1,
    "paths" / 0,
    "paths" / 1,
    "isfinite" / 0,
    "arrays" / 0,
    "objects" / 0,
    "iterables" / 0,
    "booleans" / 0,
    "numbers" / 0,
    "normals" / 0,
    "finites" / 0,
    "strings" / 0,
    "nulls" / 0,
    "values" / 0,
    "scalars" / 0,
    "join" / 1,
    "_flatten" / 1,
    "flatten" / 1,
    "flatten" / 0,
    "range" / 1,
    "fromdateiso8601" / 0,
    "todateiso8601" / 0,
    "fromdate" / 0,
    "todate" / 0,
    "ltrimstr" / 1,
    "rtrimstr" / 1,
    "trimstr" / 1,
    "match" / 2,
    "match" / 1,
    "test" / 2,
    "test" / 1,
    "capture" / 2,
    "capture" / 1,
    "scan" / 2,
    "scan" / 1,
    "splits" / 2,
    "splits" / 1,
    "split" / 2,
    "sub" / 3,
    "sub" / 2,
    "gsub" / 3,
    "gsub" / 2,
    "while" / 2,
    "until" / 2,
    "limit" / 2,
    "skip" / 2,
    "range" / 3,
    "first" / 1,
    "isempty" / 1,
    "all" / 2,
    "any" / 2,
    "all" / 1,
    "any" / 1,
    "all" / 0,
    "any" / 0,
    "nth" / 2,
    "first" / 0,
    "last" / 0,
    "nth" / 1,
    "combinations" / 0,
    "combinations" / 1,
    "transpose" / 0,
    "in" / 1,
    "inside" / 1,
    "repeat" / 1,
    "inputs" / 0,
    "ascii_downcase" / 0,
    "ascii_upcase" / 0,
    "truncate_stream" / 1,
    "fromstream" / 1,
    "tostream" / 0,
    "walk" / 1,
    "pick" / 1,
    "debug" / 1,
    "INDEX" / 2,
    "INDEX" / 1,
    "JOIN" / 2,
    "JOIN" / 3,
    "JOIN" / 4,
    "IN" / 1,
    "IN" / 2,
    "builtins" / 0 => Builtins,
}

fn deep_compare(_: TooDeep) -> Fault {
    fail("Comparison too deep")
}

fn deep_equal(_: TooDeep) -> Fault {
    fail("Equality check too deep")
}

fn order(a: &Value, b: &Value) -> Result<Ordering, Fault> {
    try_compare(a, b).map_err(deep_compare)
}

#[derive(Clone, Copy)]
enum Pass {
    Sort,
    Group,
    Unique,
    Min,
    Max,
}

/// A sort-family call in progress: a stable bottom-up merge sort over
/// indices, then the pass that builds the answer from the sorted pairs,
/// with every loop variable held here so a slice can stop between any
/// two comparisons. A merge sort of our own: jq's number order is not
/// total (a literal and a computed number compare by different rules),
/// and the standard library's sort may panic on
/// such an order. `min` and `max` skip the sort and walk the input.
pub(crate) struct Sorting {
    pass: Pass,
    keys: Arc<List>,
    values: Arc<List>,
    order: Vec<usize>,
    merged: Vec<usize>,
    width: usize,
    start: usize,
    i: usize,
    j: usize,
    slot: usize,
    at: usize,
    last: Option<usize>,
    best: usize,
    out: Vec<Value>,
    groups: Vec<Value>,
    comparing: Option<Comparing>,
    charge: Charge,
}

/// The sort-family call `f` over `args`, its operands checked as jq
/// checks them.
pub(crate) fn sorting(f: Cfunc, args: &[Value]) -> Result<Sorting, Fault> {
    let input = &args[0];
    let a = args.get(1).unwrap_or(&Value::Null);
    let (pass, values, keys) = match f {
        Cfunc::Sort => (Pass::Sort, input, input),
        Cfunc::Unique => (Pass::Unique, input, input),
        Cfunc::SortByImpl => (Pass::Sort, input, a),
        Cfunc::GroupByImpl => (Pass::Group, input, a),
        Cfunc::UniqueByImpl => (Pass::Unique, input, a),
        Cfunc::Min => (Pass::Min, input, input),
        Cfunc::Max => (Pass::Max, input, input),
        Cfunc::MinByImpl => (Pass::Min, input, a),
        Cfunc::MaxByImpl => (Pass::Max, input, a),
        other => unreachable!("{other:?} is not a sort"),
    };
    let lists = match (values, keys) {
        (Value::Array(v), Value::Array(k)) => Some((Arc::clone(v), k.clone())),
        _ => None,
    };
    let (values, keys) = match (pass, lists) {
        (Pass::Min | Pass::Max, None) => {
            return Err(type_error2(values, keys, "cannot be iterated over"));
        }
        (Pass::Min | Pass::Max, Some((v, k))) if v.len() != k.len() => {
            return Err(type_error2(values, keys, "have wrong length"));
        }
        (_, Some((v, k))) if v.len() == k.len() => (v, k),
        _ if f == Cfunc::Sort || f == Cfunc::Unique => {
            return Err(type_error(input, "cannot be sorted, as it is not an array"));
        }
        _ => {
            return Err(type_error2(
                values,
                keys,
                "cannot be sorted, as they are not both arrays",
            ));
        }
    };
    let n = values.len();
    let width = match pass {
        Pass::Min | Pass::Max => n,
        _ => 1,
    };
    Ok(Sorting {
        pass,
        keys,
        values,
        order: Vec::new(),
        merged: Vec::new(),
        width,
        start: 0,
        i: 0,
        j: width.min(n),
        slot: 0,
        at: 0,
        last: None,
        best: 0,
        out: Vec::new(),
        groups: Vec::new(),
        comparing: None,
        charge: Charge::open(0),
    })
}

impl Sorting {
    pub(crate) fn retire(&mut self) -> Option<Value> {
        if let Some(comparing) = &mut self.comparing {
            if let Some(value) = comparing.retire() {
                return Some(value);
            }
            self.comparing = None;
        }
        if let Some(value) = self.out.pop().or_else(|| self.groups.pop()) {
            return Some(value);
        }
        if !self.values.is_empty() {
            return Some(Value::Array(std::mem::take(&mut self.values)));
        }
        if !self.keys.is_empty() {
            return Some(Value::Array(std::mem::take(&mut self.keys)));
        }
        None
    }

    /// The answer once the pass finishes, or None when its budget runs out.
    pub(crate) fn run(&mut self, budget: &mut u64) -> Option<Result<Value, Fault>> {
        let n = self.values.len();
        while *budget > 0 {
            *budget -= 1;
            let step = if !matches!(self.pass, Pass::Min | Pass::Max) && self.order.len() < n {
                self.order.push(self.order.len());
                self.merged.push(0);
                Ok(None)
            } else if self.width < n {
                self.merge(budget).map(|()| None)
            } else {
                self.pass(budget)
            };
            self.recharge();
            if meter::should_pause() {
                if let Ok(Some(value)) = step {
                    self.out.push(value);
                }
                *budget = 0;
                return None;
            }
            match step {
                Ok(None) => {}
                Ok(Some(value)) => return Some(Ok(value)),
                Err(_) => return Some(Err(deep_compare(TooDeep))),
            }
        }
        None
    }

    fn recharge(&mut self) {
        self.charge.set(
            (self.order.capacity() + self.merged.capacity()) * std::mem::size_of::<usize>()
                + (self.out.capacity() + self.groups.capacity()) * std::mem::size_of::<Value>(),
        );
    }

    fn array(&mut self, groups: bool) -> Value {
        let items = if groups {
            std::mem::take(&mut self.groups)
        } else {
            std::mem::take(&mut self.out)
        };
        self.recharge();
        Value::array(items)
    }

    pub(crate) fn finish(mut self) -> Result<Value, Fault> {
        let _recording = meter::record_only();
        let mut budget = u64::MAX;
        self.run(&mut budget)
            .unwrap_or_else(|| unreachable!("an unbounded budget finishes the sort"))
    }

    fn compare(
        &mut self,
        a: usize,
        b: usize,
        budget: &mut u64,
        equality: bool,
    ) -> Result<Option<Ordering>, TooDeep> {
        if *budget == 0 {
            *budget = 1;
        }
        let comparing = self.comparing.get_or_insert_with(|| {
            if equality {
                Comparing::equality(self.keys[a].clone(), self.keys[b].clone())
            } else {
                Comparing::begin(self.keys[a].clone(), self.keys[b].clone())
            }
        });
        match comparing.run(budget) {
            Some(answer) => {
                self.comparing = None;
                answer.map(Some)
            }
            None => Ok(None),
        }
    }

    fn merge(&mut self, budget: &mut u64) -> Result<(), TooDeep> {
        let n = self.order.len();
        let mid = (self.start + self.width).min(n);
        let end = (self.start + 2 * self.width).min(n);
        if self.slot < end {
            let left = if self.i >= mid {
                false
            } else if self.j >= end {
                true
            } else {
                let Some(order) =
                    self.compare(self.order[self.i], self.order[self.j], budget, false)?
                else {
                    return Ok(());
                };
                order != Ordering::Greater
            };
            let from = if left { &mut self.i } else { &mut self.j };
            self.merged[self.slot] = self.order[*from];
            *from += 1;
            self.slot += 1;
            return Ok(());
        }
        self.start = end;
        if self.start >= n {
            std::mem::swap(&mut self.order, &mut self.merged);
            self.width *= 2;
            self.start = 0;
        }
        self.i = self.start;
        self.j = (self.start + self.width).min(n);
        self.slot = self.start;
        Ok(())
    }

    fn pass(&mut self, budget: &mut u64) -> Result<Option<Value>, TooDeep> {
        let n = self.values.len();
        if self.at < n {
            let k = if matches!(self.pass, Pass::Min | Pass::Max) {
                self.at
            } else {
                self.order[self.at]
            };
            match self.pass {
                Pass::Sort => self.out.push(self.values[k].clone()),
                Pass::Group => {
                    if let Some(prev) = self.last {
                        let Some(order) = self.compare(prev, k, budget, true)? else {
                            return Ok(None);
                        };
                        if order != Ordering::Equal {
                            let group = self.array(false);
                            self.groups.push(group);
                        }
                    }
                    self.out.push(self.values[k].clone());
                    self.last = Some(k);
                }
                Pass::Unique => {
                    let same = match self.last {
                        Some(prev) => {
                            let Some(order) = self.compare(prev, k, budget, true)? else {
                                return Ok(None);
                            };
                            order == Ordering::Equal
                        }
                        None => false,
                    };
                    if !same {
                        self.out.push(self.values[k].clone());
                        self.last = Some(k);
                    }
                }
                Pass::Min | Pass::Max => {
                    if self.at > 0 {
                        let Some(order) = self.compare(k, self.best, budget, false)? else {
                            return Ok(None);
                        };
                        let less = order == Ordering::Less;
                        if less == matches!(self.pass, Pass::Min) {
                            self.best = k;
                        }
                    }
                }
            }
            self.at += 1;
            return Ok(None);
        }
        Ok(Some(match self.pass {
            Pass::Sort | Pass::Unique => self.array(false),
            Pass::Group => {
                if !self.out.is_empty() {
                    let group = self.array(false);
                    self.groups.push(group);
                }
                self.array(true)
            }
            Pass::Min | Pass::Max if n == 0 => Value::Null,
            Pass::Min | Pass::Max => self.values[self.best].clone(),
        }))
    }
}

fn type_error2(a: &Value, b: &Value, message: &str) -> Fault {
    fail(format!(
        "{} ({}) and {} ({}) {message}",
        a.kind(),
        a.dump_trunc(),
        b.kind(),
        b.dump_trunc()
    ))
}

/// Steps a call is charged beyond its dispatch: one per 16 elements or
/// bytes of its operands, so work on a large value pauses sooner.
pub(crate) fn cost(args: &[Value]) -> u64 {
    args.iter()
        .map(|arg| match arg {
            Value::Array(items) => items.len() as u64 / 16,
            Value::Object(fields) => fields.len() as u64 / 16,
            Value::String(text) => text.len() as u64 / 64,
            _ => 0,
        })
        .sum()
}

fn num(v: &Value) -> Result<f64, Fault> {
    v.as_f64().ok_or_else(|| type_error(v, "number required"))
}

fn math1(input: &Value, f: fn(f64) -> f64) -> Answer {
    Ok(Value::number(f(num(input)?)))
}

fn math2(a: &Value, b: &Value, f: fn(f64, f64) -> f64) -> Answer {
    Ok(Value::number(f(num(a)?, num(b)?)))
}

/// The order `jn` and `yn` take, as C's `(int)` converts a double on
/// x86-64: toward zero, and INT_MIN outside int's range or for NaN.
fn c_int(n: f64) -> i32 {
    if n > -2147483649.0 && n < 2147483648.0 {
        n as i32
    } else {
        i32::MIN
    }
}

pub(super) fn string_too_long(limits: Limits) -> Fault {
    fail(format!(
        "jq string limit of {} bytes exceeded",
        limits.bytes
    ))
}

pub(super) fn string_limit(text: String, limits: Limits) -> Answer {
    StringBuffer::from(text).finish(limits)
}

/// The builtin `f` over `args`, the input first. As jq's `f_plus` frees
/// its input before it adds, and `setpath` and `delpaths` take theirs, a
/// value nothing else holds, a `reduce` accumulator, changes in place.
pub(crate) fn call(f: Cfunc, args: &mut [Value], limits: Limits) -> Answer {
    match f {
        Cfunc::Plus => {
            args[0] = Value::Null;
            let a = std::mem::replace(&mut args[1], Value::Null);
            let b = std::mem::replace(&mut args[2], Value::Null);
            return plus(a, b, limits);
        }
        Cfunc::SetPath => {
            let root = std::mem::replace(&mut args[0], Value::Null);
            let value = std::mem::replace(&mut args[2], Value::Null);
            return setpath(root, &args[1], value, limits);
        }
        Cfunc::DelPaths => {
            let root = std::mem::replace(&mut args[0], Value::Null);
            return delpaths(root, &args[1], limits);
        }
        _ => {}
    }
    let input = &args[0];
    let a = args.get(1).unwrap_or(&Value::Null);
    let b = args.get(2).unwrap_or(&Value::Null);
    match f {
        Cfunc::Negate => match input {
            Value::Number(n) => Ok(Value::Number(n.negate())),
            _ => Err(type_error(input, "cannot be negated")),
        },
        Cfunc::Plus | Cfunc::SetPath | Cfunc::DelPaths => unreachable!("taken by value above"),
        Cfunc::Minus => minus(a, b),
        Cfunc::Multiply => multiply(a, b, limits),
        Cfunc::Divide => divide(a, b, limits),
        Cfunc::Mod => modulo(a, b),
        Cfunc::Equal => Ok(Value::bool(a.try_equals(b).map_err(deep_equal)?)),
        Cfunc::NotEqual => Ok(Value::bool(!a.try_equals(b).map_err(deep_equal)?)),
        Cfunc::Less => Ok(Value::bool(order(a, b)? == Ordering::Less)),
        Cfunc::LessEq => Ok(Value::bool(order(a, b)? != Ordering::Greater)),
        Cfunc::Greater => Ok(Value::bool(order(a, b)? == Ordering::Greater)),
        Cfunc::GreaterEq => Ok(Value::bool(order(a, b)? != Ordering::Less)),
        Cfunc::ToJson => string_limit(input.dump(), limits),
        Cfunc::FromJson => match input {
            Value::String(text) => parse_value(text.as_bytes()).map_err(fail),
            _ => Err(type_error(input, "only strings can be parsed")),
        },
        Cfunc::ToNumber => match input {
            Value::Number(_) => Ok(input.clone()),
            Value::String(text) if is_number(text) => Ok(Value::Number(Number::literal(text))),
            _ => Err(type_error(input, "cannot be parsed as a number")),
        },
        Cfunc::ToBoolean => match input {
            Value::True | Value::False => Ok(input.clone()),
            Value::String(text) if &**text == "true" => Ok(Value::True),
            Value::String(text) if &**text == "false" => Ok(Value::False),
            _ => Err(type_error(input, "cannot be parsed as a boolean")),
        },
        Cfunc::ToString => match input {
            Value::String(_) => Ok(input.clone()),
            _ => string_limit(input.dump(), limits),
        },
        Cfunc::Keys | Cfunc::KeysUnsorted => match input {
            Value::Object(fields) => {
                let keys = if f == Cfunc::Keys {
                    let keys = fields.sorted_keys();
                    let _charge = Charge::open(keys.capacity() * std::mem::size_of::<&Key>());
                    Value::array(keys.iter().map(|&k| Value::string(k.text())).collect())
                } else {
                    Value::array(
                        fields
                            .iter()
                            .map(|(k, _)| Value::string(k.text()))
                            .collect(),
                    )
                };
                Ok(keys)
            }
            Value::Array(items) => Ok(Value::array(
                (0..items.len()).map(|i| Value::number(i as f64)).collect(),
            )),
            _ => Err(type_error(input, "has no keys")),
        },
        Cfunc::StartsWith => match (input, a) {
            (Value::String(s), Value::String(p)) => Ok(Value::bool(s.starts_with(p.as_str()))),
            _ => Err(fail("startswith() requires string inputs")),
        },
        Cfunc::EndsWith => match (input, a) {
            (Value::String(s), Value::String(p)) => Ok(Value::bool(s.ends_with(p.as_str()))),
            _ => Err(fail("endswith() requires string inputs")),
        },
        Cfunc::Split => match Splitting::begin(f, args) {
            Some(splitting) => splitting.finish(limits.items),
            None => Err(fail("split input and separator must be strings")),
        },
        Cfunc::Explode => match Splitting::begin(f, args) {
            Some(splitting) => splitting.finish(limits.items),
            None => Err(fail("explode input must be a string")),
        },
        Cfunc::Implode => implode(input, limits),
        Cfunc::StrIndices => match (input, a) {
            (Value::String(_), Value::String(_)) => Indexing::text(args)
                .expect("two strings")
                .finish(limits.items),
            (Value::String(_), _) => Err(type_error(a, "is not a string")),
            _ => Err(type_error(
                input,
                "cannot be searched, as it is not a string",
            )),
        },
        Cfunc::Trim | Cfunc::LTrim | Cfunc::RTrim => match input {
            Value::String(s) => {
                let out = match f {
                    Cfunc::Trim => s.trim(),
                    Cfunc::LTrim => s.trim_start(),
                    _ => s.trim_end(),
                };
                if out.len() == s.len() {
                    Ok(input.clone())
                } else {
                    Ok(Value::string(out))
                }
            }
            _ => Err(fail("trim input must be a string")),
        },
        Cfunc::GetPath => getpath(input, a),
        Cfunc::Has => has(input, a),
        Cfunc::Contains => {
            if let Some(containing) = Containing::begin(input, a) {
                containing.finish()
            } else {
                Err(type_error2(
                    input,
                    a,
                    "cannot have their containment checked",
                ))
            }
        }
        Cfunc::Length => match input {
            Value::Array(items) => Ok(Value::number(items.len() as f64)),
            Value::Object(fields) => Ok(Value::number(fields.len() as f64)),
            Value::String(s) => Ok(Value::number(s.chars().count() as f64)),
            Value::Number(n) if n.value() < 0.0 => Ok(Value::Number(n.negate())),
            Value::Number(_) => Ok(input.clone()),
            Value::Null => Ok(Value::number(0.0)),
            _ => Err(type_error(input, "has no length")),
        },
        Cfunc::Utf8ByteLength => match input {
            Value::String(s) => Ok(Value::number(s.len() as f64)),
            _ => Err(type_error(input, "only strings have UTF-8 byte length")),
        },
        Cfunc::Type => Ok(Value::string(input.kind())),
        Cfunc::IsInfinite => Ok(Value::bool(input.as_f64().is_some_and(f64::is_infinite))),
        Cfunc::IsNan => Ok(Value::bool(input.as_f64().is_some_and(f64::is_nan))),
        Cfunc::IsNormal => Ok(Value::bool(input.as_f64().is_some_and(f64::is_normal))),
        Cfunc::Infinite => Ok(Value::number(f64::INFINITY)),
        Cfunc::Nan => Ok(Value::number(f64::NAN)),
        Cfunc::Sort
        | Cfunc::SortByImpl
        | Cfunc::GroupByImpl
        | Cfunc::Unique
        | Cfunc::UniqueByImpl => sorting(f, args)?.finish(),
        Cfunc::Bsearch => bsearch(input, a),
        Cfunc::Min | Cfunc::Max | Cfunc::MinByImpl | Cfunc::MaxByImpl => sorting(f, args)?.finish(),
        Cfunc::Error => Err(Fault::Error(input.clone())),
        Cfunc::Format => format(input, a, limits),
        Cfunc::Halt => Err(Fault::Halt(None, None)),
        Cfunc::HaltError => match a {
            Value::Number(code) => Err(Fault::Halt(Some(input.clone()), Some(code.value()))),
            _ => Err(type_error(input, "halt_error/1: number required")),
        },
        Cfunc::InputFilename
        | Cfunc::InputLineNumber
        | Cfunc::Input
        | Cfunc::Debug
        | Cfunc::Stderr
        | Cfunc::Env
        | Cfunc::GetProgOrigin
        | Cfunc::GetSearchList => unreachable!("the VM answers its host builtins"),
        Cfunc::HaveDecnum => Ok(Value::True),
        Cfunc::HaveLiteralNumbers => Ok(Value::True),
        Cfunc::Floor => math1(input, f64::floor),
        Cfunc::Ceil => math1(input, f64::ceil),
        Cfunc::Round => math1(input, f64::round),
        Cfunc::Trunc => math1(input, f64::trunc),
        Cfunc::Rint | Cfunc::NearbyInt => math1(input, f64::round_ties_even),
        Cfunc::Fabs => math1(input, f64::abs),
        Cfunc::Sqrt => math1(input, f64::sqrt),
        Cfunc::Cbrt => math1(input, f64::cbrt),
        Cfunc::Exp => math1(input, f64::exp),
        Cfunc::Exp2 => math1(input, f64::exp2),
        Cfunc::Exp10 => math1(input, |x| 10f64.powf(x)),
        Cfunc::Expm1 => math1(input, f64::exp_m1),
        Cfunc::Log => math1(input, f64::ln),
        Cfunc::Log2 => math1(input, f64::log2),
        Cfunc::Log10 => math1(input, f64::log10),
        Cfunc::Log1p => math1(input, f64::ln_1p),
        Cfunc::Sin => math1(input, f64::sin),
        Cfunc::Cos => math1(input, f64::cos),
        Cfunc::Tan => math1(input, f64::tan),
        Cfunc::Asin => math1(input, f64::asin),
        Cfunc::Acos => math1(input, f64::acos),
        Cfunc::Atan => math1(input, f64::atan),
        Cfunc::Sinh => math1(input, f64::sinh),
        Cfunc::Cosh => math1(input, f64::cosh),
        Cfunc::Tanh => math1(input, f64::tanh),
        Cfunc::Asinh => math1(input, f64::asinh),
        Cfunc::Acosh => math1(input, f64::acosh),
        Cfunc::Atanh => math1(input, f64::atanh),
        Cfunc::Significand => math1(input, |x| {
            if x == 0.0 || !x.is_finite() {
                x
            } else {
                2.0 * frexp(x).0
            }
        }),
        Cfunc::Logb => math1(input, |x| {
            if x == 0.0 {
                f64::NEG_INFINITY
            } else if !x.is_finite() {
                x.abs()
            } else {
                (frexp(x).1 - 1) as f64
            }
        }),
        Cfunc::Frexp => {
            let (m, e) = frexp(num(input)?);
            Ok(Value::array(vec![
                Value::number(m),
                Value::number(e as f64),
            ]))
        }
        Cfunc::Modf => {
            let x = num(input)?;
            let int = x.trunc();
            let frac = if x.is_infinite() {
                0.0f64.copysign(x)
            } else {
                x - int
            };
            Ok(Value::array(vec![Value::number(frac), Value::number(int)]))
        }
        Cfunc::Pow => math2(a, b, f64::powf),
        Cfunc::Atan2 => math2(a, b, f64::atan2),
        Cfunc::Fmod => math2(a, b, |x, y| x % y),
        Cfunc::Fmin => math2(a, b, f64::min),
        Cfunc::Fmax => math2(a, b, f64::max),
        Cfunc::Fdim => math2(a, b, |x, y| if x > y { x - y } else { 0.0 }),
        Cfunc::Hypot => math2(a, b, f64::hypot),
        Cfunc::Copysign => math2(a, b, f64::copysign),
        Cfunc::Ldexp | Cfunc::Scalb | Cfunc::Scalbln => math2(a, b, scale),
        Cfunc::Fma => {
            let c = args.get(3).unwrap_or(&Value::Null);
            Ok(Value::number(num(a)?.mul_add(num(b)?, num(c)?)))
        }
        Cfunc::NextAfter | Cfunc::NextToward => math2(a, b, nextafter),
        Cfunc::Erf => math1(input, libm::erf),
        Cfunc::Erfc => math1(input, libm::erfc),
        Cfunc::Gamma | Cfunc::Lgamma => math1(input, libm::lgamma),
        Cfunc::LgammaR => {
            let x = num(input)?;
            let (value, sign) = libm::lgamma_r(x);
            let sign = if x < 0.0 && x.fract() == 0.0 {
                -1
            } else {
                sign
            };
            Ok(Value::array(vec![
                Value::number(value),
                Value::number(f64::from(sign)),
            ]))
        }
        Cfunc::Tgamma => math1(input, libm::tgamma),
        Cfunc::J0 => math1(input, libm::j0),
        Cfunc::J1 => math1(input, libm::j1),
        Cfunc::Jn => Ok(Value::number(libm::jn(c_int(num(a)?), num(b)?))),
        Cfunc::Y0 => math1(input, libm::y0),
        Cfunc::Y1 => math1(input, libm::y1),
        Cfunc::Yn => Ok(Value::number(libm::yn(c_int(num(a)?), num(b)?))),
        Cfunc::Remainder | Cfunc::Drem => math2(a, b, libm::remainder),
        Cfunc::Builtins => Ok(builtins()),
        Cfunc::ModuleMeta => match input {
            Value::String(name) => Err(fail(module_error(name))),
            _ => Err(fail("modulemeta input module name must be a string")),
        },
        Cfunc::GetJqOrigin => Ok(Value::string(".")),
        Cfunc::Now
        | Cfunc::Mktime
        | Cfunc::Gmtime
        | Cfunc::Localtime
        | Cfunc::Strftime
        | Cfunc::StrfLocaltime
        | Cfunc::Strptime => unreachable!("the VM runs the time builtins with its clock"),
        Cfunc::MatchImpl => {
            let _recording = meter::record_only();
            let mut budget = u64::MAX;
            super::regex::Matching::begin(args)?
                .run(&mut budget, limits)
                .unwrap_or_else(|| unreachable!("an unlimited search paused"))
        }
    }
}

impl Value {
    fn rank_kind(&self) -> u8 {
        match self {
            Value::False => 1,
            Value::True => 2,
            _ => 0,
        }
    }
}

fn builtins() -> Value {
    Value::array(
        BUILTINS
            .iter()
            .filter(|(name, _, _)| !name.starts_with('_'))
            .map(|(name, arity, _)| Value::string(format!("{name}/{arity}")))
            .collect(),
    )
}

pub(crate) fn module_error(path: &str) -> String {
    invalid_module_path(path).unwrap_or_else(|| format!("module not found: {path}"))
}

/// validate_relpath: what jq says of a module path it will not look for.
pub(crate) fn invalid_module_path(path: &str) -> Option<String> {
    if path.contains('\0') {
        return Some("Module path contains a NUL byte".into());
    }
    if path.contains('\\') {
        return Some(format!(
            "Modules must be named by relative paths using '/', not '\\' ({path})"
        ));
    }
    let mut previous = None;
    for component in path.split('/') {
        if component == ".." {
            return Some(format!(
                "Relative paths to modules may not traverse to parent directories ({path})"
            ));
        }
        if Some(component) == previous {
            return Some(format!(
                "module names must not have equal consecutive components: {path}"
            ));
        }
        previous = Some(component);
    }
    None
}

/// nextafter: the double adjacent to `x` on `y`'s side.
fn nextafter(x: f64, y: f64) -> f64 {
    if x.is_nan() || y.is_nan() {
        return f64::NAN;
    }
    if x == y {
        return y;
    }
    if x == 0.0 {
        return f64::from_bits(1).copysign(y);
    }
    let bits = x.to_bits();
    let away = (y > x) == (x > 0.0);
    f64::from_bits(if away { bits + 1 } else { bits - 1 })
}

fn frexp(x: f64) -> (f64, i32) {
    if x == 0.0 || !x.is_finite() {
        return (x, 0);
    }
    let bits = x.to_bits();
    let exp = ((bits >> 52) & 0x7ff) as i32;
    if exp == 0 {
        let (m, e) = frexp(x * 2f64.powi(54));
        return (m, e - 54);
    }
    let m = f64::from_bits((bits & !(0x7ff << 52)) | (1022 << 52));
    (m, exp - 1022)
}

fn is_number(text: &str) -> bool {
    let bytes = text.as_bytes();
    let mut at = 0;
    if matches!(bytes.get(at), Some(b'-' | b'+')) {
        at += 1;
    }
    let digits = |at: &mut usize| {
        let start = *at;
        while bytes.get(*at).is_some_and(u8::is_ascii_digit) {
            *at += 1;
        }
        *at > start
    };
    let int = digits(&mut at);
    let mut frac = false;
    if bytes.get(at) == Some(&b'.') {
        at += 1;
        frac = digits(&mut at);
    }
    if !int && !frac {
        return false;
    }
    if matches!(bytes.get(at), Some(b'e' | b'E')) {
        at += 1;
        if matches!(bytes.get(at), Some(b'+' | b'-')) {
            at += 1;
        }
        if !digits(&mut at) {
            return false;
        }
    }
    at == bytes.len()
}

fn plus(a: Value, b: Value, limits: Limits) -> Answer {
    match (a, b) {
        (Value::Null, b) => Ok(b),
        (a, Value::Null) => Ok(a),
        (Value::Number(x), Value::Number(y)) => Ok(Value::number(x.value() + y.value())),
        (Value::String(mut x), Value::String(y)) => {
            if x.len() + y.len() > limits.bytes {
                return Err(string_too_long(limits));
            }
            x.push_str(&y);
            Ok(Value::String(x))
        }
        (Value::Array(mut x), Value::Array(y)) => {
            if x.len() + y.len() > limits.items {
                return Err(array_too_long(limits.items));
            }
            Arc::make_mut(&mut x).extend(y.iter().cloned());
            Ok(Value::Array(x))
        }
        (Value::Object(mut x), Value::Object(y)) => {
            let merged = Arc::make_mut(&mut x);
            for (k, v) in y.iter() {
                merged.insert(k.clone(), v.clone());
            }
            Ok(Value::Object(x))
        }
        (a, b) => Err(type_error2(&a, &b, "cannot be added")),
    }
}

fn minus(a: &Value, b: &Value) -> Answer {
    match (a, b) {
        (Value::Number(x), Value::Number(y)) => Ok(Value::number(x.value() - y.value())),
        (Value::Array(x), Value::Array(y)) => Ok(Value::array(
            x.iter()
                .filter(|item| !y.iter().any(|other| item.equals(other)))
                .cloned()
                .collect(),
        )),
        _ => Err(type_error2(a, b, "cannot be subtracted")),
    }
}

/// One array subtraction in progress. It stops when the step budget runs
/// out and goes on at the next drain. Each item of `from` scans `without`
/// from both ends until the steps spent are worth a table, if one fits.
pub(crate) struct Subtracting {
    from: Arc<List>,
    without: Arc<List>,
    digests: Option<Digests>,
    /// The steps spent on comparisons since the last try for a table, and how
    /// many it takes to look for a better way.
    worked: u64,
    patience: u64,
    /// The positions in `from` and `without` compared last.
    compared: (usize, usize),
    at: usize,
    /// The link to compare with next, or without a table which comparison of
    /// the scan it is, from 1; 0 once nothing is left to compare.
    against: Option<usize>,
    kept: Vec<Value>,
    comparing: Option<Comparing>,
    charge: Charge,
}

/// The items of an array in chains by digest: an item can only equal those
/// in its own chain. A link is an item's position plus one, and 0 ends a chain.
struct Digests {
    /// The first link of each chain; a power of two of them, for the mask.
    heads: Vec<usize>,
    next: Vec<usize>,
    /// How many items are not in a chain yet.
    left: usize,
    /// The chain last looked at and the link that matched there, or 0. It goes
    /// first, as the next item is often a copy of the last.
    chain: usize,
    matched: usize,
    /// Whether the link to compare with is that one, out of its place.
    retrying: bool,
    /// How many levels and items of a value its digest reads.
    reach: (usize, usize),
    _charge: Charge,
}

impl Digests {
    const DEPTH: usize = 2;
    const DEEPER: (usize, usize) = (3, 16);
    /// How much more comparing must cost than digests do.
    const WORTH: u64 = 4;

    /// How many steps of comparing are worth a table for `len` items.
    fn worth(len: usize) -> u64 {
        4 * len as u64 + 64
    }

    /// Empty chains for `len` items, or None when they would take more than
    /// seven eighths of the memory left: comparing needs some, and a run that
    /// can finish without the chains has to.
    fn fitting(len: usize) -> Option<Self> {
        let heads = len.next_power_of_two();
        let bytes = (heads + len) * std::mem::size_of::<usize>();
        (bytes <= meter::room() / 8 * 7).then(|| Self {
            _charge: Charge::open(bytes),
            heads: vec![0; heads],
            next: vec![0; len],
            left: len,
            chain: 0,
            matched: 0,
            retrying: false,
            reach: (Self::DEPTH, DIGESTED_ITEMS),
        })
    }

    /// Empties the chains to fill them again by digests that read more.
    fn deepen(&mut self) {
        self.heads.fill(0);
        (self.left, self.matched, self.reach) = (self.next.len(), 0, Self::DEEPER);
    }

    fn chain(&self, digest: u64) -> usize {
        digest as usize & (self.heads.len() - 1)
    }

    fn head(&mut self, digest: u64) -> usize {
        let chain = self.chain(digest);
        if chain != self.chain {
            (self.chain, self.matched) = (chain, 0);
        }
        self.retrying = self.matched > 0;
        if self.retrying {
            self.matched
        } else {
            self.heads[chain]
        }
    }

    /// The link to try after `link`, past the one that went first.
    fn after(&mut self, link: usize) -> usize {
        let next = if std::mem::take(&mut self.retrying) {
            self.heads[self.chain]
        } else {
            self.next[link - 1]
        };
        if next > 0 && next == self.matched {
            self.next[next - 1]
        } else {
            next
        }
    }

    fn unbuilt_index(&self) -> Option<usize> {
        // Prepending in reverse scan order keeps the scan order in each chain.
        (self.left > 0).then(|| two_ended_index(self.next.len(), self.left))
    }

    fn push(&mut self, at: usize, digest: u64) {
        let chain = self.chain(digest);
        self.next[at] = self.heads[chain];
        self.heads[chain] = at + 1;
        self.left -= 1;
    }
}

/// Index of a one-based comparison in the scan from both ends.
fn two_ended_index(len: usize, step: usize) -> usize {
    if step % 2 == 0 {
        len - step / 2
    } else {
        step / 2
    }
}

impl Subtracting {
    /// The scan `_minus`'s operands ask for, when both are arrays and the
    /// first is not empty.
    pub(crate) fn begin(args: &[Value]) -> Option<Subtracting> {
        match (args.get(1), args.get(2)) {
            (Some(Value::Array(from)), Some(Value::Array(without))) if !from.is_empty() => {
                Some(Subtracting {
                    from: Arc::clone(from),
                    without: Arc::clone(without),
                    digests: None,
                    worked: 0,
                    patience: Digests::worth(without.len()),
                    compared: (0, 0),
                    at: 0,
                    against: None,
                    kept: Vec::new(),
                    comparing: None,
                    charge: Charge::open(0),
                })
            }
            _ => None,
        }
    }

    /// Builds the table. Once there is one, fills it again by digests that read
    /// more, if comparing has cost more than those would have, going by the
    /// two items compared last.
    fn regroup(&mut self, budget: &mut u64) {
        let len = self.without.len();
        if let Some(digests) = &mut self.digests {
            let steps = |item: &Value| {
                let mut left = u64::MAX;
                item.digest(Digests::DEEPER, &mut left);
                u64::MAX - left
            };
            let (at, other) = self.compared;
            let steps = steps(&self.from[at]).max(steps(&self.without[other]));
            *budget = budget.saturating_sub(steps);
            if self.worked / steps <= (len + self.at) as u64 {
                self.patience = self.worked.saturating_mul(2);
                return;
            }
            digests.deepen();
            self.patience = u64::MAX;
        } else {
            self.worked = 0;
            self.digests = Digests::fitting(len);
            if self.digests.is_none() {
                return;
            }
            self.patience = self.patience.max(4096);
        }
        self.against = None;
    }

    /// Scans on, spending `budget`: None when it ran out before the end.
    pub(crate) fn run(&mut self, budget: &mut u64) -> Option<Result<Value, Fault>> {
        while self.at < self.from.len() {
            if *budget == 0 {
                return None;
            }
            *budget -= 1;
            if meter::should_pause() {
                *budget = 0;
                return None;
            }
            if let Some(digests) = &mut self.digests {
                if let Some(at) = digests.unbuilt_index() {
                    let other = &self.without[at];
                    digests.push(at, other.digest(digests.reach, budget));
                    continue;
                }
            }
            if self.comparing.is_none() && self.against != Some(0) && self.worked > self.patience {
                self.regroup(budget);
                continue;
            }
            let item = &self.from[self.at];
            let link = *self.against.get_or_insert_with(|| match &mut self.digests {
                Some(digests) => digests.head(item.digest(digests.reach, budget)),
                None => self.without.len().min(1),
            });
            if link > 0 {
                let at = match &self.digests {
                    None => two_ended_index(self.without.len(), link),
                    Some(_) => link - 1,
                };
                self.compared = (self.at, at);
                let other = &self.without[at];
                self.worked += 1;
                let equal = if let Some(equal) = item.quick_equals(other) {
                    equal
                } else {
                    if *budget == 0 {
                        *budget = 1;
                    }
                    let comparing = self
                        .comparing
                        .get_or_insert_with(|| Comparing::equality(item.clone(), other.clone()));
                    let before = *budget;
                    let answer = comparing.run(budget);
                    self.worked += before - *budget;
                    let answer = answer?;
                    self.comparing = None;
                    answer.is_ok_and(|order| order == Ordering::Equal)
                };
                if equal {
                    if let Some(digests) = &mut self.digests {
                        digests.matched = link;
                    }
                    self.at += 1;
                    self.against = None;
                } else {
                    self.against = Some(match &mut self.digests {
                        Some(digests) => digests.after(link),
                        None if link < self.without.len() => link + 1,
                        None => 0,
                    });
                }
            } else {
                self.kept.push(item.clone());
                self.charge
                    .set(self.kept.capacity() * std::mem::size_of::<Value>());
                if meter::should_pause() {
                    *budget = 0;
                    return None;
                }
                self.at += 1;
                self.against = None;
            }
        }
        self.charge.set(0);
        Some(Ok(Value::array(std::mem::take(&mut self.kept))))
    }

    pub(crate) fn retire(&mut self) -> Option<Value> {
        if let Some(comparing) = &mut self.comparing {
            if let Some(value) = comparing.retire() {
                return Some(value);
            }
            self.comparing = None;
        }
        self.kept.pop().or_else(|| {
            if !self.from.is_empty() {
                Some(Value::Array(std::mem::take(&mut self.from)))
            } else if !self.without.is_empty() {
                Some(Value::Array(std::mem::take(&mut self.without)))
            } else {
                None
            }
        })
    }
}

/// The pieces `split` on a string, `/` on two strings and `explode` make
/// of a string, one a step, so a long string pauses between drains and
/// stops at the array limit before it builds past it.
pub(crate) struct Splitting {
    text: Str,
    piece: Piece,
    at: usize,
    ended: bool,
    items: Vec<Value>,
    charge: Charge,
}

/// What each piece of a split string is.
enum Piece {
    /// `explode`: each character's code point.
    CodePoint,
    /// An empty separator: each character as a string.
    Char,
    /// The text up to the next separator, and the separator's length; the
    /// finder's copy of the separator stays charged while it searches.
    Between {
        finder: Box<Finder<'static>>,
        len: usize,
        _needle: Charge,
    },
}

impl Splitting {
    /// The split `f`'s operands ask for, when they are strings.
    pub(crate) fn begin(f: Cfunc, args: &[Value]) -> Option<Splitting> {
        match (f, args) {
            (Cfunc::Explode, [Value::String(text), ..]) => Some(Self::new(text, Piece::CodePoint)),
            (Cfunc::Split, [Value::String(text), Value::String(sep), ..])
            | (Cfunc::Divide, [_, Value::String(text), Value::String(sep)]) => {
                Some(Self::on(text, sep))
            }
            _ => None,
        }
    }

    /// `text` split on `sep`.
    fn on(text: &Str, sep: &str) -> Splitting {
        let piece = if sep.is_empty() {
            Piece::Char
        } else {
            Piece::Between {
                finder: Box::new(Finder::new(sep.as_bytes()).into_owned()),
                len: sep.len(),
                _needle: Charge::open(sep.len()),
            }
        };
        Self::new(text, piece)
    }

    fn new(text: &Str, piece: Piece) -> Splitting {
        Splitting {
            text: text.clone(),
            piece,
            at: 0,
            ended: text.is_empty(),
            items: Vec::new(),
            charge: Charge::open(0),
        }
    }

    /// Splits on, spending `budget`, into at most `limit` pieces: None
    /// when it ran out before the end.
    pub(crate) fn run(&mut self, budget: &mut u64, limit: usize) -> Option<Answer> {
        while !self.ended {
            if *budget == 0 {
                return None;
            }
            if self.items.len() >= limit {
                return Some(Err(array_too_long(limit)));
            }
            let rest = &self.text[self.at..];
            let (item, len) = match &self.piece {
                Piece::CodePoint | Piece::Char => {
                    let c = rest.chars().next().expect("a character is left");
                    let item = match self.piece {
                        Piece::CodePoint => Value::number(c as u32 as f64),
                        _ => Value::string(c.to_string()),
                    };
                    (item, c.len_utf8())
                }
                Piece::Between {
                    finder, len: sep, ..
                } => match finder.find(rest.as_bytes()) {
                    Some(end) => (Value::string(&rest[..end]), end + sep),
                    None => {
                        self.ended = true;
                        (Value::string(rest), rest.len())
                    }
                },
            };
            self.at += len;
            if !matches!(self.piece, Piece::Between { .. }) {
                self.ended = self.at == self.text.len();
            }
            *budget = budget.saturating_sub(1 + len as u64 / 64);
            self.items.push(item);
            self.charge
                .set(self.items.capacity() * std::mem::size_of::<Value>());
            if meter::should_pause() {
                *budget = 0;
                return None;
            }
        }
        self.charge.set(0);
        Some(Ok(Value::array(std::mem::take(&mut self.items))))
    }

    /// The whole split at once, for a caller that cannot pause.
    pub(crate) fn finish(mut self, limit: usize) -> Answer {
        let _recording = meter::record_only();
        let mut budget = u64::MAX;
        self.run(&mut budget, limit)
            .unwrap_or_else(|| unreachable!("an unbounded budget finishes the split"))
    }

    pub(crate) fn retire(&mut self) -> Option<Value> {
        self.items.pop()
    }
}

/// One `indices` in progress, of a string in a string (`_strindices`) or
/// of an array in an array (`.[$array]`): the search pauses between drains
/// and stops at the array limit.
pub(crate) struct Indexing {
    within: Within,
    ended: bool,
    found: Vec<Value>,
    charge: Charge,
}

/// Where an `indices` search stands.
enum Within {
    /// The byte the search goes on from, and the characters before it; the
    /// finder's copy of the needle stays charged while it searches.
    Text {
        text: Str,
        finder: Box<Finder<'static>>,
        at: usize,
        chars: usize,
        _needle: Charge,
    },
    List(ListSearch),
}

/// The position being tried, and how much of the needle matches there.
struct ListSearch {
    items: Arc<List>,
    needle: Arc<List>,
    start: usize,
    matched: usize,
    moving: bool,
    borders: Borders,
    /// The matched items that only share a digest as far as is known.
    unverified: Range<usize>,
    /// Whether the item being compared is one of those.
    verifying: bool,
    /// What comparing has cost so far, and what of it went to those.
    worked: u64,
    verified: u64,
    comparing: Option<Comparing>,
}

impl ListSearch {
    fn step(&mut self, budget: &mut u64) -> Option<Found> {
        let next = self.start + usize::from(self.moving);
        if next + self.needle.len() > self.items.len() {
            return Some(Found::Ended);
        }
        if self.moving {
            self.advance(budget)?;
            return Some(Found::Searching);
        }
        if self.comparing.is_none() {
            // Either may be the one that fails at once, so they take turns.
            self.verifying = !self.unverified.is_empty()
                && (self.matched == self.needle.len() || self.verified <= self.worked / 2);
        }
        if self.same(budget)? {
            let next = if self.verifying {
                &mut self.unverified.start
            } else {
                &mut self.matched
            };
            *next += 1;
            self.moving = self.matched == self.needle.len() && self.unverified.is_empty();
            if self.moving {
                return Some(Found::At(self.start));
            }
        } else if self.matched > 0 {
            self.moving = true;
        } else {
            self.start += 1;
        }
        Some(Found::Searching)
    }

    /// Whether the next item is what the needle has there.
    fn same(&mut self, budget: &mut u64) -> Option<bool> {
        let at = if self.verifying {
            self.unverified.start
        } else {
            self.matched
        };
        let (item, wanted) = (&self.items[self.start + at], &self.needle[at]);
        let before = *budget;
        let same = equal(&mut self.comparing, item, wanted, budget);
        let cost = 1 + before.saturating_sub(*budget);
        self.worked += cost;
        self.verified += if self.verifying { cost } else { 0 };
        same
    }

    /// Moves on past a match as far as the table tells, or builds the table one
    /// step further.
    fn advance(&mut self, budget: &mut u64) -> Option<()> {
        let grows = |borders: &Borders| {
            let room = self.items.len().next_power_of_two() * std::mem::size_of::<Value>();
            borders.grows(&self.needle, room, self.worked)
        };
        let (moved, kept) = match self.borders.lengths.get(self.matched - 1) {
            Some(&kept) => (self.matched - kept, kept),
            None if self.matched > 1 && (self.comparing.is_some() || grows(&self.borders)) => {
                return self.borders.step(&self.needle, &mut self.comparing, budget);
            }
            None => (1, 0),
        };
        self.start += moved;
        self.matched = kept;
        self.unverified = 0..if self.borders.digested { kept } else { 0 };
        self.moving = false;
        Some(())
    }
}

/// The KMP prefix table, built only as far as a match has reached.
///
/// jq's equality is not transitive: 100000000000000000001 and
/// 100000000000000000002 differ, but both equal the computed 1e20. At an item
/// that could break the search, the table goes on with digests, and what it
/// keeps of a match is then compared again.
struct Borders {
    lengths: Vec<usize>,
    longest: usize,
    form: Option<NumberForm>,
    digested: bool,
    /// What digests have cost.
    cost: u64,
    charge: Charge,
}

impl Borders {
    fn new() -> Self {
        Self {
            lengths: Vec::new(),
            longest: 0,
            form: None,
            digested: false,
            cost: 0,
            charge: Charge::open(0),
        }
    }

    /// Whether jq's equality stays transitive with `item` in the table.
    fn admits(&self, item: &Value) -> bool {
        match item {
            _ if self.digested => true,
            Value::Null | Value::False | Value::True | Value::String(_) => true,
            Value::Number(number) => {
                let form = number.form();
                form != NumberForm::Literal && self.form.is_none_or(|seen| seen == form)
            }
            Value::Array(_) | Value::Object(_) => false,
        }
    }

    /// Whether to build on, now that comparing has cost `worked`: digests cost
    /// more than they save when a match is rare. What is found needs `room`.
    fn grows(&self, needle: &List, room: usize, worked: u64) -> bool {
        let digested = self.digested || !self.admits(&needle[self.lengths.len()]);
        let bytes = needle.len().next_power_of_two() * std::mem::size_of::<usize>();
        !digested || self.cost * Digests::WORTH <= worked && 2 * bytes + room <= meter::room()
    }

    /// Runs one comparison for the next needle item: None when `budget` ran
    /// out first.
    fn step(
        &mut self,
        needle: &List,
        comparing: &mut Option<Comparing>,
        budget: &mut u64,
    ) -> Option<()> {
        if comparing.is_none() {
            let item = &needle[self.lengths.len()];
            if !self.admits(item) {
                self.digested = true;
            } else if !self.digested
                && let Value::Number(number) = item
            {
                self.form.get_or_insert(number.form());
            }
        }
        let at = self.lengths.len();
        if at > 0 {
            let (item, border) = (&needle[at], &needle[self.longest]);
            let plain = !self.digested || matches!(item, Value::String(_));
            let same = if plain {
                equal(comparing, item, border, budget)?
            } else {
                let before = *budget;
                let reach = (Digests::DEPTH, DIGESTED_ITEMS);
                let same = item.quick_equals(border) == Some(true)
                    || item.digest(reach, budget) == border.digest(reach, budget);
                self.cost += 1 + before - *budget;
                same
            };
            if same {
                self.longest += 1;
            } else if self.longest > 0 {
                self.longest = self.lengths[self.longest - 1];
                return Some(());
            }
        }
        self.lengths.push(self.longest);
        self.charge
            .set(self.lengths.capacity() * std::mem::size_of::<usize>());
        Some(())
    }
}

/// Compares `a` and `b`, resuming `comparing`: None when `budget` ran out
/// first.
fn equal(
    comparing: &mut Option<Comparing>,
    a: &Value,
    b: &Value,
    budget: &mut u64,
) -> Option<bool> {
    if comparing.is_none()
        && let Some(answer) = a.quick_equals(b)
    {
        return Some(answer);
    }
    if *budget == 0 {
        *budget = 1;
    }
    let answer = comparing
        .get_or_insert_with(|| Comparing::equality(a.clone(), b.clone()))
        .run(budget)?;
    *comparing = None;
    Some(answer.is_ok_and(|order| order == Ordering::Equal))
}

/// What one step of an `indices` search came to.
enum Found {
    At(usize),
    Searching,
    Ended,
    Paused,
}

impl Indexing {
    /// `_strindices`, when its operands are strings.
    pub(crate) fn text(args: &[Value]) -> Option<Indexing> {
        let [Value::String(text), Value::String(needle), ..] = args else {
            return None;
        };
        Some(Indexing {
            ended: needle.is_empty(),
            within: Within::Text {
                text: text.clone(),
                finder: Box::new(Finder::new(needle.as_bytes()).into_owned()),
                at: 0,
                chars: 0,
                _needle: Charge::open(needle.len()),
            },
            found: Vec::new(),
            charge: Charge::open(0),
        })
    }

    /// `.[$needle]`, when both are arrays.
    pub(crate) fn list(items: &Value, needle: &Value) -> Option<Indexing> {
        let (Value::Array(items), Value::Array(needle)) = (items, needle) else {
            return None;
        };
        Some(Indexing {
            ended: needle.is_empty() || needle.len() > items.len(),
            within: Within::List(ListSearch {
                items: Arc::clone(items),
                needle: Arc::clone(needle),
                start: 0,
                matched: 0,
                moving: false,
                borders: Borders::new(),
                unverified: 0..0,
                verifying: false,
                worked: 0,
                verified: 0,
                comparing: None,
            }),
            found: Vec::new(),
            charge: Charge::open(0),
        })
    }

    /// Searches on, spending `budget`, for at most `limit` positions: None
    /// when it ran out before the end.
    pub(crate) fn run(&mut self, budget: &mut u64, limit: usize) -> Option<Answer> {
        while !self.ended {
            if *budget == 0 {
                return None;
            }
            *budget -= 1;
            match self.step(budget) {
                Found::At(at) => {
                    if self.found.len() >= limit {
                        return Some(Err(array_too_long(limit)));
                    }
                    self.found.push(Value::number(at as f64));
                    self.charge
                        .set(self.found.capacity() * std::mem::size_of::<Value>());
                    if meter::should_pause() {
                        *budget = 0;
                        return None;
                    }
                }
                Found::Searching => {}
                Found::Ended => self.ended = true,
                Found::Paused => return None,
            }
        }
        self.charge.set(0);
        Some(Ok(Value::array(std::mem::take(&mut self.found))))
    }

    fn step(&mut self, budget: &mut u64) -> Found {
        match &mut self.within {
            Within::Text {
                text,
                finder,
                at,
                chars,
                ..
            } => {
                let Some(offset) = finder.find(&text.as_bytes()[*at..]) else {
                    *budget = budget.saturating_sub((text.len() - *at) as u64 / 64);
                    return Found::Ended;
                };
                let byte = *at + offset;
                *chars += text[*at..byte].chars().count();
                let found = *chars;
                *budget = budget.saturating_sub((offset + finder.needle().len()) as u64 / 64);
                *at = byte + text[byte..].chars().next().map_or(1, char::len_utf8);
                *chars += 1;
                Found::At(found)
            }
            Within::List(search) => search.step(budget).unwrap_or(Found::Paused),
        }
    }

    /// The whole search at once, for a caller that cannot pause.
    pub(crate) fn finish(mut self, limit: usize) -> Answer {
        let _recording = meter::record_only();
        let mut budget = u64::MAX;
        self.run(&mut budget, limit)
            .unwrap_or_else(|| unreachable!("an unbounded budget finishes the search"))
    }

    pub(crate) fn retire(&mut self) -> Option<Value> {
        if let Within::List(search) = &mut self.within {
            if let Some(value) = search.comparing.as_mut().and_then(Comparing::retire) {
                return Some(value);
            }
            search.comparing = None;
        }
        self.found.pop().or_else(|| match &mut self.within {
            Within::List(ListSearch { items, needle, .. }) => {
                if !items.is_empty() {
                    Some(Value::Array(std::mem::take(items)))
                } else if !needle.is_empty() {
                    Some(Value::Array(std::mem::take(needle)))
                } else {
                    None
                }
            }
            Within::Text { .. } => None,
        })
    }
}

/// One `contains` in progress: jv_contains walked with a stack of the
/// levels it is in, one pair a step, so long arrays pause between drains.
pub(crate) struct Containing {
    stack: Vec<Containment>,
    answer: Option<bool>,
    charge: Charge,
}

/// A level of `contains`: an object's keys checked so far, or an array.
enum Containment {
    Object(Arc<Object>, Arc<Object>, usize),
    Array(ListContainment),
}

/// An array's wanted item and the search for it. After many misses, the items
/// that agree with the wanted one on its fields are tried before the rest, if
/// the table that finds them fits. One table is dropped before the next is
/// built, so the two never count together.
struct ListContainment {
    items: Arc<List>,
    wanted: Arc<List>,
    at: usize,
    scanned: usize,
    misses: usize,
    /// The misses that build the next table, doubled each time to keep them few.
    patience: usize,
    digests: Option<Digests>,
    /// The position of the wanted item whose fields the digests read.
    shape: usize,
    link: Option<usize>,
}

impl ListContainment {
    fn new(items: &Arc<List>, wanted: &Arc<List>) -> Self {
        Self {
            items: Arc::clone(items),
            wanted: Arc::clone(wanted),
            at: 0,
            scanned: 0,
            misses: 0,
            patience: items.len() + 16,
            digests: None,
            shape: 0,
            link: None,
        }
    }

    fn settle(&mut self, found: bool) {
        if found {
            if let (Some(link @ 1..), Some(digests)) = (self.link, &mut self.digests) {
                digests.matched = link;
            }
            self.at += 1;
            self.scanned = 0;
            self.link = None;
            return;
        }
        self.misses += 1;
        match (self.link, &mut self.digests) {
            (Some(link @ 1..), Some(digests)) => self.link = Some(digests.after(link)),
            _ => self.scanned += 1,
        }
    }

    fn step(&mut self, budget: &mut u64) -> Contained {
        let Some(wanted) = self.wanted.get(self.at) else {
            return Contained::Answer(true);
        };
        if self.misses > self.patience {
            self.misses = 0;
            self.patience *= 2;
            self.digests = None;
            self.digests = Digests::fitting(self.items.len());
            self.shape = self.at;
            self.link = None;
        }
        if let Some(digests) = &mut self.digests {
            let shape = &self.wanted[self.shape];
            if let Some(at) = digests.unbuilt_index() {
                let item = &self.items[at];
                digests.push(at, item.digest_like(shape, Digests::DEPTH, budget));
                return Contained::Searching;
            }
            if self.link.is_none() {
                let digest = wanted.digest_like(shape, Digests::DEPTH, budget);
                self.link = Some(digests.head(digest));
            }
        }
        let candidate = match self.link {
            Some(link) if link > 0 => link - 1,
            _ => self.scanned,
        };
        match self.items.get(candidate) {
            Some(item) => Contained::Pair(item.clone(), wanted.clone()),
            None => Contained::Answer(false),
        }
    }
}

enum Contained {
    Pair(Value, Value),
    Searching,
    Answer(bool),
}

impl Containing {
    /// Whether `a` contains `b`, when they are of one kind.
    pub(crate) fn begin(a: &Value, b: &Value) -> Option<Containing> {
        if !same_kind(a, b) {
            return None;
        }
        let mut containing = Containing {
            stack: Vec::new(),
            answer: None,
            charge: Charge::open(0),
        };
        containing.answer = containing.enter(a, b);
        Some(containing)
    }

    /// Start checking that `a` contains `b`: the answer for scalars, or a
    /// level pushed for containers.
    fn enter(&mut self, a: &Value, b: &Value) -> Option<bool> {
        match (a, b) {
            (Value::Object(x), Value::Object(y)) => {
                self.stack
                    .push(Containment::Object(Arc::clone(x), Arc::clone(y), 0));
                None
            }
            (Value::Array(x), Value::Array(y)) => {
                self.stack
                    .push(Containment::Array(ListContainment::new(x, y)));
                None
            }
            (Value::String(x), Value::String(y)) => Some(x.contains(y.as_str())),
            _ => Some(a.equals(b)),
        }
    }

    /// Checks on, spending `budget`: None when it ran out before the end.
    pub(crate) fn run(&mut self, budget: &mut u64) -> Option<Answer> {
        loop {
            if self.stack.len() > MAX_DEPTH {
                return Some(Err(fail("Containment check too deep")));
            }
            if *budget == 0 {
                return None;
            }
            *budget -= 1;
            if meter::should_pause() {
                *budget = 0;
                return None;
            }
            let next = match self.stack.last_mut() {
                None => return Some(Ok(Value::bool(self.answer.unwrap_or(true)))),
                Some(Containment::Object(x, y, at)) => {
                    if let Some(found) = self.answer.take() {
                        if !found {
                            self.stack.pop();
                            self.answer = Some(false);
                            continue;
                        }
                        *at += 1;
                    }
                    match y.entry(*at) {
                        None => None,
                        Some((k, v)) => match x.get(k) {
                            Some(u) if same_kind(u, v) => Some((u.clone(), v.clone())),
                            _ => {
                                self.stack.pop();
                                self.answer = Some(false);
                                continue;
                            }
                        },
                    }
                }
                Some(Containment::Array(list)) => {
                    if let Some(found) = self.answer.take() {
                        list.settle(found);
                    }
                    match list.step(budget) {
                        Contained::Pair(item, wanted) => Some((item, wanted)),
                        Contained::Searching => continue,
                        Contained::Answer(found) => {
                            self.stack.pop();
                            self.answer = Some(found);
                            continue;
                        }
                    }
                }
            };
            match next {
                Some((u, v)) => {
                    if let Value::String(text) = &u {
                        *budget = budget.saturating_sub(text.len() as u64 / 64);
                    }
                    self.answer = self.enter(&u, &v);
                    self.charge
                        .set(self.stack.capacity() * std::mem::size_of::<Containment>());
                }
                None => {
                    self.stack.pop();
                    self.answer = Some(true);
                }
            }
        }
    }

    /// The whole check at once, for a caller that cannot pause.
    pub(crate) fn finish(mut self) -> Answer {
        let _recording = meter::record_only();
        let mut budget = u64::MAX;
        self.run(&mut budget)
            .unwrap_or_else(|| unreachable!("an unbounded budget finishes the check"))
    }

    pub(crate) fn retire(&mut self) -> Option<Value> {
        self.stack.pop().map(|level| match level {
            Containment::Object(x, y, _) => Value::array(vec![Value::Object(x), Value::Object(y)]),
            Containment::Array(list) => {
                Value::array(vec![Value::Array(list.items), Value::Array(list.wanted)])
            }
        })
    }
}

fn multiply(a: &Value, b: &Value, limits: Limits) -> Answer {
    match (a, b) {
        (Value::Number(x), Value::Number(y)) => Ok(Value::number(x.value() * y.value())),
        (Value::String(s), Value::Number(n)) | (Value::Number(n), Value::String(s)) => {
            let d = n.value();
            if d < 0.0 || d.is_nan() {
                return Ok(Value::Null);
            }
            let times = if d > i32::MAX as f64 {
                i32::MAX as usize
            } else {
                d as usize
            };
            if (s.len() as u64).saturating_mul(times as u64) > limits.bytes as u64 {
                return Err(fail("Repeat string result too long"));
            }
            Ok(StringBuffer::from(s.repeat(times)).into_value())
        }
        (Value::Object(_), Value::Object(_)) => merge_deep(a, b),
        _ => Err(type_error2(a, b, "cannot be multiplied")),
    }
}

/// jv_object_merge_recursive, walked with a stack of the objects it is
/// rebuilding.
fn merge_deep(a: &Value, b: &Value) -> Answer {
    struct Level {
        merged: Object,
        from: Arc<Object>,
        at: usize,
        key: Option<Key>,
    }
    let (Value::Object(x), Value::Object(y)) = (a, b) else {
        return Ok(b.clone());
    };
    let mut stack = vec![Level {
        merged: (**x).clone(),
        from: Arc::clone(y),
        at: 0,
        key: None,
    }];
    loop {
        let depth = stack.len();
        let top = stack.last_mut().expect("a level is open");
        if let Some((k, v)) = top.from.entry(top.at).map(|(k, v)| (k.clone(), v.clone())) {
            top.at += 1;
            match (top.merged.get(&k), &v) {
                (Some(Value::Object(old)), Value::Object(new)) => {
                    if depth > MAX_DEPTH {
                        return Err(fail("Object merge too deep"));
                    }
                    let level = Level {
                        merged: (**old).clone(),
                        from: Arc::clone(new),
                        at: 0,
                        key: Some(k),
                    };
                    stack.push(level);
                }
                _ => top.merged.insert(k, v),
            }
            continue;
        }
        let done = stack.pop().expect("a level is open");
        let value = Value::object(done.merged);
        match (stack.last_mut(), done.key) {
            (Some(parent), Some(key)) => parent.merged.insert(key, value),
            _ => return Ok(value),
        }
    }
}

fn divide(a: &Value, b: &Value, limits: Limits) -> Answer {
    match (a, b) {
        (Value::Number(x), Value::Number(y)) => {
            if y.value() == 0.0 {
                return Err(type_error2(
                    a,
                    b,
                    "cannot be divided because the divisor is zero",
                ));
            }
            Ok(Value::number(x.value() / y.value()))
        }
        (Value::String(s), Value::String(sep)) => Splitting::on(s, sep).finish(limits.items),
        _ => Err(type_error2(a, b, "cannot be divided")),
    }
}

fn dtoi(n: f64) -> i64 {
    if n < i64::MIN as f64 {
        i64::MIN
    } else if -n <= i64::MIN as f64 {
        i64::MAX
    } else {
        n as i64
    }
}

fn modulo(a: &Value, b: &Value) -> Answer {
    match (a, b) {
        (Value::Number(x), Value::Number(y)) => {
            let (na, nb) = (x.value(), y.value());
            if na.is_nan() || nb.is_nan() {
                return Ok(Value::number(f64::NAN));
            }
            let bi = dtoi(nb);
            if bi == 0 {
                return Err(type_error2(
                    a,
                    b,
                    "cannot be divided (remainder) because the divisor is zero",
                ));
            }
            Ok(Value::number(if bi == -1 {
                0.0
            } else {
                (dtoi(na) % bi) as f64
            }))
        }
        _ => Err(type_error2(a, b, "cannot be divided (remainder)")),
    }
}

/// ldexp: `x` times two to the `e`, scaled in two halves so an
/// intermediate power of two neither overflows nor underflows when the
/// answer does not.
fn scale(x: f64, e: f64) -> f64 {
    let e = e.trunc().clamp(-2200.0, 2200.0) as i32;
    let half = e / 2;
    x * 2f64.powi(half) * 2f64.powi(e - half)
}

fn implode(input: &Value, limits: Limits) -> Answer {
    let Value::Array(items) = input else {
        return Err(fail("implode input must be an array"));
    };
    let mut text = StringBuffer::with_capacity(items.len());
    for item in items.iter() {
        let Some(point) = item.as_f64().filter(|p| !p.is_nan()) else {
            return Err(type_error(
                item,
                "can't be imploded, unicode codepoint needs to be numeric",
            ));
        };
        let point = point as i64;
        let ch = u32::try_from(point)
            .ok()
            .and_then(char::from_u32)
            .unwrap_or('\u{FFFD}');
        text.push(ch);
    }
    text.finish(limits)
}

fn has(t: &Value, k: &Value) -> Answer {
    match (t, k) {
        (Value::Object(fields), Value::String(key)) => Ok(Value::bool(fields.get(key).is_some())),
        (Value::Array(items), Value::Number(n)) => {
            let d = n.value();
            Ok(Value::bool(
                !d.is_nan() && d >= 0.0 && (d as usize) < items.len(),
            ))
        }
        _ => Err(fail(format!(
            "Cannot check whether {} has a {} key",
            t.kind(),
            k.kind()
        ))),
    }
}

/// jv_get_kind's equality, which tells `true` from `false`.
fn same_kind(a: &Value, b: &Value) -> bool {
    a.kind() == b.kind() && a.rank_kind() == b.rank_kind()
}

fn bsearch(input: &Value, target: &Value) -> Answer {
    let Value::Array(items) = input else {
        return Err(type_error(input, "cannot be searched from"));
    };
    let (mut start, mut end) = (0usize, items.len());
    while start < end {
        let mid = start + (end - start) / 2;
        match order(&items[mid], target)? {
            Ordering::Equal => return Ok(Value::number(mid as f64)),
            Ordering::Greater => end = mid,
            Ordering::Less => start = mid + 1,
        }
    }
    Ok(Value::number(-1.0 - start as f64))
}

struct FormatInput<'a> {
    text: Cow<'a, str>,
    _charge: Charge,
}

impl Deref for FormatInput<'_> {
    type Target = str;

    fn deref(&self) -> &str {
        &self.text
    }
}

fn escape(
    text: &str,
    table: &[(char, &str)],
    out: &mut StringBuffer,
    limits: Limits,
) -> Result<(), Fault> {
    for c in text.chars() {
        match table.iter().find(|(from, _)| *from == c) {
            Some((_, to)) => out.push_str(to),
            None => out.push(c),
        }
        out.check(limits)?;
    }
    Ok(())
}

fn to_text(v: &Value) -> FormatInput<'_> {
    let text = match v {
        Value::String(s) => Cow::Borrowed(s.as_str()),
        other => Cow::Owned(other.dump()),
    };
    let charge = Charge::open(match &text {
        Cow::Borrowed(_) => 0,
        Cow::Owned(text) => text.capacity(),
    });
    FormatInput {
        text,
        _charge: charge,
    }
}

pub(super) fn format_name(name: &str) -> &str {
    name.split_once('\0').map_or(name, |(prefix, _)| prefix)
}

fn format(input: &Value, fmt: &Value, limits: Limits) -> Answer {
    let Value::String(name) = fmt else {
        return Err(type_error(fmt, "is not a valid format"));
    };
    let dispatch = format_name(name);
    let text = match dispatch {
        "json" => StringBuffer::from(input.dump()),
        "text" => match input {
            Value::String(text) => {
                if text.len() > limits.bytes {
                    return Err(string_too_long(limits));
                }
                return Ok(input.clone());
            }
            other => StringBuffer::from(other.dump()),
        },
        "csv" | "tsv" => {
            let csv = dispatch == "csv";
            let Value::Array(items) = input else {
                return Err(type_error(
                    input,
                    if csv {
                        "cannot be csv-formatted, only array"
                    } else {
                        "cannot be tsv-formatted, only array"
                    },
                ));
            };
            let mut line = StringBuffer::with_capacity(0);
            for (i, x) in items.iter().enumerate() {
                if i > 0 {
                    line.push_str(if csv { "," } else { "\t" });
                }
                match x {
                    Value::Null => {}
                    Value::True => line.push_str("true"),
                    Value::False => line.push_str("false"),
                    Value::Number(n) if n.value().is_nan() => {}
                    Value::Number(_) => line.push_str(&to_text(x)),
                    Value::String(s) => {
                        if csv {
                            line.push('"');
                            escape(s, &[('"', "\"\"")], &mut line, limits)?;
                            line.push('"');
                        } else {
                            escape(
                                s,
                                &[('\t', "\\t"), ('\r', "\\r"), ('\n', "\\n"), ('\\', "\\\\")],
                                &mut line,
                                limits,
                            )?;
                        }
                    }
                    _ => return Err(type_error(x, "is not valid in a csv row")),
                }
                line.check(limits)?;
            }
            line
        }
        "html" => {
            let text = to_text(input);
            let mut out = StringBuffer::with_capacity(text.len());
            escape(
                &text,
                &[
                    ('&', "&amp;"),
                    ('<', "&lt;"),
                    ('>', "&gt;"),
                    ('\'', "&apos;"),
                    ('"', "&quot;"),
                ],
                &mut out,
                limits,
            )?;
            out
        }
        "uri" => {
            let text = to_text(input);
            let mut out = StringBuffer::with_capacity(text.len());
            const HEX: &[u8; 16] = b"0123456789ABCDEF";
            for byte in text.bytes() {
                if byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'.' | b'_' | b'~') {
                    out.push(byte as char);
                } else {
                    out.push('%');
                    out.push(HEX[(byte >> 4) as usize] as char);
                    out.push(HEX[(byte & 0xf) as usize] as char);
                }
                out.check(limits)?;
            }
            out
        }
        "urid" => {
            let text = to_text(input);
            let bad = || {
                type_error(
                    &Value::string(text.chars().take(30).collect::<String>()),
                    "is not a valid uri encoding",
                )
            };
            let bytes = text.as_bytes();
            let mut out = Vec::with_capacity(bytes.len());
            let mut charge = Charge::open(out.capacity());
            let mut at = 0;
            while at < bytes.len() {
                if bytes[at] != b'%' {
                    out.push(bytes[at]);
                    at += 1;
                    continue;
                }
                let digits = bytes.get(at + 1..at + 3).ok_or_else(bad)?;
                if !digits.iter().all(u8::is_ascii_hexdigit) {
                    return Err(bad());
                }
                let hex = std::str::from_utf8(digits).map_err(|_| bad())?;
                out.push(u8::from_str_radix(hex, 16).map_err(|_| bad())?);
                at += 3;
            }
            let decoded = String::from_utf8(out).map_err(|_| bad())?;
            charge.set(0);
            StringBuffer::from(decoded)
        }
        "sh" => {
            let items: &[Value] = match input {
                Value::Array(items) => items,
                other => std::slice::from_ref(other),
            };
            let mut line = StringBuffer::with_capacity(0);
            for (i, x) in items.iter().enumerate() {
                if i > 0 {
                    line.push(' ');
                }
                match x {
                    Value::String(s) => {
                        line.push('\'');
                        escape(s, &[('\'', "'\\''")], &mut line, limits)?;
                        line.push('\'');
                    }
                    Value::Array(_) | Value::Object(_) => {
                        return Err(type_error(x, "can not be escaped for shell"));
                    }
                    _ => line.push_str(&to_text(x)),
                }
                line.check(limits)?;
            }
            line
        }
        "base64" => {
            let data = to_text(input);
            let bytes = data.as_bytes();
            if bytes.len().div_ceil(3) * 4 > limits.bytes {
                return Err(string_too_long(limits));
            }
            let mut out = StringBuffer::with_capacity(bytes.len().div_ceil(3) * 4);
            for chunk in bytes.chunks(3) {
                for digit in crate::commands::builtin::generic::base64::encode_group(chunk) {
                    out.push(char::from(digit));
                }
            }
            out
        }
        "base64d" => {
            let data = to_text(input);
            let mut out: Vec<u8> = Vec::new();
            let mut charge = Charge::open(0);
            let mut code = 0u32;
            let mut read = 0;
            for byte in data.bytes() {
                if byte == b'=' {
                    break;
                }
                let Some(value) = crate::commands::builtin::generic::base64::digit_of(byte) else {
                    return Err(type_error(input, "is not valid base64 data"));
                };
                code = (code << 6) | value;
                read += 1;
                if read == 4 {
                    let capacity = out.capacity();
                    out.extend_from_slice(&[(code >> 16) as u8, (code >> 8) as u8, code as u8]);
                    if out.capacity() != capacity {
                        charge.set(out.capacity());
                    }
                    read = 0;
                    code = 0;
                }
            }
            match read {
                3 => out.extend_from_slice(&[(code >> 10) as u8, (code >> 2) as u8]),
                2 => out.push((code >> 4) as u8),
                1 => return Err(type_error(input, "trailing base64 byte found")),
                _ => {}
            }
            charge.set(out.capacity());
            match String::from_utf8(out) {
                Ok(text) => {
                    charge.set(0);
                    StringBuffer::from(text)
                }
                Err(error) => {
                    let text =
                        StringBuffer::from(String::from_utf8_lossy(error.as_bytes()).into_owned());
                    drop(error);
                    charge.set(0);
                    text
                }
            }
        }
        _ => {
            return Err(Fault::Error(
                StringBuffer::from(format!("{name} is not a valid format")).into_value(),
            ));
        }
    };
    text.finish(limits)
}

/// jv_get: index `t` by `k`.
pub(crate) fn get(t: &Value, k: &Value) -> Result<Value, Value> {
    match (t, k) {
        (Value::Object(fields), Value::String(key)) => {
            Ok(fields.get(key).cloned().unwrap_or(Value::Null))
        }
        (Value::Array(items), Value::Number(n)) => {
            let d = n.value();
            if d.is_nan() {
                return Ok(Value::Null);
            }
            let mut idx = d.clamp(i32::MIN as f64, i32::MAX as f64) as i64;
            if idx < 0 {
                idx += items.len() as i64;
            }
            Ok(usize::try_from(idx)
                .ok()
                .and_then(|i| items.get(i).cloned())
                .unwrap_or(Value::Null))
        }
        (Value::Array(items), Value::Object(slice)) => {
            let (start, end) = parse_slice(items.len(), slice)?;
            Ok(Value::array(items[start..end].to_vec()))
        }
        (Value::String(s), Value::Object(slice)) => {
            let len = s.chars().count();
            let (start, end) = parse_slice(len, slice)?;
            Ok(
                StringBuffer::from(s.chars().skip(start).take(end - start).collect::<String>())
                    .into_value(),
            )
        }
        (Value::Array(_), Value::Array(_)) => Ok(Indexing::list(t, k)
            .expect("two arrays")
            .finish(usize::MAX)
            .unwrap_or_else(|_| unreachable!("an array holds every position in it"))),
        (Value::Null, Value::String(_) | Value::Number(_) | Value::Object(_)) => Ok(Value::Null),
        _ => Err(Value::string(format!(
            "Cannot index {} with {} ({})",
            t.kind(),
            k.kind(),
            k.dump_trunc()
        ))),
    }
}

fn parse_slice(len: usize, slice: &Object) -> Result<(usize, usize), Value> {
    let start = slice.get("start").cloned().unwrap_or(Value::Null);
    let end = slice.get("end").cloned().unwrap_or(Value::Null);
    let start = match start {
        Value::Null => 0.0,
        Value::Number(n) => n.value(),
        _ => return Err(Value::string("Array/string slice indices must be integers")),
    };
    let end = match end {
        Value::Null => len as f64,
        Value::Number(n) => n.value(),
        _ => return Err(Value::string("Array/string slice indices must be integers")),
    };
    let flen = len as f64;
    let mut dstart = if start.is_nan() { 0.0 } else { start };
    if dstart < 0.0 {
        dstart += flen;
    }
    dstart = dstart.clamp(0.0, flen);
    let s = dstart as usize;
    let mut dend = if end.is_nan() { flen } else { end };
    if dend < 0.0 {
        dend += flen;
    }
    if dend < 0.0 {
        dend = s as f64;
    }
    let mut e = if dend > flen { len } else { dend as usize };
    if e < len && (e as f64) < dend {
        e += 1;
    }
    if e < s {
        e = s;
    }
    Ok((s, e))
}

fn set(t: Value, k: &Value, v: Value, limits: Limits) -> Answer {
    match (t, k) {
        (Value::Object(mut fields), Value::String(key)) => {
            Arc::make_mut(&mut fields).insert(key.clone().into(), v);
            Ok(Value::Object(fields))
        }
        (Value::Null, Value::String(key)) => {
            let mut fields = Object::default();
            fields.insert(key.clone().into(), v);
            Ok(Value::object(fields))
        }
        (t @ (Value::Array(_) | Value::Null), Value::Number(n)) => {
            let d = n.value();
            if d.is_nan() {
                return Err(fail("Cannot set array element at NaN index"));
            }
            let mut items = match t {
                Value::Array(items) => items,
                _ => Arc::new(super::value::List::default()),
            };
            let list = Arc::make_mut(&mut items);
            let mut idx = d.clamp(i32::MIN as f64, i32::MAX as f64) as i64;
            if idx < 0 {
                idx += list.len() as i64;
            }
            if idx < 0 {
                return Err(fail("Out of bounds negative array index"));
            }
            if idx as f64 > INDEX_MAX {
                return Err(fail("Array index too large"));
            }
            let idx = idx as usize;
            if idx >= limits.items {
                return Err(fail(format!(
                    "jq array limit of {} elements exceeded",
                    limits.items
                )));
            }
            list.set(idx, v);
            Ok(Value::Array(items))
        }
        (t @ (Value::Array(_) | Value::Null), Value::Object(slice)) => {
            let items: Vec<Value> = match &t {
                Value::Array(items) => items.to_vec(),
                _ => Vec::new(),
            };
            let (start, end) = parse_slice(items.len(), slice).map_err(Fault::Error)?;
            let Value::Array(insert) = v else {
                return Err(fail(
                    "A slice of an array can only be assigned another array",
                ));
            };
            let mut out = items;
            out.splice(start..end, insert.iter().cloned());
            array_limit(out, limits)
        }
        (Value::String(_), Value::Object(_)) => Err(fail("Cannot update string slices")),
        (t, k) => Err(fail(format!(
            "Cannot update field at {} index of {}",
            k.kind(),
            t.kind()
        ))),
    }
}

pub(crate) fn getpath(root: &Value, path: &Value) -> Answer {
    let Value::Array(keys) = path else {
        return Err(fail("Path must be specified as an array"));
    };
    if keys.len() > PATH_DEPTH {
        return Err(fail("Path too deep"));
    }
    let mut curr = root.clone();
    for key in keys.iter() {
        curr = get(&curr, key).map_err(Fault::Error)?;
    }
    Ok(curr)
}

/// jv_setpath, walked with a stack of the values it descends through.
fn setpath(root: Value, path: &Value, value: Value, limits: Limits) -> Answer {
    let Value::Array(keys) = path else {
        return Err(fail("Path must be specified as an array"));
    };
    if keys.len() > PATH_DEPTH {
        return Err(fail("Path too deep"));
    }
    let mut parents: Vec<Value> = Vec::with_capacity(keys.len());
    let mut curr = root;
    for key in keys.iter() {
        let child = get(&curr, key).map_err(Fault::Error)?;
        if !matches!(key, Value::Object(_)) {
            curr = set(curr, key, Value::Null, limits)?;
        }
        parents.push(curr);
        curr = child;
    }
    let mut built = value;
    for (key, parent) in keys.iter().zip(parents).rev() {
        built = set(parent, key, built, limits)?;
    }
    drop(curr);
    Ok(built)
}

fn dels(t: Value, keys: Vec<Value>) -> Answer {
    if keys.is_empty() || matches!(t, Value::Null) {
        return Ok(t);
    }
    match t {
        Value::Array(items) => {
            let len = items.len();
            let mut drop_at = vec![false; len];
            for key in &keys {
                match key {
                    Value::Number(n) => {
                        let d = n.value();
                        if d.is_nan() {
                            continue;
                        }
                        let idx = if d < 0.0 {
                            len as i64 + d as i64
                        } else {
                            d as i64
                        };
                        if idx >= 0 && (idx as usize) < len {
                            drop_at[idx as usize] = true;
                        }
                    }
                    Value::Object(slice) => {
                        let (s, e) = parse_slice(len, slice).map_err(Fault::Error)?;
                        for flag in &mut drop_at[s..e] {
                            *flag = true;
                        }
                    }
                    other => {
                        return Err(fail(format!(
                            "Cannot delete {} element of array",
                            other.kind()
                        )));
                    }
                }
            }
            Ok(Value::array(
                items
                    .iter()
                    .zip(drop_at)
                    .filter(|(_, d)| !d)
                    .map(|(v, _)| v.clone())
                    .collect(),
            ))
        }
        Value::Object(mut fields) => {
            let mut names = Vec::with_capacity(keys.len());
            for key in &keys {
                let Value::String(k) = key else {
                    return Err(fail(format!(
                        "Cannot delete {} field of object",
                        key.kind()
                    )));
                };
                names.push(k.as_str());
            }
            Arc::make_mut(&mut fields).remove_all(names);
            Ok(Value::Object(fields))
        }
        other => Err(fail(format!("Cannot delete fields from {}", other.kind()))),
    }
}

/// jq's delpaths_sorted, walked with a stack of the values it is
/// rebuilding. Each level covers the run of sorted paths that share its
/// prefix, so no path is copied on the way down.
/// `delpaths`: its paths sorted, checked, then walked one key a step, so
/// many paths pause between drains as `sort` does.
pub(crate) struct Deleting {
    sorting: Option<Box<Sorting>>,
    paths: Arc<List>,
    checked: usize,
    walk: Vec<Deletion>,
}

/// One container on the walk over the paths from `at` to `end`: the keys
/// to delete from it, and the key of the paths from `at` to `scan`, or of
/// the child being walked.
struct Deletion {
    object: Value,
    end: usize,
    at: usize,
    scan: usize,
    delkeys: Vec<Value>,
    key: Value,
}

impl Deleting {
    /// Deleting `paths` from `root`.
    pub(crate) fn begin(root: Value, paths: &Value) -> Result<Deleting, Fault> {
        if !matches!(paths, Value::Array(_)) {
            return Err(fail("Paths must be specified as an array"));
        }
        Ok(Self {
            sorting: Some(Box::new(sorting(Cfunc::Sort, std::slice::from_ref(paths))?)),
            paths: Arc::default(),
            checked: 0,
            walk: vec![Deletion {
                object: root,
                end: 0,
                at: 0,
                scan: 0,
                delkeys: Vec::new(),
                key: Value::Null,
            }],
        })
    }

    pub(crate) fn retire(&mut self) -> Option<Value> {
        if let Some(sorting) = &mut self.sorting {
            if let Some(value) = sorting.retire() {
                return Some(value);
            }
            self.sorting = None;
        }
        if let Some(level) = self.walk.last_mut() {
            if !level.delkeys.is_empty() {
                return Some(Value::array(std::mem::take(&mut level.delkeys)));
            }
            return self.walk.pop().map(|level| level.object);
        }
        if !self.paths.is_empty() {
            return Some(Value::Array(std::mem::take(&mut self.paths)));
        }
        None
    }

    /// The answer once the walk ends, or None when its budget runs out.
    pub(crate) fn run(&mut self, budget: &mut u64, limits: Limits) -> Option<Answer> {
        if let Some(sorting) = &mut self.sorting {
            match sorting.run(budget)? {
                Ok(Value::Array(sorted)) => self.paths = sorted,
                Ok(_) => unreachable!("a sort answers an array"),
                Err(fault) => return Some(Err(fault)),
            }
            self.sorting = None;
        }
        while *budget > 0 {
            *budget -= 1;
            match self.step(limits) {
                Ok(None) => {}
                done => return done.transpose(),
            }
        }
        None
    }

    /// Run to the end.
    pub(crate) fn finish(mut self, limits: Limits) -> Answer {
        let mut budget = u64::MAX;
        self.run(&mut budget, limits)
            .unwrap_or_else(|| unreachable!("an unbounded walk ends"))
    }

    fn step(&mut self, limits: Limits) -> Result<Option<Value>, Fault> {
        if let Some(path) = self.paths.get(self.checked) {
            let Value::Array(items) = path else {
                return Err(fail(format!(
                    "Path must be specified as array, not {}",
                    path.kind()
                )));
            };
            if items.len() > PATH_DEPTH {
                return Err(fail("Path too deep"));
            }
            self.checked += 1;
            return Ok(None);
        }
        let start = self.walk.len() - 1;
        let Some(level) = self.walk.last_mut() else {
            unreachable!("the walk holds its root")
        };
        if level.end == 0 {
            return match self.paths.first() {
                None => Ok(Some(std::mem::replace(&mut level.object, Value::Null))),
                Some(Value::Array(first)) if first.is_empty() => Ok(Some(Value::Null)),
                Some(_) => {
                    level.end = self.paths.len();
                    Ok(None)
                }
            };
        }
        if level.at == level.end {
            let Some(done) = self.walk.pop() else {
                unreachable!("the walk holds its root")
            };
            let object = dels(done.object, done.delkeys)?;
            let Some(parent) = self.walk.last_mut() else {
                return Ok(Some(object));
            };
            let key = std::mem::replace(&mut parent.key, Value::Null);
            let held = std::mem::replace(&mut parent.object, Value::Null);
            parent.object = set(held, &key, object, limits)?;
            return Ok(None);
        }
        let i = level.at;
        if level.scan == i {
            level.key = component(&self.paths, i, start).clone();
            level.scan = i + 1;
            return Ok(None);
        }
        if level.scan < level.end && component(&self.paths, level.scan, start).equals(&level.key) {
            level.scan += 1;
            return Ok(None);
        }
        let j = level.scan;
        level.at = j;
        if path_of(&self.paths, i).len() == start + 1 {
            level
                .delkeys
                .push(std::mem::replace(&mut level.key, Value::Null));
            return Ok(None);
        }
        let sub = get(&level.object, &level.key).map_err(Fault::Error)?;
        if matches!(sub, Value::Null) {
            level.key = Value::Null;
            return Ok(None);
        }
        if start + 1 > PATH_DEPTH {
            return Err(fail("Path too deep"));
        }
        self.walk.push(Deletion {
            object: sub,
            end: j,
            at: i,
            scan: i,
            delkeys: Vec::new(),
            key: Value::Null,
        });
        Ok(None)
    }
}

/// The `i`th of the sorted paths, which the walk checked are arrays.
fn path_of(paths: &[Value], i: usize) -> &[Value] {
    match &paths[i] {
        Value::Array(items) => items,
        _ => unreachable!("delpaths checks its paths before the walk"),
    }
}

fn component(paths: &[Value], i: usize, at: usize) -> &Value {
    &path_of(paths, i)[at]
}

fn delpaths(object: Value, paths: &Value, limits: Limits) -> Answer {
    Deleting::begin(object, paths)?.finish(limits)
}

impl StringBuffer {
    /// Refuses a string grown past the limit, before it grows further.
    pub(super) fn check(&self, limits: Limits) -> Result<(), Fault> {
        if self.text.len() > limits.bytes {
            return Err(string_too_long(limits));
        }
        Ok(())
    }

    pub(super) fn finish(self, limits: Limits) -> Answer {
        self.check(limits)?;
        Ok(self.into_value())
    }
}

#[cfg(test)]
mod tests {
    use super::super::meter::{self, Meter};
    use super::*;

    const LIMITS: Limits = Limits {
        blocks: 1 << 20,
        items: 1 << 24,
        bytes: 1 << 28,
        memory: 1 << 30,
    };

    #[test]
    fn runtime_strings_charge_capacity_before_value_transfer_or_rejection() {
        for bytes in [0, 1000] {
            let meter = Arc::new(Meter::limited(150));
            let _installed = meter::install(&meter);
            let mut text = String::with_capacity(200);
            text.push('x');
            let answer = string_limit(text, Limits { bytes, ..LIMITS });
            assert_eq!(answer.is_ok(), bytes > 0);
            assert!(meter.exceeded());
            drop(answer);
            assert_eq!(meter.live(), 0);
        }
        let a = Value::string("x".repeat(100));
        let b = Value::string("y".repeat(100));
        let meter = Arc::new(Meter::limited(150));
        let _installed = meter::install(&meter);
        let answer = plus(a, b, Limits { bytes: 1, ..LIMITS });
        assert!(answer.is_err());
        assert!(!meter.exceeded());
        drop(answer);
        assert_eq!(meter.live(), 0);
    }

    #[test]
    fn searches_charge_their_copy_of_the_needle() {
        let meter = Arc::new(Meter::default());
        let _installed = meter::install(&meter);
        let args = [
            Value::string("x".repeat(10)),
            Value::string("y".repeat(100_000)),
        ];
        let before = meter.live();
        let splitting = Splitting::begin(Cfunc::Split, &args).unwrap();
        assert!(meter.live() >= before + 100_000);
        drop(splitting);
        let indexing = Indexing::text(&args).unwrap();
        assert!(meter.live() >= before + 100_000);
        drop(indexing);
        assert_eq!(meter.live(), before);
    }

    fn positions(items: &[Value], needle: &[Value]) -> Vec<f64> {
        if needle.is_empty() {
            return Vec::new();
        }
        items
            .windows(needle.len())
            .enumerate()
            .filter(|(_, tried)| tried.iter().zip(needle).all(|(a, b)| a.equals(b)))
            .map(|(at, _)| at as f64)
            .collect()
    }

    fn searched(items: &[Value], needle: &[Value], slice: u64) -> Vec<f64> {
        let (items, needle) = (Value::array(items.to_vec()), Value::array(needle.to_vec()));
        let mut indexing = Indexing::list(&items, &needle).unwrap();
        loop {
            let mut budget = slice;
            let Some(answer) = indexing.run(&mut budget, LIMITS.items) else {
                continue;
            };
            let Ok(Value::Array(found)) = answer else {
                panic!("not an array");
            };
            return found
                .iter()
                .map(|at| match at {
                    Value::Number(at) => at.value(),
                    _ => panic!("not a number"),
                })
                .collect();
        }
    }

    /// jq's equality is not transitive over some of these values.
    #[test]
    fn an_array_search_finds_what_trying_every_position_does() {
        let literal = |text| Value::Number(Number::literal(text));
        let array = |item| Value::array(vec![item]);
        let object = |item| {
            let mut object = Object::default();
            object.insert("a".into(), item);
            Value::Object(Arc::new(object))
        };
        let long = |middle| {
            let end = "x".repeat(64);
            Value::string(format!("{end}{middle}{end}"))
        };
        let nan = array(Value::number(f64::NAN));
        let large = [
            Value::number(1e20),
            literal("100000000000000000001"),
            literal("100000000000000000002"),
        ];
        let alphabets = [
            vec![literal("0"), literal("1")],
            vec![Value::number(0.0), Value::number(-0.0), Value::number(1.0)],
            vec![literal("0"), literal("-0"), literal("0.0"), literal("1")],
            vec![Value::Null, Value::True, Value::string("a"), literal("1")],
            large.to_vec(),
            large.clone().map(array).to_vec(),
            large.clone().map(object).to_vec(),
            vec![
                Value::number(1.0),
                literal("1"),
                literal("1.00000000000000000001"),
            ],
            vec![Value::number(f64::NAN), Value::number(1.0), nan.clone()],
            vec![nan, array(literal("1")), array(Value::number(1.0))],
            // The strings share a digest, and the array makes the search use digests.
            vec![long("a"), long("b"), array(Value::Null)],
        ];
        let mut seed = 0x2545_f491_4f6c_dd1d_u64;
        let mut pick = |below: usize| {
            seed ^= seed << 13;
            seed ^= seed >> 7;
            seed ^= seed << 17;
            (seed >> 32) as usize % below
        };
        let mut matches = 0;
        for alphabet in &alphabets {
            for round in 0..1500 {
                let mut items = |len| -> Vec<Value> {
                    (0..len)
                        .map(|_| alphabet[pick(alphabet.len())].clone())
                        .collect()
                };
                // Fibonacci words have nested borders.
                let (mut needle, mut last) = (items(2), items(1));
                for _ in 0..4 {
                    let longer = [needle.as_slice(), &last].concat();
                    last = std::mem::replace(&mut needle, longer);
                }
                needle.truncate(1 + round % 13);
                let mut text = items(round % 9);
                text.extend_from_slice(&needle);
                if round % 4 > 0 {
                    text.extend_from_slice(&needle);
                    text.extend(items(8));
                }
                let want = positions(&text, &needle);
                matches += want.len();
                for slice in [1, 3, u64::MAX] {
                    assert_eq!(
                        searched(&text, &needle, slice),
                        want,
                        "{needle:?} in {text:?}, {slice} steps at a time"
                    );
                }
            }
        }
        assert!(matches > 10_000, "{matches} matches");
    }

    #[test]
    fn an_array_search_charges_its_borders() {
        let zeros = |len| Value::array(vec![Value::number(0.0); len]);
        let (items, needle) = (zeros(1001), zeros(1000));
        let meter = Arc::new(Meter::default());
        let _installed = meter::install(&meter);
        let mut indexing = Indexing::list(&items, &needle).unwrap();
        let mut peak = 0;
        while indexing.run(&mut 100, LIMITS.items).is_none() {
            peak = peak.max(meter.live());
        }
        assert!(peak >= 1000 * std::mem::size_of::<usize>(), "{peak} bytes");
        drop(indexing);
        assert_eq!(meter.live(), 0);
    }

    #[test]
    fn runtime_string_transfers_do_not_charge_the_same_buffer_twice() {
        let meter = Arc::new(Meter::limited(150));
        let _installed = meter::install(&meter);
        let answer = string_limit("x".repeat(100), LIMITS).unwrap_or_else(|_| unreachable!());
        assert!(!meter.exceeded());
        drop(answer);
        assert_eq!(meter.live(), 0);
        drop(_installed);
        let meter = Arc::new(Meter::limited(50));
        let _installed = meter::install(&meter);
        let answer = array_limit(vec![Value::Null], LIMITS).unwrap_or_else(|_| unreachable!());
        assert!(!meter.exceeded());
        drop(answer);
        assert_eq!(meter.live(), 0);
    }

    #[test]
    fn discarded_string_and_array_capacities_still_latch_the_peak() {
        let meter = Arc::new(Meter::limited(150));
        let _installed = meter::install(&meter);
        let mut text = String::with_capacity(200);
        text.push('x');
        let error = fail(text);
        assert!(meter.exceeded());
        drop(error);
        assert_eq!(meter.live(), 0);
        meter.reset();
        let mut items = Vec::with_capacity(100);
        items.push(Value::Null);
        let error = array_limit(items, Limits { items: 0, ..LIMITS });
        assert!(error.is_err());
        assert!(meter.exceeded());
        drop(error);
        assert_eq!(meter.live(), 0);
    }

    #[test]
    fn string_slice_capacity_is_observed_before_it_shrinks() {
        let text = Value::string("€".repeat(32768) + &"a".repeat(32768));
        let mut fields = Object::default();
        fields.insert("start".into(), Value::number(0.0));
        fields.insert("end".into(), Value::number(32768.0));
        let slice = Value::object(fields);
        let meter = Arc::new(Meter::limited(110000));
        let _installed = meter::install(&meter);
        let answer = get(&text, &slice).unwrap_or_else(|_| unreachable!());
        assert!(meter.exceeded());
        drop(answer);
        assert_eq!(meter.live(), 0);
    }

    #[test]
    fn sorted_key_scratch_stays_charged_until_the_result_is_owned() {
        let mut fields = Object::default();
        for index in 0..1000 {
            fields.insert(index.to_string().into(), Value::Null);
        }
        let input = Value::object(fields);
        let output_bytes = {
            let meter = Arc::new(Meter::default());
            let _installed = meter::install(&meter);
            let answer =
                call(Cfunc::Keys, &mut [input.clone()], LIMITS).unwrap_or_else(|_| unreachable!());
            let bytes = meter.live();
            drop(answer);
            assert_eq!(meter.live(), 0);
            bytes
        };
        for function in [Cfunc::KeysUnsorted, Cfunc::Keys] {
            let meter = Arc::new(Meter::limited(output_bytes + 4000));
            let _installed = meter::install(&meter);
            let answer =
                call(function, &mut [input.clone()], LIMITS).unwrap_or_else(|_| unreachable!());
            assert_eq!(meter.exceeded(), function == Cfunc::Keys);
            drop(answer);
            assert_eq!(meter.live(), 0);
        }
    }

    #[test]
    fn sort_buffers_are_lazy_charged_and_released() {
        let meter = Arc::new(Meter::default());
        let _installed = meter::install(&meter);
        let input = Value::array(
            (0..10000)
                .rev()
                .map(|i| Value::number(f64::from(i)))
                .collect(),
        );
        let before = meter.live();
        let mut task =
            sorting(Cfunc::Sort, std::slice::from_ref(&input)).unwrap_or_else(|_| unreachable!());
        assert_eq!(meter.live(), before);
        assert!(task.run(&mut 1).is_none());
        assert_eq!(task.order.len(), 1);
        assert_eq!(task.merged.len(), 1);
        assert!(meter.live() > before);
        drop(task);
        assert_eq!(meter.live(), before);
        drop(input);
        assert_eq!(meter.live(), 0);
    }

    #[test]
    fn sort_buffer_transfers_do_not_latch_a_false_memory_error() {
        let meter = Arc::new(Meter::limited(75000));
        let _installed = meter::install(&meter);
        let input = Value::array(
            (0..1000)
                .rev()
                .map(|i| Value::number(f64::from(i)))
                .collect(),
        );
        let mut task =
            sorting(Cfunc::Sort, std::slice::from_ref(&input)).unwrap_or_else(|_| unreachable!());
        let output = loop {
            if let Some(answer) = task.run(&mut 128) {
                break answer.unwrap_or_else(|_| unreachable!());
            }
        };
        assert!(!meter.exceeded());
        assert!(matches!(output,Value::Array(items) if items.len()==1000));
        drop(task);
        drop(input);
        assert_eq!(meter.live(), 0);
    }

    #[test]
    fn subtraction_yields_inside_one_right_operand_scan() {
        let from = Value::array(vec![Value::number(-1.0)]);
        let without = Value::array((0..100000).map(|i| Value::number(f64::from(i))).collect());
        let mut task = Subtracting::begin(&[Value::Null, from, without]).unwrap();
        for steps in 1..=4 {
            assert!(task.run(&mut 1).is_none());
            assert_eq!(task.at, 0);
            assert_eq!(task.worked, steps);
            assert!(task.kept.is_empty());
        }
        (task.against, task.worked) = (None, u64::MAX);
        for left in [100000, 99999, 99998] {
            assert!(task.run(&mut 1).is_none());
            assert_eq!(task.digests.as_ref().unwrap().left, left);
        }
    }

    /// The table of 1000 items takes 16192 bytes.
    #[test]
    fn array_containment_scans_on_without_room_for_a_table() {
        let numbers = Value::array((0..1000).map(|i| Value::number(f64::from(i))).collect());
        let last = Value::array(vec![Value::number(999.0); 10]);
        for (limit, digested) in [(16000, false), (22000, true)] {
            let meter = Arc::new(Meter::limited(limit));
            let _installed = meter::install(&meter);
            let mut task = Containing::begin(&numbers, &last).unwrap();
            let mut peak = 0;
            let found = loop {
                if let Some(answer) = task.run(&mut 100) {
                    break answer.unwrap_or_else(|_| unreachable!());
                }
                peak = peak.max(meter.live());
            };
            assert!(found.truthy() && !meter.exceeded());
            assert_eq!(peak > 16000, digested);
            drop(task);
            assert_eq!(meter.live(), 0);
        }
    }

    /// Parts of strings miss every table, so the search builds a second one.
    #[test]
    fn array_containment_holds_one_table_at_a_time() {
        let strings = |suffix: &str| {
            let text = |i| Value::string(format!("{i:04}{suffix}"));
            Value::array((0..1000).rev().map(text).collect())
        };
        let (items, wanted) = (strings("x"), strings(""));
        let meter = Arc::new(Meter::limited(24000));
        let _installed = meter::install(&meter);
        let mut task = Containing::begin(&items, &wanted).unwrap();
        let (mut patience, mut digested) = (0, false);
        while task.run(&mut 1000).is_none() {
            assert!(!meter.exceeded());
            if let Some(Containment::Array(list)) = task.stack.first() {
                patience = list.patience;
                digested = list.digests.is_some();
            }
        }
        assert!(digested && patience >= 4000);
    }

    /// The table of 1000 items takes 16192 bytes.
    #[test]
    fn array_subtraction_scans_on_without_room_for_a_table() {
        let numbers = Value::array((0..100).map(|i| Value::number(f64::from(i))).collect());
        let nulls = Value::array(vec![Value::Null; 1000]);
        let args = [Value::Null, numbers.clone(), nulls];
        for (limit, digested) in [(16000, false), (18000, false), (22000, true)] {
            let meter = Arc::new(Meter::limited(limit));
            let _installed = meter::install(&meter);
            let mut task = Subtracting::begin(&args).unwrap();
            let kept = task.run(&mut { u64::MAX }).unwrap();
            assert!(kept.unwrap_or_else(|_| unreachable!()).equals(&numbers));
            assert!(!meter.exceeded());
            assert_eq!(task.digests.is_some(), digested);
            drop(task);
            assert_eq!(meter.live(), 0);
        }
        let item = |last| Value::array([vec![Value::Null; 9], vec![Value::number(last)]].concat());
        let from = Value::array(vec![item(-1.0)]);
        let without = Value::array((0..1000).map(|i| item(f64::from(i))).collect());
        let meter = Arc::new(Meter::limited(16000));
        let _installed = meter::install(&meter);
        let mut task = Subtracting::begin(&[Value::Null, from.clone(), without]).unwrap();
        let kept = task.run(&mut { u64::MAX }).unwrap();
        assert!(kept.is_ok_and(|kept| kept.equals(&from)) && task.digests.is_none());
    }

    #[test]
    fn subtraction_from_one_item_builds_no_table() {
        let without = Value::array((0..1000).map(|i| Value::number(f64::from(i))).collect());
        for item in [0.0, 500.0, 999.0, -1.0] {
            let from = Value::array(vec![Value::number(item)]);
            let mut task = Subtracting::begin(&[Value::Null, from, without.clone()]).unwrap();
            assert!(task.run(&mut { u64::MAX }).is_some());
            assert!(task.digests.is_none());
        }
    }

    /// A digest reads at most the first 16 items of an array, so all of these are
    /// in one chain. The first is cheap to find, and repeated hits reuse the last match.
    #[test]
    fn colliding_array_items_keep_first_and_repeated_matches_cheap() {
        let item = |last: f64| {
            let mut items = vec![Value::number(0.0); 20];
            items.push(Value::number(last));
            Value::array(items)
        };
        let without = Value::array((0..1000).map(|i| item(f64::from(i))).collect());
        for (last, copies, most) in [(0.0, 1, 100), (500.0, 1000, 200_000)] {
            let mut from = vec![Value::Null; 5];
            from.extend(vec![item(last); copies]);
            from.push(item(0.0));
            let args = [Value::Null, Value::array(from), without.clone()];
            let mut task = Subtracting::begin(&args).unwrap();
            let kept = task.run(&mut { u64::MAX }).unwrap();
            assert!(kept.is_ok_and(|kept| kept.equals(&Value::array(vec![Value::Null; 5]))));
            assert!(task.digests.is_some());
            assert!(task.worked < most, "{}", task.worked);
        }
        let copies = Value::array(vec![item(500.0); 1000]);
        let mut task = Containing::begin(&without, &copies).unwrap();
        let mut pauses = 0;
        let found = loop {
            if let Some(answer) = task.run(&mut 1000) {
                break answer.unwrap_or_else(|_| unreachable!());
            }
            pauses += 1;
        };
        assert!(found.truthy() && pauses < 1000, "{pauses}");
    }

    #[test]
    fn colliding_array_items_keep_alternating_end_matches_cheap() {
        let item = |last| {
            let mut items = vec![Value::number(0.0); 16];
            items.push(Value::number(f64::from(last)));
            Value::array(items)
        };
        let candidates = Value::array((1..=4000).map(item).collect());
        let late = Value::array((0..1000).map(|i| item(4000 - i % 2)).collect());

        let args = [Value::Null, late.clone(), candidates.clone()];
        let mut subtracting = Subtracting::begin(&args).unwrap();
        let kept = (0..64)
            .find_map(|_| subtracting.run(&mut { meter::STEPS }))
            .expect("too many drains for array subtraction");
        assert!(matches!(kept, Ok(Value::Array(items)) if items.is_empty()));
        assert!(subtracting.digests.is_some());

        let early_after_build = Value::array(
            [item(3999), item(4000)]
                .into_iter()
                .chain((0..1000).map(|i| item(1 + i % 2)))
                .collect(),
        );
        for wanted in [late, early_after_build] {
            let mut containing = Containing::begin(&candidates, &wanted).unwrap();
            let found = (0..64)
                .find_map(|_| containing.run(&mut { meter::STEPS }))
                .expect("too many drains for array containment");
            assert!(matches!(found, Ok(Value::True)));
        }
    }

    /// The first digest is the same for all items of each kind.
    #[test]
    fn a_table_that_does_not_tell_items_apart_reads_more_of_them() {
        let array = |last| Value::array([vec![Value::Null; 9], vec![last]].concat());
        let nested = |last| (0..3).fold(last, |item, _| Value::array(vec![item]));
        let wide = |last| {
            let mut fields = Object::default();
            for at in 0..64 {
                fields.insert(at.to_string().as_str().into(), Value::Null);
            }
            fields.insert("last".into(), last);
            Value::object(fields)
        };
        let kinds: [(&dyn Fn(Value) -> Value, u32); 3] =
            [(&array, 200), (&nested, 200), (&wide, 5000)];
        for (kind, most) in kinds {
            let items = |from: i32| (from..from + 1000).map(|i| kind(Value::number(f64::from(i))));
            let from = Value::array(items(500).collect());
            let without = Value::array(items(0).collect());
            let mut task = Subtracting::begin(&[Value::Null, from, without]).unwrap();
            let mut pauses = 0;
            let kept = loop {
                if let Some(answer) = task.run(&mut 1000) {
                    break answer.unwrap_or_else(|_| unreachable!());
                }
                pauses += 1;
            };
            assert!(kept.equals(&Value::array(items(1000).take(500).collect())));
            assert!(pauses < most, "{pauses}");
        }
    }

    #[test]
    fn a_table_that_tells_items_apart_is_not_filled_again() {
        let large = Value::array(
            (0..16)
                .map(|i| Value::array(vec![Value::Null; i]))
                .collect(),
        );
        let item = |i: u32| Value::array(vec![Value::number(f64::from(i)), large.clone()]);
        let number = |i: u32| Value::number(f64::from(i));
        let mixed = |i: u32| {
            if i % 2 == 0 {
                item(i % 1000)
            } else {
                number(i)
            }
        };
        for (from, without, kept) in [
            ((0..10000).map(item).collect(), vec![item(10000)], 10000),
            (
                (0..10000).map(|i| item(i % 100)).collect(),
                (0..100).map(item).collect(),
                0,
            ),
            (
                (0..10000).map(mixed).collect(),
                (0..1000).map(item).collect(),
                5000,
            ),
            (
                (0..10000).map(|i| Value::array(vec![number(i)])).collect(),
                (0..8000).map(item).collect(),
                10000,
            ),
        ] {
            let args = [Value::Null, Value::array(from), Value::array(without)];
            let mut task = Subtracting::begin(&args).unwrap();
            let answer = task.run(&mut { u64::MAX }).unwrap();
            assert!(matches!(answer, Ok(Value::Array(items)) if items.len() == kept));
            assert!(
                task.digests
                    .is_some_and(|digests| digests.reach != Digests::DEEPER)
            );
        }
    }

    #[test]
    fn a_chain_goes_past_its_last_match_once() {
        let mut digests = Digests::fitting(3).unwrap();
        for at in (0..3).rev() {
            digests.push(at, 0);
        }
        for (matched, order) in [
            (0, [1, 2, 3]),
            (1, [1, 2, 3]),
            (2, [2, 1, 3]),
            (3, [3, 1, 2]),
        ] {
            digests.matched = matched;
            let first = digests.head(0);
            let second = digests.after(first);
            let third = digests.after(second);
            assert_eq!([first, second, third], order);
            assert_eq!(digests.after(third), 0);
        }
    }

    #[test]
    fn an_array_search_with_one_match_builds_little_of_its_table() {
        let item = |at: u32| Value::array(vec![Value::number(f64::from(at)); 8]);
        let needle: Vec<Value> = (0..1000).map(item).collect();
        let items = Value::array([needle.clone(), vec![Value::Null; 1000]].concat());
        let mut task = Indexing::list(&items, &Value::array(needle)).unwrap();
        assert!(task.run(&mut { u64::MAX }, usize::MAX).is_some());
        let Within::List(search) = task.within else {
            unreachable!()
        };
        let cost = search.borders.cost;
        assert!(cost * Digests::WORTH < search.worked + 100, "{cost}");
    }

    /// All the items share a digest, and only the first tells a match apart.
    #[test]
    fn what_the_table_keeps_is_compared_from_its_start() {
        let item = |last: f64| {
            let mut items = vec![Value::Null; 8];
            items.push(Value::number(last));
            Value::array(items)
        };
        let list = |rest: usize| {
            let same = item(1.0);
            let rest = std::iter::repeat_n(same, rest);
            Value::array(std::iter::once(item(0.0)).chain(rest).collect())
        };
        let mut task = Indexing::list(&list(2000), &list(999)).unwrap();
        assert!(task.run(&mut { u64::MAX }, usize::MAX).is_some());
        let Within::List(search) = task.within else {
            unreachable!()
        };
        assert_eq!(search.borders.lengths.len(), 1000);
        assert!(search.worked < 100_000, "{}", search.worked);
    }

    /// The first item differs from what the needle has there, which their
    /// digests do not tell, and the next one takes long to compare.
    #[test]
    fn an_array_search_fails_a_match_at_its_cheapest_item() {
        let item = |last| Value::array([vec![Value::Null; 8], vec![last]].concat());
        let long = || item(Value::array(vec![Value::Null; 1000]));
        let first = item(Value::True);
        let items = [vec![first.clone()], vec![long(); 1000]].concat();
        let needle = Value::array(vec![first, long()]);
        let mut task = Indexing::list(&Value::array(items), &needle).unwrap();
        assert!(task.run(&mut { u64::MAX }, usize::MAX).is_some());
        let Within::List(search) = task.within else {
            unreachable!()
        };
        assert!(search.borders.digested);
        assert!(search.worked < 100_000, "{}", search.worked);
    }

    #[test]
    fn a_table_that_goes_on_with_digests_keeps_what_it_has() {
        let numbers = (0..1000).map(|i| Value::number(f64::from(i)));
        let last = Value::array(vec![Value::Null]);
        let needle: Vec<Value> = numbers.chain([last]).collect();
        let items = Value::array([needle.clone(), needle.clone()].concat());
        let mut task = Indexing::list(&items, &Value::array(needle)).unwrap();
        assert!(task.run(&mut { u64::MAX }, usize::MAX).is_some());
        let Within::List(search) = task.within else {
            unreachable!()
        };
        assert_eq!(search.borders.lengths.len(), 1001);
        assert!(search.borders.cost < 100, "{}", search.borders.cost);
    }

    #[test]
    fn a_nested_array_search_skips_the_table_when_memory_is_tight() {
        let zero = Value::array(vec![Value::number(0.0)]);
        let one = Value::array(vec![Value::number(1.0)]);
        let plain = Value::number(1.0);
        for (needle, items, kept_len) in [
            (
                vec![zero.clone(), zero.clone(), one.clone()],
                vec![zero.clone(); 256],
                0,
            ),
            (
                vec![plain.clone(), plain.clone(), zero.clone(), one],
                vec![plain.clone(), plain, zero.clone(), zero]
                    .into_iter()
                    .cycle()
                    .take(256)
                    .collect(),
                2,
            ),
        ] {
            let items = Value::array(items);
            let needle = Value::array(needle);
            let meter = Arc::new(Meter::limited(2048));
            let _installed = meter::install(&meter);
            let mut task = Indexing::list(&items, &needle).unwrap();
            let found = task.run(&mut { u64::MAX }, usize::MAX).unwrap();
            assert!(found.is_ok_and(|found| found.equals(&Value::array(Vec::new()))));
            let Within::List(search) = task.within else {
                unreachable!()
            };
            assert!(!search.borders.digested && search.borders.lengths.len() == kept_len);
            assert!(!meter.exceeded());
        }
    }

    #[test]
    fn array_subtraction_keeps_what_comparing_every_pair_does() {
        let literal = |text| Value::Number(Number::literal(text));
        let array = |items: &[Value]| Value::array(items.to_vec());
        let object = |fields: &[(&str, Value)]| {
            let mut object = Object::default();
            for (key, value) in fields {
                object.insert((*key).into(), value.clone());
            }
            Value::object(object)
        };
        let nan = array(&[Value::number(f64::NAN)]);
        let long = |middle: &str| Value::string(["x".repeat(99), "y".repeat(99)].join(middle));
        let nine = |last| [vec![Value::Null; 8], vec![last]].concat();
        let scalars = [
            Value::Null,
            Value::False,
            Value::True,
            Value::number(0.0),
            Value::number(-0.0),
            literal("-0"),
            literal("0.0"),
            Value::number(1.0),
            literal("1"),
            literal("1.00000000000000000001"),
            Value::number(1e20),
            literal("100000000000000000001"),
            literal("100000000000000000002"),
            literal("1e1000"),
            literal("1e1001"),
            Value::number(f64::NAN),
            Value::string(""),
            Value::string("1"),
            long("a"),
            long("b"),
        ];
        let mut values = scalars.to_vec();
        values.extend(scalars.iter().map(|item| array(std::slice::from_ref(item))));
        values.extend(scalars.iter().map(|item| array(&nine(item.clone()))));
        values.extend(scalars.iter().map(|item| object(&[("a", item.clone())])));
        for keys in [
            ["a", "b", "c", "d", "e", "f", "g", "h", "i"],
            ["i", "h", "g", "f", "e", "d", "c", "b", "a"],
        ] {
            let wide = |item: &Value| object(&keys.map(|key| (key, item.clone())));
            values.extend(scalars.iter().map(wide));
        }
        for last in [Value::Null, Value::True] {
            let mut fields = Object::default();
            for at in 0..64 {
                fields.insert(at.to_string().as_str().into(), Value::Null);
            }
            fields.insert("last".into(), last);
            values.push(Value::object(fields));
        }
        let deep = |item: &Value| array(&[array(&[array(std::slice::from_ref(item))])]);
        values.extend(scalars.iter().map(deep));
        values.extend([
            nan.clone(),
            nan,
            array(&[]),
            object(&[]),
            object(&[("a", Value::Null), ("b", Value::True)]),
            object(&[("b", Value::True), ("a", Value::Null)]),
            object(&[("a", Value::True), ("b", Value::Null)]),
        ]);
        let subtract = |from: &[Value], without: &[Value], budget: u64, worked, again| {
            let args = [Value::Null, array(from), array(without)];
            let mut task = Subtracting::begin(&args).unwrap();
            task.worked = worked;
            loop {
                if let Some(answer) = task.run(&mut { budget }) {
                    break format!("{:?}", answer.unwrap_or_else(|_| unreachable!()));
                }
                if again {
                    task.worked = worked;
                }
            }
        };
        for step in 1..=values.len() {
            let without: Vec<Value> = values.iter().step_by(step).cloned().collect();
            let keeping = |from: &[Value]| {
                let kept = from
                    .iter()
                    .filter(|item| !without.iter().any(|other| item.equals(other)));
                format!("{:?}", Value::array(kept.cloned().collect()))
            };
            for (budget, worked, again) in [
                (1, 0, false),
                (5, 0, false),
                (5, without.len() as u64, false),
                (u64::MAX, 0, false),
                (1, u64::MAX / 2, false),
                (5, u64::MAX / 2, false),
                (1, u64::MAX / 2, true),
                (5, u64::MAX / 2, true),
            ] {
                assert_eq!(
                    subtract(&values, &without, budget, worked, again),
                    keeping(&values)
                );
            }
            for item in values.chunks(1) {
                assert_eq!(subtract(item, &without, 5, 0, false), keeping(item));
            }
        }
    }
}
