// Adapted from liblzma 5.8.1 (src/liblzma: lzma/lzma2_encoder.c,
// lz/lz_encoder.c and common/alone_encoder.c).
// https://github.com/tukaani-project/xz/tree/v5.8.1
// Licensed under 0BSD. See licenses/third_party/xz.txt.

mod constants;
mod crc;
mod decoder;
mod encoder;
mod normal;
mod range;
mod window;

pub(super) use constants::{CHUNK_MAX, MEMUSAGE_BASE};
pub(super) use crc::{crc32, crc64};
pub(super) use decoder::{LzDecoder, Props, Ret, UNKNOWN};
use encoder::{Encoded, LzmaEncoder, OPTS};
pub(super) use encoder::{Mode, Options, decoder_usage, size_text};
pub(super) use window::MatchFinder;
use window::Window;

const UNCOMPRESSED_MAX: u32 = 1 << 21;

/// What an LZ window's coder does with the bytes the window holds.
trait Code {
    fn code(&mut self, window: &mut Window, out: &mut Vec<u8>) -> Encoded;
}

/// A coder and the window it reads, fed as liblzma's LZ encoder feeds it:
/// the window takes input whenever the coder has caught up with it.
struct Lz<C> {
    window: Window,
    coder: C,
}

impl<C: Code> Lz<C> {
    fn encode(&mut self, input: &[u8], finish: bool, out: &mut Vec<u8>) -> bool {
        let mut taken = 0;
        loop {
            if taken == input.len() && !finish {
                return false;
            }
            if self.window.needs_input() {
                taken += self.window.fill(&input[taken..], finish);
            }
            if let Encoded::End = self.coder.code(&mut self.window, out) {
                return true;
            }
        }
    }
}

struct Lzma2 {
    lzma: Box<LzmaEncoder>,
    options: Options,
    need_properties: bool,
    need_state_reset: bool,
    need_dictionary_reset: bool,
    uncompressed_size: u32,
    in_chunk: bool,
}

impl Code for Lzma2 {
    fn code(&mut self, mf: &mut Window, out: &mut Vec<u8>) -> Encoded {
        loop {
            if !self.in_chunk {
                if mf.unencoded() == 0 {
                    if mf.finishing {
                        out.push(0);
                        return Encoded::End;
                    }
                    return Encoded::NeedInput;
                }
                if self.need_state_reset {
                    self.lzma.reset(&self.options);
                }
                self.uncompressed_size = 0;
                self.lzma.rc.out.clear();
                self.in_chunk = true;
            }
            let left = UNCOMPRESSED_MAX - self.uncompressed_size;
            let limit = if left < mf.match_len_max {
                0
            } else {
                mf.read_pos - mf.read_ahead + left - mf.match_len_max
            };
            let read_start = mf.read_pos - mf.read_ahead;
            let encoded = self.lzma.encode(mf, Some(limit));
            self.uncompressed_size += mf.read_pos - mf.read_ahead - read_start;
            if let Encoded::NeedInput = encoded {
                return Encoded::NeedInput;
            }
            self.in_chunk = false;
            let compressed = self.lzma.rc.out.len() as u32;
            if compressed >= self.uncompressed_size {
                self.uncompressed_size += mf.read_ahead;
                mf.read_ahead = 0;
                out.push(if self.need_dictionary_reset { 1 } else { 2 });
                self.need_dictionary_reset = false;
                out.extend_from_slice(&((self.uncompressed_size - 1) as u16).to_be_bytes());
                self.need_state_reset = true;
                let end = mf.read_pos as usize;
                out.extend_from_slice(&mf.buffer[end - self.uncompressed_size as usize..end]);
                continue;
            }
            let control = match (
                self.need_properties,
                self.need_dictionary_reset,
                self.need_state_reset,
            ) {
                (true, true, _) => 0xE0,
                (true, false, _) => 0xC0,
                (false, _, true) => 0xA0,
                (false, _, false) => 0x80,
            };
            let size = self.uncompressed_size - 1;
            out.push(control + (size >> 16) as u8);
            out.extend_from_slice(&(size as u16).to_be_bytes());
            out.extend_from_slice(&((compressed - 1) as u16).to_be_bytes());
            if self.need_properties {
                out.push(self.options.lclppb());
            }
            self.need_properties = false;
            self.need_state_reset = false;
            self.need_dictionary_reset = false;
            out.extend_from_slice(&self.lzma.rc.out);
        }
    }
}

/// An LZMA2 stream, raw: the chunks and the end byte, the data of an .xz
/// block.
pub(super) struct Lzma2Encoder(Lz<Lzma2>);

impl Lzma2 {
    fn new(options: &Options) -> Self {
        Self {
            lzma: LzmaEncoder::new(options, false),
            options: *options,
            need_properties: true,
            need_state_reset: false,
            need_dictionary_reset: true,
            uncompressed_size: 0,
            in_chunk: false,
        }
    }
}

impl Lzma2Encoder {
    pub(super) fn new(options: &Options) -> Self {
        let before = if OPTS as u32 + options.dict_size < CHUNK_MAX {
            CHUNK_MAX - options.dict_size
        } else {
            OPTS as u32
        };
        Self(Lz {
            window: Window::new(&options.sizes(before)),
            coder: Lzma2::new(options),
        })
    }

    /// Whether another stream under `options` can take over this one's
    /// window, tables and all.
    pub(super) fn suits(&self, options: &Options) -> bool {
        self.0.coder.options == *options
    }

    /// An encoder for another stream under `options`, which takes over
    /// this one's window when the options are the same, sparing a block
    /// that follows another the window's tables.
    pub(super) fn again(mut self, options: &Options) -> Self {
        if !self.suits(options) {
            return Self::new(options);
        }
        self.0.window.restart();
        self.0.coder = Lzma2::new(options);
        self
    }

    /// Codes `input` onto `out`; true once `finish` has ended the stream.
    pub(super) fn encode(&mut self, input: &[u8], finish: bool, out: &mut Vec<u8>) -> bool {
        self.0.encode(input, finish, out)
    }
}

struct Alone {
    lzma: Box<LzmaEncoder>,
}

impl Code for Alone {
    fn code(&mut self, window: &mut Window, out: &mut Vec<u8>) -> Encoded {
        let encoded = self.lzma.encode(window, None);
        out.append(&mut self.lzma.rc.out);
        encoded
    }
}

/// A .lzma file: the 13-byte header (properties, dictionary size, and
/// an unknown uncompressed size) and LZMA ending in its end marker; raw,
/// the same without the header.
pub(super) struct AloneEncoder {
    lz: Lz<Alone>,
    header: Option<[u8; 13]>,
}

impl AloneEncoder {
    /// The LZMA of a .lzma file with no header before it.
    pub(super) fn raw(options: &Options) -> Self {
        Self {
            header: None,
            ..Self::new(options)
        }
    }

    pub(super) fn new(options: &Options) -> Self {
        let mut header = [0xFF; 13];
        header[0] = options.lclppb();
        let mut d = options.dict_size - 1;
        d |= d >> 2;
        d |= d >> 3;
        d |= d >> 4;
        d |= d >> 8;
        d |= d >> 16;
        d = d.saturating_add(1);
        header[1..5].copy_from_slice(&d.to_le_bytes());
        Self {
            lz: Lz {
                window: Window::new(&options.sizes(OPTS as u32)),
                coder: Alone {
                    lzma: LzmaEncoder::new(options, true),
                },
            },
            header: Some(header),
        }
    }

    /// Codes `input` onto `out`; true once `finish` has ended the file.
    pub(super) fn encode(&mut self, input: &[u8], finish: bool, out: &mut Vec<u8>) -> bool {
        if let Some(header) = self.header.take() {
            out.extend_from_slice(&header);
        }
        self.lz.encode(input, finish, out)
    }
}

#[cfg(test)]
mod tests;
