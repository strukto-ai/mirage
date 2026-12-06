// Adapted from XZ Utils 5.8.1 (src/xz/args.c and src/xz/coder.c).
// https://github.com/tukaani-project/xz/tree/v5.8.1
// Licensed under 0BSD. See licenses/third_party/xz.txt.

use super::super::lzma::{MEMUSAGE_BASE, MatchFinder, Mode, Options, decoder_usage};
use super::filter::{Bcj, Named, Spec, is_valid};
use super::strings;

const DICT_MIN: u64 = 4096;
const DICT_MAX: u64 = (1 << 30) + (1 << 29);
const NICE_MIN: u64 = 2;
const NICE_MAX: u64 = 273;
const DISTANCE_MAX: u64 = 256;
const FILTERS_MAX: usize = 4;
const DEFAULT_PRESET: u32 = 6;
/// The chains `--filters1` to `--filters9` set, beside the default one.
const NUMBERED: usize = 9;
/// The largest value an .xz file stores, and `--block-size` takes.
const VLI_MAX: u64 = u64::MAX / 2;
/// The largest block liblzma's threaded encoder takes, one for each of
/// the most threads it runs.
const BLOCK_SIZE_MAX: u64 = u64::MAX / 16384;
const BLOCK_SIZE_MIN: u64 = 1 << 20;
const PAIRS: &str = "Options must be 'name=value' pairs separated with commas";
const SUFFIXES: &str = "Valid suffixes are 'KiB' (2^10), 'MiB' (2^20), and 'GiB' (2^30).";
const TOO_MANY: &str = "Maximum number of filters is four";
const LZMA_ONLY: &str = "The .lzma format supports only the LZMA1 filter";
const NO_LZMA1: &str = "LZMA1 cannot be used with the .xz format";
const BAD_CHAIN: &str = "Unsupported filter chain or filter options";
const LIST_IGNORED: &str = "--block-list is ignored unless compressing to the .xz format";
const ZERO_NOT_LAST: &str = "0 can only be used as the last element in --block-list";

/// The lines xz refuses with, each without the program's name before it
/// and one character per byte.
pub(in crate::utils::compress) type Refusal = Vec<String>;

fn shown(bytes: &[u8]) -> String {
    bytes.iter().map(|&byte| char::from(byte)).collect()
}

/// A number as xz reads one: decimal digits past blanks, an optional
/// multiplier (`k`, `M` or `G`, alone or before `i`, `B` or `iB`), or
/// `max` for the most the option takes; it saturates rather than wraps.
fn number(name: &str, value: &[u8], min: u64, max: u64) -> Result<u64, Refusal> {
    let value = &value[value
        .iter()
        .take_while(|byte| matches!(byte, b' ' | b'\t'))
        .count()..];
    if value == b"max" {
        return Ok(max);
    }
    let digits = value.iter().take_while(|b| b.is_ascii_digit()).count();
    if digits == 0 {
        return Err(vec![format!(
            "{}: Value is not a non-negative decimal integer",
            shown(value)
        )]);
    }
    let mut result = value[..digits].iter().fold(0u64, |total, digit| {
        total
            .saturating_mul(10)
            .saturating_add(u64::from(digit - b'0'))
    });
    let suffix = &value[digits..];
    if let Some((letter, tail)) = suffix.split_first() {
        let shift = match letter.to_ascii_lowercase() {
            b'k' => Some(10),
            b'm' => Some(20),
            b'g' => Some(30),
            _ => None,
        };
        let Some(shift) = shift.filter(|_| matches!(tail, b"" | b"i" | b"B" | b"iB")) else {
            return Err(vec![
                format!("{}: Invalid multiplier suffix", shown(suffix)),
                SUFFIXES.to_owned(),
            ]);
        };
        result = if result > u64::MAX >> shift {
            u64::MAX
        } else {
            result << shift
        };
    }
    if !(min..=max).contains(&result) {
        return Err(vec![format!(
            "Value of the option '{name}' must be in the range [{min}, {max}]"
        )]);
    }
    Ok(result)
}

/// A filter's options, `name=value` pairs between commas, each handed to
/// `set` in the order typed; a pair with no value refuses the whole text.
fn pairs(
    text: &[u8],
    mut set: impl FnMut(&[u8], &[u8]) -> Result<(), Refusal>,
) -> Result<(), Refusal> {
    for pair in text
        .split(|&byte| byte == b',')
        .filter(|pair| !pair.is_empty())
    {
        let split = pair.iter().position(|&byte| byte == b'=');
        let Some((name, value)) = split
            .map(|at| (&pair[..at], &pair[at + 1..]))
            .filter(|(_, value)| !value.is_empty())
        else {
            return Err(vec![format!("{}: {PAIRS}", shown(text))]);
        };
        set(name, value)?;
    }
    Ok(())
}

fn unnamed(name: &[u8]) -> Refusal {
    vec![format!("{}: Invalid option name", shown(name))]
}

fn unvalued(value: &[u8]) -> Refusal {
    vec![format!("{}: Invalid option value", shown(value))]
}

/// `--lzma1` or `--lzma2`'s options, read left to right over preset 6, a
/// `preset` setting every one anew.
fn lzma(text: &[u8]) -> Result<Options, Refusal> {
    let mut options = Options::preset(DEFAULT_PRESET, false);
    pairs(text, |name, value| {
        let small = |name: &str, max: u64| number(name, value, 0, max).map(|n| n as u32);
        match name {
            b"preset" => {
                let (level, extreme) = match value {
                    [level @ b'0'..=b'9'] => (level, false),
                    [level @ b'0'..=b'9', b'e'] => (level, true),
                    _ => {
                        return Err(vec![format!(
                            "Unsupported LZMA1/LZMA2 preset: {}",
                            shown(value)
                        )]);
                    }
                };
                options = Options::preset(u32::from(level - b'0'), extreme);
            }
            b"dict" => options.dict_size = number("dict", value, DICT_MIN, DICT_MAX)? as u32,
            b"lc" => options.lc = small("lc", 4)?,
            b"lp" => options.lp = small("lp", 4)?,
            b"pb" => options.pb = small("pb", 4)?,
            b"nice" => options.nice_len = number("nice", value, NICE_MIN, NICE_MAX)? as u32,
            b"depth" => options.depth = small("depth", u64::from(u32::MAX))?,
            b"mode" => {
                options.mode = match value {
                    b"fast" => Mode::Fast,
                    b"normal" => Mode::Normal,
                    _ => return Err(unvalued(value)),
                };
            }
            b"mf" => options.finder = MatchFinder::named(value).ok_or_else(|| unvalued(value))?,
            _ => return Err(unnamed(name)),
        }
        Ok(())
    })?;
    if options.lc + options.lp > 4 {
        return Err(vec!["The sum of lc and lp must not exceed 4".to_owned()]);
    }
    Ok(options)
}

/// A branch converter's options: `start`, the offset its input begins at.
fn start(text: &[u8]) -> Result<u32, Refusal> {
    let mut start = 0;
    pairs(text, |name, value| {
        if name != b"start" {
            return Err(unnamed(name));
        }
        start = number("start", value, 0, u64::from(u32::MAX))? as u32;
        Ok(())
    })?;
    Ok(start)
}

/// `--delta`'s options: `dist`, how far back the byte it subtracts is.
fn distance(text: &[u8]) -> Result<u32, Refusal> {
    let mut distance = 1;
    pairs(text, |name, value| {
        if name != b"dist" {
            return Err(unnamed(name));
        }
        distance = number("dist", value, 1, DISTANCE_MAX)? as u32;
        Ok(())
    })?;
    Ok(distance)
}

/// xz's four lines for a `--filters` string liblzma refuses: the option,
/// the string, a caret under where liblzma had read to, and why.
fn pointed(option: &str, text: &[u8], refused: strings::Refused) -> Refusal {
    let (at, why) = refused;
    vec![
        format!("Error in --{option}=FILTERS option:"),
        shown(text),
        format!("{}^", " ".repeat(at)),
        why.to_owned(),
    ]
}

/// One entry of `--block-list`: the input a block takes before the next
/// one starts, the most a u64 holds for the rest of it, and the chain
/// that codes the block.
#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub(super) struct Span {
    size: u64,
    chain: usize,
}

/// `--block-list`'s entries, and the chains it names: an entry's own, or
/// the default one for an entry that names none, an empty one included.
fn block_list(text: &[u8]) -> Result<(Vec<Span>, Vec<usize>), Refusal> {
    if text.first().is_none_or(|&byte| byte == b',') {
        return Err(vec![format!(
            "{}: Invalid argument to --block-list",
            shown(text)
        )]);
    }
    let parts: Vec<&[u8]> = text.split(|&byte| byte == b',').collect();
    let mut spans: Vec<Span> = Vec::new();
    let mut named = Vec::new();
    for (index, part) in parts.iter().enumerate() {
        let (chain, size) = match part {
            [digit @ b'0'..=b'9', b':', size @ ..] => {
                if size.is_empty() {
                    return Err(vec![format!(
                        "In --block-list, block size is missing after filter chain number '{}:'",
                        char::from(*digit)
                    )]);
                }
                (usize::from(digit - b'0'), size)
            }
            _ => (0, *part),
        };
        named.push(chain);
        let span = match (size.is_empty(), spans.last()) {
            (true, Some(&last)) => last,
            _ => {
                let size = number("block-list", size, 0, u64::MAX)?;
                if size == 0 && index + 1 != parts.len() {
                    return Err(vec![ZERO_NOT_LAST.to_owned()]);
                }
                Span {
                    size: if size == 0 { u64::MAX } else { size },
                    chain,
                }
            }
        };
        spans.push(span);
    }
    named.sort_unstable();
    named.dedup();
    Ok((spans, named))
}

/// What a chain is written into or read from, as far as its rules go:
/// an .xz stream, cut into blocks when `threaded`, a .lzma file, or
/// nothing at all.
#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub(in crate::utils::compress) enum Layout {
    Xz { threaded: bool },
    Lzma,
    Raw,
}

/// The chain as a decoder of what it writes knows it.
pub(super) fn specs(chain: &[Named]) -> Vec<Spec> {
    chain.iter().map(Named::spec).collect()
}

/// The memory liblzma counts an encoder of the chain as using.
pub(super) fn encoder_memory(chain: &[Named]) -> u64 {
    chain
        .iter()
        .map(Named::encoder_usage)
        .fold(MEMUSAGE_BASE, u64::saturating_add)
}

fn decoder_memory(chain: &[Named]) -> u64 {
    chain
        .iter()
        .map(|filter| filter.spec().usage(decoder_usage))
        .fold(MEMUSAGE_BASE, u64::saturating_add)
}

/// The block size liblzma's threaded encoder picks for a chain: three of
/// its LZMA2 dictionaries, a mebibyte at least; None for a chain with no
/// LZMA2.
fn block_size(chain: &[Named]) -> Option<u64> {
    chain
        .iter()
        .filter_map(|filter| match filter {
            Named::Lzma2(options) => Some((3 * u64::from(options.dict_size)).max(BLOCK_SIZE_MIN)),
            _ => None,
        })
        .max()
}

/// What the options settle: the default filter chain, a preset's when
/// none was typed since the last preset, the chains `--filters1` to
/// `--filters9` set, and where `--block-list` and `--block-size` end an
/// .xz stream's blocks.
#[derive(Clone, PartialEq, Eq, Debug)]
pub(in crate::utils::compress) struct Settled {
    pub(in crate::utils::compress) chain: Vec<Named>,
    /// The default chain was typed, not a preset's.
    pub(in crate::utils::compress) custom: bool,
    /// `--filters-help` was reached, and nothing after it read.
    pub(in crate::utils::compress) help: bool,
    numbered: [Option<Vec<Named>>; NUMBERED],
    spans: Vec<Span>,
    named: Vec<usize>,
    ignored: bool,
    block_size: u64,
}

impl Settled {
    /// A preset's chain, as no filter option leaves it.
    pub(in crate::utils::compress) fn preset(level: u32, extreme: bool, layout: Layout) -> Self {
        let options = Options::preset(level, extreme);
        Self {
            chain: vec![if layout == Layout::Lzma {
                Named::Lzma1(options)
            } else {
                Named::Lzma2(options)
            }],
            custom: false,
            help: false,
            numbered: Default::default(),
            spans: Vec::new(),
            named: vec![0],
            ignored: false,
            block_size: 0,
        }
    }

    /// The chain a number names, the default one for 0.
    pub(super) fn chain_of(&self, number: usize) -> &[Named] {
        number
            .checked_sub(1)
            .and_then(|index| self.numbered.get(index)?.as_deref())
            .unwrap_or(&self.chain)
    }

    /// The chains the run codes blocks with: the default one, or those
    /// `--block-list` names.
    fn used(&self) -> &[usize] {
        &self.named
    }

    /// Whether any block is coded with the default chain.
    pub(super) fn default_used(&self) -> bool {
        self.named.contains(&0)
    }

    /// The chain the first block is coded with.
    pub(super) fn first(&self) -> &[Named] {
        self.chain_of(self.spans.first().map_or(0, |span| span.chain))
    }

    /// The default chain as `xz -vv` shows it.
    pub(super) fn text(&self) -> String {
        let texts: Vec<String> = self.chain.iter().map(Named::text).collect();
        texts.join(" ")
    }

    /// The most memory liblzma counts an encoder of a chain in use as
    /// using.
    pub(super) fn encoder_memory(&self) -> u64 {
        let memory = |&number: &usize| encoder_memory(self.chain_of(number));
        self.used().iter().map(memory).max().unwrap_or(0)
    }

    /// The most memory liblzma counts a decoder of what a chain in use
    /// writes as using.
    pub(super) fn decoder_memory(&self) -> u64 {
        let memory = |&number: &usize| decoder_memory(self.chain_of(number));
        self.used().iter().map(memory).max().unwrap_or(0)
    }

    /// The size xz's threaded encoder cuts blocks at: `--block-size`,
    /// else the most its chains in use ask for, held to the largest
    /// block `--block-list` names.
    pub(super) fn block(&self) -> u64 {
        if self.block_size > 0 {
            return self.block_size;
        }
        let size = |&number: &usize| block_size(self.chain_of(number));
        let size = self.used().iter().filter_map(size).max().unwrap_or(0);
        match self.spans.iter().map(|span| span.size).max() {
            Some(largest) if size > largest => largest,
            _ => size,
        }
    }

    /// Where the run's blocks end, read as one thread or several do.
    pub(super) fn cuts(&self, threaded: bool) -> Cuts {
        let interval = if threaded { 0 } else { self.block_size };
        let mut cuts = Cuts {
            interval,
            spans: self.spans.clone(),
            at: 0,
            remaining: if interval > 0 { interval } else { u64::MAX },
            held: 0,
        };
        if let Some(first) = cuts.spans.first() {
            if cuts.remaining < first.size {
                cuts.held = first.size - cuts.remaining;
            } else {
                cuts.remaining = first.size;
            }
        }
        cuts
    }

    /// What xz warns of before it starts, the run going on.
    pub(in crate::utils::compress) fn warnings(&self) -> Vec<String> {
        if self.ignored {
            vec![LIST_IGNORED.to_owned()]
        } else {
            Vec::new()
        }
    }

    /// xz's refusal of the chains it is about to use in `layout`.
    pub(in crate::utils::compress) fn check(&self, layout: Layout) -> Result<(), Refusal> {
        let missing = |&&number: &&usize| {
            number > 0 && self.numbered.get(number - 1).is_none_or(Option::is_none)
        };
        if let Some(number) = self.used().iter().find(missing) {
            return Err(vec![format!(
                "filter chain {number} used by --block-list but not specified with --filters{number}="
            )]);
        }
        let has = |chain: &[Named], wanted: fn(&Named) -> bool| chain.iter().any(wanted);
        let lzma1 = |filter: &Named| matches!(filter, Named::Lzma1(_));
        match layout {
            Layout::Lzma if !matches!(self.chain.as_slice(), [Named::Lzma1(_)]) => {
                return Err(vec![LZMA_ONLY.to_owned()]);
            }
            Layout::Xz { .. } if self.default_used() && has(&self.chain, lzma1) => {
                return Err(vec![NO_LZMA1.to_owned()]);
            }
            Layout::Xz { threaded: true } if self.block_size == 0 => {
                let sizeless = |&&number: &&usize| block_size(self.chain_of(number)).is_none();
                if let Some(number) = self.used().iter().find(sizeless) {
                    return Err(vec![format!(
                        "Unsupported options in filter chain {number}"
                    )]);
                }
            }
            _ => {}
        }
        let unfit = |&number: &usize| !is_valid(&specs(self.chain_of(number)));
        let oversized = layout == Layout::Xz { threaded: true } && self.block() > BLOCK_SIZE_MAX;
        if self.used().iter().any(unfit) || oversized {
            return Err(vec![BAD_CHAIN.to_owned()]);
        }
        Ok(())
    }
}

/// Where xz ends each block of an .xz stream as it reads its input, and
/// the chain that codes the block it is in: `--block-size`'s interval
/// where one thread codes, and `--block-list`'s entries, the last one
/// over again once the list runs out.
pub(super) struct Cuts {
    interval: u64,
    spans: Vec<Span>,
    at: usize,
    remaining: u64,
    held: u64,
}

impl Cuts {
    /// The number of the chain the block being read is coded with.
    pub(super) fn chain(&self) -> usize {
        self.spans.get(self.at).map_or(0, |span| span.chain)
    }

    /// The input the block still takes, the most a u64 holds for a block
    /// nothing ends.
    pub(super) fn remaining(&self) -> u64 {
        self.remaining
    }

    /// `count` bytes went into the block.
    pub(super) fn take(&mut self, count: u64) {
        if self.remaining != u64::MAX {
            self.remaining -= count;
        }
    }

    /// The block has taken all it takes: moves to the next one, true when
    /// another chain codes it.
    pub(super) fn next(&mut self) -> bool {
        if self.held > 0 {
            self.remaining = self.held.min(self.interval);
            self.held -= self.remaining;
            return false;
        }
        if self.spans.is_empty() {
            self.remaining = self.interval;
            return false;
        }
        let before = self.spans[self.at].chain;
        if self.at + 1 < self.spans.len() {
            self.at += 1;
        }
        self.remaining = self.spans[self.at].size;
        if self.interval > 0 && self.remaining > self.interval {
            self.held = self.remaining - self.interval;
            self.remaining = self.interval;
        }
        self.spans[self.at].chain != before
    }
}

/// Read the options in the order typed, `[name, value]` each: `preset`
/// with its digit, `extreme`, a filter with what follows its `=`,
/// `filters` and `filters1` to `filters9` with their strings,
/// `block_list`, `block_size` and `filters_help`, where xz stops reading.
/// A value is checked as it is read, whatever the line then does; `used`
/// says the chains will code data in `layout`.
pub(in crate::utils::compress) fn read(
    typed: &[(String, Vec<u8>)],
    layout: Layout,
    used: bool,
) -> Result<Settled, Refusal> {
    let (mut level, mut extreme) = (DEFAULT_PRESET, false);
    let mut chain: Vec<Named> = Vec::new();
    let mut from_string = false;
    let mut settled = Settled::preset(DEFAULT_PRESET, false, layout);
    let mut listed = None;
    for (name, value) in typed {
        let filter = match name.as_str() {
            "preset" => {
                let [digit @ b'0'..=b'9'] = value.as_slice() else {
                    return Err(vec![format!("xz has no preset {}", shown(value))]);
                };
                level = u32::from(digit - b'0');
                chain.clear();
                from_string = false;
                continue;
            }
            "extreme" => {
                extreme = true;
                chain.clear();
                from_string = false;
                continue;
            }
            "filters" => {
                chain = strings::chain(value, true).map_err(|why| pointed(name, value, why))?;
                (level, extreme) = (DEFAULT_PRESET, false);
                from_string = true;
                continue;
            }
            "block_list" => {
                listed = Some(block_list(value)?);
                continue;
            }
            "block_size" => {
                settled.block_size = number("block-size", value, 0, VLI_MAX)?;
                continue;
            }
            "filters_help" => {
                settled.help = true;
                break;
            }
            "lzma1" => Named::Lzma1(lzma(value)?),
            "lzma2" => Named::Lzma2(lzma(value)?),
            "delta" => Named::Delta(distance(value)?),
            other => {
                let numbered = other
                    .strip_prefix("filters")
                    .and_then(|number| number.parse::<usize>().ok())
                    .filter(|number| (1..=NUMBERED).contains(number));
                if let Some(number) = numbered {
                    let filters =
                        strings::chain(value, false).map_err(|why| pointed(name, value, why))?;
                    settled.numbered[number - 1] = Some(filters);
                    continue;
                }
                match Bcj::named(other) {
                    Some(bcj) => Named::Bcj(bcj, start(value)?),
                    None => return Err(vec![format!("xz has no filter option {other}")]),
                }
            }
        };
        if chain.len() == FILTERS_MAX {
            return Err(vec![TOO_MANY.to_owned()]);
        }
        if from_string {
            chain.clear();
            from_string = false;
        }
        (level, extreme) = (DEFAULT_PRESET, false);
        chain.push(filter);
    }
    if chain.is_empty() {
        settled.chain = Settled::preset(level, extreme, layout).chain;
    } else {
        settled.chain = chain;
        settled.custom = true;
    }
    match listed {
        Some((spans, named)) if used && matches!(layout, Layout::Xz { .. }) => {
            settled.spans = spans;
            settled.named = named;
        }
        Some(_) => settled.ignored = true,
        None => {}
    }
    Ok(settled)
}

/// `read`, the chains it settles held to `layout`'s rules when they will
/// code data.
pub(in crate::utils::compress) fn settle(
    typed: &[(String, Vec<u8>)],
    layout: Layout,
    used: bool,
) -> Result<Settled, Refusal> {
    let settled = read(typed, layout, used)?;
    if used && !settled.help {
        settled.check(layout)?;
    }
    Ok(settled)
}

/// What `--filters-help` lists: each filter an .xz takes and its options.
pub(in crate::utils::compress) fn listing() -> String {
    strings::listing()
}

#[cfg(test)]
mod tests {
    use super::*;

    const THREADED: Layout = Layout::Xz { threaded: true };
    const UNTHREADED: Layout = Layout::Xz { threaded: false };

    fn refused(text: &str) -> Vec<String> {
        lzma(text.as_bytes()).expect_err("a refusal")
    }

    fn chain(text: &str) -> String {
        lzma(text.as_bytes()).expect("options").chain(true)
    }

    #[test]
    fn options_are_read_left_to_right_over_preset_six() {
        let six = "--lzma2=dict=8MiB,lc=3,lp=0,pb=2,mode=normal,nice=64,mf=bt4,depth=0";
        assert_eq!(chain(""), six);
        assert_eq!(chain(",,"), six);
        assert_eq!(chain("preset=6"), six);
        assert_eq!(
            chain("dict=64KiB,nice=20"),
            "--lzma2=dict=64KiB,lc=3,lp=0,pb=2,mode=normal,nice=20,mf=bt4,depth=0"
        );
        assert_eq!(
            chain("preset=1"),
            "--lzma2=dict=1MiB,lc=3,lp=0,pb=2,mode=fast,nice=128,mf=hc4,depth=8"
        );
        assert_eq!(chain("dict=64KiB,preset=1"), chain("preset=1"));
        assert_eq!(
            chain("preset=1,dict=64KiB"),
            "--lzma2=dict=64KiB,lc=3,lp=0,pb=2,mode=fast,nice=128,mf=hc4,depth=8"
        );
        assert_eq!(
            chain("preset=9e"),
            "--lzma2=dict=64MiB,lc=3,lp=0,pb=2,mode=normal,nice=273,mf=bt4,depth=512"
        );
        assert_eq!(chain("dict=64KiB,dict=1MiB"), chain("dict=1MiB"));
        assert_eq!(
            chain("lc=0,lp=4,pb=4,mode=fast,mf=bt2,nice=2,depth=4294967295"),
            "--lzma2=dict=8MiB,lc=0,lp=4,pb=4,mode=fast,nice=2,mf=bt2,depth=4294967295"
        );
        for finder in ["hc3", "hc4", "bt2", "bt3", "bt4"] {
            assert!(chain(&format!("mf={finder}")).contains(&format!("mf={finder},")));
        }
    }

    #[test]
    fn a_size_takes_a_binary_multiplier_and_max() {
        for (text, size) in [
            ("dict=1M", "1MiB"),
            ("dict=1MiB", "1MiB"),
            ("dict=1Mi", "1MiB"),
            ("dict=1m", "1MiB"),
            ("dict=1MB", "1MiB"),
            ("dict=64k", "64KiB"),
            ("dict=64K", "64KiB"),
            ("dict=64Ki", "64KiB"),
            ("dict=64kB", "64KiB"),
            ("dict=65536", "64KiB"),
            ("dict=65537", "65537"),
            ("dict=1G", "1GiB"),
            ("dict= 64KiB", "64KiB"),
            ("dict=max", "1536MiB"),
            ("dict=4096", "4KiB"),
        ] {
            assert!(
                chain(text).starts_with(&format!("--lzma2=dict={size},")),
                "{text}"
            );
        }
    }

    #[test]
    fn each_value_is_refused_in_xzs_words() {
        let range = |name: &str, min: u64, max: u64| {
            vec![format!(
                "Value of the option '{name}' must be in the range [{min}, {max}]"
            )]
        };
        let suffix = |rest: &str| {
            vec![
                format!("{rest}: Invalid multiplier suffix"),
                SUFFIXES.to_owned(),
            ]
        };
        let one = |line: &str| vec![line.to_owned()];
        for (text, expected) in [
            ("dict=1", range("dict", 4096, 1_610_612_736)),
            ("dict=4095", range("dict", 4096, 1_610_612_736)),
            ("dict=1610612737", range("dict", 4096, 1_610_612_736)),
            ("dict=2GiB", range("dict", 4096, 1_610_612_736)),
            (
                "dict=99999999999999999999",
                range("dict", 4096, 1_610_612_736),
            ),
            ("lc=5", range("lc", 0, 4)),
            ("lc=1k", range("lc", 0, 4)),
            ("lp=5", range("lp", 0, 4)),
            ("pb=5", range("pb", 0, 4)),
            ("nice=1", range("nice", 2, 273)),
            ("nice=274", range("nice", 2, 273)),
            ("depth=4294967296", range("depth", 0, 4_294_967_295)),
            ("nice=1,bogus=1", range("nice", 2, 273)),
            ("dict=0x10000", suffix("x10000")),
            ("dict=64x", suffix("x")),
            ("dict=64KiB=1", suffix("KiB=1")),
            (
                "dict=-1",
                one("-1: Value is not a non-negative decimal integer"),
            ),
            (
                "lc=x",
                one("x: Value is not a non-negative decimal integer"),
            ),
            ("mode=slow", one("slow: Invalid option value")),
            ("mode=FAST", one("FAST: Invalid option value")),
            ("mf=bt9", one("bt9: Invalid option value")),
            ("bogus=1", one("bogus: Invalid option name")),
            ("DICT=64KiB", one("DICT: Invalid option name")),
            ("=6", one(": Invalid option name")),
            ("nice=64,bogus=1", one("bogus: Invalid option name")),
            ("bogus=1,nice=1", one("bogus: Invalid option name")),
            ("dict", vec![format!("dict: {PAIRS}")]),
            ("dict=", vec![format!("dict=: {PAIRS}")]),
            ("dict=64KiB,x", vec![format!("dict=64KiB,x: {PAIRS}")]),
            ("lc=3,lp=2", one("The sum of lc and lp must not exceed 4")),
            ("lp=2", one("The sum of lc and lp must not exceed 4")),
            ("preset=x", one("Unsupported LZMA1/LZMA2 preset: x")),
            ("preset=e", one("Unsupported LZMA1/LZMA2 preset: e")),
            ("preset=10", one("Unsupported LZMA1/LZMA2 preset: 10")),
            ("preset=6x", one("Unsupported LZMA1/LZMA2 preset: 6x")),
            ("preset=6ee", one("Unsupported LZMA1/LZMA2 preset: 6ee")),
            ("preset=-1", one("Unsupported LZMA1/LZMA2 preset: -1")),
        ] {
            assert_eq!(refused(text), expected, "{text}");
        }
        assert!(lzma(b"lc=1,lp=3").is_ok());
        assert!(lzma(b"lc=0,lp=4").is_ok());
    }

    #[test]
    fn a_converter_takes_a_start_and_a_delta_a_distance() {
        assert_eq!(start(b""), Ok(0));
        assert_eq!(start(b",,"), Ok(0));
        assert_eq!(start(b"start=4KiB"), Ok(4096));
        assert_eq!(start(b"start=1,start=0"), Ok(0));
        assert_eq!(start(b"start=max"), Ok(u32::MAX));
        assert_eq!(start(b"start=4294967295"), Ok(u32::MAX));
        assert_eq!(
            start(b"start=4294967296"),
            Err(vec![
                "Value of the option 'start' must be in the range [0, 4294967295]".to_owned()
            ])
        );
        assert_eq!(start(b"bogus=1"), Err(unnamed(b"bogus")));
        assert_eq!(start(b"start"), Err(vec![format!("start: {PAIRS}")]));
        assert_eq!(start(b"start="), Err(vec![format!("start=: {PAIRS}")]));
        assert_eq!(
            start(b"start=x"),
            Err(vec![
                "x: Value is not a non-negative decimal integer".to_owned()
            ])
        );
        assert_eq!(distance(b""), Ok(1));
        assert_eq!(distance(b"dist=1"), Ok(1));
        assert_eq!(distance(b"dist=256"), Ok(256));
        assert_eq!(distance(b"dist=max"), Ok(256));
        for text in ["dist=0", "dist=257", "dist=1k"] {
            assert_eq!(
                distance(text.as_bytes()),
                Err(vec![
                    "Value of the option 'dist' must be in the range [1, 256]".to_owned()
                ]),
                "{text}"
            );
        }
        assert_eq!(distance(b"bogus=1"), Err(unnamed(b"bogus")));
        assert_eq!(distance(b"dist"), Err(vec![format!("dist: {PAIRS}")]));
        assert_eq!(
            distance(b"dist=x"),
            Err(vec![
                "x: Value is not a non-negative decimal integer".to_owned()
            ])
        );
    }

    fn tape(typed: &[(&str, &str)]) -> Vec<(String, Vec<u8>)> {
        typed
            .iter()
            .map(|(name, value)| ((*name).to_owned(), value.as_bytes().to_vec()))
            .collect()
    }

    fn settled(typed: &[(&str, &str)], layout: Layout) -> Result<(String, bool), Refusal> {
        settle(&tape(typed), layout, true).map(|settled| (settled.text(), settled.custom))
    }

    #[test]
    fn a_preset_forgets_the_filters_before_it_and_a_filter_the_presets() {
        let preset = |level, extreme| Options::preset(level, extreme).chain(true);
        let small = lzma(b"dict=64KiB").unwrap().chain(true);
        for (typed, expected, custom) in [
            (vec![], preset(6, false), false),
            (vec![("preset", "9")], preset(9, false), false),
            (vec![("extreme", "")], preset(6, true), false),
            (
                vec![("preset", "9"), ("extreme", "")],
                preset(9, true),
                false,
            ),
            (
                vec![("extreme", ""), ("preset", "9")],
                preset(9, true),
                false,
            ),
            (
                vec![("lzma2", ""), ("preset", "9")],
                preset(9, false),
                false,
            ),
            (
                vec![("preset", "9"), ("lzma2", "dict=64KiB")],
                small.clone(),
                true,
            ),
            (
                vec![("lzma2", "dict=64KiB"), ("preset", "9")],
                preset(9, false),
                false,
            ),
            (
                vec![("lzma2", "dict=64KiB"), ("extreme", "")],
                preset(6, true),
                false,
            ),
            (
                vec![("preset", "6"), ("extreme", ""), ("lzma2", "")],
                preset(6, false),
                true,
            ),
            (
                vec![("preset", "9"), ("lzma2", ""), ("extreme", "")],
                preset(6, true),
                false,
            ),
            (
                vec![("extreme", ""), ("lzma2", ""), ("preset", "9")],
                preset(9, false),
                false,
            ),
            (
                vec![
                    ("preset", "9"),
                    ("lzma2", ""),
                    ("extreme", ""),
                    ("lzma2", "dict=64KiB"),
                ],
                small.clone(),
                true,
            ),
            (
                vec![
                    ("delta", ""),
                    ("delta", ""),
                    ("delta", ""),
                    ("delta", ""),
                    ("preset", "6"),
                    ("lzma2", ""),
                ],
                preset(6, false),
                true,
            ),
        ] {
            assert_eq!(
                settled(&typed, THREADED),
                Ok((expected, custom)),
                "{typed:?}"
            );
        }
        assert_eq!(
            settled(&[("preset", "3"), ("extreme", "")], Layout::Lzma),
            Ok((Options::preset(3, true).chain(false), false))
        );
    }

    #[test]
    fn a_chain_is_shown_filter_by_filter() {
        let six = Options::preset(6, false).chain(true);
        for (typed, expected) in [
            (vec![("x86", ""), ("lzma2", "")], format!("--x86 {six}")),
            (
                vec![("x86", "start=4096"), ("lzma2", "")],
                format!("--x86=start=4KiB {six}"),
            ),
            (
                vec![("arm", ""), ("armthumb", ""), ("arm64", ""), ("lzma2", "")],
                format!("--arm --armthumb --arm64 {six}"),
            ),
            (
                vec![("powerpc", ""), ("ia64", ""), ("sparc", ""), ("lzma2", "")],
                format!("--powerpc --ia64 --sparc {six}"),
            ),
            (
                vec![("riscv", ""), ("delta", ""), ("lzma2", "")],
                format!("--riscv --delta=dist=1 {six}"),
            ),
            (
                vec![("delta", "dist=256"), ("lzma2", "")],
                format!("--delta=dist=256 {six}"),
            ),
        ] {
            assert_eq!(settled(&typed, THREADED), Ok((expected, true)), "{typed:?}");
        }
        assert_eq!(
            settled(&[("delta", ""), ("lzma1", "dict=64KiB")], Layout::Raw),
            Ok((
                format!(
                    "--delta=dist=1 {}",
                    lzma(b"dict=64KiB").unwrap().chain(false)
                ),
                true
            ))
        );
    }

    #[test]
    fn a_chain_is_held_to_its_formats_rules() {
        let one = |line: &str| Err(vec![line.to_owned()]);
        for (typed, layout, expected) in [
            (vec![("lzma2", ""), ("lzma2", "")], THREADED, one(BAD_CHAIN)),
            (vec![("lzma2", ""), ("x86", "")], THREADED, one(BAD_CHAIN)),
            (
                vec![("x86", "")],
                THREADED,
                one("Unsupported options in filter chain 0"),
            ),
            (
                vec![("delta", "")],
                THREADED,
                one("Unsupported options in filter chain 0"),
            ),
            (vec![("x86", "")], UNTHREADED, one(BAD_CHAIN)),
            (vec![("delta", "")], UNTHREADED, one(BAD_CHAIN)),
            (vec![("lzma2", ""), ("x86", "")], UNTHREADED, one(BAD_CHAIN)),
            (vec![("lzma1", "")], THREADED, one(NO_LZMA1)),
            (vec![("lzma1", "")], UNTHREADED, one(NO_LZMA1)),
            (
                vec![("lzma1", "dict=64KiB"), ("lzma2", "")],
                THREADED,
                one(NO_LZMA1),
            ),
            (vec![("x86", ""), ("lzma1", "")], THREADED, one(NO_LZMA1)),
            (vec![("lzma1", ""), ("x86", "")], THREADED, one(NO_LZMA1)),
            (vec![("lzma2", "")], Layout::Lzma, one(LZMA_ONLY)),
            (
                vec![("lzma1", ""), ("lzma1", "")],
                Layout::Lzma,
                one(LZMA_ONLY),
            ),
            (
                vec![("x86", ""), ("lzma1", "")],
                Layout::Lzma,
                one(LZMA_ONLY),
            ),
            (vec![("x86", "")], Layout::Lzma, one(LZMA_ONLY)),
            (
                vec![("delta", ""), ("lzma2", "")],
                Layout::Lzma,
                one(LZMA_ONLY),
            ),
            (
                vec![("lzma2", ""), ("lzma2", "")],
                Layout::Raw,
                one(BAD_CHAIN),
            ),
            (
                vec![("lzma1", ""), ("lzma2", "")],
                Layout::Raw,
                one(BAD_CHAIN),
            ),
            (vec![("x86", "")], Layout::Raw, one(BAD_CHAIN)),
            (vec![("delta", "")], Layout::Raw, one(BAD_CHAIN)),
            (
                vec![("lzma2", ""), ("x86", "")],
                Layout::Raw,
                one(BAD_CHAIN),
            ),
            (
                vec![("lzma2", "bogus=1"), ("preset", "9")],
                THREADED,
                one("bogus: Invalid option name"),
            ),
            (
                vec![
                    ("delta", ""),
                    ("delta", ""),
                    ("delta", ""),
                    ("x86", ""),
                    ("lzma2", ""),
                ],
                THREADED,
                one(TOO_MANY),
            ),
        ] {
            assert_eq!(settled(&typed, layout), expected, "{typed:?} {layout:?}");
        }
        for (typed, layout) in [
            (vec![("lzma1", "dict=64KiB")], Layout::Lzma),
            (vec![("lzma1", "")], Layout::Raw),
            (vec![("x86", ""), ("lzma1", "")], Layout::Raw),
            (vec![("delta", "dist=3"), ("lzma2", "")], Layout::Raw),
            (
                vec![("delta", ""), ("delta", ""), ("x86", ""), ("lzma2", "")],
                THREADED,
            ),
            (vec![("x86", ""), ("delta", ""), ("lzma2", "")], UNTHREADED),
        ] {
            assert!(settled(&typed, layout).is_ok(), "{typed:?} {layout:?}");
        }
    }

    #[test]
    fn a_chain_no_data_goes_through_is_only_read() {
        for typed in [
            vec![("lzma2", ""), ("lzma2", "")],
            vec![("x86", "")],
            vec![("lzma1", ""), ("lzma2", "")],
        ] {
            assert!(settle(&tape(&typed), THREADED, false).is_ok(), "{typed:?}");
        }
        for (typed, expected) in [
            (
                vec![("lzma2", "dict=1")],
                "Value of the option 'dict' must be in the range [4096, 1610612736]",
            ),
            (
                vec![("delta", "dist=0")],
                "Value of the option 'dist' must be in the range [1, 256]",
            ),
            (
                vec![("x86", "start=x")],
                "x: Value is not a non-negative decimal integer",
            ),
            (
                vec![
                    ("delta", ""),
                    ("delta", ""),
                    ("delta", ""),
                    ("delta", ""),
                    ("lzma2", ""),
                ],
                TOO_MANY,
            ),
        ] {
            assert_eq!(
                settle(&tape(&typed), THREADED, false),
                Err(vec![expected.to_owned()]),
                "{typed:?}"
            );
        }
    }

    #[test]
    fn memory_is_each_filters_and_the_chains_base() {
        let chain = |typed: &[(&str, &str)]| settle(&tape(typed), UNTHREADED, true).unwrap();
        let plain = chain(&[("lzma2", "")]);
        assert_eq!(
            [plain.encoder_memory(), plain.decoder_memory()],
            [97_620_491, 8_454_776]
        );
        let x86 = chain(&[("x86", ""), ("lzma2", "")]);
        assert_eq!(
            [x86.encoder_memory(), x86.decoder_memory()],
            [97_621_515, 8_455_800]
        );
        let delta = chain(&[("delta", "dist=256"), ("lzma2", "")]);
        assert_eq!(
            [delta.encoder_memory(), delta.decoder_memory()],
            [97_620_843, 8_455_128]
        );
        let four = chain(&[("delta", ""), ("delta", ""), ("x86", ""), ("lzma2", "")]);
        assert_eq!(
            [four.encoder_memory(), four.decoder_memory()],
            [97_622_219, 8_456_504]
        );
        let three = chain(&[("x86", ""), ("delta", ""), ("lzma2", "dict=1MiB")]);
        assert_eq!(
            [three.encoder_memory(), three.decoder_memory()],
            [13_211_499, 1_116_120]
        );
        let raw = settle(&tape(&[("x86", ""), ("lzma1", "")]), Layout::Raw, true).unwrap();
        assert_eq!(
            [raw.encoder_memory(), raw.decoder_memory()],
            [97_555_811, 8_455_616]
        );
    }

    #[test]
    fn a_filters_string_replaces_the_chain_and_a_filter_after_it_starts_anew() {
        let preset = |level, extreme| Options::preset(level, extreme).chain(true);
        let sized = |dict: &str| lzma(dict.as_bytes()).unwrap().chain(true);
        for (typed, expected, custom) in [
            (
                vec![("filters", "lzma2:dict=64KiB")],
                sized("dict=64KiB"),
                true,
            ),
            (
                vec![("delta", ""), ("filters", "lzma2:dict=64KiB")],
                sized("dict=64KiB"),
                true,
            ),
            (
                vec![("filters", "delta lzma2"), ("lzma2", "dict=64KiB")],
                sized("dict=64KiB"),
                true,
            ),
            (
                vec![("preset", "9"), ("filters", "lzma2"), ("extreme", "")],
                preset(6, true),
                false,
            ),
            (
                vec![("filters", "lzma2:dict=64KiB"), ("preset", "9")],
                preset(9, false),
                false,
            ),
            (
                vec![
                    ("filters", "lzma2:dict=64KiB"),
                    ("filters", "lzma2:dict=1MiB"),
                ],
                sized("dict=1MiB"),
                true,
            ),
            (vec![("filters", "9e")], preset(9, true), true),
            (vec![("filters", "6")], preset(6, false), true),
            (vec![("filters1", "delta lzma2")], preset(6, false), false),
            (
                vec![("filters", "delta:dist=2 lzma2:dict=64KiB")],
                format!("--delta=dist=2 {}", sized("dict=64KiB")),
                true,
            ),
        ] {
            assert_eq!(
                settled(&typed, THREADED),
                Ok((expected, custom)),
                "{typed:?}"
            );
        }
        assert!(settled(&[("filters", "lzma1:dict=64KiB")], Layout::Raw).is_ok());
        assert!(settled(&[("filters", "lzma1:dict=64KiB")], Layout::Lzma).is_ok());
        let pointed = |option: &str, text: &str, at: usize, why: &str| {
            Err(vec![
                format!("Error in --{option}=FILTERS option:"),
                text.to_owned(),
                format!("{}^", " ".repeat(at)),
                why.to_owned(),
            ])
        };
        let one = |line: &str| Err(vec![line.to_owned()]);
        for (typed, layout, expected) in [
            (
                vec![("filters", "delta delta delta lzma2"), ("lzma2", "")],
                THREADED,
                one(TOO_MANY),
            ),
            (
                vec![("filters", "delta lzma2"), ("x86", "")],
                THREADED,
                one("Unsupported options in filter chain 0"),
            ),
            (vec![("filters", "lzma1")], THREADED, one(NO_LZMA1)),
            (vec![("filters", "6")], Layout::Lzma, one(LZMA_ONLY)),
            (
                vec![("filters", "bogus")],
                THREADED,
                pointed("filters", "bogus", 0, "Unknown filter name"),
            ),
            (
                vec![("filters", "")],
                THREADED,
                pointed(
                    "filters",
                    "",
                    0,
                    "Empty string is not allowed, try '6' if a default value is needed",
                ),
            ),
            (
                vec![("filters", "lzma2:dict=1")],
                THREADED,
                pointed("filters", "lzma2:dict=1", 11, "Value out of range"),
            ),
            (
                vec![("filters", "lzma2 delta"), ("preset", "9")],
                THREADED,
                pointed(
                    "filters",
                    "lzma2 delta",
                    11,
                    "Invalid filter chain ('lzma2' missing at the end?)",
                ),
            ),
            (
                vec![("filters1", "bogus")],
                THREADED,
                pointed("filters1", "bogus", 0, "Unknown filter name"),
            ),
            (
                vec![("filters9", "lzma1")],
                THREADED,
                pointed(
                    "filters9",
                    "lzma1",
                    0,
                    "This filter cannot be used in the .xz format",
                ),
            ),
            (
                vec![("filters3", "lzma2 x86")],
                THREADED,
                pointed(
                    "filters3",
                    "lzma2 x86",
                    9,
                    "Invalid filter chain ('lzma2' missing at the end?)",
                ),
            ),
        ] {
            assert_eq!(settled(&typed, layout), expected, "{typed:?} {layout:?}");
        }
        assert!(settle(&tape(&[("filters2", "bogus")]), THREADED, false).is_err());
        assert!(settle(&tape(&[("filters", "lzma2 delta")]), THREADED, false).is_err());
    }

    #[test]
    fn a_block_list_names_sizes_and_chains() {
        let span = |size: u64, chain: usize| Span { size, chain };
        for (text, spans, named) in [
            ("30000", vec![span(30000, 0)], vec![0]),
            (
                "10000,,30000,",
                vec![
                    span(10000, 0),
                    span(10000, 0),
                    span(30000, 0),
                    span(30000, 0),
                ],
                vec![0],
            ),
            (
                "2:10MiB,1:5MiB,,8MiB,0:0",
                vec![
                    span(10 << 20, 2),
                    span(5 << 20, 1),
                    span(5 << 20, 1),
                    span(8 << 20, 0),
                    span(u64::MAX, 0),
                ],
                vec![0, 1, 2],
            ),
            ("1:30000,", vec![span(30000, 1), span(30000, 1)], vec![0, 1]),
            ("1KiB,2k", vec![span(1024, 0), span(2048, 0)], vec![0]),
            ("0", vec![span(u64::MAX, 0)], vec![0]),
            ("max", vec![span(u64::MAX, 0)], vec![0]),
            ("0:1000", vec![span(1000, 0)], vec![0]),
        ] {
            assert_eq!(block_list(text.as_bytes()), Ok((spans, named)), "{text}");
        }
        let missing = |chain: char| {
            vec![format!(
                "In --block-list, block size is missing after filter chain number '{chain}:'"
            )]
        };
        let integer = |text: &str| {
            vec![format!(
                "{text}: Value is not a non-negative decimal integer"
            )]
        };
        for (text, expected) in [
            ("", vec![": Invalid argument to --block-list".to_owned()]),
            (
                ",1000",
                vec![",1000: Invalid argument to --block-list".to_owned()],
            ),
            ("x", integer("x")),
            ("1000,x", integer("x")),
            ("a:1000", integer("a:1000")),
            ("0,1000", vec![ZERO_NOT_LAST.to_owned()]),
            ("1000,0,0", vec![ZERO_NOT_LAST.to_owned()]),
            ("1:", missing('1')),
            ("1000,2:", missing('2')),
            (
                "10:1000",
                vec![
                    ":1000: Invalid multiplier suffix".to_owned(),
                    SUFFIXES.to_owned(),
                ],
            ),
        ] {
            assert_eq!(block_list(text.as_bytes()), Err(expected), "{text}");
        }
    }

    #[test]
    fn a_list_is_held_to_the_chains_it_names_and_a_size_to_its_range() {
        let one = |line: &str| Err(vec![line.to_owned()]);
        let unnamed = |number: u32| {
            one(&format!(
                "filter chain {number} used by --block-list but not specified with --filters{number}="
            ))
        };
        for (typed, layout, expected) in [
            (vec![("block_list", "1:1000")], THREADED, unnamed(1)),
            (
                vec![("block_list", "3:1000,2:1000"), ("filters3", "lzma2")],
                THREADED,
                unnamed(2),
            ),
            (
                vec![("block_list", "1:30000"), ("lzma1", "")],
                THREADED,
                unnamed(1),
            ),
            (
                vec![
                    ("block_list", "1:30000,40000"),
                    ("filters1", "lzma2"),
                    ("lzma1", ""),
                ],
                THREADED,
                one(NO_LZMA1),
            ),
            (
                vec![
                    ("block_list", "1:30000,"),
                    ("filters1", "lzma2"),
                    ("x86", ""),
                ],
                THREADED,
                one("Unsupported options in filter chain 0"),
            ),
            (
                vec![
                    ("block_list", "1:30000,"),
                    ("filters1", "lzma2"),
                    ("x86", ""),
                ],
                UNTHREADED,
                one(BAD_CHAIN),
            ),
            (
                vec![("block_size", "30000"), ("x86", "")],
                THREADED,
                one(BAD_CHAIN),
            ),
            (vec![("block_size", "max")], THREADED, one(BAD_CHAIN)),
            (
                vec![("block_size", "9223372036854775807")],
                THREADED,
                one(BAD_CHAIN),
            ),
            (
                vec![("block_size", "1125899906842624")],
                THREADED,
                one(BAD_CHAIN),
            ),
            (
                vec![("block_size", "9223372036854775808")],
                THREADED,
                one(
                    "Value of the option 'block-size' must be in the range [0, 9223372036854775807]",
                ),
            ),
            (
                vec![("block_size", "x")],
                THREADED,
                one("x: Value is not a non-negative decimal integer"),
            ),
            (
                vec![("block_size", "")],
                THREADED,
                one(": Value is not a non-negative decimal integer"),
            ),
            (
                vec![("block_size", "1x")],
                THREADED,
                Err(vec![
                    "x: Invalid multiplier suffix".to_owned(),
                    SUFFIXES.to_owned(),
                ]),
            ),
            (
                vec![("block_list", "30000"), ("lzma2", "")],
                Layout::Lzma,
                one(LZMA_ONLY),
            ),
        ] {
            assert_eq!(settled(&typed, layout), expected, "{typed:?} {layout:?}");
        }
        for (typed, layout) in [
            (
                vec![
                    ("block_list", "1:30000"),
                    ("filters1", "lzma2"),
                    ("lzma1", ""),
                ],
                THREADED,
            ),
            (
                vec![
                    ("block_list", "1:30000"),
                    ("filters1", "lzma2"),
                    ("x86", ""),
                ],
                THREADED,
            ),
            (vec![("block_size", "max")], UNTHREADED),
            (vec![("block_size", "4GiB")], THREADED),
            (vec![("block_size", "0")], THREADED),
            (vec![("block_list", "30000,0")], UNTHREADED),
            (vec![("block_size", "max")], Layout::Lzma),
        ] {
            assert!(settled(&typed, layout).is_ok(), "{typed:?} {layout:?}");
        }
        for (typed, expected) in [
            (
                vec![("block_list", "x")],
                "x: Value is not a non-negative decimal integer",
            ),
            (
                vec![("block_size", "x")],
                "x: Value is not a non-negative decimal integer",
            ),
        ] {
            assert_eq!(
                settle(&tape(&typed), THREADED, false),
                Err(vec![expected.to_owned()]),
                "{typed:?}"
            );
        }
    }

    #[test]
    fn a_list_no_xz_stream_is_written_with_is_ignored_with_a_warning() {
        let listed = tape(&[("block_list", "30000")]);
        let warned = vec![LIST_IGNORED.to_owned()];
        for (layout, used, warnings) in [
            (THREADED, true, Vec::new()),
            (UNTHREADED, true, Vec::new()),
            (THREADED, false, warned.clone()),
            (Layout::Lzma, true, warned.clone()),
            (Layout::Raw, true, warned.clone()),
            (Layout::Raw, false, warned.clone()),
        ] {
            let settled = settle(&listed, layout, used).unwrap();
            assert_eq!(settled.warnings(), warnings, "{layout:?} {used}");
        }
        let none = settle(&tape(&[("block_size", "30000")]), Layout::Lzma, true).unwrap();
        assert_eq!(none.warnings(), Vec::<String>::new());
    }

    #[test]
    fn filters_help_stops_the_reading_where_it_is_typed() {
        let help = settle(
            &tape(&[("filters_help", ""), ("lzma2", "bogus")]),
            THREADED,
            true,
        )
        .unwrap();
        assert!(help.help);
        assert_eq!(
            settle(
                &tape(&[("lzma2", "bogus"), ("filters_help", "")]),
                THREADED,
                true
            ),
            Err(vec![format!("bogus: {PAIRS}")])
        );
        let unfit = settle(&tape(&[("x86", ""), ("filters_help", "")]), THREADED, true).unwrap();
        assert!(unfit.help);
        assert!(listing().starts_with("lzma2:preset=<0-9[e]>,dict=<4KiB-1536MiB>,"));
    }

    /// The blocks xz cuts `total` bytes of input into, each with its size
    /// and its chain's number.
    fn blocks(typed: &[(&str, &str)], layout: Layout, total: u64) -> Vec<(u64, usize)> {
        let settled = settle(&tape(typed), layout, true).unwrap();
        let mut cuts = settled.cuts(layout == THREADED);
        let mut out = Vec::new();
        let mut left = total;
        while left > 0 {
            let size = cuts.remaining().min(left);
            out.push((size, cuts.chain()));
            cuts.take(size);
            left -= size;
            if cuts.remaining() == 0 {
                cuts.next();
            }
        }
        out
    }

    #[test]
    fn blocks_end_where_the_list_and_the_interval_say() {
        let plain =
            |sizes: &[u64]| -> Vec<(u64, usize)> { sizes.iter().map(|&size| (size, 0)).collect() };
        let total = 108_894;
        for (typed, layout, expected) in [
            (vec![], THREADED, plain(&[108_894])),
            (vec![], UNTHREADED, plain(&[108_894])),
            (vec![("block_size", "30000")], THREADED, plain(&[108_894])),
            (
                vec![("block_size", "30000")],
                UNTHREADED,
                plain(&[30000, 30000, 30000, 18894]),
            ),
            (
                vec![("block_list", "10000,20000,30000")],
                THREADED,
                plain(&[10000, 20000, 30000, 30000, 18894]),
            ),
            (
                vec![("block_list", "10000,20000,0")],
                UNTHREADED,
                plain(&[10000, 20000, 78894]),
            ),
            (
                vec![("block_list", "10000,,30000,")],
                THREADED,
                plain(&[10000, 10000, 30000, 30000, 28894]),
            ),
            (vec![("block_list", "108894")], THREADED, plain(&[108_894])),
            (
                vec![
                    ("filters1", "delta lzma2"),
                    ("filters2", "lzma2:preset=0"),
                    ("block_list", "1:30000,2:30000,40000"),
                ],
                THREADED,
                vec![(30000, 1), (30000, 2), (40000, 0), (8894, 0)],
            ),
            (
                vec![("filters1", "lzma2"), ("block_list", "1:30000,,0:0")],
                UNTHREADED,
                vec![(30000, 1), (30000, 1), (48894, 0)],
            ),
            (
                vec![("block_list", "30000"), ("block_size", "10000")],
                THREADED,
                plain(&[30000, 30000, 30000, 18894]),
            ),
            (
                vec![("block_list", "30000"), ("block_size", "10000")],
                UNTHREADED,
                plain(&[
                    10000, 10000, 10000, 10000, 10000, 10000, 10000, 10000, 10000, 10000, 8894,
                ]),
            ),
            (
                vec![("block_list", "25000,5000,0"), ("block_size", "10000")],
                UNTHREADED,
                plain(&[
                    10000, 10000, 5000, 5000, 10000, 10000, 10000, 10000, 10000, 10000, 10000, 8894,
                ]),
            ),
            (
                vec![("block_list", "5000,25000"), ("block_size", "10000")],
                UNTHREADED,
                plain(&[
                    5000, 10000, 10000, 5000, 10000, 10000, 5000, 10000, 10000, 5000, 10000, 10000,
                    5000, 3894,
                ]),
            ),
        ] {
            assert_eq!(blocks(&typed, layout, total), expected, "{typed:?}");
        }
        assert_eq!(
            blocks(&[("block_list", "50000,58894")], THREADED, total),
            plain(&[50000, 58894])
        );
    }

    #[test]
    fn the_threaded_block_is_the_size_typed_or_what_the_chains_and_the_list_allow() {
        let block = |typed: &[(&str, &str)]| settle(&tape(typed), THREADED, true).unwrap().block();
        assert_eq!(block(&[]), 24 << 20);
        assert_eq!(block(&[("lzma2", "dict=64KiB")]), 1 << 20);
        assert_eq!(block(&[("preset", "9")]), 192 << 20);
        assert_eq!(block(&[("block_size", "30000")]), 30000);
        assert_eq!(block(&[("block_list", "30000")]), 30000);
        assert_eq!(block(&[("block_list", "30000,0")]), 24 << 20);
        assert_eq!(block(&[("block_list", "30MiB")]), 24 << 20);
        assert_eq!(
            block(&[("block_list", "30000"), ("block_size", "64MiB")]),
            64 << 20
        );
        let chains = [
            ("filters1", "delta lzma2:dict=64KiB"),
            ("filters2", "lzma2:preset=9"),
        ];
        assert_eq!(
            block(&[chains[0], chains[1], ("block_list", "1:30000,2:30000")]),
            30000
        );
        assert_eq!(
            block(&[chains[0], chains[1], ("block_list", "1:30000,2:0")]),
            192 << 20
        );
        assert_eq!(
            block(&[chains[0], chains[1], ("block_list", "1:30000,0")]),
            24 << 20
        );
        let both = settle(
            &tape(&[chains[0], chains[1], ("block_list", "1:30000,2:30000")]),
            UNTHREADED,
            true,
        )
        .unwrap();
        assert!(!both.default_used());
        assert_eq!(
            [both.encoder_memory(), both.decoder_memory()],
            [705_794_571, 67_175_032]
        );
        assert_eq!(both.first(), both.chain_of(1));
    }
}
