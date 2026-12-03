// Adapted from XZ Utils 5.8.1 (src/xz/list.c and src/xz/util.c, and
// src/liblzma: common/file_info.c, common/index.c,
// common/index_decoder.c, common/filter_common.c,
// common/string_conversion.c and delta/delta_common.c).
// https://github.com/tukaani-project/xz/tree/v5.8.1
// Licensed under 0BSD. See licenses/third_party/xz.txt.

use std::fmt::Write;

use serde::Deserialize;

use super::super::lzma::{self, MEMUSAGE_BASE, Ret, UNKNOWN, decoder_usage, size_text};
use super::constants::{
    BACKWARD_SIZE_MAX, BLOCK_HEADER_SIZE_MAX, HEADER_SIZE, INDEX_INDICATOR, UNPADDED_SIZE_MAX,
    UNPADDED_SIZE_MIN, VLI_MAX,
};
use super::filter::{Bcj, Spec, is_valid};
use super::stream::{block_header, check_size, stream_footer, stream_header};
use super::vli::{vli_size, vli_whole};

/// What liblzma counts a filter with no usage function of its own as
/// using: every branch converter.
const FILTER_USAGE: u64 = 1024;
/// What liblzma 5.8.1 counts a delta decoder as using on the pinned
/// image, the size of its coder.
const DELTA_DECODER_STATE: u64 = 352;
/// The oldest XZ Utils that reads every .xz file, as its version number.
const VERSION_BASE: u32 = 50_000_002;
/// The oldest that reads an empty LZMA2 block.
const VERSION_EMPTY_LZMA2: u32 = 50_000_022;
const VERSION_ARM64: u32 = 50_040_002;
const VERSION_RISCV: u32 = 50_060_002;
/// The bytes liblzma's file_info decoder reads back from a position at
/// once, the size of its buffer.
const WINDOW: u64 = 8192;
const RATIO_MAX: f64 = 9.999;
const BYTES_SHOWN_MAX: u64 = 10_000;
const UNIT_DIGITS_MAX: f64 = 9999.9;
const UNITS: [&str; 5] = ["B", "KiB", "MiB", "GiB", "TiB"];
const MIB_SHIFT: u32 = 20;
const VERBOSE: u8 = 3;
const DEBUG: u8 = 4;
const WARNING: u8 = 2;
/// The width the labels of `xz -lv`'s summary lines are padded to, the
/// longest one's.
const LABEL_WIDTH: usize = "Uncompressed size:".len();
const STREAM_WIDTH: usize = 6;
const BLOCK_WIDTH: usize = 9;
const OFFSET_WIDTH: usize = 15;
const SIZE_WIDTH: usize = 15;
const RATIO_WIDTH: usize = 5;
const CHECK_WIDTH: usize = 10;
const CHECK_VALUE_WIDTH: usize = 8;
const PADDING_WIDTH: usize = 7;
const HEADER_WIDTH: usize = 6;
const FLAGS_WIDTH: usize = 5;
const MEMORY_WIDTH: usize = 7;
const SEPARATOR_WIDTH: usize = 79;
const CHECK_NAMES: [&str; 16] = [
    "None",
    "CRC32",
    "Unknown-2",
    "Unknown-3",
    "CRC64",
    "Unknown-5",
    "Unknown-6",
    "Unknown-7",
    "Unknown-8",
    "Unknown-9",
    "SHA-256",
    "Unknown-11",
    "Unknown-12",
    "Unknown-13",
    "Unknown-14",
    "Unknown-15",
];
const FILE_EMPTY: &str = "File is empty";
const TOO_SMALL: &str = "Too small to be a valid .xz file";
const SHORT_READ: &str = "Unexpected end of file";

/// How `xz -l` prints: its verbosity, 2 being xz's default and 4 the
/// most, and whether --robot asked for tab-separated lines.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Deserialize)]
#[serde(deny_unknown_fields)]
pub(in crate::compress) struct Mode {
    pub(in crate::compress) verbosity: u8,
    #[serde(default)]
    pub(in crate::compress) robot: bool,
}

impl Mode {
    fn detailed(self) -> bool {
        self.verbosity >= DEBUG
    }
}

/// What `xz -l` adds of one file to the totals it prints after the
/// last: the index's counts and sizes, the checks its streams use as a
/// mask, and what `-vv` reads off its block headers, the defaults
/// without `-vv`.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
struct Facts {
    streams: u64,
    blocks: u64,
    compressed: u64,
    uncompressed: u64,
    padding: u64,
    checks: u32,
    memusage: u64,
    version: u32,
    sizes: bool,
}

impl Default for Facts {
    fn default() -> Self {
        Self {
            streams: 0,
            blocks: 0,
            compressed: 0,
            uncompressed: 0,
            padding: 0,
            checks: 0,
            memusage: 0,
            version: VERSION_BASE,
            sizes: true,
        }
    }
}

/// One stream as its index tells it: its check, the padding after it and
/// each block's unpadded and uncompressed sizes.
struct Indexed {
    check: u8,
    padding: u64,
    records: Vec<(u64, u64)>,
}

struct StreamRow {
    number: u64,
    blocks: u64,
    compressed_offset: u64,
    uncompressed_offset: u64,
    compressed: u64,
    uncompressed: u64,
    check: u8,
    padding: u64,
}

struct BlockRow {
    stream: u64,
    number_in_stream: u64,
    number_in_file: u64,
    compressed_offset: u64,
    uncompressed_offset: u64,
    total: u64,
    unpadded: u64,
    uncompressed: u64,
    check: u8,
}

impl BlockRow {
    /// The bytes list.c reads for the block's header: up to its check
    /// field, at most a header's largest, wrapping as its unsigned sum
    /// does for a block smaller than its check.
    fn header_read(&self) -> u64 {
        self.total
            .wrapping_sub(check_size(self.check) as u64)
            .min(BLOCK_HEADER_SIZE_MAX as u64)
    }

    fn check_at(&self) -> u64 {
        self.compressed_offset + self.total - check_size(self.check) as u64
    }
}

/// What `-vv` reads off one block's header and check field.
struct Detail {
    check_value: String,
    header_size: u64,
    flags: &'static str,
    compressed: u64,
    memusage: u64,
    filters: String,
}

fn ceil4(value: u64) -> u64 {
    value.saturating_add(3) & !3
}

fn index_size(count: u64, list: u64) -> u64 {
    ceil4(1 + vli_size(count) + list + 4)
}

fn reason(ret: Ret) -> &'static str {
    match ret {
        Ret::Format => "File format not recognized",
        Ret::Options => "Unsupported options",
        Ret::Mem => "Cannot allocate memory",
        Ret::Buf => "Unexpected end of input",
        Ret::Ok | Ret::StreamEnd | Ret::UnsupportedCheck | Ret::Data => {
            "Compressed data is corrupt"
        }
    }
}

/// liblzma's hide_format_error: past the first stream header a bad magic
/// is corrupt data.
fn hidden(ret: Ret) -> &'static str {
    reason(if ret == Ret::Format { Ret::Data } else { ret })
}

/// liblzma's index decoder over a whole index field, which must end
/// exactly where the field does.
fn index(bytes: &[u8]) -> Result<Vec<(u64, u64)>, Ret> {
    if bytes.first() != Some(&INDEX_INDICATOR) {
        return Err(Ret::Data);
    }
    let mut pos = 1;
    let count = vli_whole(bytes, &mut pos)?;
    let mut records = Vec::new();
    let (mut unpadded_sum, mut uncompressed_sum, mut list) = (0u64, 0u64, 0u64);
    for added in 1..=count {
        let unpadded = vli_whole(bytes, &mut pos)?;
        if !(UNPADDED_SIZE_MIN..=UNPADDED_SIZE_MAX).contains(&unpadded) {
            return Err(Ret::Data);
        }
        let uncompressed = vli_whole(bytes, &mut pos)?;
        uncompressed_sum = uncompressed_sum
            .checked_add(uncompressed)
            .filter(|sum| *sum <= VLI_MAX)
            .ok_or(Ret::Data)?;
        unpadded_sum = ceil4(unpadded_sum)
            .checked_add(unpadded)
            .filter(|sum| *sum <= UNPADDED_SIZE_MAX)
            .ok_or(Ret::Data)?;
        list += vli_size(unpadded) + vli_size(uncompressed);
        let index = index_size(added, list);
        let file = (2 * HEADER_SIZE as u64)
            .saturating_add(ceil4(unpadded_sum))
            .saturating_add(index);
        if index > BACKWARD_SIZE_MAX || file > VLI_MAX {
            return Err(Ret::Data);
        }
        records.push((unpadded, uncompressed));
    }
    let padding = (4 - pos % 4) % 4;
    for _ in 0..padding {
        if bytes.get(pos) != Some(&0) {
            return Err(Ret::Data);
        }
        pos += 1;
    }
    let crc = lzma::crc32(0, &bytes[..pos]).to_le_bytes();
    if bytes.get(pos..pos + 4) != Some(&crc[..]) || pos + 4 != bytes.len() {
        return Err(Ret::Data);
    }
    Ok(records)
}

fn ratio(compressed: u64, uncompressed: u64) -> String {
    if uncompressed == 0 {
        return "---".to_owned();
    }
    let ratio = compressed as f64 / uncompressed as f64;
    if ratio > RATIO_MAX {
        "---".to_owned()
    } else {
        format!("{ratio:.3}")
    }
}

/// xz's uint64_to_nicestr from bytes to TiB: bytes under 10000, else
/// the unit that keeps the value under five digits, with the bytes after
/// it when `also_bytes` asks.
fn nice(value: u64, also_bytes: bool) -> String {
    let mut text = if value < BYTES_SHOWN_MAX {
        format!("{value} B")
    } else {
        let mut scaled = value as f64;
        let mut unit = 0;
        loop {
            scaled /= 1024.0;
            unit += 1;
            if !(scaled > UNIT_DIGITS_MAX && unit < UNITS.len() - 1) {
                break;
            }
        }
        format!("{scaled:.1} {}", UNITS[unit])
    };
    if also_bytes && value >= BYTES_SHOWN_MAX {
        let _ = write!(text, " ({value} B)");
    }
    text
}

fn round_up_to_mib(value: u64) -> u64 {
    (value >> MIB_SHIFT) + u64::from(value & ((1 << MIB_SHIFT) - 1) != 0)
}

/// The names of the checks in `checks`, a mask by check ID, None for an
/// empty mask.
fn check_names(checks: u32, separator: &str) -> String {
    let checks = if checks == 0 { 1 } else { checks };
    (0..CHECK_NAMES.len())
        .filter(|id| checks & (1 << id) != 0)
        .map(|id| CHECK_NAMES[id])
        .collect::<Vec<_>>()
        .join(separator)
}

fn version_text(version: u32) -> String {
    let major = version / 10_000_000;
    let minor = version % 10_000_000 / 10_000;
    let patch = version % 10_000 / 10;
    let stability = match version % 10 {
        0 => "alpha",
        1 => "beta",
        _ => "",
    };
    format!("{major}.{minor}.{patch}{stability}")
}

fn filter_text(spec: &Spec) -> String {
    match *spec {
        Spec::Lzma2(dict) => format!("--lzma2=dict={}", size_text(dict)),
        Spec::Delta(distance) => format!("--delta=dist={distance}"),
        Spec::Bcj(bcj, start) => {
            let name = match bcj {
                Bcj::X86 => "x86",
                Bcj::PowerPc => "powerpc",
                Bcj::Ia64 => "ia64",
                Bcj::Arm => "arm",
                Bcj::ArmThumb => "armthumb",
                Bcj::Arm64 => "arm64",
                Bcj::Sparc => "sparc",
                Bcj::RiscV => "riscv",
            };
            if start == 0 {
                format!("--{name}")
            } else {
                format!("--{name}=start={}", size_text(start))
            }
        }
    }
}

/// liblzma's lzma_raw_decoder_memusage: each filter's usage and the
/// chain's base, or the most a u64 holds for a chain liblzma refuses.
fn memusage(filters: &[Spec]) -> u64 {
    if !is_valid(filters) {
        return u64::MAX;
    }
    filters
        .iter()
        .map(|spec| match *spec {
            Spec::Lzma2(dict) => decoder_usage(dict, true),
            Spec::Delta(_) => DELTA_DECODER_STATE,
            Spec::Bcj(..) => FILTER_USAGE,
        })
        .fold(MEMUSAGE_BASE, u64::saturating_add)
}

/// A check field as list.c shows it: CRC32 and CRC64 as little-endian
/// numbers, any other size byte by byte.
fn check_value(field: &[u8]) -> String {
    if let Ok(word) = <[u8; 4]>::try_from(field) {
        return format!("{:08x}", u32::from_le_bytes(word));
    }
    match <[u8; 8]>::try_from(field) {
        Ok(word) => format!("{:016x}", u64::from_le_bytes(word)),
        Err(_) => field.iter().map(|byte| format!("{byte:02x}")).collect(),
    }
}

/// One .xz file listed: the rows its indexes give, what `-vv` read off
/// its blocks, and why that reading stopped short if it did.
struct File {
    name: String,
    mode: Mode,
    streams: Vec<StreamRow>,
    blocks: Vec<BlockRow>,
    facts: Facts,
    details: Vec<Detail>,
    failure: Option<&'static str>,
}

impl File {
    fn new(name: String, mode: Mode, size: u64, indexed: &[Indexed]) -> Self {
        let mut streams = Vec::new();
        let mut blocks = Vec::new();
        let (mut offset, mut uncompressed_offset, mut checks) = (0u64, 0u64, 0u32);
        for (number, stream) in (1..).zip(indexed) {
            let mut list = 0;
            let mut at = offset + HEADER_SIZE as u64;
            let start = uncompressed_offset;
            for (index, &(unpadded, uncompressed)) in (1..).zip(&stream.records) {
                blocks.push(BlockRow {
                    stream: number,
                    number_in_stream: index,
                    number_in_file: blocks.len() as u64 + 1,
                    compressed_offset: at,
                    uncompressed_offset,
                    total: ceil4(unpadded),
                    unpadded,
                    uncompressed,
                    check: stream.check,
                });
                at += ceil4(unpadded);
                uncompressed_offset += uncompressed;
                list += vli_size(unpadded) + vli_size(uncompressed);
            }
            let count = stream.records.len() as u64;
            let compressed = at - offset + index_size(count, list) + HEADER_SIZE as u64;
            streams.push(StreamRow {
                number,
                blocks: count,
                compressed_offset: offset,
                uncompressed_offset: start,
                compressed,
                uncompressed: uncompressed_offset - start,
                check: stream.check,
                padding: stream.padding,
            });
            checks |= 1 << stream.check;
            offset += compressed + stream.padding;
        }
        let facts = Facts {
            streams: streams.len() as u64,
            blocks: blocks.len() as u64,
            compressed: size,
            uncompressed: uncompressed_offset,
            padding: streams.iter().map(|stream| stream.padding).sum(),
            checks,
            ..Facts::default()
        };
        Self {
            name,
            mode,
            streams,
            blocks,
            facts,
            details: Vec::new(),
            failure: None,
        }
    }

    /// list.c's parse_block_header for the next block, from its first
    /// `header_read` bytes, the facts it bears on updated; the check
    /// value is read after.
    fn header(&mut self, buf: &[u8]) -> Result<Detail, &'static str> {
        let row = &self.blocks[self.details.len()];
        let Some(&first) = buf.first().filter(|byte| **byte != 0) else {
            return Err(reason(Ret::Data));
        };
        let header_size = (usize::from(first) + 1) * 4;
        if header_size > buf.len() {
            return Err(reason(Ret::Data));
        }
        let info = block_header(&buf[..header_size], row.check).map_err(reason)?;
        let known = (info.compressed != UNKNOWN, info.uncompressed != UNKNOWN);
        let flags = match known {
            (true, true) => "cu",
            (true, false) => "c-",
            (false, true) => "-u",
            (false, false) => "--",
        };
        self.facts.sizes &= known.0 && known.1;
        let container = header_size as u64 + check_size(row.check) as u64;
        if row.unpadded <= container {
            return Err(reason(Ret::Data));
        }
        let compressed = row.unpadded - container;
        if (known.0 && info.compressed != compressed)
            || (known.1 && info.uncompressed != row.uncompressed)
        {
            return Err(reason(Ret::Data));
        }
        let memusage = memusage(&info.filters);
        self.facts.memusage = self.facts.memusage.max(memusage);
        let has = |wanted: Bcj| {
            info.filters
                .iter()
                .any(|spec| matches!(spec, Spec::Bcj(bcj, _) if *bcj == wanted))
        };
        if has(Bcj::RiscV) {
            self.facts.version = self.facts.version.max(VERSION_RISCV);
        }
        if has(Bcj::Arm64) {
            self.facts.version = self.facts.version.max(VERSION_ARM64);
        }
        if matches!(info.filters.last(), Some(Spec::Lzma2(_))) && row.uncompressed == 0 {
            self.facts.version = self.facts.version.max(VERSION_EMPTY_LZMA2);
        }
        let filters = info
            .filters
            .iter()
            .map(filter_text)
            .collect::<Vec<_>>()
            .join(" ");
        Ok(Detail {
            check_value: "---".to_owned(),
            header_size: header_size as u64,
            flags,
            compressed,
            memusage,
            filters,
        })
    }

    /// The next block's detail, or why `-vv` stopped before it.
    fn detail(&self, block: usize) -> Result<&Detail, &'static str> {
        self.details
            .get(block)
            .ok_or(self.failure.unwrap_or(reason(Ret::Data)))
    }

    fn basic(&self, heading: bool, out: &mut String) {
        if heading {
            out.push_str("Strms  Blocks   Compressed Uncompressed  Ratio  Check   Filename\n");
        }
        let facts = &self.facts;
        let _ = writeln!(
            out,
            "{:>5} {:>7}  {:>11}  {:>11}  {:>5}  {:<7} {}",
            facts.streams,
            facts.blocks,
            nice(facts.compressed, false),
            nice(facts.uncompressed, false),
            ratio(facts.compressed, facts.uncompressed),
            check_names(facts.checks, ","),
            self.name,
        );
    }

    fn advanced(&self, out: &mut String) -> Result<(), &'static str> {
        summary(&self.facts, 0, out);
        let _ = writeln!(
            out,
            "  Streams:\n    {:>STREAM_WIDTH$} {:>BLOCK_WIDTH$} {:>OFFSET_WIDTH$} \
             {:>OFFSET_WIDTH$} {:>SIZE_WIDTH$} {:>SIZE_WIDTH$}  {:>RATIO_WIDTH$}  \
             {:<CHECK_WIDTH$} {:>PADDING_WIDTH$}",
            "Stream",
            "Blocks",
            "CompOffset",
            "UncompOffset",
            "CompSize",
            "UncompSize",
            "Ratio",
            "Check",
            "Padding",
        );
        for stream in &self.streams {
            let _ = writeln!(
                out,
                "    {:>STREAM_WIDTH$} {:>BLOCK_WIDTH$} {:>OFFSET_WIDTH$} {:>OFFSET_WIDTH$} \
                 {:>SIZE_WIDTH$} {:>SIZE_WIDTH$}  {:>RATIO_WIDTH$}  {:<CHECK_WIDTH$} \
                 {:>PADDING_WIDTH$}",
                stream.number,
                stream.blocks,
                stream.compressed_offset,
                stream.uncompressed_offset,
                stream.compressed,
                stream.uncompressed,
                ratio(stream.compressed, stream.uncompressed),
                CHECK_NAMES[usize::from(stream.check)],
                stream.padding,
            );
        }
        let detailed = self.mode.detailed();
        if !self.blocks.is_empty() {
            let check_max = self
                .streams
                .iter()
                .map(|stream| check_size(stream.check))
                .max()
                .unwrap_or(0);
            let value_width = CHECK_VALUE_WIDTH.max(2 * check_max);
            let check_width = if detailed { CHECK_WIDTH } else { 1 };
            let _ = write!(
                out,
                "  Blocks:\n    {:>STREAM_WIDTH$} {:>BLOCK_WIDTH$} {:>OFFSET_WIDTH$} \
                 {:>OFFSET_WIDTH$} {:>SIZE_WIDTH$} {:>SIZE_WIDTH$}  {:>RATIO_WIDTH$}  \
                 {:<check_width$}",
                "Stream",
                "Block",
                "CompOffset",
                "UncompOffset",
                "TotalSize",
                "UncompSize",
                "Ratio",
                "Check",
            );
            if detailed {
                let _ = write!(
                    out,
                    " {:<value_width$}  {:>HEADER_WIDTH$}  {:<FLAGS_WIDTH$} {:>SIZE_WIDTH$} \
                     {:>width$}  Filters",
                    "CheckVal",
                    "Header",
                    "Flags",
                    "CompSize",
                    "MemUsage",
                    width = MEMORY_WIDTH + 4,
                );
            }
            out.push('\n');
            for (block, row) in self.blocks.iter().enumerate() {
                let detail = if detailed {
                    Some(self.detail(block)?)
                } else {
                    None
                };
                let _ = write!(
                    out,
                    "    {:>STREAM_WIDTH$} {:>BLOCK_WIDTH$} {:>OFFSET_WIDTH$} {:>OFFSET_WIDTH$} \
                     {:>SIZE_WIDTH$} {:>SIZE_WIDTH$}  {:>RATIO_WIDTH$}  {:<check_width$}",
                    row.stream,
                    row.number_in_stream,
                    row.compressed_offset,
                    row.uncompressed_offset,
                    row.total,
                    row.uncompressed,
                    ratio(row.total, row.uncompressed),
                    CHECK_NAMES[usize::from(row.check)],
                );
                if let Some(detail) = detail {
                    let _ = write!(
                        out,
                        " {:<value_width$}  {:>HEADER_WIDTH$}  {:<FLAGS_WIDTH$} \
                         {:>SIZE_WIDTH$} {:>MEMORY_WIDTH$} MiB  {}",
                        detail.check_value,
                        detail.header_size,
                        detail.flags,
                        detail.compressed,
                        round_up_to_mib(detail.memusage),
                        detail.filters,
                    );
                }
                out.push('\n');
            }
        }
        if detailed {
            debug_lines(&self.facts, out);
        }
        Ok(())
    }

    fn robot(&self, out: &mut String) -> Result<(), &'static str> {
        let facts = &self.facts;
        let _ = writeln!(out, "name\t{}", self.name);
        let _ = writeln!(
            out,
            "file\t{}\t{}\t{}\t{}\t{}\t{}\t{}",
            facts.streams,
            facts.blocks,
            facts.compressed,
            facts.uncompressed,
            ratio(facts.compressed, facts.uncompressed),
            check_names(facts.checks, ","),
            facts.padding,
        );
        if self.mode.verbosity >= VERBOSE {
            for stream in &self.streams {
                let _ = writeln!(
                    out,
                    "stream\t{}\t{}\t{}\t{}\t{}\t{}\t{}\t{}\t{}",
                    stream.number,
                    stream.blocks,
                    stream.compressed_offset,
                    stream.uncompressed_offset,
                    stream.compressed,
                    stream.uncompressed,
                    ratio(stream.compressed, stream.uncompressed),
                    CHECK_NAMES[usize::from(stream.check)],
                    stream.padding,
                );
            }
            for (block, row) in self.blocks.iter().enumerate() {
                let detail = if self.mode.detailed() {
                    Some(self.detail(block)?)
                } else {
                    None
                };
                let _ = write!(
                    out,
                    "block\t{}\t{}\t{}\t{}\t{}\t{}\t{}\t{}\t{}",
                    row.stream,
                    row.number_in_stream,
                    row.number_in_file,
                    row.compressed_offset,
                    row.uncompressed_offset,
                    row.total,
                    row.uncompressed,
                    ratio(row.total, row.uncompressed),
                    CHECK_NAMES[usize::from(row.check)],
                );
                if let Some(detail) = detail {
                    let _ = write!(
                        out,
                        "\t{}\t{}\t{}\t{}\t{}\t{}",
                        detail.check_value,
                        detail.header_size,
                        detail.flags,
                        detail.compressed,
                        detail.memusage,
                        detail.filters,
                    );
                }
                out.push('\n');
            }
        }
        if self.mode.detailed() {
            let _ = writeln!(
                out,
                "summary\t{}\t{}\t{}",
                facts.memusage,
                if facts.sizes { "yes" } else { "no" },
                facts.version,
            );
        }
        Ok(())
    }
}

/// The lines `xz -lv` opens a file or its totals with, the number of
/// files first when `files` is not zero.
fn summary(facts: &Facts, files: u64, out: &mut String) {
    let mut line = |label: &str, value: String| {
        let _ = writeln!(out, "  {label:<LABEL_WIDTH$} {value}");
    };
    if files > 0 {
        line("Number of files:", files.to_string());
    }
    line("Streams:", facts.streams.to_string());
    line("Blocks:", facts.blocks.to_string());
    line("Compressed size:", nice(facts.compressed, true));
    line("Uncompressed size:", nice(facts.uncompressed, true));
    line("Ratio:", ratio(facts.compressed, facts.uncompressed));
    line("Check:", check_names(facts.checks, ", "));
    line("Stream Padding:", nice(facts.padding, true));
}

fn debug_lines(facts: &Facts, out: &mut String) {
    let _ = writeln!(
        out,
        "  {:<LABEL_WIDTH$} {} MiB",
        "Memory needed:",
        round_up_to_mib(facts.memusage)
    );
    let _ = writeln!(
        out,
        "  {:<LABEL_WIDTH$} {}",
        "Sizes in headers:",
        if facts.sizes { "Yes" } else { "No" }
    );
    let _ = writeln!(
        out,
        "  Minimum XZ Utils version: {}",
        version_text(facts.version)
    );
}

/// Where liblzma's file_info decoder, then list.c's block reader, stand
/// in one file.
enum Phase {
    Header,
    Padding,
    Footer,
    Index {
        check: u8,
        at: u64,
    },
    StreamHeader {
        check: u8,
        records: Vec<(u64, u64)>,
        at: u64,
    },
    BlockHeader,
    CheckValue(Detail),
    Done,
}

/// One file being listed: liblzma's file_info decoder reading the first
/// stream header, then each stream from the end, its padding, footer,
/// index and header; then for `-vv` each block's header and check field.
struct Run {
    name: String,
    size: u64,
    mode: Mode,
    phase: Phase,
    first: u8,
    target: u64,
    zeros: u64,
    found: Vec<Indexed>,
    uncompressed: u64,
    file: Option<File>,
    held: (u64, Vec<u8>),
}

impl Run {
    /// The bytes the phase reads, and the span to ask for when they are
    /// not held: a window around them later phases may find theirs in.
    fn wants(&self) -> Option<((u64, u64), (u64, u64))> {
        let back = |end: u64, size: u64| {
            let start = end.saturating_sub(WINDOW.max(size));
            ((end - size, size), (start, end - start))
        };
        let exact = |at: u64, size: u64| ((at, size), (at, size));
        Some(match &self.phase {
            Phase::Header => ((0, HEADER_SIZE as u64), (0, self.size.min(WINDOW))),
            Phase::Padding => {
                let floor = HEADER_SIZE as u64;
                let (start, held) = (self.held.0, self.held.1.len() as u64);
                let from = if start < self.target && self.target <= start + held {
                    start.max(floor)
                } else {
                    floor.max(self.target.saturating_sub(WINDOW))
                };
                exact(from, self.target - from)
            }
            Phase::Footer => back(self.target, HEADER_SIZE as u64),
            Phase::Index { at, .. } => exact(*at, self.target - at),
            Phase::StreamHeader { at, .. } => {
                let ((_, size), span) = back(at + HEADER_SIZE as u64, HEADER_SIZE as u64);
                ((*at, size), span)
            }
            Phase::BlockHeader | Phase::CheckValue(_) => {
                let file = self.file.as_ref()?;
                let row = &file.blocks[file.details.len()];
                let read = row.header_read();
                match self.phase {
                    Phase::BlockHeader if row.total <= WINDOW && read <= row.total => (
                        (row.compressed_offset, read),
                        (row.compressed_offset, row.total),
                    ),
                    Phase::BlockHeader => exact(row.compressed_offset, read),
                    _ => exact(row.check_at(), check_size(row.check) as u64),
                }
            }
            Phase::Done => return None,
        })
    }

    fn held(&self, at: u64, size: u64) -> Option<Vec<u8>> {
        let from = usize::try_from(at.checked_sub(self.held.0)?).ok()?;
        let to = from.checked_add(usize::try_from(size).ok()?)?;
        self.held.1.get(from..to).map(<[u8]>::to_vec)
    }

    /// Runs the phases on the bytes held until one needs a read, which
    /// it returns, or the file is listed. `answered` says the bytes held
    /// were just read for the phase first in line, which then stops
    /// short if they do not reach what it needs.
    fn advance(&mut self, mut answered: bool) -> Result<Option<(u64, u64)>, &'static str> {
        loop {
            let Some(((at, size), span)) = self.wants() else {
                return Ok(None);
            };
            let past = at.checked_add(size).is_none_or(|end| end > self.size);
            match self.held(at, size) {
                Some(bytes) if !past => self.take(&bytes)?,
                _ if past || answered => match self.file {
                    Some(_) => self.stop(SHORT_READ),
                    None => return Err(SHORT_READ),
                },
                _ => return Ok(Some(span)),
            }
            answered = false;
        }
    }

    fn stop(&mut self, failure: &'static str) {
        if let Some(file) = self.file.as_mut() {
            file.failure = Some(failure);
        }
        self.phase = Phase::Done;
    }

    fn take(&mut self, bytes: &[u8]) -> Result<(), &'static str> {
        let corrupt = reason(Ret::Data);
        match std::mem::replace(&mut self.phase, Phase::Done) {
            Phase::Header => {
                self.first = stream_header(bytes).map_err(reason)?;
                if self.size > VLI_MAX || self.size % 4 != 0 {
                    return Err(corrupt);
                }
                self.target = self.size;
                self.phase = Phase::Padding;
            }
            Phase::Padding => {
                let zeros = bytes.iter().rev().take_while(|byte| **byte == 0).count();
                self.zeros += zeros as u64;
                self.target -= zeros as u64;
                if self.target < 2 * HEADER_SIZE as u64 {
                    return Err(corrupt);
                }
                self.phase = if zeros == bytes.len() {
                    Phase::Padding
                } else if self.zeros % 4 != 0 {
                    return Err(corrupt);
                } else {
                    Phase::Footer
                };
            }
            Phase::Footer => {
                let (check, backward) = stream_footer(bytes).map_err(hidden)?;
                self.target -= HEADER_SIZE as u64;
                if self.target < backward + HEADER_SIZE as u64 {
                    return Err(corrupt);
                }
                self.phase = Phase::Index {
                    check,
                    at: self.target - backward,
                };
            }
            Phase::Index { check, at } => {
                let records = index(bytes).map_err(reason)?;
                let seek = records
                    .iter()
                    .map(|(unpadded, _)| ceil4(*unpadded))
                    .fold(HEADER_SIZE as u64, u64::saturating_add);
                if at < seek {
                    return Err(corrupt);
                }
                let header = at - seek;
                if header == 0 {
                    self.indexed(check, self.first, records, 0)?;
                } else if header < HEADER_SIZE as u64 {
                    return Err(corrupt);
                } else {
                    self.phase = Phase::StreamHeader {
                        check,
                        records,
                        at: header,
                    };
                }
            }
            Phase::StreamHeader { check, records, at } => {
                let header = stream_header(bytes).map_err(hidden)?;
                self.indexed(check, header, records, at)?;
            }
            Phase::BlockHeader => {
                let Some(file) = self.file.as_mut() else {
                    return Err(corrupt);
                };
                match file.header(bytes) {
                    Ok(detail) if file.blocks[file.details.len()].check == 0 => {
                        file.details.push(detail);
                        self.next_block();
                    }
                    Ok(detail) => self.phase = Phase::CheckValue(detail),
                    Err(failure) => self.stop(failure),
                }
            }
            Phase::CheckValue(mut detail) => {
                detail.check_value = check_value(bytes);
                if let Some(file) = self.file.as_mut() {
                    file.details.push(detail);
                }
                self.next_block();
            }
            Phase::Done => {}
        }
        Ok(())
    }

    /// A stream whose header has been read: checked against its footer
    /// and kept, and the stream before it next, or once the first is
    /// reached, the blocks.
    fn indexed(
        &mut self,
        check: u8,
        header: u8,
        records: Vec<(u64, u64)>,
        at: u64,
    ) -> Result<(), &'static str> {
        let corrupt = reason(Ret::Data);
        if header != check {
            return Err(corrupt);
        }
        self.uncompressed = records
            .iter()
            .try_fold(self.uncompressed, |sum, (_, size)| sum.checked_add(*size))
            .filter(|sum| *sum <= VLI_MAX)
            .ok_or(corrupt)?;
        self.found.push(Indexed {
            check,
            padding: self.zeros,
            records,
        });
        self.zeros = 0;
        self.target = at;
        if at > 0 {
            self.phase = Phase::Padding;
            return Ok(());
        }
        let found = std::mem::take(&mut self.found);
        let streams: Vec<Indexed> = found.into_iter().rev().collect();
        self.file = Some(File::new(
            std::mem::take(&mut self.name),
            self.mode,
            self.size,
            &streams,
        ));
        self.phase = Phase::Done;
        if self.mode.detailed() {
            self.next_block();
        }
        Ok(())
    }

    fn next_block(&mut self) {
        let more = self
            .file
            .as_ref()
            .is_some_and(|file| file.details.len() < file.blocks.len());
        self.phase = if more {
            Phase::BlockHeader
        } else {
            Phase::Done
        };
    }
}

/// `xz -l` over a run of files, one begun after another, each read
/// through the spans it asks for; it keeps whether the table's heading
/// has been printed and the totals of the files listed whole.
pub(in crate::compress) struct Lister {
    mode: Mode,
    headed: bool,
    files: u64,
    totals: Facts,
    run: Option<Run>,
    ask: Option<(u64, u64)>,
    asked: Option<u64>,
    error: Option<&'static str>,
}

impl Lister {
    pub(in crate::compress) fn new(mode: Mode) -> Self {
        Self {
            mode,
            headed: false,
            files: 0,
            totals: Facts::default(),
            run: None,
            ask: None,
            asked: None,
            error: None,
        }
    }

    /// Starts listing a file of `size` bytes, by `name` as xz shows it.
    pub(in crate::compress) fn begin(&mut self, name: String, size: u64) {
        (self.error, self.ask, self.asked, self.run) = (None, None, None, None);
        if size == 0 {
            self.error = Some(FILE_EMPTY);
            return;
        }
        if size < 2 * HEADER_SIZE as u64 {
            self.error = Some(TOO_SMALL);
            return;
        }
        let mut run = Run {
            name,
            size,
            mode: self.mode,
            phase: Phase::Header,
            first: 0,
            target: 0,
            zeros: 0,
            found: Vec::new(),
            uncompressed: 0,
            file: None,
            held: (0, Vec::new()),
        };
        match run.advance(false) {
            Ok(ask) => {
                self.ask = ask;
                self.run = Some(run);
            }
            Err(error) => self.error = Some(error),
        }
    }

    /// The span the file being listed waits on, as its offset and size,
    /// taken once.
    pub(in crate::compress) fn take_ask(&mut self) -> Option<(u64, u64)> {
        let ask = self.ask.take()?;
        self.asked = Some(ask.0);
        Some(ask)
    }

    /// The bytes of the span taken last, false when none was taken; once
    /// the file is read, its listing is written to `out`.
    pub(in crate::compress) fn respond(&mut self, bytes: Vec<u8>, out: &mut Vec<u8>) -> bool {
        let (Some(at), Some(run)) = (self.asked.take(), self.run.as_mut()) else {
            return false;
        };
        run.held = (at, bytes);
        match run.advance(true) {
            Ok(Some(ask)) => self.ask = Some(ask),
            Ok(None) => self.finish_file(out),
            Err(error) => {
                self.error = Some(error);
                self.run = None;
            }
        }
        true
    }

    fn finish_file(&mut self, out: &mut Vec<u8>) {
        let Some(file) = self.run.take().and_then(|run| run.file) else {
            return;
        };
        let mut text = String::new();
        let done = if self.mode.robot {
            file.robot(&mut text)
        } else if self.mode.verbosity <= WARNING {
            file.basic(!self.headed, &mut text);
            self.headed = true;
            Ok(())
        } else {
            file.advanced(&mut text)
        };
        out.extend_from_slice(text.as_bytes());
        match done {
            Ok(()) => self.add(&file.facts),
            Err(error) => self.error = Some(error),
        }
    }

    fn add(&mut self, facts: &Facts) {
        let sum = &mut self.totals;
        self.files += 1;
        sum.streams = sum.streams.wrapping_add(facts.streams);
        sum.blocks = sum.blocks.wrapping_add(facts.blocks);
        sum.compressed = sum.compressed.wrapping_add(facts.compressed);
        sum.uncompressed = sum.uncompressed.wrapping_add(facts.uncompressed);
        sum.padding = sum.padding.wrapping_add(facts.padding);
        sum.checks |= facts.checks;
        sum.memusage = sum.memusage.max(facts.memusage);
        sum.version = sum.version.max(facts.version);
        sum.sizes &= facts.sizes;
    }

    /// Why the last file's listing stopped, None when it did not.
    pub(in crate::compress) fn error(&self) -> Option<&'static str> {
        self.error
    }

    /// What `xz -l` prints after its last file: the totals of the files
    /// listed whole, always under --robot and otherwise only past one.
    pub(in crate::compress) fn totals(&self) -> String {
        let sum = &self.totals;
        let count = self.files;
        let mut out = String::new();
        if self.mode.robot {
            let _ = write!(
                out,
                "totals\t{}\t{}\t{}\t{}\t{}\t{}\t{}\t{}",
                sum.streams,
                sum.blocks,
                sum.compressed,
                sum.uncompressed,
                ratio(sum.compressed, sum.uncompressed),
                check_names(sum.checks, ","),
                sum.padding,
                count,
            );
            if self.mode.detailed() {
                let _ = write!(
                    out,
                    "\t{}\t{}\t{}",
                    sum.memusage,
                    if sum.sizes { "yes" } else { "no" },
                    sum.version,
                );
            }
            out.push('\n');
        } else if count > 1 && self.mode.verbosity <= WARNING {
            let _ = writeln!(
                out,
                "{}\n{:>5} {:>7}  {:>11}  {:>11}  {:>5}  {:<7} {count} files",
                "-".repeat(SEPARATOR_WIDTH),
                sum.streams,
                sum.blocks,
                nice(sum.compressed, false),
                nice(sum.uncompressed, false),
                ratio(sum.compressed, sum.uncompressed),
                check_names(sum.checks, ","),
            );
        } else if count > 1 {
            out.push_str("\nTotals:\n");
            summary(sum, count, &mut out);
            if self.mode.detailed() {
                debug_lines(sum, &mut out);
            }
        }
        out
    }
}

#[cfg(test)]
mod tests;
