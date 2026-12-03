// Adapted from liblzma 5.8.1 (src/liblzma/lzma: lzma_common.h,
// lzma_encoder_private.h, lzma_encoder.c, lzma_encoder_optimum_fast.c,
// lzma_encoder_presets.c, lzma2_encoder.c and fastpos.h).
// https://github.com/tukaani-project/xz/tree/v5.8.1
// Licensed under 0BSD. See licenses/third_party/xz.txt.

use super::constants::{CHUNK_MAX, MATCH_LEN_MAX, MEMUSAGE_BASE};
use super::range::{self, PROBABILITY_START, RangeEncoder};
use super::window::{Match, MatchFinder, Sizes, Tables, Window};

pub(super) const MATCH_LEN_MIN: u32 = 2;
pub(super) const REPS: usize = 4;
pub(super) const OPTS: usize = 1 << 12;
pub(super) const LOOP_INPUT_MAX: u32 = OPTS as u32 + 1;
const DICT_SIZE_MIN: u32 = 4096;
/// The bytes liblzma 5.8.1 counts for an LZMA encoder and its LZ window's
/// coder beyond the window, as `lzma_raw_encoder_memusage` reports them on
/// the pinned image.
const LZMA1_ENCODER_STATE: u64 = 249_792;
/// What an LZMA2 encoder adds to the LZMA encoder it drives.
const LZMA2_ENCODER_STATE: u64 = 65_704;
/// The bytes an LZMA decoder counts beyond its dictionary.
const LZMA1_DECODER_STATE: u64 = 33_216;
/// What an LZMA2 decoder adds to the LZMA decoder it drives.
const LZMA2_DECODER_STATE: u64 = 184;
const STATES: usize = 12;
const LIT_STATES: u32 = 7;
const POS_STATES_MAX: usize = 1 << 4;
const LITERAL_CODER_SIZE: usize = 0x300;
const LITERAL_CODERS_MAX: usize = 1 << 4;
const LEN_LOW_BITS: u32 = 3;
const LEN_LOW_SYMBOLS: u32 = 1 << LEN_LOW_BITS;
const LEN_MID_BITS: u32 = 3;
const LEN_MID_SYMBOLS: u32 = 1 << LEN_MID_BITS;
const LEN_HIGH_BITS: u32 = 8;
const LEN_SYMBOLS: usize = (LEN_LOW_SYMBOLS + LEN_MID_SYMBOLS + (1 << LEN_HIGH_BITS)) as usize;
pub(super) const DIST_STATES: usize = 4;
const DIST_SLOT_BITS: u32 = 6;
const DIST_SLOTS: usize = 1 << DIST_SLOT_BITS;
pub(super) const DIST_MODEL_START: u32 = 4;
pub(super) const DIST_MODEL_END: u32 = 14;
pub(super) const FULL_DISTANCES: usize = 1 << (DIST_MODEL_END / 2);
pub(super) const ALIGN_BITS: u32 = 4;
pub(super) const ALIGN_SIZE: usize = 1 << ALIGN_BITS;
pub(super) const ALIGN_MASK: u32 = ALIGN_SIZE as u32 - 1;
/// The distance trees for slots 4 to 13 laid end to end, a tree for slot
/// s starting at its base minus s. Index 0 is never coded: a tree's first
/// node is its index 1, and the first tree starts at 0.
const DIST_SPECIAL: usize = FULL_DISTANCES - DIST_MODEL_END as usize + 1;

pub(super) fn update_literal(state: u32) -> u32 {
    if state <= 3 {
        0
    } else if state <= 9 {
        state - 3
    } else {
        state - 6
    }
}

pub(super) fn update_match(state: u32) -> u32 {
    if state < LIT_STATES { 7 } else { 10 }
}

pub(super) fn update_long_rep(state: u32) -> u32 {
    if state < LIT_STATES { 8 } else { 11 }
}

pub(super) fn update_short_rep(state: u32) -> u32 {
    if state < LIT_STATES { 9 } else { 11 }
}

pub(super) fn is_literal_state(state: u32) -> bool {
    state < LIT_STATES
}

pub(super) fn dist_state(len: u32) -> usize {
    if len < DIST_STATES as u32 + MATCH_LEN_MIN {
        (len - MATCH_LEN_MIN) as usize
    } else {
        DIST_STATES - 1
    }
}

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub(super) enum Mode {
    Fast,
    Normal,
}

/// An LZMA encoder's settings, as a preset sets them.
#[derive(Clone, Copy, Debug)]
pub(in crate::compress) struct Options {
    pub(in crate::compress) dict_size: u32,
    pub(super) lc: u32,
    pub(super) lp: u32,
    pub(super) pb: u32,
    pub(super) mode: Mode,
    pub(super) nice_len: u32,
    pub(super) finder: MatchFinder,
    pub(super) depth: u32,
}

impl Options {
    /// xz's preset `level` (0 to 9), `extreme` being its -e.
    pub(in crate::compress) fn preset(level: u32, extreme: bool) -> Self {
        const DICT_POW2: [u32; 10] = [18, 20, 21, 22, 22, 23, 23, 24, 25, 26];
        let mut options = if level <= 3 {
            Self {
                dict_size: 1 << DICT_POW2[level as usize],
                lc: 3,
                lp: 0,
                pb: 2,
                mode: Mode::Fast,
                nice_len: if level <= 1 { 128 } else { 273 },
                finder: if level == 0 {
                    MatchFinder::Hc3
                } else {
                    MatchFinder::Hc4
                },
                depth: [4, 8, 24, 48][level as usize],
            }
        } else {
            Self {
                dict_size: 1 << DICT_POW2[level as usize],
                lc: 3,
                lp: 0,
                pb: 2,
                mode: Mode::Normal,
                nice_len: match level {
                    4 => 16,
                    5 => 32,
                    _ => 64,
                },
                finder: MatchFinder::Bt4,
                depth: 0,
            }
        };
        if extreme {
            options.mode = Mode::Normal;
            options.finder = MatchFinder::Bt4;
            if level == 3 || level == 5 {
                options.nice_len = 192;
                options.depth = 0;
            } else {
                options.nice_len = 273;
                options.depth = 512;
            }
        }
        options
    }

    /// The literal context, literal position and position bits in the one
    /// byte .lzma and LZMA2 store them in.
    pub(super) fn lclppb(&self) -> u8 {
        ((self.pb * 5 + self.lp) * 9 + self.lc) as u8
    }

    /// The dictionary size as an LZMA2 filter's one property byte holds
    /// it, rounded up to 2^n or 2^n + 2^(n-1).
    pub(in crate::compress) fn lzma2_props(&self) -> u8 {
        let mut d = self.dict_size.max(DICT_SIZE_MIN) - 1;
        d |= d >> 2;
        d |= d >> 3;
        d |= d >> 4;
        d |= d >> 8;
        d |= d >> 16;
        if d == u32::MAX {
            40
        } else {
            (dist_slot(d + 1) - 24) as u8
        }
    }

    /// The filter xz -vv names these options by, LZMA2's or LZMA1's.
    pub(in crate::compress) fn chain(&self, lzma2: bool) -> String {
        format!(
            "--lzma{}=dict={},lc={},lp={},pb={},mode={},nice={},mf={},depth={}",
            if lzma2 { 2 } else { 1 },
            size_text(self.dict_size),
            self.lc,
            self.lp,
            self.pb,
            match self.mode {
                Mode::Fast => "fast",
                Mode::Normal => "normal",
            },
            self.nice_len,
            self.finder.name(),
            self.depth,
        )
    }

    /// The memory liblzma counts an encoder of these options as using,
    /// LZMA2's or LZMA1's, the chain's base included.
    pub(in crate::compress) fn encoder_memory(&self, lzma2: bool) -> u64 {
        let window = Tables::of(&self.sizes(OPTS as u32)).bytes();
        let lzma2_state = if lzma2 { LZMA2_ENCODER_STATE } else { 0 };
        MEMUSAGE_BASE + LZMA1_ENCODER_STATE + lzma2_state + window
    }

    /// The memory liblzma counts a decoder of what these options write as
    /// using, LZMA2's or LZMA1's, the chain's base included.
    pub(in crate::compress) fn decoder_memory(&self, lzma2: bool) -> u64 {
        MEMUSAGE_BASE + decoder_usage(self.dict_size, lzma2)
    }

    pub(super) fn sizes(&self, before: u32) -> Sizes {
        Sizes {
            before,
            dict: self.dict_size,
            after: LOOP_INPUT_MAX,
            nice_len: self.finder.hash_bytes().max(self.nice_len),
            finder: self.finder,
            depth: self.depth,
        }
    }
}

/// The memory liblzma counts an LZMA2 decoder, or an LZMA1 one, with a
/// dictionary of `dict_size` bytes as using, without the chain's base.
pub(in crate::compress) fn decoder_usage(dict_size: u32, lzma2: bool) -> u64 {
    let lzma2_state = if lzma2 { LZMA2_DECODER_STATE } else { 0 };
    LZMA1_DECODER_STATE + lzma2_state + u64::from(dict_size)
}

/// A size as liblzma's option strings spell one: in the largest of KiB,
/// MiB and GiB it is a whole number of, else bytes.
pub(in crate::compress) fn size_text(size: u32) -> String {
    const SUFFIXES: [&str; 4] = ["", "KiB", "MiB", "GiB"];
    let mut value = size;
    let mut suffix = 0;
    while value != 0 && value & 1023 == 0 && suffix < SUFFIXES.len() - 1 {
        value >>= 10;
        suffix += 1;
    }
    format!("{value}{}", SUFFIXES[suffix])
}

pub(super) fn dist_slot(dist: u32) -> u32 {
    if dist <= 4 {
        dist
    } else {
        let i = 31 - dist.leading_zeros();
        i + i + ((dist >> (i - 1)) & 1)
    }
}

pub(super) struct LengthEncoder {
    choice: u16,
    choice2: u16,
    low: [[u16; LEN_LOW_SYMBOLS as usize]; POS_STATES_MAX],
    mid: [[u16; LEN_MID_SYMBOLS as usize]; POS_STATES_MAX],
    high: [u16; 1 << LEN_HIGH_BITS],
    pub(super) prices: [[u32; LEN_SYMBOLS]; POS_STATES_MAX],
    table_size: u32,
    counters: [u32; POS_STATES_MAX],
}

impl LengthEncoder {
    fn new() -> Self {
        Self {
            choice: PROBABILITY_START,
            choice2: PROBABILITY_START,
            low: [[PROBABILITY_START; LEN_LOW_SYMBOLS as usize]; POS_STATES_MAX],
            mid: [[PROBABILITY_START; LEN_MID_SYMBOLS as usize]; POS_STATES_MAX],
            high: [PROBABILITY_START; 1 << LEN_HIGH_BITS],
            prices: [[0; LEN_SYMBOLS]; POS_STATES_MAX],
            table_size: 0,
            counters: [0; POS_STATES_MAX],
        }
    }

    fn reset(&mut self, pos_states: usize, fast: bool) {
        self.choice = PROBABILITY_START;
        self.choice2 = PROBABILITY_START;
        for pos_state in 0..pos_states {
            self.low[pos_state] = [PROBABILITY_START; LEN_LOW_SYMBOLS as usize];
            self.mid[pos_state] = [PROBABILITY_START; LEN_MID_SYMBOLS as usize];
        }
        self.high = [PROBABILITY_START; 1 << LEN_HIGH_BITS];
        if !fast {
            for pos_state in 0..pos_states {
                self.update_prices(pos_state);
            }
        }
    }

    fn update_prices(&mut self, pos_state: usize) {
        let table_size = self.table_size;
        self.counters[pos_state] = table_size;
        let a0 = range::bit_0_price(self.choice);
        let a1 = range::bit_1_price(self.choice);
        let b0 = a1 + range::bit_0_price(self.choice2);
        let b1 = a1 + range::bit_1_price(self.choice2);
        let prices = &mut self.prices[pos_state];
        let mut i = 0;
        while i < table_size && i < LEN_LOW_SYMBOLS {
            prices[i as usize] = a0 + range::tree_price(&self.low[pos_state], LEN_LOW_BITS, i);
            i += 1;
        }
        while i < table_size && i < LEN_LOW_SYMBOLS + LEN_MID_SYMBOLS {
            prices[i as usize] =
                b0 + range::tree_price(&self.mid[pos_state], LEN_MID_BITS, i - LEN_LOW_SYMBOLS);
            i += 1;
        }
        while i < table_size {
            prices[i as usize] = b1
                + range::tree_price(
                    &self.high,
                    LEN_HIGH_BITS,
                    i - LEN_LOW_SYMBOLS - LEN_MID_SYMBOLS,
                );
            i += 1;
        }
    }

    pub(super) fn price(&self, len: u32, pos_state: usize) -> u32 {
        self.prices[pos_state][(len - MATCH_LEN_MIN) as usize]
    }

    /// Codes a length. liblzma queues the bits and refreshes the prices
    /// before coding them, so the refresh here comes first too.
    fn encode(&mut self, rc: &mut RangeEncoder, pos_state: usize, len: u32, fast: bool) {
        if !fast {
            self.counters[pos_state] -= 1;
            if self.counters[pos_state] == 0 {
                self.update_prices(pos_state);
            }
        }
        let len = len - MATCH_LEN_MIN;
        if len < LEN_LOW_SYMBOLS {
            rc.bit(&mut self.choice, 0);
            rc.tree(&mut self.low[pos_state], LEN_LOW_BITS, len);
        } else {
            rc.bit(&mut self.choice, 1);
            let len = len - LEN_LOW_SYMBOLS;
            if len < LEN_MID_SYMBOLS {
                rc.bit(&mut self.choice2, 0);
                rc.tree(&mut self.mid[pos_state], LEN_MID_BITS, len);
            } else {
                rc.bit(&mut self.choice2, 1);
                rc.tree(&mut self.high, LEN_HIGH_BITS, len - LEN_MID_SYMBOLS);
            }
        }
    }
}

#[derive(Clone, Copy, Default)]
pub(super) struct Optimal {
    pub(super) state: u32,
    pub(super) prev_1_is_literal: bool,
    pub(super) prev_2: bool,
    pub(super) pos_prev_2: u32,
    pub(super) back_prev_2: u32,
    pub(super) price: u32,
    pub(super) pos_prev: u32,
    pub(super) back_prev: u32,
    pub(super) backs: [u32; REPS],
}

pub(super) enum Encoded {
    NeedInput,
    End,
}

/// An LZMA encoder's state: its probabilities, the price tables the
/// normal mode chooses by, and the last four distances.
pub(super) struct LzmaEncoder {
    pub(super) rc: RangeEncoder,
    uncomp_size: u64,
    pub(super) state: u32,
    pub(super) reps: [u32; REPS],
    pub(super) matches: [Match; MATCH_LEN_MAX as usize + 1],
    pub(super) matches_count: u32,
    pub(super) longest_match_length: u32,
    fast_mode: bool,
    is_initialized: bool,
    use_eopm: bool,
    pub(super) pos_mask: u32,
    literal_context_bits: u32,
    literal_mask: u32,
    pub(super) literal: [u16; LITERAL_CODERS_MAX * LITERAL_CODER_SIZE],
    pub(super) is_match: [[u16; POS_STATES_MAX]; STATES],
    pub(super) is_rep: [u16; STATES],
    pub(super) is_rep0: [u16; STATES],
    pub(super) is_rep1: [u16; STATES],
    pub(super) is_rep2: [u16; STATES],
    pub(super) is_rep0_long: [[u16; POS_STATES_MAX]; STATES],
    pub(super) dist_slot: [[u16; DIST_SLOTS]; DIST_STATES],
    pub(super) dist_special: [u16; DIST_SPECIAL],
    pub(super) dist_align: [u16; ALIGN_SIZE],
    pub(super) match_len_encoder: LengthEncoder,
    pub(super) rep_len_encoder: LengthEncoder,
    pub(super) dist_slot_prices: [[u32; DIST_SLOTS]; DIST_STATES],
    pub(super) dist_prices: [[u32; FULL_DISTANCES]; DIST_STATES],
    pub(super) dist_table_size: u32,
    pub(super) match_price_count: u32,
    pub(super) align_prices: [u32; ALIGN_SIZE],
    pub(super) align_price_count: u32,
    pub(super) opts_end_index: u32,
    pub(super) opts_current_index: u32,
    pub(super) opts: Vec<Optimal>,
}

impl LzmaEncoder {
    /// An encoder for `options`; `use_eopm` ends its stream with the end
    /// marker, as .lzma files do and LZMA2 chunks do not.
    pub(super) fn new(options: &Options, use_eopm: bool) -> Box<Self> {
        let fast_mode = options.mode == Mode::Fast;
        let nice_len = options.finder.hash_bytes().max(options.nice_len);
        let mut log_size = 0;
        while (1u64 << log_size) < options.dict_size as u64 {
            log_size += 1;
        }
        let mut encoder = Box::new(Self {
            rc: RangeEncoder::new(),
            uncomp_size: 0,
            state: 0,
            reps: [0; REPS],
            matches: [Match::default(); MATCH_LEN_MAX as usize + 1],
            matches_count: 0,
            longest_match_length: 0,
            fast_mode,
            is_initialized: false,
            use_eopm,
            pos_mask: 0,
            literal_context_bits: 0,
            literal_mask: 0,
            literal: [PROBABILITY_START; LITERAL_CODERS_MAX * LITERAL_CODER_SIZE],
            is_match: [[PROBABILITY_START; POS_STATES_MAX]; STATES],
            is_rep: [PROBABILITY_START; STATES],
            is_rep0: [PROBABILITY_START; STATES],
            is_rep1: [PROBABILITY_START; STATES],
            is_rep2: [PROBABILITY_START; STATES],
            is_rep0_long: [[PROBABILITY_START; POS_STATES_MAX]; STATES],
            dist_slot: [[PROBABILITY_START; DIST_SLOTS]; DIST_STATES],
            dist_special: [PROBABILITY_START; DIST_SPECIAL],
            dist_align: [PROBABILITY_START; ALIGN_SIZE],
            match_len_encoder: LengthEncoder::new(),
            rep_len_encoder: LengthEncoder::new(),
            dist_slot_prices: [[0; DIST_SLOTS]; DIST_STATES],
            dist_prices: [[0; FULL_DISTANCES]; DIST_STATES],
            dist_table_size: log_size * 2,
            match_price_count: 0,
            align_prices: [0; ALIGN_SIZE],
            align_price_count: 0,
            opts_end_index: 0,
            opts_current_index: 0,
            opts: if fast_mode {
                Vec::new()
            } else {
                vec![Optimal::default(); OPTS]
            },
        });
        if !fast_mode {
            encoder.match_len_encoder.table_size = nice_len + 1 - MATCH_LEN_MIN;
            encoder.rep_len_encoder.table_size = nice_len + 1 - MATCH_LEN_MIN;
        }
        encoder.reset(options);
        encoder
    }

    /// Starts the coder's state afresh, an LZMA2 state reset.
    pub(super) fn reset(&mut self, options: &Options) {
        self.pos_mask = (1 << options.pb) - 1;
        self.literal_context_bits = options.lc;
        self.literal_mask = (0x100 << options.lp) - (0x100 >> options.lc);
        self.rc.reset();
        self.state = 0;
        self.reps = [0; REPS];
        let coders = LITERAL_CODER_SIZE << (options.lc + options.lp);
        self.literal[..coders].fill(PROBABILITY_START);
        for state in 0..STATES {
            for pos_state in 0..=self.pos_mask as usize {
                self.is_match[state][pos_state] = PROBABILITY_START;
                self.is_rep0_long[state][pos_state] = PROBABILITY_START;
            }
            self.is_rep[state] = PROBABILITY_START;
            self.is_rep0[state] = PROBABILITY_START;
            self.is_rep1[state] = PROBABILITY_START;
            self.is_rep2[state] = PROBABILITY_START;
        }
        self.dist_special.fill(PROBABILITY_START);
        for slots in self.dist_slot.iter_mut() {
            slots.fill(PROBABILITY_START);
        }
        self.dist_align.fill(PROBABILITY_START);
        let pos_states = 1 << options.pb;
        self.match_len_encoder.reset(pos_states, self.fast_mode);
        self.rep_len_encoder.reset(pos_states, self.fast_mode);
        self.match_price_count = u32::MAX / 2;
        self.align_price_count = u32::MAX / 2;
        self.opts_end_index = 0;
        self.opts_current_index = 0;
    }

    pub(super) fn literal_offset(&self, pos: u32, prev_byte: u32) -> usize {
        3 * ((((pos << 8) + prev_byte) & self.literal_mask) << self.literal_context_bits) as usize
    }

    fn literal(&mut self, mf: &Window, position: u32) {
        let at = (mf.read_pos - mf.read_ahead) as usize;
        let cur_byte = mf.buffer[at] as u32;
        let offset = self.literal_offset(position, mf.buffer[at - 1] as u32);
        let subcoder = &mut self.literal[offset..offset + LITERAL_CODER_SIZE];
        if is_literal_state(self.state) {
            self.state = self.state.saturating_sub(3);
            self.rc.tree(subcoder, 8, cur_byte);
        } else {
            self.state = if self.state <= 9 {
                self.state - 3
            } else {
                self.state - 6
            };
            let mut match_byte = mf.buffer[at - self.reps[0] as usize - 1] as u32;
            let mut offset = 0x100;
            let mut symbol = cur_byte + (1 << 8);
            loop {
                match_byte <<= 1;
                let match_bit = match_byte & offset;
                let index = offset + match_bit + (symbol >> 8);
                let bit = (symbol >> 7) & 1;
                self.rc.bit(&mut subcoder[index as usize], bit);
                symbol <<= 1;
                offset &= !(match_byte ^ symbol);
                if symbol >= 1 << 16 {
                    break;
                }
            }
        }
    }

    fn encode_match(&mut self, pos_state: usize, distance: u32, len: u32) {
        self.state = update_match(self.state);
        self.match_len_encoder
            .encode(&mut self.rc, pos_state, len, self.fast_mode);
        let slot = dist_slot(distance);
        self.rc
            .tree(&mut self.dist_slot[dist_state(len)], DIST_SLOT_BITS, slot);
        if slot >= DIST_MODEL_START {
            let footer_bits = (slot >> 1) - 1;
            let base = (2 | (slot & 1)) << footer_bits;
            let reduced = distance.wrapping_sub(base);
            if slot < DIST_MODEL_END {
                let at = (base - slot) as usize;
                self.rc
                    .reverse_tree(&mut self.dist_special[at..], footer_bits, reduced);
            } else {
                self.rc
                    .direct(reduced >> ALIGN_BITS, footer_bits - ALIGN_BITS);
                self.rc
                    .reverse_tree(&mut self.dist_align, ALIGN_BITS, reduced & ALIGN_MASK);
                self.align_price_count = self.align_price_count.wrapping_add(1);
            }
        }
        self.reps = [distance, self.reps[0], self.reps[1], self.reps[2]];
        self.match_price_count = self.match_price_count.wrapping_add(1);
    }

    fn rep_match(&mut self, pos_state: usize, rep: usize, len: u32) {
        let state = self.state as usize;
        if rep == 0 {
            self.rc.bit(&mut self.is_rep0[state], 0);
            self.rc.bit(
                &mut self.is_rep0_long[state][pos_state],
                u32::from(len != 1),
            );
        } else {
            let distance = self.reps[rep];
            self.rc.bit(&mut self.is_rep0[state], 1);
            if rep == 1 {
                self.rc.bit(&mut self.is_rep1[state], 0);
            } else {
                self.rc.bit(&mut self.is_rep1[state], 1);
                self.rc.bit(&mut self.is_rep2[state], rep as u32 - 2);
                if rep == 3 {
                    self.reps[3] = self.reps[2];
                }
                self.reps[2] = self.reps[1];
            }
            self.reps[1] = self.reps[0];
            self.reps[0] = distance;
        }
        if len == 1 {
            self.state = update_short_rep(self.state);
        } else {
            self.rep_len_encoder
                .encode(&mut self.rc, pos_state, len, self.fast_mode);
            self.state = update_long_rep(self.state);
        }
    }

    fn encode_symbol(&mut self, mf: &mut Window, back: u32, len: u32, position: u32) {
        let pos_state = (position & self.pos_mask) as usize;
        let state = self.state as usize;
        if back == u32::MAX {
            self.rc.bit(&mut self.is_match[state][pos_state], 0);
            self.literal(mf, position);
        } else {
            self.rc.bit(&mut self.is_match[state][pos_state], 1);
            if (back as usize) < REPS {
                self.rc.bit(&mut self.is_rep[state], 1);
                self.rep_match(pos_state, back as usize, len);
            } else {
                self.rc.bit(&mut self.is_rep[state], 0);
                self.encode_match(pos_state, back - REPS as u32, len);
            }
        }
        mf.read_ahead -= len;
    }

    fn encode_init(&mut self, mf: &mut Window) -> bool {
        if mf.read_pos == mf.read_limit {
            if !mf.finishing {
                return false;
            }
        } else {
            mf.skip(1);
            mf.read_ahead = 0;
            self.rc.bit(&mut self.is_match[0][0], 0);
            let first = mf.buffer[0] as u32;
            self.rc
                .tree(&mut self.literal[..LITERAL_CODER_SIZE], 8, first);
            self.uncomp_size += 1;
        }
        self.is_initialized = true;
        true
    }

    /// Codes what the window holds into `rc.out`, ending the stream (or
    /// the LZMA2 chunk) at the input's end or, under a `limit`, once the
    /// position reaches it or the chunk nears its largest size.
    pub(super) fn encode(&mut self, mf: &mut Window, limit: Option<u32>) -> Encoded {
        if !self.is_initialized && !self.encode_init(mf) {
            return Encoded::NeedInput;
        }
        loop {
            if let Some(limit) = limit {
                let room = (CHUNK_MAX - LOOP_INPUT_MAX) as u64;
                if mf.read_pos - mf.read_ahead >= limit
                    || self.rc.out.len() as u64 + self.rc.pending() >= room
                {
                    break;
                }
            }
            if mf.read_pos >= mf.read_limit {
                if !mf.finishing {
                    return Encoded::NeedInput;
                }
                if mf.read_ahead == 0 {
                    break;
                }
            }
            let position = self.uncomp_size as u32;
            let (back, len) = if self.fast_mode {
                self.optimum_fast(mf)
            } else {
                self.optimum_normal(mf, position)
            };
            self.encode_symbol(mf, back, len, position);
            self.uncomp_size += len as u64;
        }
        if self.use_eopm {
            let pos_state = (self.uncomp_size as u32 & self.pos_mask) as usize;
            let state = self.state as usize;
            self.rc.bit(&mut self.is_match[state][pos_state], 1);
            self.rc.bit(&mut self.is_rep[state], 0);
            self.encode_match(pos_state, u32::MAX, MATCH_LEN_MIN);
        }
        self.rc.flush();
        Encoded::End
    }

    fn optimum_fast(&mut self, mf: &mut Window) -> (u32, u32) {
        let nice_len = mf.nice_len;
        let (mut len_main, mut matches_count) = if mf.read_ahead == 0 {
            mf.find(&mut self.matches)
        } else {
            (self.longest_match_length, self.matches_count)
        };
        let buf = mf.read_pos as usize - 1;
        let buf_avail = (mf.avail() + 1).min(MATCH_LEN_MAX);
        if buf_avail < 2 {
            return (u32::MAX, 1);
        }
        let mut rep_len = 0;
        let mut rep_index = 0;
        for i in 0..REPS {
            let back = buf - self.reps[i] as usize - 1;
            if mf.buffer[buf..buf + 2] != mf.buffer[back..back + 2] {
                continue;
            }
            let len = equal_run(&mf.buffer, buf, back, 2, buf_avail);
            if len >= nice_len {
                mf.skip(len - 1);
                return (i as u32, len);
            }
            if len > rep_len {
                rep_index = i;
                rep_len = len;
            }
        }
        if len_main >= nice_len {
            let back = self.matches[matches_count as usize - 1].dist + REPS as u32;
            mf.skip(len_main - 1);
            return (back, len_main);
        }
        let mut back_main = 0;
        if len_main >= 2 {
            back_main = self.matches[matches_count as usize - 1].dist;
            while matches_count > 1 && len_main == self.matches[matches_count as usize - 2].len + 1
            {
                if !change_pair(self.matches[matches_count as usize - 2].dist, back_main) {
                    break;
                }
                matches_count -= 1;
                len_main = self.matches[matches_count as usize - 1].len;
                back_main = self.matches[matches_count as usize - 1].dist;
            }
            if len_main == 2 && back_main >= 0x80 {
                len_main = 1;
            }
        }
        if rep_len >= 2
            && (rep_len + 1 >= len_main
                || (rep_len + 2 >= len_main && back_main > 1 << 9)
                || (rep_len + 3 >= len_main && back_main > 1 << 15))
        {
            mf.skip(rep_len - 1);
            return (rep_index as u32, rep_len);
        }
        if len_main < 2 || buf_avail <= 2 {
            return (u32::MAX, 1);
        }
        let (longest, count) = mf.find(&mut self.matches);
        self.longest_match_length = longest;
        self.matches_count = count;
        if longest >= 2 {
            let new_dist = self.matches[count as usize - 1].dist;
            if (longest >= len_main && new_dist < back_main)
                || (longest == len_main + 1 && !change_pair(back_main, new_dist))
                || longest > len_main + 1
                || (longest + 1 >= len_main && len_main >= 3 && change_pair(new_dist, back_main))
            {
                return (u32::MAX, 1);
            }
        }
        let buf = buf + 1;
        let limit = 2.max(len_main - 1) as usize;
        for i in 0..REPS {
            let back = buf - self.reps[i] as usize - 1;
            if mf.buffer[buf..buf + limit] == mf.buffer[back..back + limit] {
                return (u32::MAX, 1);
            }
        }
        mf.skip(len_main - 2);
        (back_main + REPS as u32, len_main)
    }
}

fn change_pair(small_dist: u32, big_dist: u32) -> bool {
    (big_dist >> 7) > small_dist
}

pub(super) fn equal_run(buffer: &[u8], a: usize, b: usize, len: u32, limit: u32) -> u32 {
    let mut len = len;
    while len < limit && buffer[a + len as usize] == buffer[b + len as usize] {
        len += 1;
    }
    len
}
