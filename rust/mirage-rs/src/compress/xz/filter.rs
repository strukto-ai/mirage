// Adapted from liblzma 5.8.1 (src/liblzma: simple/simple_coder.c,
// simple/simple_decoder.c, simple/x86.c, simple/powerpc.c, simple/ia64.c,
// simple/arm.c, simple/armthumb.c, simple/arm64.c, simple/sparc.c,
// simple/riscv.c, delta/delta_decoder.c, delta/delta_common.c,
// common/filter_common.c and common/filter_decoder.c).
// https://github.com/tukaani-project/xz/tree/v5.8.1
// Licensed under 0BSD. See licenses/third_party/xz.txt.

use super::super::lzma::{LzDecoder, Ret};

const FILTER_DELTA: u64 = 0x03;
const FILTER_X86: u64 = 0x04;
const FILTER_POWERPC: u64 = 0x05;
const FILTER_IA64: u64 = 0x06;
const FILTER_ARM: u64 = 0x07;
const FILTER_ARMTHUMB: u64 = 0x08;
const FILTER_SPARC: u64 = 0x09;
const FILTER_ARM64: u64 = 0x0A;
const FILTER_RISCV: u64 = 0x0B;
const FILTER_LZMA2: u64 = 0x21;
const FILTERS_MAX: usize = 4;

/// A branch converter, the code it was written for.
#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub(super) enum Bcj {
    X86,
    PowerPc,
    Ia64,
    Arm,
    ArmThumb,
    Arm64,
    Sparc,
    RiscV,
}

impl Bcj {
    /// The bytes it may hold back unconverted, and the alignment its
    /// start offset must keep.
    fn shape(self) -> (usize, u32) {
        match self {
            Self::X86 => (5, 1),
            Self::PowerPc | Self::Arm | Self::Arm64 | Self::Sparc => (4, 4),
            Self::ArmThumb => (4, 2),
            Self::Ia64 => (16, 16),
            Self::RiscV => (8, 2),
        }
    }
}

/// One filter of a chain, its properties decoded.
#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub(super) enum Spec {
    Lzma2(u32),
    Bcj(Bcj, u32),
    Delta(u32),
}

impl Spec {
    /// liblzma's lzma_properties_decode for a decoder's filter `id`:
    /// Options for a filter or properties it does not know.
    pub(super) fn decode(id: u64, props: &[u8]) -> Result<Self, Ret> {
        let bcj = match id {
            FILTER_LZMA2 => {
                return match props {
                    [byte] if byte & 0xC0 == 0 && *byte <= 40 => Ok(Self::Lzma2(if *byte == 40 {
                        u32::MAX
                    } else {
                        (2 | u32::from(byte & 1)) << (byte / 2 + 11)
                    })),
                    _ => Err(Ret::Options),
                };
            }
            FILTER_DELTA => {
                return match props {
                    [byte] => Ok(Self::Delta(u32::from(*byte) + 1)),
                    _ => Err(Ret::Options),
                };
            }
            FILTER_X86 => Bcj::X86,
            FILTER_POWERPC => Bcj::PowerPc,
            FILTER_IA64 => Bcj::Ia64,
            FILTER_ARM => Bcj::Arm,
            FILTER_ARMTHUMB => Bcj::ArmThumb,
            FILTER_ARM64 => Bcj::Arm64,
            FILTER_SPARC => Bcj::Sparc,
            FILTER_RISCV => Bcj::RiscV,
            _ => return Err(Ret::Options),
        };
        match props {
            [] => Ok(Self::Bcj(bcj, 0)),
            [a, b, c, d] => Ok(Self::Bcj(bcj, u32::from_le_bytes([*a, *b, *c, *d]))),
            _ => Err(Ret::Options),
        }
    }

    fn last_ok(self) -> bool {
        matches!(self, Self::Lzma2(_))
    }
}

/// liblzma's lzma_validate_chain: LZMA2 last, and only there.
pub(super) fn is_valid(chain: &[Spec]) -> bool {
    let mut non_last_ok = true;
    let mut last_ok = false;
    for spec in chain {
        if !non_last_ok {
            return false;
        }
        non_last_ok = !spec.last_ok();
        last_ok = spec.last_ok();
    }
    !chain.is_empty() && chain.len() <= FILTERS_MAX && last_ok
}

/// A decoder's filter chain, the first filter outermost.
pub(super) enum Filter {
    Lz(Box<LzDecoder>),
    Simple(Box<Simple>),
    Delta(Box<Delta>),
}

impl Filter {
    /// liblzma's lzma_raw_decoder_init: Options for a chain it refuses.
    pub(super) fn chain(chain: &[Spec]) -> Result<Self, Ret> {
        if !is_valid(chain) {
            return Err(Ret::Options);
        }
        Self::init(chain)
    }

    fn init(chain: &[Spec]) -> Result<Self, Ret> {
        let (first, rest) = chain.split_first().ok_or(Ret::Options)?;
        Ok(match *first {
            Spec::Lzma2(dict) => Self::Lz(Box::new(LzDecoder::lzma2(dict))),
            Spec::Bcj(bcj, start) => {
                let (unfiltered_max, alignment) = bcj.shape();
                if start & (alignment - 1) != 0 {
                    return Err(Ret::Options);
                }
                Self::Simple(Box::new(Simple {
                    next: Self::init(rest)?,
                    bcj,
                    prev_mask: 0,
                    prev_pos: 5u32.wrapping_neg(),
                    end_was_reached: false,
                    now_pos: start,
                    buffer: vec![0; 2 * unfiltered_max],
                    pos: 0,
                    filtered: 0,
                    size: 0,
                }))
            }
            Spec::Delta(distance) => Self::Delta(Box::new(Delta {
                next: Self::init(rest)?,
                distance: distance as usize,
                pos: 0,
                history: [0; 256],
            })),
        })
    }

    pub(super) fn code(
        &mut self,
        input: &[u8],
        in_pos: &mut usize,
        out: &mut [u8],
        out_pos: &mut usize,
    ) -> Ret {
        match self {
            Self::Lz(coder) => coder.code(input, in_pos, out, out_pos),
            Self::Simple(coder) => coder.code(input, in_pos, out, out_pos),
            Self::Delta(coder) => coder.code(input, in_pos, out, out_pos),
        }
    }
}

fn bufcpy(input: &[u8], in_pos: &mut usize, out: &mut [u8], out_pos: &mut usize) -> usize {
    let count = (input.len() - *in_pos).min(out.len() - *out_pos);
    out[*out_pos..*out_pos + count].copy_from_slice(&input[*in_pos..*in_pos + count]);
    *in_pos += count;
    *out_pos += count;
    count
}

/// liblzma's simple coder: a branch converter over the next filter,
/// holding back the bytes an instruction might still span.
pub(super) struct Simple {
    next: Filter,
    bcj: Bcj,
    prev_mask: u32,
    prev_pos: u32,
    end_was_reached: bool,
    now_pos: u32,
    buffer: Vec<u8>,
    pos: usize,
    filtered: usize,
    size: usize,
}

impl Simple {
    fn copy_or_code(
        next: &mut Filter,
        end: &mut bool,
        input: &[u8],
        in_pos: &mut usize,
        out: &mut [u8],
        out_pos: &mut usize,
    ) -> Ret {
        match next.code(input, in_pos, out, out_pos) {
            Ret::StreamEnd => {
                *end = true;
                Ret::Ok
            }
            ret => ret,
        }
    }

    fn call_filter(
        &mut self,
        range: std::ops::Range<usize>,
        in_buffer: bool,
        out: &mut [u8],
    ) -> usize {
        let buffer = if in_buffer {
            &mut self.buffer[range]
        } else {
            &mut out[range]
        };
        let filtered = match self.bcj {
            Bcj::X86 => x86(
                &mut self.prev_mask,
                &mut self.prev_pos,
                self.now_pos,
                buffer,
            ),
            Bcj::PowerPc => powerpc(self.now_pos, buffer),
            Bcj::Ia64 => ia64(self.now_pos, buffer),
            Bcj::Arm => arm(self.now_pos, buffer),
            Bcj::ArmThumb => armthumb(self.now_pos, buffer),
            Bcj::Arm64 => arm64(self.now_pos, buffer),
            Bcj::Sparc => sparc(self.now_pos, buffer),
            Bcj::RiscV => riscv(self.now_pos, buffer),
        };
        self.now_pos = self.now_pos.wrapping_add(filtered as u32);
        filtered
    }

    fn code(
        &mut self,
        input: &[u8],
        in_pos: &mut usize,
        out: &mut [u8],
        out_pos: &mut usize,
    ) -> Ret {
        if self.pos < self.filtered {
            let filtered = self.filtered;
            bufcpy(&self.buffer[..filtered], &mut self.pos, out, out_pos);
            if self.pos < self.filtered {
                return Ret::Ok;
            }
            if self.end_was_reached {
                return Ret::StreamEnd;
            }
        }
        self.filtered = 0;
        let out_avail = out.len() - *out_pos;
        let buf_avail = self.size - self.pos;
        if out_avail > buf_avail || buf_avail == 0 {
            let out_start = *out_pos;
            out[*out_pos..*out_pos + buf_avail].copy_from_slice(&self.buffer[self.pos..self.size]);
            *out_pos += buf_avail;
            let ret = Self::copy_or_code(
                &mut self.next,
                &mut self.end_was_reached,
                input,
                in_pos,
                out,
                out_pos,
            );
            if ret != Ret::Ok {
                return ret;
            }
            let size = *out_pos - out_start;
            let filtered = if size == 0 {
                0
            } else {
                self.call_filter(out_start..out_start + size, false, out)
            };
            let unfiltered = size - filtered;
            self.pos = 0;
            self.size = unfiltered;
            if self.end_was_reached {
                self.size = 0;
            } else if unfiltered > 0 {
                *out_pos -= unfiltered;
                self.buffer[..unfiltered].copy_from_slice(&out[*out_pos..*out_pos + unfiltered]);
            }
        } else if self.pos > 0 {
            self.buffer.copy_within(self.pos..self.size, 0);
            self.size -= self.pos;
            self.pos = 0;
        }
        if self.size > 0 {
            let ret = Self::copy_or_code(
                &mut self.next,
                &mut self.end_was_reached,
                input,
                in_pos,
                &mut self.buffer,
                &mut self.size,
            );
            if ret != Ret::Ok {
                return ret;
            }
            self.filtered = self.call_filter(0..self.size, true, out);
            if self.end_was_reached {
                self.filtered = self.size;
            }
            let filtered = self.filtered;
            bufcpy(&self.buffer[..filtered], &mut self.pos, out, out_pos);
        }
        if self.end_was_reached && self.pos == self.size {
            return Ret::StreamEnd;
        }
        Ret::Ok
    }
}

/// liblzma's delta decoder, which undoes the next filter's output in
/// place, whatever that filter returned.
pub(super) struct Delta {
    next: Filter,
    distance: usize,
    pos: u8,
    history: [u8; 256],
}

impl Delta {
    fn code(
        &mut self,
        input: &[u8],
        in_pos: &mut usize,
        out: &mut [u8],
        out_pos: &mut usize,
    ) -> Ret {
        let start = *out_pos;
        let ret = self.next.code(input, in_pos, out, out_pos);
        for byte in &mut out[start..*out_pos] {
            *byte = byte.wrapping_add(self.history[(self.distance + self.pos as usize) & 0xFF]);
            self.history[self.pos as usize] = *byte;
            self.pos = self.pos.wrapping_sub(1);
        }
        ret
    }
}

fn read32le(buffer: &[u8]) -> u32 {
    u32::from_le_bytes([buffer[0], buffer[1], buffer[2], buffer[3]])
}

fn x86(prev_mask: &mut u32, prev_pos: &mut u32, now_pos: u32, buffer: &mut [u8]) -> usize {
    const MASK_TO_BIT_NUMBER: [u32; 5] = [0, 1, 2, 2, 3];
    let test = |b: u8| b == 0 || b == 0xFF;
    let size = buffer.len();
    if size < 5 {
        return 0;
    }
    let mut mask = *prev_mask;
    let mut last = *prev_pos;
    if now_pos.wrapping_sub(last) > 5 {
        last = now_pos.wrapping_sub(5);
    }
    let limit = size - 5;
    let mut at = 0;
    while at <= limit {
        let mut b = buffer[at];
        if b != 0xE8 && b != 0xE9 {
            at += 1;
            continue;
        }
        let offset = now_pos.wrapping_add(at as u32).wrapping_sub(last);
        last = now_pos.wrapping_add(at as u32);
        if offset > 5 {
            mask = 0;
        } else {
            for _ in 0..offset {
                mask &= 0x77;
                mask <<= 1;
            }
        }
        b = buffer[at + 4];
        if test(b) && (mask >> 1) <= 4 && (mask >> 1) != 3 {
            let mut src = (u32::from(b) << 24)
                | (u32::from(buffer[at + 3]) << 16)
                | (u32::from(buffer[at + 2]) << 8)
                | u32::from(buffer[at + 1]);
            let mut dest;
            loop {
                dest = src.wrapping_sub(now_pos.wrapping_add(at as u32).wrapping_add(5));
                if mask == 0 {
                    break;
                }
                let i = MASK_TO_BIT_NUMBER[(mask >> 1) as usize];
                b = (dest >> (24 - i * 8)) as u8;
                if !test(b) {
                    break;
                }
                src = dest ^ ((1u32 << (32 - i * 8)).wrapping_sub(1));
            }
            buffer[at + 4] = !(((dest >> 24) & 1).wrapping_sub(1)) as u8;
            buffer[at + 3] = (dest >> 16) as u8;
            buffer[at + 2] = (dest >> 8) as u8;
            buffer[at + 1] = dest as u8;
            at += 5;
            mask = 0;
        } else {
            at += 1;
            mask |= 1;
            if test(b) {
                mask |= 0x10;
            }
        }
    }
    *prev_mask = mask;
    *prev_pos = last;
    at
}

fn arm(now_pos: u32, buffer: &mut [u8]) -> usize {
    let size = buffer.len() & !3;
    let mut i = 0;
    while i < size {
        if buffer[i + 3] == 0xEB {
            let src = ((u32::from(buffer[i + 2]) << 16)
                | (u32::from(buffer[i + 1]) << 8)
                | u32::from(buffer[i]))
                << 2;
            let dest = src.wrapping_sub(now_pos.wrapping_add(i as u32).wrapping_add(8)) >> 2;
            buffer[i + 2] = (dest >> 16) as u8;
            buffer[i + 1] = (dest >> 8) as u8;
            buffer[i] = dest as u8;
        }
        i += 4;
    }
    i
}

fn armthumb(now_pos: u32, buffer: &mut [u8]) -> usize {
    if buffer.len() < 4 {
        return 0;
    }
    let size = buffer.len() - 4;
    let mut i = 0;
    while i <= size {
        if (buffer[i + 1] & 0xF8) == 0xF0 && (buffer[i + 3] & 0xF8) == 0xF8 {
            let src = (((u32::from(buffer[i + 1]) & 7) << 19)
                | (u32::from(buffer[i]) << 11)
                | ((u32::from(buffer[i + 3]) & 7) << 8)
                | u32::from(buffer[i + 2]))
                << 1;
            let dest = src.wrapping_sub(now_pos.wrapping_add(i as u32).wrapping_add(4)) >> 1;
            buffer[i + 1] = 0xF0 | ((dest >> 19) & 0x7) as u8;
            buffer[i] = (dest >> 11) as u8;
            buffer[i + 3] = 0xF8 | ((dest >> 8) & 0x7) as u8;
            buffer[i + 2] = dest as u8;
            i += 2;
        }
        i += 2;
    }
    i
}

fn arm64(now_pos: u32, buffer: &mut [u8]) -> usize {
    let size = buffer.len() & !3;
    let mut i = 0;
    while i < size {
        let mut pc = now_pos.wrapping_add(i as u32);
        let mut instr = read32le(&buffer[i..]);
        if (instr >> 26) == 0x25 {
            let src = instr;
            instr = 0x9400_0000;
            pc >>= 2;
            pc = pc.wrapping_neg();
            instr |= src.wrapping_add(pc) & 0x03FF_FFFF;
            buffer[i..i + 4].copy_from_slice(&instr.to_le_bytes());
        } else if (instr & 0x9F00_0000) == 0x9000_0000 {
            let src = ((instr >> 29) & 3) | ((instr >> 3) & 0x001F_FFFC);
            if (src.wrapping_add(0x0002_0000) & 0x001C_0000) == 0 {
                instr &= 0x9000_001F;
                pc >>= 12;
                pc = pc.wrapping_neg();
                let dest = src.wrapping_add(pc);
                instr |= (dest & 3) << 29;
                instr |= (dest & 0x0003_FFFC) << 3;
                instr |= (0u32.wrapping_sub(dest & 0x0002_0000)) & 0x00E0_0000;
                buffer[i..i + 4].copy_from_slice(&instr.to_le_bytes());
            }
        }
        i += 4;
    }
    i
}

fn powerpc(now_pos: u32, buffer: &mut [u8]) -> usize {
    let size = buffer.len() & !3;
    let mut i = 0;
    while i < size {
        if (buffer[i] >> 2) == 0x12 && (buffer[i + 3] & 3) == 1 {
            let src = ((u32::from(buffer[i]) & 3) << 24)
                | (u32::from(buffer[i + 1]) << 16)
                | (u32::from(buffer[i + 2]) << 8)
                | (u32::from(buffer[i + 3]) & !3);
            let dest = src.wrapping_sub(now_pos.wrapping_add(i as u32));
            buffer[i] = 0x48 | ((dest >> 24) & 0x03) as u8;
            buffer[i + 1] = (dest >> 16) as u8;
            buffer[i + 2] = (dest >> 8) as u8;
            buffer[i + 3] = (buffer[i + 3] & 0x03) | dest as u8;
        }
        i += 4;
    }
    i
}

fn sparc(now_pos: u32, buffer: &mut [u8]) -> usize {
    let size = buffer.len() & !3;
    let mut i = 0;
    while i < size {
        if (buffer[i] == 0x40 && (buffer[i + 1] & 0xC0) == 0x00)
            || (buffer[i] == 0x7F && (buffer[i + 1] & 0xC0) == 0xC0)
        {
            let src =
                u32::from_be_bytes([buffer[i], buffer[i + 1], buffer[i + 2], buffer[i + 3]]) << 2;
            let mut dest = src.wrapping_sub(now_pos.wrapping_add(i as u32)) >> 2;
            dest = ((0u32.wrapping_sub((dest >> 22) & 1) << 22) & 0x3FFF_FFFF)
                | (dest & 0x3F_FFFF)
                | 0x4000_0000;
            buffer[i..i + 4].copy_from_slice(&dest.to_be_bytes());
        }
        i += 4;
    }
    i
}

fn ia64(now_pos: u32, buffer: &mut [u8]) -> usize {
    const BRANCH_TABLE: [u32; 32] = [
        0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 4, 4, 6, 6, 0, 0, 7, 7, 4, 4, 0, 0, 4, 4,
        0, 0,
    ];
    let size = buffer.len() & !15;
    let mut i = 0;
    while i < size {
        let mask = BRANCH_TABLE[(buffer[i] & 0x1F) as usize];
        let mut bit_pos = 5u32;
        for slot in 0..3 {
            if (mask >> slot) & 1 != 0 {
                let byte_pos = (bit_pos >> 3) as usize;
                let bit_res = bit_pos & 0x7;
                let mut instruction = 0u64;
                for j in 0..6 {
                    instruction += u64::from(buffer[i + j + byte_pos]) << (8 * j);
                }
                let mut inst_norm = instruction >> bit_res;
                if ((inst_norm >> 37) & 0xF) == 0x5 && ((inst_norm >> 9) & 0x7) == 0 {
                    let mut src = ((inst_norm >> 13) & 0xF_FFFF) as u32;
                    src |= (((inst_norm >> 36) & 1) as u32) << 20;
                    src <<= 4;
                    let dest = src.wrapping_sub(now_pos.wrapping_add(i as u32)) >> 4;
                    inst_norm &= !(0x8F_FFFFu64 << 13);
                    inst_norm |= u64::from(dest & 0xF_FFFF) << 13;
                    inst_norm |= u64::from(dest & 0x10_0000) << (36 - 20);
                    instruction &= (1u64 << bit_res) - 1;
                    instruction |= inst_norm << bit_res;
                    for j in 0..6 {
                        buffer[i + j + byte_pos] = (instruction >> (8 * j)) as u8;
                    }
                }
            }
            bit_pos += 41;
        }
        i += 16;
    }
    i
}

fn riscv(now_pos: u32, buffer: &mut [u8]) -> usize {
    if buffer.len() < 8 {
        return 0;
    }
    let size = buffer.len() - 8;
    let mut i = 0;
    while i <= size {
        let mut inst = u32::from(buffer[i]);
        if inst == 0xEF {
            let b1 = u32::from(buffer[i + 1]);
            if (b1 & 0x0D) != 0 {
                i += 2;
                continue;
            }
            let b2 = u32::from(buffer[i + 2]);
            let b3 = u32::from(buffer[i + 3]);
            let pc = now_pos.wrapping_add(i as u32);
            let addr = (((b1 & 0xF0) << 13) | (b2 << 9) | (b3 << 1)).wrapping_sub(pc);
            buffer[i + 1] = ((b1 & 0x0F) | ((addr >> 8) & 0xF0)) as u8;
            buffer[i + 2] =
                (((addr >> 16) & 0x0F) | ((addr >> 7) & 0x10) | ((addr << 4) & 0xE0)) as u8;
            buffer[i + 3] = (((addr >> 4) & 0x7F) | ((addr >> 13) & 0x80)) as u8;
            i += 4;
        } else if (inst & 0x7F) == 0x17 {
            inst |= u32::from(buffer[i + 1]) << 8;
            inst |= u32::from(buffer[i + 2]) << 16;
            inst |= u32::from(buffer[i + 3]) << 24;
            let inst2;
            if inst & 0xE80 != 0 {
                let second = read32le(&buffer[i + 4..]);
                if ((inst << 8) ^ second.wrapping_sub(3)) & 0xF8003 != 0 {
                    i += 6;
                    continue;
                }
                let addr = (inst & 0xFFFF_F000).wrapping_add(second >> 20);
                inst = 0x17 | (2 << 7) | (second << 12);
                inst2 = addr;
            } else {
                let inst2_rs1 = inst >> 27;
                if (inst.wrapping_sub(0x3117) << 18) >= (inst2_rs1 & 0x1D) {
                    i += 4;
                    continue;
                }
                let addr = u32::from_be_bytes([
                    buffer[i + 4],
                    buffer[i + 5],
                    buffer[i + 6],
                    buffer[i + 7],
                ])
                .wrapping_sub(now_pos.wrapping_add(i as u32));
                inst2 = (inst >> 12) | (addr << 20);
                inst = 0x17 | (inst2_rs1 << 7) | (addr.wrapping_add(0x800) & 0xFFFF_F000);
            }
            buffer[i..i + 4].copy_from_slice(&inst.to_le_bytes());
            buffer[i + 4..i + 8].copy_from_slice(&inst2.to_le_bytes());
            i += 8;
        } else {
            i += 2;
        }
    }
    i
}
