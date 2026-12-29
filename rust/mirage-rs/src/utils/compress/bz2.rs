use super::{Codec, Failure, Notes, Step};
use crate::StreamError;

mod constants;
mod crc;
mod decode;
mod encode;
mod huffman;
mod sort;
#[cfg(test)]
mod tests;

use decode::{Bits, Fault, Inflater, Progress};
use encode::{EState, compress_block};

/// The bytes bzip2 reads of its input at a time, and asks libbzip2 for or
/// takes from it at a time before it writes them.
const CHUNK: usize = 5000;

pub(super) const NOT_BZIP2: &str = "bzip2: ({}) is not a bzip2 file.";
pub(super) const INTEGRITY: &str = "\nbzip2: Data integrity error when decompressing.
\tInput file = ({}), output file = (stdout)

It is possible that the compressed file(s) have become corrupted.
You can use the -tvv option to test integrity of such files.

You can use the `bzip2recover' program to attempt to recover
data from undamaged sections of corrupted files.
";
/// bzip2 warns of bytes after a whole stream that are no stream, and still
/// succeeds.
pub(super) const TRAILING: &str = "\nbzip2: ({}): trailing garbage after EOF ignored";
pub(super) const ENDS: &str = "\nbzip2: Compressed file ends unexpectedly;
\tperhaps it is corrupted?  *Possible* reason follows.
bzip2: Inappropriate ioctl for device
\tInput file = ({}), output file = (stdout)

It is possible that the compressed file(s) have become corrupted.
You can use the -tvv option to test integrity of such files.

You can use the `bzip2recover' program to attempt to recover
data from undamaged sections of corrupted files.
";

fn failure(reason: &str) -> Failure {
    Failure {
        reasons: vec![reason.into()],
        fatal: true,
        exit_code: 2,
        keeps_output: false,
        first_header: false,
        progress: Vec::new(),
    }
}

/// bzip2 -d over concatenated streams, in bzip2 1.0.8's words. A stream
/// that follows a whole one and does not start with bzip2's magic is
/// ignored, with bzip2's warning and its exit 0. As bzip2 does, it takes
/// its input a chunk at a time, only once what it took is used up, and
/// asks for its output a chunk at a time, writing each once whole or once
/// its stream ends; a chunk that breaks is never written. The notes say
/// each write and, at a verbosity of 2 or more, what libbzip2 says of each
/// block, against the bytes written before it.
pub(super) struct Decoder {
    bits: Bits,
    unread: Vec<u8>,
    stream: Option<Box<Inflater>>,
    streams: usize,
    verbosity: i32,
    chunk: Box<[u8; CHUNK]>,
    filled: usize,
    sent: Option<usize>,
    written: u64,
    said: String,
    notes: Notes,
}

impl Decoder {
    pub(super) fn new(verbosity: i32) -> Self {
        Self {
            bits: Bits::default(),
            unread: Vec::new(),
            stream: Some(Box::new(Inflater::new(verbosity))),
            streams: 0,
            verbosity,
            chunk: Box::new([0; CHUNK]),
            filled: 0,
            sent: None,
            written: 0,
            said: String::new(),
            notes: Notes::default(),
        }
    }

    /// Hands the reader bzip2's next read of its input: a whole chunk, or
    /// what is left once the input ends. False when there is none yet.
    fn read(&mut self, eof: bool) -> bool {
        let take = self.unread.len().min(CHUNK);
        if take == 0 || (take < CHUNK && !eof) {
            return false;
        }
        self.bits.push(&self.unread[..take]);
        self.unread.drain(..take);
        true
    }

    /// Writes the chunk asked for so far, as bzip2 does once it is whole
    /// or its stream has ended.
    fn write(&mut self) {
        self.notes.write(self.filled);
        self.written += self.filled as u64;
        self.sent = Some(0);
    }
}

impl Codec for Decoder {
    const ENCODING: bool = false;

    fn step(&mut self, input: &[u8], output: &mut [u8], eof: bool) -> Result<Step, StreamError> {
        let mut step = Step {
            consumed: input.len(),
            ..Step::default()
        };
        self.unread.extend_from_slice(input);
        loop {
            if let Some(sent) = self.sent {
                let count = (self.filled - sent).min(output.len() - step.produced);
                output[step.produced..step.produced + count]
                    .copy_from_slice(&self.chunk[sent..sent + count]);
                step.produced += count;
                if sent + count < self.filled {
                    self.sent = Some(sent + count);
                    return Ok(step);
                }
                self.sent = None;
                self.filled = 0;
            }
            if self.stream.is_none() {
                if self.bits.is_empty() && !self.read(eof) {
                    step.ended = eof;
                    return Ok(step);
                }
                self.stream = Some(Box::new(Inflater::new(self.verbosity)));
            }
            let stream = self.stream.as_mut().expect("a stream was just begun");
            let (produced, progress) = stream.run(
                &mut self.bits,
                &mut self.chunk[self.filled..],
                &mut self.said,
            );
            self.filled += produced;
            self.notes.say(self.written, &self.said);
            self.said.clear();
            match progress {
                Ok(Progress::End) => {
                    self.stream = None;
                    self.streams += 1;
                    self.bits.align();
                    if self.filled > 0 {
                        self.write();
                    }
                }
                Ok(Progress::Output) => self.write(),
                Ok(Progress::Input) if self.filled == CHUNK => self.write(),
                Ok(Progress::Input) => {
                    if self.read(eof) {
                        continue;
                    }
                    if eof {
                        step.failure = Some(failure(ENDS));
                    }
                    return Ok(step);
                }
                Err(Fault::Magic) if self.streams > 0 => {
                    step.failure = Some(Failure {
                        reasons: vec![TRAILING.into()],
                        fatal: false,
                        exit_code: 0,
                        keeps_output: true,
                        first_header: false,
                        progress: Vec::new(),
                    });
                    return Ok(step);
                }
                Err(fault) => {
                    step.failure = Some(failure(if fault == Fault::Magic {
                        NOT_BZIP2
                    } else {
                        INTEGRITY
                    }));
                    return Ok(step);
                }
            }
        }
    }

    fn take_notes(&mut self) -> Notes {
        std::mem::take(&mut self.notes)
    }
}

/// One bzip2 stream and nothing around it, as a zip member holds one.
pub(crate) struct RawStream {
    bits: Bits,
    inflater: Box<Inflater>,
}

impl RawStream {
    pub(crate) fn new() -> Self {
        Self {
            bits: Bits::default(),
            inflater: Box::new(Inflater::new(0)),
        }
    }

    /// Takes `input` and decodes what it can into `output`: the bytes
    /// written and whether the stream has ended, None once the data
    /// breaks the format or its CRCs.
    pub(crate) fn decompress(&mut self, input: &[u8], output: &mut [u8]) -> Option<(usize, bool)> {
        self.bits.push(input);
        let (produced, progress) = self
            .inflater
            .run(&mut self.bits, output, &mut String::new());
        progress.ok().map(|at| (produced, at == Progress::End))
    }
}

/// bzip2 at a level, 9 (bzip2's default) for -1: each block filled
/// through the first run-length coding and written once full, the last
/// one when the input ends. The notes say each write bzip2 makes, a chunk
/// at a time from the start of each block's bytes, and at a verbosity of 2
/// or more what libbzip2 says of each block, against the bytes written
/// before it.
pub(super) struct Encoder {
    state: Box<EState>,
    copied: usize,
    compressed: bool,
    last: bool,
    written: u64,
    notes: Notes,
}

impl Encoder {
    pub(super) fn new(level: i32, verbosity: i32) -> Self {
        Self {
            state: Box::new(EState::new(if level < 1 { 9 } else { level }, verbosity)),
            copied: 0,
            compressed: false,
            last: false,
            written: 0,
            notes: Notes::default(),
        }
    }

    fn compress(&mut self, last: bool) {
        compress_block(&mut self.state, last);
        self.notes.say(self.written, &self.state.trace);
        self.state.trace.clear();
        let size = self.state.writer.zbits.len();
        for _ in 0..size / CHUNK {
            self.notes.write(CHUNK);
        }
        if size % CHUNK > 0 {
            self.notes.write(size % CHUNK);
        }
        self.written += size as u64;
        self.last = last;
        self.compressed = true;
    }
}

impl Codec for Encoder {
    const ENCODING: bool = true;

    fn step(&mut self, input: &[u8], output: &mut [u8], eof: bool) -> Result<Step, StreamError> {
        let mut step = Step::default();
        loop {
            let zbits = &self.state.writer.zbits;
            let count = (zbits.len() - self.copied).min(output.len() - step.produced);
            output[step.produced..step.produced + count]
                .copy_from_slice(&zbits[self.copied..self.copied + count]);
            self.copied += count;
            step.produced += count;
            if self.copied < zbits.len() {
                return Ok(step);
            }
            if self.last {
                step.ended = true;
                return Ok(step);
            }
            if self.compressed {
                self.state.prepare_new_block();
                self.copied = 0;
                self.compressed = false;
            }
            while !self.state.full() && step.consumed < input.len() {
                self.state.add_char_to_block(input[step.consumed]);
                step.consumed += 1;
            }
            if eof && step.consumed == input.len() {
                self.state.flush_rl();
                self.compress(true);
            } else if self.state.full() {
                self.compress(false);
            } else {
                return Ok(step);
            }
        }
    }

    fn take_notes(&mut self) -> Notes {
        std::mem::take(&mut self.notes)
    }
}
