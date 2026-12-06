// Adapted from liblzma 5.8.1 (src/liblzma/common/string_conversion.c).
// https://github.com/tukaani-project/xz/tree/v5.8.1
// Licensed under 0BSD. See licenses/third_party/xz.txt.

use super::super::lzma::{MatchFinder, Mode, Options, size_text};
use super::filter::{Bcj, Named, Spec, is_valid};

const NAME_LEN_MAX: usize = 11;
const FILTERS_MAX: usize = 4;
const DEFAULT_PRESET: u32 = 6;
const DICT_MIN: u32 = 4096;
const DICT_MAX: u32 = (1 << 30) + (1 << 29);
const EMPTY: &str = "Empty string is not allowed, try '6' if a default value is needed";
const BAD_PRESET: &str = "Unsupported preset";
const BAD_FLAG: &str = "Unsupported flag in the preset";
const TOO_MANY: &str = "The maximum number of filters is four";
const NO_NAME: &str = "Filter name is missing";
const BAD_NAME: &str = "Unknown filter name";
const NOT_XZ: &str = "This filter cannot be used in the .xz format";
const BAD_CHAIN: &str = "Invalid filter chain ('lzma2' missing at the end?)";
const PAIRS: &str = "Options must be 'name=value' pairs separated with commas";
const BAD_OPTION: &str = "Unknown option name";
const NO_VALUE: &str = "Option value cannot be empty";
const BAD_VALUE: &str = "Invalid option value";
const NOT_A_NUMBER: &str = "Value is not a non-negative decimal integer";
const OUT_OF_RANGE: &str = "Value out of range";
const NO_SUFFIX: &str = "This option does not support any multiplier suffixes";
const BAD_SUFFIX: &str = "Invalid multiplier suffix (KiB, MiB, or GiB)";
const LC_LP: &str = "The sum of lc and lp must not exceed 4";
/// The converters in the order liblzma lists them.
const LISTED: [Bcj; 8] = [
    Bcj::X86,
    Bcj::Arm,
    Bcj::ArmThumb,
    Bcj::Arm64,
    Bcj::RiscV,
    Bcj::PowerPc,
    Bcj::Ia64,
    Bcj::Sparc,
];

/// Why a filter string is refused: how far into it liblzma had read, and
/// what it says.
pub(super) type Refused = (usize, &'static str);

/// What an option's value is read as.
#[derive(Clone, Copy)]
enum Kind {
    Preset,
    Mode,
    Finder,
    /// A number between two bounds, which takes a KiB, MiB or GiB suffix
    /// when `bytes`.
    Number {
        min: u32,
        max: u32,
        bytes: bool,
    },
}

enum Value {
    Preset(u32, bool),
    Mode(Mode),
    Finder(MatchFinder),
    Number(u32),
}

const fn plain(min: u32, max: u32) -> Kind {
    Kind::Number {
        min,
        max,
        bytes: false,
    }
}

const LZMA: [(&str, Kind); 9] = [
    ("preset", Kind::Preset),
    (
        "dict",
        Kind::Number {
            min: DICT_MIN,
            max: DICT_MAX,
            bytes: true,
        },
    ),
    ("lc", plain(0, 4)),
    ("lp", plain(0, 4)),
    ("pb", plain(0, 4)),
    ("mode", Kind::Mode),
    ("nice", plain(2, 273)),
    ("mf", Kind::Finder),
    ("depth", plain(0, u32::MAX)),
];
const BCJ: [(&str, Kind); 1] = [(
    "start",
    Kind::Number {
        min: 0,
        max: u32::MAX,
        bytes: true,
    },
)];
const DELTA: [(&str, Kind); 1] = [("dist", plain(1, 256))];

/// A preset's digit and the flags after it, up to `end`.
fn preset(text: &[u8], at: &mut usize, end: usize) -> Result<(u32, bool), Refused> {
    if !text[*at].is_ascii_digit() {
        return Err((*at, BAD_PRESET));
    }
    let level = u32::from(text[*at] - b'0');
    let mut extreme = false;
    *at += 1;
    while *at < end {
        if text[*at] != b'e' {
            return Err((*at, BAD_FLAG));
        }
        extreme = true;
        *at += 1;
    }
    Ok((level, extreme))
}

/// A number from `at` to `end`, digits and then a suffix where the
/// option takes one, held to the option's bounds. A refusal points at
/// the number, or at the suffix when that is what is wrong.
fn number(text: &[u8], at: usize, end: usize, bounds: (u32, u32, bool)) -> Result<u32, Refused> {
    let (min, max, bytes) = bounds;
    if !text[at].is_ascii_digit() {
        return Err((at, NOT_A_NUMBER));
    }
    let mut p = at;
    let mut value: u32 = 0;
    while p < end && text[p].is_ascii_digit() {
        value = value
            .checked_mul(10)
            .and_then(|value| value.checked_add(u32::from(text[p] - b'0')))
            .ok_or((at, OUT_OF_RANGE))?;
        p += 1;
    }
    if p < end {
        let suffix = p;
        if !bytes {
            return Err((suffix, NO_SUFFIX));
        }
        let shift = match text[p] {
            b'k' | b'K' => 10,
            b'm' | b'M' => 20,
            b'g' | b'G' => 30,
            _ => return Err((suffix, BAD_SUFFIX)),
        };
        p += 1;
        if p < end && text[p] == b'i' {
            p += 1;
        }
        if p < end && text[p] == b'B' {
            p += 1;
        }
        if p < end {
            return Err((suffix, BAD_SUFFIX));
        }
        if value > u32::MAX >> shift {
            return Err((at, OUT_OF_RANGE));
        }
        value <<= shift;
    }
    if !(min..=max).contains(&value) {
        return Err((at, OUT_OF_RANGE));
    }
    Ok(value)
}

/// One filter's options, `name=value` pairs between commas up to `end`,
/// each known to `map` and handed to `set` in the order typed.
fn options(
    text: &[u8],
    at: &mut usize,
    end: usize,
    map: &[(&'static str, Kind)],
    mut set: impl FnMut(&'static str, Value),
) -> Result<(), Refused> {
    while *at < end {
        if text[*at] == b',' {
            *at += 1;
            continue;
        }
        let pair_end = (*at..end).find(|&i| text[i] == b',').unwrap_or(end);
        let equals = (*at..pair_end).find(|&i| text[i] == b'=');
        let Some(equals) = equals.filter(|&equals| equals != *at) else {
            return Err((*at, PAIRS));
        };
        let typed = &text[*at..equals];
        let &(name, kind) = map
            .iter()
            .find(|(name, _)| name.as_bytes() == typed)
            .ok_or((*at, BAD_OPTION))?;
        *at = equals + 1;
        if *at == pair_end {
            return Err((*at, NO_VALUE));
        }
        let value = &text[*at..pair_end];
        let value = match kind {
            Kind::Preset => {
                let (level, extreme) = preset(text, at, pair_end)?;
                Value::Preset(level, extreme)
            }
            Kind::Mode => Value::Mode(match value {
                b"fast" => Mode::Fast,
                b"normal" => Mode::Normal,
                _ => return Err((*at, BAD_VALUE)),
            }),
            Kind::Finder => Value::Finder(MatchFinder::named(value).ok_or((*at, BAD_VALUE))?),
            Kind::Number { min, max, bytes } => {
                Value::Number(number(text, *at, pair_end, (min, max, bytes))?)
            }
        };
        set(name, value);
        *at = pair_end;
    }
    Ok(())
}

/// The filter at `at`, its name and options ending at `end`; `all` takes
/// LZMA1, which no .xz block holds.
fn filter(text: &[u8], at: &mut usize, end: usize, all: bool) -> Result<Named, Refused> {
    let start = *at;
    let name_end = (start..end)
        .find(|&i| matches!(text[i], b':' | b'='))
        .unwrap_or(end);
    let name = &text[start..name_end];
    let options_start = (name_end + 1).min(end);
    let lzma = matches!(name, b"lzma1" | b"lzma2");
    if name.len() > NAME_LEN_MAX {
        return Err((start, BAD_NAME));
    }
    if lzma {
        if name == b"lzma1" && !all {
            return Err((start, NOT_XZ));
        }
        *at = options_start;
        let mut coder = Options::preset(DEFAULT_PRESET, false);
        options(text, at, end, &LZMA, |option, value| {
            match (option, value) {
                (_, Value::Preset(level, extreme)) => coder = Options::preset(level, extreme),
                (_, Value::Mode(mode)) => coder.mode = mode,
                (_, Value::Finder(finder)) => coder.finder = finder,
                ("dict", Value::Number(value)) => coder.dict_size = value,
                ("lc", Value::Number(value)) => coder.lc = value,
                ("lp", Value::Number(value)) => coder.lp = value,
                ("pb", Value::Number(value)) => coder.pb = value,
                ("nice", Value::Number(value)) => coder.nice_len = value,
                (_, Value::Number(value)) => coder.depth = value,
            }
        })?;
        if coder.lc + coder.lp > 4 {
            return Err((*at, LC_LP));
        }
        return Ok(if name == b"lzma1" {
            Named::Lzma1(coder)
        } else {
            Named::Lzma2(coder)
        });
    }
    let named = std::str::from_utf8(name).ok();
    if name == b"delta" {
        *at = options_start;
        let mut distance = 1;
        options(text, at, end, &DELTA, |_, value| {
            if let Value::Number(value) = value {
                distance = value;
            }
        })?;
        return Ok(Named::Delta(distance));
    }
    let bcj = named.and_then(Bcj::named).ok_or((start, BAD_NAME))?;
    *at = options_start;
    let mut offset = 0;
    options(text, at, end, &BCJ, |_, value| {
        if let Value::Number(value) = value {
            offset = value;
        }
    })?;
    Ok(Named::Bcj(bcj, offset))
}

/// liblzma's lzma_str_to_filters: a preset (`6`, `-9e`) or a chain of
/// filters between spaces or `--`, each `name`, `name:options` or
/// `name=options`. `all` takes LZMA1 too.
pub(super) fn chain(text: &[u8], all: bool) -> Result<Vec<Named>, Refused> {
    let spaces = |at: usize| text[at..].iter().take_while(|&&byte| byte == b' ').count();
    let digit = |at: usize| text.get(at).is_some_and(u8::is_ascii_digit);
    let mut at = spaces(0);
    if at == text.len() {
        return Err((at, EMPTY));
    }
    if digit(at) || (text[at] == b'-' && digit(at + 1)) {
        if text[at] == b'-' {
            at += 1;
        }
        let end = match text[at..].iter().position(|&byte| byte == b' ') {
            Some(space) => {
                if text[at + space..].iter().any(|&byte| byte != b' ') {
                    return Err((at, BAD_PRESET));
                }
                at + space
            }
            None => text.len(),
        };
        let (level, extreme) = preset(text, &mut at, end)?;
        return Ok(vec![Named::Lzma2(Options::preset(level, extreme))]);
    }
    let mut filters = Vec::new();
    loop {
        if filters.len() == FILTERS_MAX {
            return Err((at, TOO_MANY));
        }
        if text[at..].starts_with(b"--") {
            at += 2;
        }
        let mut end = at;
        while end < text.len() && text[end] != b' ' && !text[end..].starts_with(b"--") {
            end += 1;
        }
        if end == at {
            return Err((at, NO_NAME));
        }
        filters.push(filter(text, &mut at, end, all)?);
        at += spaces(at);
        if at == text.len() {
            break;
        }
    }
    let specs: Vec<Spec> = filters.iter().map(Named::spec).collect();
    if !is_valid(&specs) {
        return Err((at, BAD_CHAIN));
    }
    Ok(filters)
}

/// liblzma's lzma_str_list_filters for the encoders an .xz takes: each
/// filter on a line with its options and the values each takes.
pub(super) fn listing() -> String {
    let mut out = String::new();
    let mut line = |name: &str, map: &[(&str, Kind)]| {
        out.push_str(name);
        for (index, (option, kind)) in map.iter().enumerate() {
            out.push(if index == 0 { ':' } else { ',' });
            out.push_str(option);
            out.push_str("=<");
            out.push_str(&match *kind {
                Kind::Preset => "0-9[e]".to_owned(),
                Kind::Mode => "fast|normal".to_owned(),
                Kind::Finder => "hc3|hc4|bt2|bt3|bt4".to_owned(),
                Kind::Number {
                    min,
                    max,
                    bytes: true,
                } => format!("{}-{}", size_text(min), size_text(max)),
                Kind::Number { min, max, .. } => format!("{min}-{max}"),
            });
            out.push('>');
        }
        out.push('\n');
    };
    line("lzma2", &LZMA);
    for bcj in LISTED {
        line(bcj.name(), &BCJ);
    }
    line("delta", &DELTA);
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    fn text(input: &str, all: bool) -> Result<String, Refused> {
        chain(input.as_bytes(), all).map(|filters| {
            let texts: Vec<String> = filters.iter().map(Named::text).collect();
            texts.join(" ")
        })
    }

    fn lzma2(options: &str) -> String {
        text(&format!("lzma2:{options}"), false).expect("a chain")
    }

    #[test]
    fn a_string_is_a_preset_or_filters_between_spaces_or_dashes() {
        let six = "--lzma2=dict=8MiB,lc=3,lp=0,pb=2,mode=normal,nice=64,mf=bt4,depth=0";
        let small = "--lzma2=dict=64KiB,lc=3,lp=0,pb=2,mode=normal,nice=64,mf=bt4,depth=0";
        let preset = |level, extreme| Options::preset(level, extreme).chain(true);
        for (input, expected) in [
            ("lzma2", six.to_owned()),
            ("lzma2:", six.to_owned()),
            ("lzma2:,,", six.to_owned()),
            ("lzma2:dict=64KiB", small.to_owned()),
            (
                "lzma2=dict=64KiB,nice=20",
                small.replace("nice=64", "nice=20"),
            ),
            (
                "--delta=dist=2 --lzma2=dict=64KiB",
                format!("--delta=dist=2 {small}"),
            ),
            (
                "delta:dist=2--lzma2:dict=64KiB",
                format!("--delta=dist=2 {small}"),
            ),
            (
                "  delta:dist=2   lzma2:dict=64KiB  ",
                format!("--delta=dist=2 {small}"),
            ),
            (
                "x86 arm64:start=4096 delta lzma2:preset=3e",
                format!(
                    "--x86 --arm64=start=4KiB --delta=dist=1 {}",
                    preset(3, true)
                ),
            ),
            ("x86:start=4k lzma2", format!("--x86=start=4KiB {six}")),
            ("9e", preset(9, true)),
            ("-3", preset(3, false)),
            (" -0e  ", preset(0, true)),
            ("6ee", preset(6, true)),
            ("6", six.to_owned()),
        ] {
            assert_eq!(text(input, false), Ok(expected), "{input}");
        }
        assert_eq!(
            text("lzma1:dict=64KiB", true),
            Ok(small.replace("lzma2", "lzma1"))
        );
        assert_eq!(
            text("delta lzma1", true),
            Ok(format!("--delta=dist=1 {}", six.replace("lzma2", "lzma1")))
        );
    }

    #[test]
    fn an_option_is_read_as_liblzma_reads_it() {
        assert_eq!(lzma2("preset=9e,dict=64KiB"), {
            let mut options = Options::preset(9, true);
            options.dict_size = 1 << 16;
            options.chain(true)
        });
        assert_eq!(
            lzma2("dict=64KiB,preset=9e"),
            Options::preset(9, true).chain(true)
        );
        for size in ["64KiB", "64k", "64K", "64KB", "64Ki", "65536"] {
            assert!(
                lzma2(&format!("dict={size}")).starts_with("--lzma2=dict=64KiB,"),
                "{size}"
            );
        }
        assert_eq!(
            lzma2("lc=0,lp=4,pb=0,mode=fast,nice=2,mf=bt2,depth=4294967295"),
            "--lzma2=dict=8MiB,lc=0,lp=4,pb=0,mode=fast,nice=2,mf=bt2,depth=4294967295"
        );
        assert!(lzma2("dict=1536MiB").starts_with("--lzma2=dict=1536MiB,"));
        assert!(lzma2("dict=4096").starts_with("--lzma2=dict=4KiB,"));
    }

    #[test]
    fn a_refusal_points_where_liblzma_had_read_to() {
        for (input, at, why) in [
            ("", 0, EMPTY),
            ("   ", 3, EMPTY),
            ("-", 0, BAD_NAME),
            ("--", 2, NO_NAME),
            ("lzma2--", 7, NO_NAME),
            ("lzma2 -- x86", 8, NO_NAME),
            ("6x", 1, BAD_FLAG),
            ("66", 1, BAD_FLAG),
            ("-6-", 2, BAD_FLAG),
            ("6 x", 0, BAD_PRESET),
            ("bogus", 0, BAD_NAME),
            ("delta bogus lzma2", 6, BAD_NAME),
            ("averyveryverylongname", 0, BAD_NAME),
            (":dict=1MiB", 0, BAD_NAME),
            ("LZMA2", 0, BAD_NAME),
            ("lzma1", 0, NOT_XZ),
            ("lzma2 lzma2", 11, BAD_CHAIN),
            ("lzma2 delta", 11, BAD_CHAIN),
            ("lzma2 x86", 9, BAD_CHAIN),
            ("delta", 5, BAD_CHAIN),
            ("delta delta delta delta lzma2", 24, TOO_MANY),
            ("lzma2:dict", 6, PAIRS),
            ("lzma2:=1", 6, PAIRS),
            ("lzma2:dict=", 11, NO_VALUE),
            ("lzma2:bogus=1", 6, BAD_OPTION),
            ("lzma2:averyveryverylongname=1", 6, BAD_OPTION),
            ("x86:bogus=1 lzma2", 4, BAD_OPTION),
            ("lzma2:dict=1", 11, OUT_OF_RANGE),
            ("lzma2:dict=4GiB", 11, OUT_OF_RANGE),
            ("lzma2:dict=2GiB", 11, OUT_OF_RANGE),
            ("lzma2:dict=99999999999", 11, OUT_OF_RANGE),
            ("lzma2:dict=4294967296", 11, OUT_OF_RANGE),
            ("lzma2:dict=4294967295", 11, OUT_OF_RANGE),
            ("lzma2:lc=5", 9, OUT_OF_RANGE),
            ("delta:dist=0 lzma2", 11, OUT_OF_RANGE),
            ("delta:dist=257 lzma2", 11, OUT_OF_RANGE),
            ("lzma2:dict=max", 11, NOT_A_NUMBER),
            ("lzma2:dict=x", 11, NOT_A_NUMBER),
            ("lzma2:dict=64Kb", 13, BAD_SUFFIX),
            ("lzma2:dict=64KiBx", 13, BAD_SUFFIX),
            ("lzma2:dict=64x", 13, BAD_SUFFIX),
            ("lzma2:lc=1k", 10, NO_SUFFIX),
            ("delta:dist=1k lzma2", 12, NO_SUFFIX),
            ("lzma2:lc=3,lp=2", 15, LC_LP),
            ("lzma2:lp=2 ", 10, LC_LP),
            ("delta lzma2:lp=2 x86", 16, LC_LP),
            ("lzma2:mode=slow", 11, BAD_VALUE),
            ("lzma2:mode=averyveryverylong", 11, BAD_VALUE),
            ("lzma2:mf=bt9,dict=1", 9, BAD_VALUE),
            ("lzma2:preset=x", 13, BAD_PRESET),
            ("lzma2:preset=6x", 14, BAD_FLAG),
        ] {
            assert_eq!(text(input, false), Err((at, why)), "{input:?}");
        }
        assert_eq!(text("lzma1 lzma2", true), Err((11, BAD_CHAIN)));
    }

    #[test]
    fn the_listing_is_each_encoder_and_what_its_options_take() {
        assert_eq!(
            listing(),
            "lzma2:preset=<0-9[e]>,dict=<4KiB-1536MiB>,lc=<0-4>,lp=<0-4>,pb=<0-4>,\
             mode=<fast|normal>,nice=<2-273>,mf=<hc3|hc4|bt2|bt3|bt4>,depth=<0-4294967295>\n\
             x86:start=<0-4294967295>\n\
             arm:start=<0-4294967295>\n\
             armthumb:start=<0-4294967295>\n\
             arm64:start=<0-4294967295>\n\
             riscv:start=<0-4294967295>\n\
             powerpc:start=<0-4294967295>\n\
             ia64:start=<0-4294967295>\n\
             sparc:start=<0-4294967295>\n\
             delta:dist=<1-256>\n"
        );
    }
}
