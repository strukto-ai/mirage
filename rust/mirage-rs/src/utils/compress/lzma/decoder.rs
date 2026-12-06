// Adapted from liblzma 5.8.1 (src/liblzma: rangecoder/range_decoder.h,
// lz/lz_decoder.h, lz/lz_decoder.c, lzma/lzma_common.h,
// lzma/lzma_decoder.c and lzma/lzma2_decoder.c).
// https://github.com/tukaani-project/xz/tree/v5.8.1
// Licensed under 0BSD. See licenses/third_party/xz.txt.

/// What one call into a decoder came to, in liblzma's terms.
#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub(in crate::utils::compress) enum Ret {
    Ok,
    StreamEnd,
    UnsupportedCheck,
    Mem,
    Format,
    Options,
    Data,
    Buf,
}

pub(in crate::utils::compress) const UNKNOWN: u64 = u64::MAX;
const REPEAT_MAX: u64 = 288;
const INIT_POS: u64 = 2 * REPEAT_MAX;
const DICT_MIN: u64 = 4096;
const TOP: u32 = 1 << 24;
const MODEL_BITS: u32 = 11;
const MODEL_TOTAL: u16 = 1 << MODEL_BITS;
const MOVE_BITS: u32 = 5;
const PROB_INIT: u16 = MODEL_TOTAL / 2;

const STATES: usize = 12;
const LIT_STATES: u32 = 7;
const POS_STATES: usize = 16;
const LEN_LOW: usize = 2;
const LEN_MID: usize = LEN_LOW + POS_STATES * 8;
const LEN_HIGH: usize = LEN_MID + POS_STATES * 8;
const LEN_CODER: usize = LEN_HIGH + 256;
const IS_MATCH: usize = 0;
const IS_REP: usize = IS_MATCH + STATES * POS_STATES;
const IS_REP0: usize = IS_REP + STATES;
const IS_REP1: usize = IS_REP0 + STATES;
const IS_REP2: usize = IS_REP1 + STATES;
const IS_REP0_LONG: usize = IS_REP2 + STATES;
const DIST_SLOT: usize = IS_REP0_LONG + STATES * POS_STATES;
const POS_SPECIAL: usize = DIST_SLOT + 4 * 64;
const POS_ALIGN: usize = POS_SPECIAL + 128 - 14;
const MATCH_LEN: usize = POS_ALIGN + 16;
const REP_LEN: usize = MATCH_LEN + LEN_CODER;
const LITERAL: usize = REP_LEN + LEN_CODER;
const PROBS: usize = LITERAL + (0x300 << 4);

/// The literal context, literal position and position bits of an LZMA
/// stream.
#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub(in crate::utils::compress) struct Props {
    pub(in crate::utils::compress) lc: u32,
    pub(in crate::utils::compress) lp: u32,
    pub(in crate::utils::compress) pb: u32,
}

impl Props {
    /// liblzma's lzma_lzma_lclppb_decode: None for a byte no encoder
    /// writes.
    pub(in crate::utils::compress) fn decode(byte: u8) -> Option<Self> {
        if byte > (4 * 5 + 4) * 9 + 8 {
            return None;
        }
        let byte = u32::from(byte);
        let pb = byte / (9 * 5);
        let lp = (byte - pb * 9 * 5) / 9;
        let lc = byte - pb * 9 * 5 - lp * 9;
        (lc + lp <= 4).then_some(Self { lc, lp, pb })
    }
}

/// The history window, as liblzma's lzma_dict counts it: `pos`, `limit`
/// and `end` are positions in its buffer, which starts each reset at
/// `INIT_POS` and wraps from `end` back to `REPEAT_MAX`, since a call
/// stops at the wrap. The bytes live in a ring that grows only as far as
/// the data does.
pub(in crate::utils::compress) struct Dict {
    buf: Vec<u8>,
    cap: usize,
    at: usize,
    pos: u64,
    end: u64,
    full: u64,
    limit: u64,
    wrapped: bool,
    need_reset: bool,
}

impl Dict {
    fn new(dict_size: u64) -> Self {
        let size = (dict_size.max(DICT_MIN) + 15) & !15;
        let end = size + 2 * REPEAT_MAX;
        let mut dict = Self {
            buf: Vec::new(),
            cap: usize::try_from(end).unwrap_or(usize::MAX),
            at: 0,
            pos: 0,
            end,
            full: 0,
            limit: 0,
            wrapped: false,
            need_reset: false,
        };
        dict.reset();
        dict
    }

    fn reset(&mut self) {
        self.pos = INIT_POS;
        self.full = 0;
        self.at = 0;
        self.wrapped = false;
        self.need_reset = false;
    }

    /// Room in the ring for `count` more bytes; false when it cannot grow.
    fn reserve(&mut self, count: u64) -> bool {
        let need = (self.at as u64).saturating_add(count).min(self.cap as u64) as usize;
        if need > self.buf.len() {
            if self.buf.try_reserve(need - self.buf.len()).is_err() {
                return false;
            }
            self.buf.resize(need, 0);
        }
        true
    }

    fn get(&self, distance: u32) -> u8 {
        let back = distance as usize + 1;
        let index = if self.at >= back {
            self.at - back
        } else {
            (self.at + self.cap).wrapping_sub(back)
        };
        self.buf.get(index).copied().unwrap_or(0)
    }

    fn get0(&self) -> u8 {
        if self.full == 0 { 0 } else { self.get(0) }
    }

    fn is_distance_valid(&self, distance: u32) -> bool {
        self.full > u64::from(distance)
    }

    fn put(&mut self, byte: u8) {
        if let Some(slot) = self.buf.get_mut(self.at) {
            *slot = byte;
        }
        self.at += 1;
        if self.at == self.cap {
            self.at = 0;
        }
        self.pos += 1;
        if !self.wrapped {
            self.full = self.pos - INIT_POS;
        }
    }

    fn repeat(&mut self, distance: u32, len: &mut u32) -> bool {
        let left = (self.limit - self.pos).min(u64::from(*len)) as u32;
        *len -= left;
        for _ in 0..left {
            let byte = self.get(distance);
            self.put(byte);
        }
        *len != 0
    }

    fn write(&mut self, input: &[u8], in_pos: &mut usize, left: &mut u64) {
        let count = ((input.len() - *in_pos) as u64)
            .min(*left)
            .min(self.limit - self.pos) as usize;
        for &byte in &input[*in_pos..*in_pos + count] {
            self.put(byte);
        }
        *in_pos += count;
        *left -= count as u64;
    }

    /// The last `out.len()` bytes written, which the ring still holds.
    fn copy_last(&self, out: &mut [u8]) {
        let count = out.len();
        let start = if self.at >= count {
            self.at - count
        } else {
            self.at + self.cap - count
        };
        let first = count.min(self.cap - start);
        out[..first].copy_from_slice(&self.buf[start..start + first]);
        out[first..].copy_from_slice(&self.buf[..count - first]);
    }
}

#[derive(Default)]
struct RangeDecoder {
    range: u32,
    code: u32,
    init_left: u32,
}

impl RangeDecoder {
    fn reset(&mut self) {
        self.range = u32::MAX;
        self.code = 0;
        self.init_left = 5;
    }

    fn read_init(&mut self, input: &[u8], in_pos: &mut usize) -> Ret {
        while self.init_left > 0 {
            let Some(&byte) = input.get(*in_pos) else {
                return Ret::Ok;
            };
            if self.init_left == 5 && byte != 0 {
                return Ret::Data;
            }
            self.code = (self.code << 8) | u32::from(byte);
            *in_pos += 1;
            self.init_left -= 1;
        }
        Ret::StreamEnd
    }

    fn normalize(&mut self, input: &[u8], in_pos: &mut usize) -> bool {
        if self.range < TOP {
            let Some(&byte) = input.get(*in_pos) else {
                return false;
            };
            self.range <<= 8;
            self.code = (self.code << 8) | u32::from(byte);
            *in_pos += 1;
        }
        true
    }

    fn bit(&mut self, prob: &mut u16, input: &[u8], in_pos: &mut usize) -> Option<u32> {
        if !self.normalize(input, in_pos) {
            return None;
        }
        let bound = (self.range >> MODEL_BITS) * u32::from(*prob);
        if self.code < bound {
            self.range = bound;
            *prob += (MODEL_TOTAL - *prob) >> MOVE_BITS;
            Some(0)
        } else {
            self.range -= bound;
            self.code -= bound;
            *prob -= *prob >> MOVE_BITS;
            Some(1)
        }
    }

    fn direct(&mut self, input: &[u8], in_pos: &mut usize) -> Option<u32> {
        if !self.normalize(input, in_pos) {
            return None;
        }
        self.range >>= 1;
        self.code = self.code.wrapping_sub(self.range);
        let bound = 0u32.wrapping_sub(self.code >> 31);
        self.code = self.code.wrapping_add(self.range & bound);
        Some(bound.wrapping_add(1))
    }
}

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
enum LenStep {
    Choice,
    Choice2,
    Bittree,
}

/// Where a suspended symbol resumes, liblzma's sequence.
#[derive(Clone, Copy, PartialEq, Eq, Debug)]
enum Seq {
    Normalize,
    IsMatch,
    Literal,
    LiteralMatched,
    LiteralWrite,
    IsRep,
    MatchLen(LenStep),
    DistSlot,
    DistModel,
    Direct,
    Align,
    Eopm,
    IsRep0,
    ShortRep,
    IsRep0Long,
    IsRep1,
    IsRep2,
    RepLen(LenStep),
    Copy,
}

macro_rules! bit {
    ($self:ident, $index:expr, $seq:expr, $input:ident, $in_pos:ident, $out:lifetime) => {{
        let index = $index;
        match $self.rc.bit(&mut $self.probs[index], $input, $in_pos) {
            Some(bit) => bit,
            None => {
                $self.seq = $seq;
                break $out;
            }
        }
    }};
}

/// The LZMA symbol decoder, resumable at any bit as input runs out.
pub(in crate::utils::compress) struct Lzma1 {
    probs: Box<[u16]>,
    rc: RangeDecoder,
    state: u32,
    reps: [u32; 4],
    pos_mask: u32,
    lc: u32,
    literal_mask: u32,
    uncompressed: u64,
    allow_eopm: bool,
    seq: Seq,
    probs_at: usize,
    symbol: u32,
    limit: u32,
    offset: u32,
    len: u32,
}

impl Lzma1 {
    fn new(props: Props) -> Self {
        let mut coder = Self {
            probs: vec![PROB_INIT; PROBS].into_boxed_slice(),
            rc: RangeDecoder::default(),
            state: 0,
            reps: [0; 4],
            pos_mask: 0,
            lc: 0,
            literal_mask: 0,
            uncompressed: UNKNOWN,
            allow_eopm: true,
            seq: Seq::IsMatch,
            probs_at: 0,
            symbol: 0,
            limit: 0,
            offset: 0,
            len: 0,
        };
        coder.reset(props);
        coder
    }

    fn reset(&mut self, props: Props) {
        self.pos_mask = (1 << props.pb) - 1;
        self.lc = props.lc;
        self.literal_mask = (0x100 << props.lp) - (0x100 >> props.lc);
        self.state = 0;
        self.reps = [0; 4];
        self.rc.reset();
        self.probs.fill(PROB_INIT);
        self.seq = Seq::IsMatch;
        self.probs_at = 0;
        self.symbol = 0;
        self.limit = 0;
        self.offset = 0;
        self.len = 0;
    }

    fn set_uncompressed(&mut self, size: u64, allow_eopm: bool) {
        self.uncompressed = size;
        self.allow_eopm = allow_eopm;
    }

    fn decode(&mut self, dict: &mut Dict, input: &[u8], in_pos: &mut usize) -> Ret {
        let init = self.rc.read_init(input, in_pos);
        if init != Ret::StreamEnd {
            return init;
        }
        let start = dict.pos;
        let limit = dict.limit;
        let eopm_is_valid = self.uncompressed == UNKNOWN;
        let mut might_finish = false;
        if self.uncompressed != UNKNOWN && self.uncompressed <= dict.limit - dict.pos {
            dict.limit = dict.pos + self.uncompressed;
            might_finish = true;
        }
        let mut ret = self.run(dict, input, in_pos, eopm_is_valid, might_finish);
        dict.limit = limit;
        if self.uncompressed != UNKNOWN {
            self.uncompressed -= dict.pos - start;
            if self.uncompressed == 0
                && ret == Ret::Ok
                && matches!(self.seq, Seq::LiteralWrite | Seq::ShortRep | Seq::Copy)
            {
                ret = Ret::Data;
            }
        }
        if ret == Ret::StreamEnd {
            self.rc.reset();
            self.seq = Seq::IsMatch;
        }
        ret
    }

    fn long_rep(&mut self) {
        self.state = if self.state < LIT_STATES { 8 } else { 11 };
        self.seq = Seq::RepLen(LenStep::Choice);
    }

    fn run(
        &mut self,
        dict: &mut Dict,
        input: &[u8],
        in_pos: &mut usize,
        mut eopm_is_valid: bool,
        might_finish: bool,
    ) -> Ret {
        'out: loop {
            let pos_state = (dict.pos as u32 & self.pos_mask) as usize;
            let state = self.state as usize;
            match self.seq {
                Seq::Normalize | Seq::IsMatch => {
                    if might_finish && dict.pos == dict.limit {
                        if !self.rc.normalize(input, in_pos) {
                            self.seq = Seq::Normalize;
                            break 'out;
                        }
                        if self.rc.code == 0 {
                            return Ret::StreamEnd;
                        }
                        if !self.allow_eopm {
                            return Ret::Data;
                        }
                        eopm_is_valid = true;
                    }
                    let index = IS_MATCH + state * POS_STATES + pos_state;
                    if bit!(self, index, Seq::IsMatch, input, in_pos, 'out) == 0 {
                        let context = ((dict.pos as u32) << 8).wrapping_add(u32::from(dict.get0()));
                        self.probs_at =
                            LITERAL + 3 * (((context & self.literal_mask) << self.lc) as usize);
                        self.symbol = 1;
                        if self.state < LIT_STATES {
                            self.state = self.state.saturating_sub(3);
                            self.seq = Seq::Literal;
                        } else {
                            self.state = if self.state <= 9 {
                                self.state - 3
                            } else {
                                self.state - 6
                            };
                            self.len = u32::from(dict.get(self.reps[0])) << 1;
                            self.offset = 0x100;
                            self.seq = Seq::LiteralMatched;
                        }
                    } else {
                        self.seq = Seq::IsRep;
                    }
                }
                Seq::Literal => {
                    while self.symbol < 0x100 {
                        let bit = bit!(self, self.probs_at + self.symbol as usize, Seq::Literal, input, in_pos, 'out);
                        self.symbol = (self.symbol << 1) + bit;
                    }
                    self.seq = Seq::LiteralWrite;
                }
                Seq::LiteralMatched => {
                    while self.symbol < 0x100 {
                        let match_bit = self.len & self.offset;
                        let index =
                            self.probs_at + (self.offset + match_bit + self.symbol) as usize;
                        let bit = bit!(self, index, Seq::LiteralMatched, input, in_pos, 'out);
                        self.symbol = (self.symbol << 1) + bit;
                        if bit == 0 {
                            self.offset &= !match_bit;
                        } else {
                            self.offset &= match_bit;
                        }
                        self.len <<= 1;
                    }
                    self.seq = Seq::LiteralWrite;
                }
                Seq::LiteralWrite => {
                    if dict.pos == dict.limit {
                        break 'out;
                    }
                    dict.put(self.symbol as u8);
                    self.seq = Seq::IsMatch;
                }
                Seq::IsRep => {
                    if bit!(self, IS_REP + state, Seq::IsRep, input, in_pos, 'out) == 0 {
                        self.state = if self.state < LIT_STATES { 7 } else { 10 };
                        self.reps = [self.reps[0], self.reps[0], self.reps[1], self.reps[2]];
                        self.seq = Seq::MatchLen(LenStep::Choice);
                    } else {
                        if !dict.is_distance_valid(0) {
                            return Ret::Data;
                        }
                        self.seq = Seq::IsRep0;
                    }
                }
                Seq::MatchLen(step) | Seq::RepLen(step) => {
                    let rep = matches!(self.seq, Seq::RepLen(_));
                    let base = if rep { REP_LEN } else { MATCH_LEN };
                    let at = |step| {
                        if rep {
                            Seq::RepLen(step)
                        } else {
                            Seq::MatchLen(step)
                        }
                    };
                    match step {
                        LenStep::Choice => {
                            if bit!(self, base, at(LenStep::Choice), input, in_pos, 'out) == 0 {
                                self.probs_at = base + LEN_LOW + pos_state * 8;
                                self.limit = 8;
                                self.len = 2;
                                self.symbol = 1;
                                self.seq = at(LenStep::Bittree);
                            } else {
                                self.seq = at(LenStep::Choice2);
                            }
                        }
                        LenStep::Choice2 => {
                            if bit!(self, base + 1, at(LenStep::Choice2), input, in_pos, 'out) == 0
                            {
                                self.probs_at = base + LEN_MID + pos_state * 8;
                                self.limit = 8;
                                self.len = 2 + 8;
                            } else {
                                self.probs_at = base + LEN_HIGH;
                                self.limit = 256;
                                self.len = 2 + 8 + 8;
                            }
                            self.symbol = 1;
                            self.seq = at(LenStep::Bittree);
                        }
                        LenStep::Bittree => {
                            while self.symbol < self.limit {
                                let index = self.probs_at + self.symbol as usize;
                                let bit =
                                    bit!(self, index, at(LenStep::Bittree), input, in_pos, 'out);
                                self.symbol = (self.symbol << 1) + bit;
                            }
                            self.len += self.symbol - self.limit;
                            if rep {
                                self.seq = Seq::Copy;
                            } else {
                                let dist_state = if self.len < 6 { self.len - 2 } else { 3 };
                                self.probs_at = DIST_SLOT + dist_state as usize * 64;
                                self.symbol = 1;
                                self.seq = Seq::DistSlot;
                            }
                        }
                    }
                }
                Seq::DistSlot => {
                    while self.symbol < 64 {
                        let index = self.probs_at + self.symbol as usize;
                        let bit = bit!(self, index, Seq::DistSlot, input, in_pos, 'out);
                        self.symbol = (self.symbol << 1) + bit;
                    }
                    self.symbol -= 64;
                    if self.symbol < 4 {
                        self.reps[0] = self.symbol;
                        if !dict.is_distance_valid(self.reps[0]) {
                            return Ret::Data;
                        }
                        self.seq = Seq::Copy;
                    } else {
                        self.limit = (self.symbol >> 1) - 1;
                        self.reps[0] = 2 + (self.symbol & 1);
                        if self.symbol < 14 {
                            self.reps[0] <<= self.limit;
                            self.probs_at =
                                POS_SPECIAL + self.reps[0] as usize - self.symbol as usize - 1;
                            self.symbol = 1;
                            self.offset = 0;
                            self.seq = Seq::DistModel;
                        } else {
                            self.limit -= 4;
                            self.seq = Seq::Direct;
                        }
                    }
                }
                Seq::DistModel => {
                    loop {
                        let index = self.probs_at + self.symbol as usize;
                        let bit = bit!(self, index, Seq::DistModel, input, in_pos, 'out);
                        self.symbol = (self.symbol << 1) + bit;
                        if bit == 1 {
                            self.reps[0] = self.reps[0].wrapping_add(1 << self.offset);
                        }
                        self.offset += 1;
                        if self.offset >= self.limit {
                            break;
                        }
                    }
                    if !dict.is_distance_valid(self.reps[0]) {
                        return Ret::Data;
                    }
                    self.seq = Seq::Copy;
                }
                Seq::Direct => {
                    loop {
                        let Some(bit) = self.rc.direct(input, in_pos) else {
                            self.seq = Seq::Direct;
                            break 'out;
                        };
                        self.reps[0] = (self.reps[0] << 1).wrapping_add(bit);
                        self.limit -= 1;
                        if self.limit == 0 {
                            break;
                        }
                    }
                    self.reps[0] <<= 4;
                    self.symbol = 0;
                    self.offset = 1;
                    self.seq = Seq::Align;
                }
                Seq::Align => {
                    loop {
                        let index = POS_ALIGN + (self.offset + self.symbol) as usize;
                        if bit!(self, index, Seq::Align, input, in_pos, 'out) == 1 {
                            self.symbol += self.offset;
                        }
                        self.offset <<= 1;
                        if self.offset >= 16 {
                            break;
                        }
                    }
                    self.reps[0] = self.reps[0].wrapping_add(self.symbol);
                    if self.reps[0] == u32::MAX {
                        if !eopm_is_valid {
                            return Ret::Data;
                        }
                        self.seq = Seq::Eopm;
                    } else {
                        if !dict.is_distance_valid(self.reps[0]) {
                            return Ret::Data;
                        }
                        self.seq = Seq::Copy;
                    }
                }
                Seq::Eopm => {
                    if !self.rc.normalize(input, in_pos) {
                        break 'out;
                    }
                    return if self.rc.code == 0 {
                        Ret::StreamEnd
                    } else {
                        Ret::Data
                    };
                }
                Seq::IsRep0 => {
                    if bit!(self, IS_REP0 + state, Seq::IsRep0, input, in_pos, 'out) == 0 {
                        self.seq = Seq::IsRep0Long;
                    } else {
                        self.seq = Seq::IsRep1;
                    }
                }
                Seq::IsRep0Long => {
                    let index = IS_REP0_LONG + state * POS_STATES + pos_state;
                    if bit!(self, index, Seq::IsRep0Long, input, in_pos, 'out) == 0 {
                        self.state = if self.state < LIT_STATES { 9 } else { 11 };
                        self.seq = Seq::ShortRep;
                    } else {
                        self.long_rep();
                    }
                }
                Seq::ShortRep => {
                    if dict.pos == dict.limit {
                        break 'out;
                    }
                    let byte = dict.get(self.reps[0]);
                    dict.put(byte);
                    self.seq = Seq::IsMatch;
                }
                Seq::IsRep1 => {
                    if bit!(self, IS_REP1 + state, Seq::IsRep1, input, in_pos, 'out) == 0 {
                        self.reps.swap(0, 1);
                        self.long_rep();
                    } else {
                        self.seq = Seq::IsRep2;
                    }
                }
                Seq::IsRep2 => {
                    let [rep0, rep1, rep2, rep3] = self.reps;
                    self.reps =
                        if bit!(self, IS_REP2 + state, Seq::IsRep2, input, in_pos, 'out) == 0 {
                            [rep2, rep0, rep1, rep3]
                        } else {
                            [rep3, rep0, rep1, rep2]
                        };
                    self.long_rep();
                }
                Seq::Copy => {
                    if dict.repeat(self.reps[0], &mut self.len) {
                        break 'out;
                    }
                    self.seq = Seq::IsMatch;
                }
            }
        }
        Ret::Ok
    }
}

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
enum Seq2 {
    Control,
    Uncompressed1,
    Uncompressed2,
    Compressed0,
    Compressed1,
    Properties,
    Lzma,
    Copy,
}

/// LZMA2's chunks over the LZMA decoder.
pub(in crate::utils::compress) struct Lzma2 {
    seq: Seq2,
    next: Seq2,
    lzma: Lzma1,
    uncompressed: u64,
    compressed: u64,
    need_properties: bool,
    need_dictionary_reset: bool,
    props: Props,
}

impl Lzma2 {
    fn new() -> Self {
        let props = Props {
            lc: 0,
            lp: 0,
            pb: 0,
        };
        Self {
            seq: Seq2::Control,
            next: Seq2::Control,
            lzma: Lzma1::new(props),
            uncompressed: 0,
            compressed: 0,
            need_properties: true,
            need_dictionary_reset: true,
            props,
        }
    }

    fn decode(&mut self, dict: &mut Dict, input: &[u8], in_pos: &mut usize) -> Ret {
        while *in_pos < input.len() || self.seq == Seq2::Lzma {
            match self.seq {
                Seq2::Control => {
                    let control = input[*in_pos];
                    *in_pos += 1;
                    if control == 0 {
                        return Ret::StreamEnd;
                    }
                    if control >= 0xE0 || control == 1 {
                        self.need_properties = true;
                        self.need_dictionary_reset = true;
                    } else if self.need_dictionary_reset {
                        return Ret::Data;
                    }
                    if control >= 0x80 {
                        self.uncompressed = u64::from(control & 0x1F) << 16;
                        self.seq = Seq2::Uncompressed1;
                        if control >= 0xC0 {
                            self.need_properties = false;
                            self.next = Seq2::Properties;
                        } else if self.need_properties {
                            return Ret::Data;
                        } else {
                            self.next = Seq2::Lzma;
                            if control >= 0xA0 {
                                self.lzma.reset(self.props);
                            }
                        }
                    } else {
                        if control > 2 {
                            return Ret::Data;
                        }
                        self.seq = Seq2::Compressed0;
                        self.next = Seq2::Copy;
                    }
                    if self.need_dictionary_reset {
                        self.need_dictionary_reset = false;
                        dict.need_reset = true;
                        return Ret::Ok;
                    }
                }
                Seq2::Uncompressed1 => {
                    self.uncompressed += u64::from(input[*in_pos]) << 8;
                    *in_pos += 1;
                    self.seq = Seq2::Uncompressed2;
                }
                Seq2::Uncompressed2 => {
                    self.uncompressed += u64::from(input[*in_pos]) + 1;
                    *in_pos += 1;
                    self.seq = Seq2::Compressed0;
                    self.lzma.set_uncompressed(self.uncompressed, false);
                }
                Seq2::Compressed0 => {
                    self.compressed = u64::from(input[*in_pos]) << 8;
                    *in_pos += 1;
                    self.seq = Seq2::Compressed1;
                }
                Seq2::Compressed1 => {
                    self.compressed += u64::from(input[*in_pos]) + 1;
                    *in_pos += 1;
                    self.seq = self.next;
                }
                Seq2::Properties => {
                    let byte = input[*in_pos];
                    *in_pos += 1;
                    let Some(props) = Props::decode(byte) else {
                        return Ret::Data;
                    };
                    self.props = props;
                    self.lzma.reset(props);
                    self.seq = Seq2::Lzma;
                }
                Seq2::Lzma => {
                    let start = *in_pos;
                    let ret = self.lzma.decode(dict, input, in_pos);
                    let used = (*in_pos - start) as u64;
                    if used > self.compressed {
                        return Ret::Data;
                    }
                    self.compressed -= used;
                    if ret != Ret::StreamEnd {
                        return ret;
                    }
                    if self.compressed != 0 {
                        return Ret::Data;
                    }
                    self.seq = Seq2::Control;
                }
                Seq2::Copy => {
                    dict.write(input, in_pos, &mut self.compressed);
                    if self.compressed != 0 {
                        return Ret::Ok;
                    }
                    self.seq = Seq2::Control;
                }
            }
        }
        Ret::Ok
    }
}

enum Lz {
    Lzma1(Box<Lzma1>),
    Lzma2(Box<Lzma2>),
}

/// liblzma's LZ decoder: an LZMA or LZMA2 decoder and its window, each
/// call stopping where the output, or the window's wrap, does.
pub(in crate::utils::compress) struct LzDecoder {
    dict: Dict,
    lz: Lz,
}

impl LzDecoder {
    /// An LZMA stream of `uncompressed` bytes (UNKNOWN when its end
    /// marker says), as .lzma and .lz files hold one.
    pub(in crate::utils::compress) fn lzma1(
        props: Props,
        dict_size: u32,
        uncompressed: u64,
        allow_eopm: bool,
    ) -> Self {
        let mut lzma = Lzma1::new(props);
        lzma.set_uncompressed(uncompressed, allow_eopm);
        Self {
            dict: Dict::new(u64::from(dict_size)),
            lz: Lz::Lzma1(Box::new(lzma)),
        }
    }

    pub(in crate::utils::compress) fn lzma2(dict_size: u32) -> Self {
        Self {
            dict: Dict::new(u64::from(dict_size)),
            lz: Lz::Lzma2(Box::new(Lzma2::new())),
        }
    }

    pub(in crate::utils::compress) fn code(
        &mut self,
        input: &[u8],
        in_pos: &mut usize,
        out: &mut [u8],
        out_pos: &mut usize,
    ) -> Ret {
        loop {
            if self.dict.pos == self.dict.end {
                self.dict.pos = REPEAT_MAX;
                self.dict.wrapped = true;
            }
            let start = self.dict.pos;
            let room = ((out.len() - *out_pos) as u64).min(self.dict.end - self.dict.pos);
            self.dict.limit = self.dict.pos + room;
            if !self.dict.reserve(room) {
                return Ret::Mem;
            }
            let ret = match &mut self.lz {
                Lz::Lzma1(coder) => coder.decode(&mut self.dict, input, in_pos),
                Lz::Lzma2(coder) => coder.decode(&mut self.dict, input, in_pos),
            };
            let count = (self.dict.pos - start) as usize;
            self.dict.copy_last(&mut out[*out_pos..*out_pos + count]);
            *out_pos += count;
            if self.dict.need_reset {
                self.dict.reset();
                if ret != Ret::Ok || *out_pos == out.len() {
                    return ret;
                }
            } else if ret != Ret::Ok || *out_pos == out.len() || self.dict.pos < self.dict.end {
                return ret;
            }
        }
    }
}
