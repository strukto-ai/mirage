// Adapted from XZ Utils 5.8.1 (src/xz/coder.c, and src/liblzma:
// common/block_buffer_encoder.c and common/stream_encoder_mt.c).
// https://github.com/tukaani-project/xz/tree/v5.8.1
// Licensed under 0BSD. See licenses/third_party/xz.txt.

mod check;
mod constants;
mod filter;
mod list;
mod stream;
mod vli;

pub(super) use self::check::Check;
use self::check::CheckState;
use self::constants::{FOOTER_MAGIC, LZIP_MAGIC, MAGIC};
use self::filter::{Filter, Spec};
pub(super) use self::list::{Lister, Mode};
pub(super) use self::stream::Flags;
use self::stream::{AloneDecoder, Coder, LzipDecoder, StreamDecoder, Strm};
use self::vli::{vli, vli_size};
use super::lzma::{
    self, AloneEncoder, CHUNK_MAX, LzDecoder, Lzma2Encoder, MEMUSAGE_BASE, Options, Ret,
};
use super::{Failure, Pack, Step, Unpack};
use crate::StreamError;

const LZMA_HEADER: usize = 13;
const IO_BUFFER_SIZE: usize = 8192;
const LZMA2_FILTER: u8 = 0x21;
const LZMA2_HEADER_UNCOMPRESSED: u64 = 3;
const HEADERS_BOUND: u64 = (1 + 1 + 2 * 9 + 3 + 4 + 64 + 3) & !3;
const BLOCK_SIZE_MIN: u64 = 1 << 20;
/// The bytes xz 5.8.1's threaded encoder counts for itself, beyond its
/// threads, as `lzma_stream_encoder_mt_memusage` reports them on the
/// pinned image.
const MT_ENCODER_STATE: u64 = 576;
/// What it counts for each thread beyond the thread's coder, input block
/// and two output buffers.
const MT_WORKER_STATE: u64 = 680;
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

/// The size of a block header carrying the sizes given and one LZMA2
/// filter: two bytes, the sizes, three bytes of filter flags and the
/// CRC32, rounded up to four.
fn header_size(compressed: Option<u64>, uncompressed: Option<u64>) -> u64 {
    let size = 1 + 1 + 4 + compressed.map_or(0, vli_size) + uncompressed.map_or(0, vli_size) + 3;
    (size + 3) & !3
}

fn block_header(
    size: u64,
    compressed: Option<u64>,
    uncompressed: Option<u64>,
    props: u8,
    out: &mut Vec<u8>,
) {
    let start = out.len();
    out.push(((size - 4) / 4) as u8);
    out.push(0);
    if let Some(compressed) = compressed {
        vli(compressed, out);
        out[start + 1] |= 0x40;
    }
    if let Some(uncompressed) = uncompressed {
        vli(uncompressed, out);
        out[start + 1] |= 0x80;
    }
    out.extend_from_slice(&[LZMA2_FILTER, 1, props]);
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

struct Block {
    lzma2: Lzma2Encoder,
    check: CheckState,
    uncompressed: u64,
    compressed: u64,
    data: Vec<u8>,
}

/// An .xz stream as xz writes it. Threaded (its default) the input is cut
/// into blocks of `block_size` bytes, each coded afresh and written once
/// coded, its header carrying its sizes; unthreaded (-T1) the input is one
/// block whose header carries none.
struct XzStreamEncoder {
    options: Options,
    check: Check,
    block_size: Option<u64>,
    started: bool,
    block: Option<Block>,
    records: Vec<(u64, u64)>,
}

impl XzStreamEncoder {
    fn new(options: Options, check: Check, threaded: bool) -> Self {
        let block_size = threaded.then(|| (3 * options.dict_size as u64).max(BLOCK_SIZE_MIN));
        Self {
            options,
            check,
            block_size,
            started: false,
            block: None,
            records: Vec::new(),
        }
    }

    fn flags(&self) -> [u8; 2] {
        [0, self.check.id()]
    }

    fn encode(
        &mut self,
        input: &[u8],
        finish: bool,
        out: &mut Vec<u8>,
    ) -> Result<bool, StreamError> {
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
                if rest.is_empty() {
                    self.end(out);
                    return Ok(true);
                }
                if self.block_size.is_none() {
                    let size = header_size(None, None);
                    block_header(size, None, None, self.options.lzma2_props(), out);
                }
                self.block = Some(Block {
                    lzma2: Lzma2Encoder::new(&self.options),
                    check: self.check.start(),
                    uncompressed: 0,
                    compressed: 0,
                    data: Vec::new(),
                });
            }
            let Some(block) = self.block.as_mut() else {
                continue;
            };
            let room = self
                .block_size
                .map_or(usize::MAX, |size| (size - block.uncompressed) as usize);
            let (now, later) = rest.split_at(room.min(rest.len()));
            rest = later;
            block.check.update(now);
            block.uncompressed += now.len() as u64;
            let full = self.block_size == Some(block.uncompressed);
            let last = full || (finish && rest.is_empty());
            let done = if self.block_size.is_some() {
                block.lzma2.encode(now, last, &mut block.data)
            } else {
                let before = out.len();
                let done = block.lzma2.encode(now, last, out);
                block.compressed += (out.len() - before) as u64;
                done
            };
            if done {
                if let Some(block) = self.block.take() {
                    self.close(block, out)?;
                }
            }
        }
    }

    fn close(&mut self, block: Block, out: &mut Vec<u8>) -> Result<(), StreamError> {
        let check_size = self.check.size();
        let Some(block_size) = self.block_size else {
            out.resize(out.len() + padding(block.compressed), 0);
            out.extend_from_slice(&block.check.finish());
            let unpadded = header_size(None, None) + block.compressed + check_size;
            self.records.push((unpadded, block.uncompressed));
            return Ok(());
        };
        let bound = block_bound(block_size);
        let size = header_size(Some(bound), Some(block_size));
        let compressed = block.data.len() as u64;
        if size + compressed + padding(compressed) as u64 + check_size > bound {
            return self.store(block, out);
        }
        block_header(
            size,
            Some(compressed),
            Some(block.uncompressed),
            self.options.lzma2_props(),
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
    /// again as stored chunks under the smallest dictionary.
    fn store(&mut self, block: Block, out: &mut Vec<u8>) -> Result<(), StreamError> {
        let input = unpack_lzma2(
            &block.data,
            self.options.dict_size,
            block.uncompressed as usize,
        )?;
        let compressed = lzma2_bound(input.len() as u64);
        let size = header_size(Some(compressed), Some(input.len() as u64));
        block_header(size, Some(compressed), Some(input.len() as u64), 0, out);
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

enum Writer {
    Xz(Box<XzStreamEncoder>),
    Lzma(Box<AloneEncoder>),
    Raw(Box<Lzma2Encoder>),
}

/// xz at a preset (6, xz's default, for -1), -e its `extreme`, in the
/// container given; the bytes are liblzma 5.8's.
pub(super) struct Encoder {
    writer: Writer,
    pending: Vec<u8>,
    at: usize,
    ended: bool,
}

impl Encoder {
    pub(super) fn new(level: i32, extreme: bool, container: Container) -> Self {
        let preset = if level < 0 { 6 } else { level as u32 };
        let options = Options::preset(preset, extreme);
        let writer = match container {
            Container::Xz { check, threaded } => {
                Writer::Xz(Box::new(XzStreamEncoder::new(options, check, threaded)))
            }
            Container::Lzma => Writer::Lzma(Box::new(AloneEncoder::new(&options))),
            Container::Raw => Writer::Raw(Box::new(Lzma2Encoder::new(&options))),
        };
        Self {
            writer,
            pending: Vec::new(),
            at: 0,
            ended: false,
        }
    }
}

impl Pack for Encoder {
    fn pack(&mut self, input: &[u8], output: &mut [u8], eof: bool) -> Result<Step, StreamError> {
        let mut step = Step::default();
        if !self.ended {
            self.ended = match &mut self.writer {
                Writer::Xz(writer) => writer.encode(input, eof, &mut self.pending)?,
                Writer::Lzma(writer) => writer.encode(input, eof, &mut self.pending),
                Writer::Raw(writer) => writer.encode(input, eof, &mut self.pending),
            };
            step.consumed = input.len();
        }
        step.produced = output.len().min(self.pending.len() - self.at);
        output[..step.produced].copy_from_slice(&self.pending[self.at..self.at + step.produced]);
        self.at += step.produced;
        if self.at == self.pending.len() {
            self.pending.clear();
            self.at = 0;
        }
        step.ended = self.ended && self.pending.is_empty();
        Ok(step)
    }
}

/// The lines `xz -vv` starts a compression with, before any input: the
/// filter chain, the threads a threaded .xz encoder may use, the memory
/// the encoder needs and the memory a decoder of its output will, each
/// rounded up to a MiB as xz shows it, with no limit set.
pub(super) fn describe(
    level: i32,
    extreme: bool,
    container: Container,
    threads: u32,
) -> Vec<String> {
    let preset = if level < 0 { 6 } else { level as u32 };
    let options = Options::preset(preset, extreme);
    let lzma2 = container != Container::Lzma;
    let mut lines = vec![format!("Filter chain: {}", options.chain(lzma2))];
    let encoder = match container {
        Container::Xz { threaded: true, .. } => {
            lines.push(format!("Using up to {threads} threads."));
            threaded_memory(&options, threads)
        }
        _ => options.encoder_memory(lzma2),
    };
    lines.push(format!(
        "{} MiB of memory is required. The limiter is disabled.",
        encoder.div_ceil(1 << 20)
    ));
    lines.push(format!(
        "Decompression will need {} MiB of memory.",
        options.decoder_memory(lzma2).div_ceil(1 << 20)
    ));
    lines
}

/// The memory liblzma counts xz's threaded encoder as using with
/// `threads` threads: each thread's coder, its input block and the two
/// output buffers the queue keeps for it, and the encoder's own state.
fn threaded_memory(options: &Options, threads: u32) -> u64 {
    let block = (3 * u64::from(options.dict_size)).max(BLOCK_SIZE_MIN);
    let worker = MT_WORKER_STATE + block + options.encoder_memory(true) + 2 * block_bound(block);
    MEMUSAGE_BASE + MT_ENCODER_STATE + u64::from(threads) * worker
}

/// The inputs a decoder takes: xz's -F, where auto is an .xz, .lz or
/// .lzma input by its first bytes and raw is LZMA2 with no container at
/// the dictionary size of a preset.
#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub(super) enum Accept {
    Auto,
    Xz,
    Lzma,
    Lzip,
    Raw(u32),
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
            fatal: true,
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
        let coder = match self.accept {
            Accept::Raw(dict) => match Filter::chain(&[Spec::Lzma2(dict)]) {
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

impl Unpack for Decoder {
    fn unpack(&mut self, input: &[u8], output: &mut [u8], eof: bool) -> Step {
        let mut step = Step::default();
        loop {
            let count = (self.pending.len() - self.pending_at).min(output.len() - step.produced);
            output[step.produced..step.produced + count]
                .copy_from_slice(&self.pending[self.pending_at..self.pending_at + count]);
            step.produced += count;
            self.pending_at += count;
            if self.pending_at < self.pending.len() {
                return step;
            }
            self.pending.clear();
            self.pending_at = 0;
            if self.phase == Phase::Done {
                step.consumed = input.len();
                step.ended = true;
                step.failure = self.failure.take();
                return step;
            }
            if !self.advance(input, &mut step.consumed, eof) {
                return step;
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

/// An LZMA2 stream of `size` bytes decoded whole, for an encoder that
/// takes its own block back.
fn unpack_lzma2(data: &[u8], dict_size: u32, size: usize) -> Result<Vec<u8>, StreamError> {
    let mut decoder = LzDecoder::lzma2(dict_size);
    let mut out = vec![0; size + 1];
    let (mut in_pos, mut out_pos) = (0, 0);
    let ret = decoder.code(data, &mut in_pos, &mut out, &mut out_pos);
    if ret != Ret::StreamEnd || out_pos != size {
        return Err(StreamError::new(format!(
            "lzma2 block did not decode: {ret:?}"
        )));
    }
    out.truncate(size);
    Ok(out)
}

#[cfg(test)]
mod tests;
