// Adapted from XZ Utils 5.8.1 (src/xz/coder.c, and src/liblzma:
// common/block_buffer_encoder.c and common/stream_encoder_mt.c).
// https://github.com/tukaani-project/xz/tree/v5.8.1
// Licensed under 0BSD. See licenses/third_party/xz.txt.

mod check;
mod constants;
mod filter;
mod list;
mod options;
mod stream;
mod strings;
mod vli;

pub(super) use self::check::Check;
use self::check::CheckState;
use self::constants::{FOOTER_MAGIC, LZIP_MAGIC, MAGIC};
use self::filter::{Filter, Named, Spec, Stages};
pub(super) use self::list::{Lister, Mode};
use self::options::{Cuts, encoder_memory, specs};
pub(super) use self::options::{Layout, Settled, listing, read, settle};
pub(super) use self::stream::Flags;
use self::stream::{AloneDecoder, Coder, LzipDecoder, StreamDecoder, Strm};
use self::vli::{vli, vli_size};
use super::lzma::{self, AloneEncoder, CHUNK_MAX, Lzma2Encoder, MEMUSAGE_BASE, Ret};
use super::{Codec, Failure, Step};
use crate::StreamError;
use crate::io::memory::memory_fits;

const LZMA_HEADER: usize = 13;
const IO_BUFFER_SIZE: usize = 8192;
/// The filter flags of a block stored as it is: LZMA2 under the smallest
/// dictionary.
const STORED_FLAGS: [u8; 3] = [0x21, 1, 0];
const LZMA2_HEADER_UNCOMPRESSED: u64 = 3;
/// The most one allocation holds on the engine's 32-bit build, which an
/// encoder's tables must stay under on either host: xz says of one that
/// does not what it says when it cannot allocate.
const ADDRESSABLE: u64 = 1 << 31;
/// The room a threaded block's buffer keeps under that for the input one
/// call codes into it.
const BUFFER_SPARE: u64 = 1 << 20;
const HEADERS_BOUND: u64 = (1 + 1 + 2 * 9 + 3 + 4 + 64 + 3) & !3;
/// The bytes xz 5.8.1's threaded encoder counts for itself, beyond its
/// threads, as `lzma_stream_encoder_mt_memusage` reports them on the
/// pinned image.
const MT_ENCODER_STATE: u64 = 576;
/// What it counts for each thread beyond the thread's coder, input block
/// and two output buffers.
const MT_WORKER_STATE: u64 = 680;
/// What a line said of a file begins with, its name still to fill in.
const NAMED: &str = "xz: ({}): ";
pub(super) const FORMAT: &str = "xz: ({}): File format not recognized";
pub(super) const CORRUPT: &str = "xz: ({}): Compressed data is corrupt";
pub(super) const TRUNCATED: &str = "xz: ({}): Unexpected end of input";
pub(super) const UNSUPPORTED: &str = "xz: ({}): Unsupported options";
const UNSUPPORTED_CHECK: &str =
    "xz: ({}): Unsupported type of integrity check; not verifying file integrity";
const NO_MEMORY: &str = "xz: ({}): Cannot allocate memory";

fn padding(size: u64) -> usize {
    ((4 - (size & 3)) & 3) as usize
}

/// A chain's filter flags as a block header holds them, one filter
/// after another, and how many filters they are.
struct Flagged {
    flags: Vec<u8>,
    filters: u8,
}

impl Flagged {
    /// A chain's flags, None for a chain no .xz block holds.
    fn of(chain: &[Named]) -> Option<Self> {
        let props = chain.last()?.coder()?.lzma2_props();
        let mut flags = Vec::new();
        for filter in chain {
            flags.extend_from_slice(&filter.spec().flags(props)?);
        }
        Some(Self {
            flags,
            filters: chain.len() as u8,
        })
    }

    fn stored() -> Self {
        Self {
            flags: STORED_FLAGS.to_vec(),
            filters: 1,
        }
    }

    /// The size of a block header carrying the sizes given and these
    /// filters: two bytes, the sizes, the filter flags and the CRC32,
    /// rounded up to four.
    fn header_size(&self, compressed: Option<u64>, uncompressed: Option<u64>) -> u64 {
        let sizes = compressed.map_or(0, vli_size) + uncompressed.map_or(0, vli_size);
        let size = 1 + 1 + 4 + sizes + self.flags.len() as u64;
        (size + 3) & !3
    }
}

fn block_header(
    size: u64,
    compressed: Option<u64>,
    uncompressed: Option<u64>,
    flagged: &Flagged,
    out: &mut Vec<u8>,
) {
    let start = out.len();
    out.push(((size - 4) / 4) as u8);
    out.push(flagged.filters - 1);
    if let Some(compressed) = compressed {
        vli(compressed, out);
        out[start + 1] |= 0x40;
    }
    if let Some(uncompressed) = uncompressed {
        vli(uncompressed, out);
        out[start + 1] |= 0x80;
    }
    out.extend_from_slice(&flagged.flags);
    out.resize(start + size as usize - 4, 0);
    let crc = lzma::crc32(0, &out[start..]);
    out.extend_from_slice(&crc.to_le_bytes());
}

fn lzma2_bound(size: u64) -> u64 {
    size + size.div_ceil(CHUNK_MAX as u64) * LZMA2_HEADER_UNCOMPRESSED + 1
}

/// The most room a block of `size` bytes may take in xz's threaded
/// encoder: its headers at their largest and its data stored.
fn block_bound(size: u64) -> u64 {
    HEADERS_BOUND + ((lzma2_bound(size) + 3) & !3)
}

/// The stages a chain's encoder starts with, as liblzma's makes them:
/// Options for a start offset its converter refuses, and Mem for tables
/// past what the engine addresses, or the host lets it take where `spare`
/// has none to hand on.
fn admitted(chain: &[Named], spare: Option<&Lzma2Encoder>) -> Result<Stages, Ret> {
    let stages = Stages::new(&specs(chain))?;
    let made = chain
        .last()
        .and_then(Named::coder)
        .filter(|options| !spare.is_some_and(|spare| spare.suits(options)))
        .map_or(0, |options| options.made());
    if encoder_memory(chain) >= ADDRESSABLE || !memory_fits(made as usize) {
        return Err(Ret::Mem);
    }
    Ok(stages)
}

/// Why an encoder stopped short of its data's end: xz refused the file,
/// xz gave the run up over the chain a number names, or the engine
/// failed.
#[derive(Debug)]
enum Stop {
    Refused(Ret),
    Fatal(usize, Ret),
    Broken(StreamError),
}

struct Block {
    stages: Stages,
    lzma2: Option<Lzma2Encoder>,
    flagged: Flagged,
    specs: Vec<Spec>,
    check: CheckState,
    uncompressed: u64,
    compressed: u64,
    data: Vec<u8>,
}

/// An .xz stream as xz writes it. Threaded (its default) the input is cut
/// into blocks of `block_size` bytes, each coded afresh and written once
/// coded, its header carrying its sizes; unthreaded (-T1) the input is one
/// block whose header carries none. `--block-list` and, unthreaded,
/// `--block-size` end a block early, and each block's data goes afresh
/// through the filters of the chain the list names for it. A threaded
/// block is written once the block after it has started or the input
/// has ended: xz's threads leave what is written before a block that
/// cannot start to timing, and here the block before it never is. The
/// coder of a block that has ended is kept for the next one.
struct XzStreamEncoder {
    settled: Settled,
    check: Check,
    block_size: Option<u64>,
    cuts: Cuts,
    started: bool,
    block: Option<Block>,
    coded: Option<Block>,
    spare: Option<Lzma2Encoder>,
    records: Vec<(u64, u64)>,
}

impl XzStreamEncoder {
    fn new(settled: &Settled, check: Check, threaded: bool) -> Self {
        Self {
            settled: settled.clone(),
            check,
            block_size: threaded.then(|| settled.block()),
            cuts: settled.cuts(threaded),
            started: false,
            block: None,
            coded: None,
            spare: None,
            records: Vec::new(),
        }
    }

    fn flags(&self) -> [u8; 2] {
        [0, self.check.id()]
    }

    /// The block the input now goes into, coded with the chain the cuts
    /// name for it.
    fn open(&mut self, out: &mut Vec<u8>) -> Result<Block, Stop> {
        let chain = self.settled.chain_of(self.cuts.chain());
        let stages = admitted(chain, self.spare.as_ref()).map_err(Stop::Refused)?;
        let unfit = || Stop::Broken(StreamError::new("an .xz block's filters end in LZMA2"));
        let options = chain.last().and_then(Named::coder).ok_or_else(unfit)?;
        let flagged = Flagged::of(chain).ok_or_else(unfit)?;
        if self.block_size.is_none() {
            let size = flagged.header_size(None, None);
            block_header(size, None, None, &flagged, out);
        }
        let chain = specs(chain);
        let lzma2 = match self.spare.take() {
            Some(spare) => spare.again(&options),
            None => Lzma2Encoder::new(&options),
        };
        Ok(Block {
            stages,
            lzma2: Some(lzma2),
            flagged,
            specs: chain,
            check: self.check.start(),
            uncompressed: 0,
            compressed: 0,
            data: Vec::new(),
        })
    }

    fn encode(&mut self, input: &[u8], finish: bool, out: &mut Vec<u8>) -> Result<bool, Stop> {
        if !self.started {
            self.started = true;
            out.extend_from_slice(MAGIC);
            out.extend_from_slice(&self.flags());
            out.extend_from_slice(&lzma::crc32(0, &self.flags()).to_le_bytes());
        }
        let mut rest = input;
        loop {
            if rest.is_empty() && !finish {
                return Ok(false);
            }
            if self.block.is_none() {
                let next = if rest.is_empty() {
                    None
                } else {
                    Some(self.open(out)?)
                };
                if let Some(coded) = self.coded.take() {
                    self.close(coded, out).map_err(Stop::Broken)?;
                }
                if next.is_none() {
                    self.end(out);
                    return Ok(true);
                }
                self.block = next;
            }
            let Some(block) = self.block.as_mut() else {
                continue;
            };
            let mut room = self.cuts.remaining();
            if let Some(size) = self.block_size {
                room = room.min(size - block.uncompressed);
            }
            let count = (rest.len() as u64).min(room);
            let (now, later) = rest.split_at(count as usize);
            rest = later;
            block.check.update(now);
            block.uncompressed += count;
            self.cuts.take(count);
            let cut = self.cuts.remaining() == 0;
            let full = self.block_size == Some(block.uncompressed);
            let last = cut || full || (finish && rest.is_empty());
            let filtered;
            let now = if block.stages.is_empty() {
                now
            } else {
                let mut data = now.to_vec();
                block.stages.run(&mut data, last);
                filtered = data;
                &filtered
            };
            let Some(lzma2) = block.lzma2.as_mut() else {
                return Err(Stop::Broken(StreamError::new("a block codes once")));
            };
            let done = if self.block_size.is_some() {
                if block.data.len() as u64 + BUFFER_SPARE > ADDRESSABLE {
                    return Err(Stop::Refused(Ret::Mem));
                }
                lzma2.encode(now, last, &mut block.data)
            } else {
                let before = out.len();
                let done = lzma2.encode(now, last, out);
                block.compressed += (out.len() - before) as u64;
                done
            };
            if done {
                self.spare = block.lzma2.take();
            }
            if done && self.block_size.is_some() {
                self.coded = self.block.take();
            } else if done {
                if let Some(block) = self.block.take() {
                    self.close(block, out).map_err(Stop::Broken)?;
                }
            }
            if cut && self.cuts.next() && self.block_size.is_none() {
                let number = self.cuts.chain();
                admitted(self.settled.chain_of(number), self.spare.as_ref())
                    .map_err(|ret| Stop::Fatal(number, ret))?;
            }
        }
    }

    fn close(&mut self, block: Block, out: &mut Vec<u8>) -> Result<(), StreamError> {
        let check_size = self.check.size();
        let Some(block_size) = self.block_size else {
            out.resize(out.len() + padding(block.compressed), 0);
            out.extend_from_slice(&block.check.finish());
            let unpadded = block.flagged.header_size(None, None) + block.compressed + check_size;
            self.records.push((unpadded, block.uncompressed));
            return Ok(());
        };
        let bound = block_bound(block_size);
        let size = block.flagged.header_size(Some(bound), Some(block_size));
        let compressed = block.data.len() as u64;
        if size + compressed + padding(compressed) as u64 + check_size > bound {
            return self.store(block, out);
        }
        block_header(
            size,
            Some(compressed),
            Some(block.uncompressed),
            &block.flagged,
            out,
        );
        out.extend_from_slice(&block.data);
        out.resize(out.len() + padding(compressed), 0);
        out.extend_from_slice(&block.check.finish());
        self.records
            .push((size + compressed + check_size, block.uncompressed));
        Ok(())
    }

    /// A block too big for xz's threaded output buffer, which xz writes
    /// again as stored chunks under the smallest dictionary and no other
    /// filter.
    fn store(&mut self, block: Block, out: &mut Vec<u8>) -> Result<(), StreamError> {
        let input = unpack_block(&block.data, &block.specs, block.uncompressed as usize)?;
        let stored = Flagged::stored();
        let compressed = lzma2_bound(input.len() as u64);
        let size = stored.header_size(Some(compressed), Some(input.len() as u64));
        block_header(
            size,
            Some(compressed),
            Some(input.len() as u64),
            &stored,
            out,
        );
        for (index, chunk) in input.chunks(CHUNK_MAX as usize).enumerate() {
            out.push(if index == 0 { 1 } else { 2 });
            out.extend_from_slice(&((chunk.len() - 1) as u16).to_be_bytes());
            out.extend_from_slice(chunk);
        }
        out.push(0);
        out.resize(out.len() + padding(compressed), 0);
        out.extend_from_slice(&block.check.finish());
        self.records
            .push((size + compressed + self.check.size(), input.len() as u64));
        Ok(())
    }

    fn end(&mut self, out: &mut Vec<u8>) {
        let start = out.len();
        out.push(0);
        vli(self.records.len() as u64, out);
        for &(unpadded, uncompressed) in &self.records {
            vli(unpadded, out);
            vli(uncompressed, out);
        }
        out.resize(out.len() + padding((out.len() - start) as u64), 0);
        let crc = lzma::crc32(0, &out[start..]);
        out.extend_from_slice(&crc.to_le_bytes());
        let index_size = (out.len() - start) as u32;
        let mut footer = (index_size / 4 - 1).to_le_bytes().to_vec();
        footer.extend_from_slice(&self.flags());
        out.extend_from_slice(&lzma::crc32(0, &footer).to_le_bytes());
        out.extend_from_slice(&footer);
        out.extend_from_slice(FOOTER_MAGIC);
    }
}

/// How xz lays a compressed stream out.
#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub(super) enum Container {
    Xz { check: Check, threaded: bool },
    Lzma,
    Raw,
}

/// A chain's data with nothing around it: what its filters make of the
/// input, coded as LZMA2 or as the LZMA of a .lzma file.
struct RawEncoder {
    stages: Stages,
    coder: RawCoder,
}

enum RawCoder {
    Lzma1(Box<AloneEncoder>),
    Lzma2(Box<Lzma2Encoder>),
}

impl RawEncoder {
    fn encode(&mut self, input: &[u8], finish: bool, out: &mut Vec<u8>) -> bool {
        let filtered;
        let input = if self.stages.is_empty() {
            input
        } else {
            let mut data = input.to_vec();
            self.stages.run(&mut data, finish);
            filtered = data;
            &filtered
        };
        match &mut self.coder {
            RawCoder::Lzma1(coder) => coder.encode(input, finish, out),
            RawCoder::Lzma2(coder) => coder.encode(input, finish, out),
        }
    }
}

enum Writer {
    Xz(Box<XzStreamEncoder>),
    Lzma(Box<AloneEncoder>),
    Raw(Box<RawEncoder>),
}

/// xz's line for a file its encoder will not code, which ends that file
/// and leaves the run to go on.
fn refused(ret: Ret) -> Failure {
    Failure {
        reasons: vec![message(ret).to_owned()],
        fatal: false,
        exit_code: 1,
        keeps_output: false,
        first_header: false,
        progress: vec![None],
    }
}

/// xz's line for a block whose chain its one-thread encoder cannot
/// change to, which ends the run.
fn changing(number: usize, ret: Ret) -> Failure {
    let why = message(ret).trim_start_matches(NAMED);
    Failure {
        reasons: vec![format!(
            "xz: Error changing to filter chain {number}: {why}"
        )],
        fatal: true,
        exit_code: 1,
        keeps_output: false,
        first_header: false,
        progress: vec![None],
    }
}

/// xz with the chains its options settled, in the container given; the
/// bytes are liblzma 5.8's, written 8 KiB at a time as xz writes them. A
/// chain liblzma's encoder refuses to start ends the file with xz's line
/// for it: before any byte, but past the stream header where the encoder
/// is the threaded one, which starts a block's coder only when there is
/// data for it. A chain one thread cannot change to ends the run where
/// xz exits, the output it had not yet written lost.
pub(super) struct Encoder {
    writer: Option<Writer>,
    pending: Vec<u8>,
    at: usize,
    written: u64,
    ended: bool,
    failure: Option<Failure>,
}

impl Encoder {
    pub(super) fn new(settled: &Settled, container: Container) -> Result<Self, StreamError> {
        let threaded = matches!(container, Container::Xz { threaded: true, .. });
        let mut encoder = Self {
            writer: None,
            pending: Vec::new(),
            at: 0,
            written: 0,
            ended: false,
            failure: None,
        };
        let chain = settled.first();
        if !threaded {
            if let Err(ret) = admitted(chain, None) {
                encoder.ended = true;
                encoder.failure = Some(refused(ret));
                return Ok(encoder);
            }
        }
        let unfit = || StreamError::new("a chain's last filter is its LZMA coder");
        let coder = || chain.last().and_then(Named::coder).ok_or_else(unfit);
        encoder.writer = Some(match container {
            Container::Xz { check, threaded } => {
                Writer::Xz(Box::new(XzStreamEncoder::new(settled, check, threaded)))
            }
            Container::Lzma => Writer::Lzma(Box::new(AloneEncoder::new(&coder()?))),
            Container::Raw => Writer::Raw(Box::new(RawEncoder {
                stages: Stages::new(&specs(chain)).map_err(|_| unfit())?,
                coder: match chain.last() {
                    Some(Named::Lzma1(_)) => {
                        RawCoder::Lzma1(Box::new(AloneEncoder::raw(&coder()?)))
                    }
                    _ => RawCoder::Lzma2(Box::new(Lzma2Encoder::new(&coder()?))),
                },
            })),
        });
        Ok(encoder)
    }

    /// The bytes held that end a whole 8 KiB of the output so far.
    fn whole(&self) -> usize {
        let unit = IO_BUFFER_SIZE as u64;
        let total = self.written + (self.pending.len() - self.at) as u64;
        (total / unit * unit).saturating_sub(self.written) as usize
    }
}

impl Codec for Encoder {
    const ENCODING: bool = true;

    fn step(&mut self, input: &[u8], output: &mut [u8], eof: bool) -> Result<Step, StreamError> {
        let mut step = Step::default();
        if let (false, Some(writer)) = (self.ended, self.writer.as_mut()) {
            let coded = match writer {
                Writer::Xz(writer) => writer.encode(input, eof, &mut self.pending),
                Writer::Lzma(writer) => Ok(writer.encode(input, eof, &mut self.pending)),
                Writer::Raw(writer) => Ok(writer.encode(input, eof, &mut self.pending)),
            };
            match coded {
                Ok(ended) => self.ended = ended,
                Err(Stop::Refused(ret)) => self.failure = Some(refused(ret)),
                Err(Stop::Fatal(number, ret)) => {
                    self.failure = Some(changing(number, ret));
                    self.pending.truncate(self.at + self.whole());
                }
                Err(Stop::Broken(error)) => return Err(error),
            }
            self.ended |= self.failure.is_some();
        }
        step.consumed = input.len();
        let held = self.pending.len() - self.at;
        let ready = if self.ended { held } else { self.whole() };
        step.produced = output.len().min(ready);
        output[..step.produced].copy_from_slice(&self.pending[self.at..self.at + step.produced]);
        self.at += step.produced;
        self.written += step.produced as u64;
        if self.at == self.pending.len() {
            self.pending.clear();
            self.at = 0;
        }
        step.ended = self.ended && self.pending.is_empty();
        if step.ended {
            step.failure = self.failure.take();
        }
        Ok(step)
    }
}

/// The lines `xz -vv` starts a run with, before any input: the default
/// filter chain when a block is coded with it, the threads a threaded
/// .xz encoder may use, the most memory an encoder of a chain in use
/// needs and the most a decoder of its output will, each rounded up to a
/// MiB as xz shows it, with no limit set. A run that decodes names the
/// chain and the memory its decoder needs.
pub(super) fn describe(
    settled: &Settled,
    container: Container,
    threads: u32,
    decode: bool,
) -> Vec<String> {
    let mut lines = Vec::new();
    if settled.default_used() {
        lines.push(format!("Filter chain: {}", settled.text()));
    }
    let decoder = settled.decoder_memory().div_ceil(1 << 20);
    let needed =
        |memory: u64| format!("{memory} MiB of memory is required. The limiter is disabled.");
    if decode {
        lines.push(needed(decoder));
        return lines;
    }
    let encoder = match container {
        Container::Xz { threaded: true, .. } => {
            lines.push(format!("Using up to {threads} threads."));
            threaded_memory(settled, threads)
        }
        _ => settled.encoder_memory(),
    };
    lines.push(needed(encoder.div_ceil(1 << 20)));
    lines.push(format!("Decompression will need {decoder} MiB of memory."));
    lines
}

/// The memory liblzma counts xz's threaded encoder as using with
/// `threads` threads: each thread's coder, its input block and the two
/// output buffers the queue keeps for it, and the encoder's own state.
fn threaded_memory(settled: &Settled, threads: u32) -> u64 {
    let block = settled.block();
    let worker = [
        MT_WORKER_STATE,
        block,
        settled.encoder_memory(),
        block_bound(block).saturating_mul(2),
    ]
    .into_iter()
    .fold(0, u64::saturating_add);
    (MEMUSAGE_BASE + MT_ENCODER_STATE).saturating_add(worker.saturating_mul(u64::from(threads)))
}

/// The inputs a decoder takes: xz's -F, where auto is an .xz, .lz or
/// .lzma input by its first bytes and raw is a filter chain's data with
/// no container.
#[derive(Clone, PartialEq, Eq, Debug)]
pub(super) enum Accept {
    Auto,
    Xz,
    Lzma,
    Lzip,
    Raw(Vec<Spec>),
}

impl Accept {
    /// A raw stream of what `settled`'s chain writes.
    pub(super) fn raw(settled: &Settled) -> Self {
        Self::Raw(specs(&settled.chain))
    }
}

/// Whether `head`, an input's first 13 bytes or all of a shorter one,
/// reads as a .lzma header as xz judges one: valid properties, a
/// dictionary of 2^n or 2^n + 2^(n-1) bytes, and a size under 256 GiB
/// unless unknown.
fn is_lzma(head: &[u8]) -> bool {
    if head.len() < LZMA_HEADER || head[0] > (4 * 5 + 4) * 9 + 8 {
        return false;
    }
    let lp = (head[0] % 45) / 9;
    let lc = head[0] % 9;
    if lc + lp > 4 {
        return false;
    }
    let dict = u32::from_le_bytes(head[1..5].try_into().expect("four bytes"));
    if dict != u32::MAX {
        let mut d = dict.wrapping_sub(1);
        d |= d >> 2;
        d |= d >> 3;
        d |= d >> 4;
        d |= d >> 8;
        d |= d >> 16;
        if d.wrapping_add(1) != dict || dict == 0 {
            return false;
        }
    }
    let size = u64::from_le_bytes(head[5..13].try_into().expect("eight bytes"));
    size == u64::MAX || size <= 1 << 38
}

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
enum Phase {
    Start,
    Run,
    Trailing,
    Copy,
    Done,
}

fn message(ret: Ret) -> &'static str {
    match ret {
        Ret::Format => FORMAT,
        Ret::Options => UNSUPPORTED,
        Ret::Buf => TRUNCATED,
        Ret::Mem => NO_MEMORY,
        Ret::UnsupportedCheck => UNSUPPORTED_CHECK,
        Ret::Ok | Ret::StreamEnd | Ret::Data => CORRUPT,
    }
}

/// xz -d as xz 5.8 runs it on one processor: input read 8 KiB at a time
/// and output written 8 KiB at a time, since where a read ends decides
/// how far corrupt data decodes before the decoder notices. The first
/// read picks the format; with `passthrough` (`-dcf`) an input in no
/// format it accepts is copied as it is. Concatenated .xz streams and
/// .lz members are read on, the bytes after the last .lz member are left
/// unread, and anything after a .lzma file or raw stream is corrupt;
/// under --single-stream (`flags` not concatenated) whatever follows the
/// first stream is left unread. A warning is kept with the input and
/// output counts it came at, and the run goes on.
pub(super) struct Decoder {
    accept: Accept,
    passthrough: bool,
    flags: Flags,
    phase: Phase,
    strm: Option<Strm>,
    staged: Vec<u8>,
    in_buf: Vec<u8>,
    in_at: usize,
    src_eof: bool,
    finish: bool,
    trailing_ok: bool,
    out_buf: Vec<u8>,
    out_used: usize,
    pending: Vec<u8>,
    pending_at: usize,
    produced: u64,
    copied: u64,
    said: Vec<(&'static str, Option<[u64; 2]>)>,
    failure: Option<Failure>,
}

impl Decoder {
    pub(super) fn new(accept: Accept, passthrough: bool, flags: Flags) -> Self {
        Self {
            accept,
            passthrough,
            flags,
            phase: Phase::Start,
            strm: None,
            staged: Vec::new(),
            in_buf: Vec::new(),
            in_at: 0,
            src_eof: false,
            finish: false,
            trailing_ok: !flags.concatenated,
            out_buf: vec![0; IO_BUFFER_SIZE],
            out_used: 0,
            pending: Vec::new(),
            pending_at: 0,
            produced: 0,
            copied: 0,
            said: Vec::new(),
            failure: None,
        }
    }

    /// xz's io_read of `size` bytes: done once that many are in, or
    /// short at the end of the input, which it then knows has ended.
    fn read(&mut self, size: usize, input: &[u8], taken: &mut usize, eof: bool) -> Option<Vec<u8>> {
        let count = (size - self.staged.len()).min(input.len() - *taken);
        self.staged
            .extend_from_slice(&input[*taken..*taken + count]);
        *taken += count;
        if self.staged.len() < size && !(eof && *taken == input.len()) {
            return None;
        }
        if self.staged.len() < size {
            self.src_eof = true;
        }
        Some(std::mem::take(&mut self.staged))
    }

    fn consumed(&self) -> u64 {
        self.strm.as_ref().map_or(0, |strm| strm.total_in)
    }

    /// The input taken and output made so far, which xz -v shows beside
    /// a line said once its progress began (`started`); None when it
    /// says the line bare, as it does while either count is zero.
    fn shown(&self, started: bool) -> Option<[u64; 2]> {
        let at = [self.consumed(), self.produced];
        (started && at[0] > 0 && at[1] > 0).then_some(at)
    }

    /// The run's lines so far, each with the counts it came at.
    fn lines(&mut self) -> (Vec<String>, Vec<Option<[u64; 2]>>) {
        std::mem::take(&mut self.said)
            .into_iter()
            .map(|(line, at)| (line.to_owned(), at))
            .unzip()
    }

    fn flush(&mut self) {
        self.pending
            .extend_from_slice(&self.out_buf[..self.out_used]);
        self.out_used = 0;
    }

    fn succeed(&mut self) {
        self.phase = Phase::Done;
        if !self.said.is_empty() {
            let (reasons, progress) = self.lines();
            self.failure = Some(Failure {
                reasons,
                fatal: false,
                exit_code: 2,
                keeps_output: true,
                first_header: false,
                progress,
            });
        }
    }

    /// The run ends on `ret`; `started` says xz had begun its progress,
    /// which it has not while still recognizing the input.
    fn fail(&mut self, ret: Ret, started: bool) {
        self.phase = Phase::Done;
        let at = self.shown(started);
        self.said.push((message(ret), at));
        let (reasons, progress) = self.lines();
        self.failure = Some(Failure {
            reasons,
            fatal: false,
            exit_code: 1,
            keeps_output: false,
            first_header: !started,
            progress,
        });
    }

    /// xz's coder_init: the format the first read shows, and a first call
    /// with no room for output that reads the headers.
    fn start(&mut self) {
        let head = &self.in_buf[..];
        let coder = match &self.accept {
            Accept::Raw(chain) => match Filter::chain(chain) {
                Ok(filter) => Coder::Raw(filter),
                Err(ret) => return self.fail(ret, false),
            },
            Accept::Xz | Accept::Auto if head.starts_with(MAGIC) => {
                Coder::Stream(Box::new(StreamDecoder::new(self.flags)))
            }
            Accept::Lzip | Accept::Auto if head.starts_with(LZIP_MAGIC) => {
                self.trailing_ok = true;
                Coder::Lzip(Box::new(LzipDecoder::new(self.flags)))
            }
            Accept::Lzma | Accept::Auto if is_lzma(head) => {
                Coder::Alone(Box::new(AloneDecoder::new()))
            }
            _ if self.passthrough => {
                self.copied = self.in_buf.len() as u64;
                self.pending.append(&mut self.in_buf);
                self.phase = Phase::Copy;
                return;
            }
            _ => return self.fail(Ret::Format, false),
        };
        let raw = matches!(coder, Coder::Raw(_));
        let mut strm = Strm::new(coder);
        if !raw {
            loop {
                let (ret, used, _) = strm.code(&self.in_buf[self.in_at..], &mut [], false);
                self.in_at += used;
                match ret {
                    Ret::UnsupportedCheck => self.said.push((UNSUPPORTED_CHECK, None)),
                    Ret::Ok | Ret::StreamEnd => break,
                    ret => {
                        self.strm = Some(strm);
                        return self.fail(ret, false);
                    }
                }
            }
        }
        self.strm = Some(strm);
        self.finish = self.src_eof;
        self.phase = Phase::Run;
    }

    /// One turn of xz's coder_normal loop.
    fn turn(&mut self) {
        let Some(strm) = self.strm.as_mut() else {
            return self.fail(Ret::Data, true);
        };
        let (ret, used, made) = strm.code(
            &self.in_buf[self.in_at..],
            &mut self.out_buf[self.out_used..],
            self.finish,
        );
        self.in_at += used;
        self.out_used += made;
        self.produced += made as u64;
        if self.out_used == IO_BUFFER_SIZE {
            self.flush();
        }
        match ret {
            Ret::Ok => {}
            Ret::UnsupportedCheck => {
                let at = self.shown(true);
                self.said.push((UNSUPPORTED_CHECK, at));
            }
            Ret::StreamEnd => {
                self.flush();
                if self.trailing_ok || (self.in_at == self.in_buf.len() && self.src_eof) {
                    self.succeed();
                } else if self.in_at == self.in_buf.len() {
                    self.phase = Phase::Trailing;
                } else {
                    self.fail(Ret::Data, true);
                }
            }
            ret => {
                self.flush();
                self.fail(ret, true);
            }
        }
    }

    /// Moves the run on; false when it waits for more input.
    fn advance(&mut self, input: &[u8], taken: &mut usize, eof: bool) -> bool {
        match self.phase {
            Phase::Start => {
                let Some(head) = self.read(IO_BUFFER_SIZE, input, taken, eof) else {
                    return false;
                };
                self.in_buf = head;
                self.start();
            }
            Phase::Run => {
                if self.in_at == self.in_buf.len() && !self.finish {
                    let Some(read) = self.read(IO_BUFFER_SIZE, input, taken, eof) else {
                        return false;
                    };
                    self.in_buf = read;
                    self.in_at = 0;
                    self.finish = self.src_eof;
                }
                self.turn();
            }
            Phase::Trailing => {
                let Some(read) = self.read(1, input, taken, eof) else {
                    return false;
                };
                if read.is_empty() {
                    self.succeed();
                } else {
                    self.fail(Ret::Data, true);
                }
            }
            Phase::Copy => {
                if *taken == input.len() {
                    if !eof {
                        return false;
                    }
                    self.phase = Phase::Done;
                } else {
                    let count = (input.len() - *taken).min(IO_BUFFER_SIZE);
                    self.pending
                        .extend_from_slice(&input[*taken..*taken + count]);
                    *taken += count;
                    self.copied += count as u64;
                }
            }
            Phase::Done => {}
        }
        true
    }
}

impl Codec for Decoder {
    const ENCODING: bool = false;

    fn step(&mut self, input: &[u8], output: &mut [u8], eof: bool) -> Result<Step, StreamError> {
        let mut step = Step::default();
        loop {
            let count = (self.pending.len() - self.pending_at).min(output.len() - step.produced);
            output[step.produced..step.produced + count]
                .copy_from_slice(&self.pending[self.pending_at..self.pending_at + count]);
            step.produced += count;
            self.pending_at += count;
            if self.pending_at < self.pending.len() {
                return Ok(step);
            }
            self.pending.clear();
            self.pending_at = 0;
            if self.phase == Phase::Done {
                step.consumed = input.len();
                step.ended = true;
                step.failure = self.failure.take();
                return Ok(step);
            }
            if !self.advance(input, &mut step.consumed, eof) {
                return Ok(step);
            }
        }
    }

    fn taken(&self) -> Option<u64> {
        Some(if self.strm.is_some() {
            self.consumed()
        } else {
            self.copied
        })
    }
}

/// A block's data of `size` bytes decoded whole through its chain, for
/// an encoder that takes its own block back.
fn unpack_block(data: &[u8], chain: &[Spec], size: usize) -> Result<Vec<u8>, StreamError> {
    let undone = |ret: Ret| StreamError::new(format!("a block did not decode: {ret:?}"));
    let mut decoder = Filter::chain(chain).map_err(undone)?;
    let mut out = vec![0; size + 1];
    let (mut in_pos, mut out_pos) = (0, 0);
    loop {
        let before = (in_pos, out_pos);
        match decoder.code(data, &mut in_pos, &mut out, &mut out_pos) {
            Ret::StreamEnd if out_pos == size => break,
            Ret::Ok if (in_pos, out_pos) != before => {}
            ret => return Err(undone(ret)),
        }
    }
    out.truncate(size);
    Ok(out)
}

#[cfg(test)]
mod chain_tests;
#[cfg(test)]
mod tests;
