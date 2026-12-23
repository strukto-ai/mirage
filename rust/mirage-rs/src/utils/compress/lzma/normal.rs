// Adapted from liblzma 5.8.1 (src/liblzma/lzma/lzma_encoder_optimum_normal.c).
// https://github.com/tukaani-project/xz/tree/v5.8.1
// Licensed under 0BSD. See licenses/third_party/xz.txt.

use super::constants::MATCH_LEN_MAX;
use super::encoder::{
    ALIGN_BITS, ALIGN_MASK, ALIGN_SIZE, DIST_MODEL_END, DIST_MODEL_START, DIST_STATES,
    FULL_DISTANCES, LzmaEncoder, OPTS, REPS, dist_slot, dist_state, is_literal_state,
    update_literal, update_long_rep, update_match, update_short_rep,
};
use super::range::{self, INFINITY_PRICE};
use super::window::{Window, equal_run};

const DIST_SLOT_BITS: u32 = 6;

impl LzmaEncoder {
    fn literal_price(
        &self,
        pos: u32,
        prev_byte: u32,
        match_mode: bool,
        match_byte: u32,
        symbol: u32,
    ) -> u32 {
        let offset = self.literal_offset(pos, prev_byte);
        let subcoder = &self.literal[offset..offset + 0x300];
        if !match_mode {
            return range::tree_price(subcoder, 8, symbol);
        }
        let mut price = 0;
        let mut offset = 0x100;
        let mut symbol = symbol + (1 << 8);
        let mut match_byte = match_byte;
        loop {
            match_byte <<= 1;
            let match_bit = match_byte & offset;
            let index = offset + match_bit + (symbol >> 8);
            let bit = (symbol >> 7) & 1;
            price += range::bit_price(subcoder[index as usize], bit);
            symbol <<= 1;
            offset &= !(match_byte ^ symbol);
            if symbol >= 1 << 16 {
                return price;
            }
        }
    }

    fn short_rep_price(&self, state: u32, pos_state: usize) -> u32 {
        range::bit_0_price(self.is_rep0[state as usize])
            + range::bit_0_price(self.is_rep0_long[state as usize][pos_state])
    }

    fn pure_rep_price(&self, rep_index: usize, state: u32, pos_state: usize) -> u32 {
        let state = state as usize;
        if rep_index == 0 {
            range::bit_0_price(self.is_rep0[state])
                + range::bit_1_price(self.is_rep0_long[state][pos_state])
        } else {
            let mut price = range::bit_1_price(self.is_rep0[state]);
            if rep_index == 1 {
                price += range::bit_0_price(self.is_rep1[state]);
            } else {
                price += range::bit_1_price(self.is_rep1[state]);
                price += range::bit_price(self.is_rep2[state], rep_index as u32 - 2);
            }
            price
        }
    }

    fn rep_price(&self, rep_index: usize, len: u32, state: u32, pos_state: usize) -> u32 {
        self.rep_len_encoder.price(len, pos_state)
            + self.pure_rep_price(rep_index, state, pos_state)
    }

    fn dist_len_price(&self, dist: u32, len: u32, pos_state: usize) -> u32 {
        let dist_state = dist_state(len);
        let price = if (dist as usize) < FULL_DISTANCES {
            self.dist_prices[dist_state][dist as usize]
        } else {
            self.dist_slot_prices[dist_state][dist_slot(dist) as usize]
                + self.align_prices[(dist & ALIGN_MASK) as usize]
        };
        price + self.match_len_encoder.price(len, pos_state)
    }

    fn fill_dist_prices(&mut self) {
        for dist_state in 0..DIST_STATES {
            for slot in 0..self.dist_table_size {
                self.dist_slot_prices[dist_state][slot as usize] =
                    range::tree_price(&self.dist_slot[dist_state], DIST_SLOT_BITS, slot);
            }
            for slot in DIST_MODEL_END..self.dist_table_size {
                self.dist_slot_prices[dist_state][slot as usize] +=
                    range::direct_price(((slot >> 1) - 1) - ALIGN_BITS);
            }
            for i in 0..DIST_MODEL_START as usize {
                self.dist_prices[dist_state][i] = self.dist_slot_prices[dist_state][i];
            }
        }
        for i in DIST_MODEL_START..FULL_DISTANCES as u32 {
            let slot = dist_slot(i);
            let footer_bits = (slot >> 1) - 1;
            let base = (2 | (slot & 1)) << footer_bits;
            let at = (base - slot) as usize;
            let price = range::reverse_tree_price(&self.dist_special[at..], footer_bits, i - base);
            for dist_state in 0..DIST_STATES {
                self.dist_prices[dist_state][i as usize] =
                    price + self.dist_slot_prices[dist_state][slot as usize];
            }
        }
        self.match_price_count = 0;
    }

    fn fill_align_prices(&mut self) {
        for i in 0..ALIGN_SIZE {
            self.align_prices[i] =
                range::reverse_tree_price(&self.dist_align, ALIGN_BITS, i as u32);
        }
        self.align_price_count = 0;
    }

    fn make_literal(&mut self, at: usize) {
        self.opts[at].back_prev = u32::MAX;
        self.opts[at].prev_1_is_literal = false;
    }

    fn make_short_rep(&mut self, at: usize) {
        self.opts[at].back_prev = 0;
        self.opts[at].prev_1_is_literal = false;
    }

    fn backward(&mut self, cur: u32) -> (u32, u32) {
        let mut cur = cur;
        self.opts_end_index = cur;
        let mut pos_mem = self.opts[cur as usize].pos_prev;
        let mut back_mem = self.opts[cur as usize].back_prev;
        loop {
            if self.opts[cur as usize].prev_1_is_literal {
                self.make_literal(pos_mem as usize);
                self.opts[pos_mem as usize].pos_prev = pos_mem - 1;
                if self.opts[cur as usize].prev_2 {
                    let (pos_prev_2, back_prev_2) = (
                        self.opts[cur as usize].pos_prev_2,
                        self.opts[cur as usize].back_prev_2,
                    );
                    let before = &mut self.opts[pos_mem as usize - 1];
                    before.prev_1_is_literal = false;
                    before.pos_prev = pos_prev_2;
                    before.back_prev = back_prev_2;
                }
            }
            let pos_prev = pos_mem;
            let back_cur = back_mem;
            back_mem = self.opts[pos_prev as usize].back_prev;
            pos_mem = self.opts[pos_prev as usize].pos_prev;
            self.opts[pos_prev as usize].back_prev = back_cur;
            self.opts[pos_prev as usize].pos_prev = cur;
            cur = pos_prev;
            if cur == 0 {
                break;
            }
        }
        self.opts_current_index = self.opts[0].pos_prev;
        (self.opts[0].back_prev, self.opts[0].pos_prev)
    }

    fn helper1(&mut self, mf: &mut Window, position: u32) -> Result<u32, (u32, u32)> {
        let nice_len = mf.nice_len;
        let (len_main, matches_count) = if mf.read_ahead == 0 {
            mf.find(&mut self.matches)
        } else {
            (self.longest_match_length, self.matches_count)
        };
        let buf_avail = (mf.avail() + 1).min(MATCH_LEN_MAX);
        if buf_avail < 2 {
            return Err((u32::MAX, 1));
        }
        let buf = mf.read_pos as usize - 1;
        let mut rep_lens = [0u32; REPS];
        let mut rep_max_index = 0;
        for i in 0..REPS {
            let back = buf - self.reps[i] as usize - 1;
            if mf.buffer[buf..buf + 2] != mf.buffer[back..back + 2] {
                rep_lens[i] = 0;
                continue;
            }
            rep_lens[i] = equal_run(&mf.buffer, buf, back, 2, buf_avail);
            if rep_lens[i] > rep_lens[rep_max_index] {
                rep_max_index = i;
            }
        }
        if rep_lens[rep_max_index] >= nice_len {
            let len = rep_lens[rep_max_index];
            mf.skip(len - 1);
            return Err((rep_max_index as u32, len));
        }
        if len_main >= nice_len {
            let back = self.matches[matches_count as usize - 1].dist + REPS as u32;
            mf.skip(len_main - 1);
            return Err((back, len_main));
        }
        let current_byte = mf.buffer[buf] as u32;
        let match_byte = mf.buffer[buf - self.reps[0] as usize - 1] as u32;
        if len_main < 2 && current_byte != match_byte && rep_lens[rep_max_index] < 2 {
            return Err((u32::MAX, 1));
        }
        let state = self.state;
        self.opts[0].state = state;
        let pos_state = (position & self.pos_mask) as usize;
        let prev_byte = mf.buffer[buf - 1] as u32;
        self.opts[1].price = range::bit_0_price(self.is_match[state as usize][pos_state])
            + self.literal_price(
                position,
                prev_byte,
                !is_literal_state(state),
                match_byte,
                current_byte,
            );
        self.make_literal(1);
        let match_price = range::bit_1_price(self.is_match[state as usize][pos_state]);
        let rep_match_price = match_price + range::bit_1_price(self.is_rep[state as usize]);
        if match_byte == current_byte {
            let short_rep_price = rep_match_price + self.short_rep_price(state, pos_state);
            if short_rep_price < self.opts[1].price {
                self.opts[1].price = short_rep_price;
                self.make_short_rep(1);
            }
        }
        let len_end = len_main.max(rep_lens[rep_max_index]);
        if len_end < 2 {
            return Err((self.opts[1].back_prev, 1));
        }
        self.opts[1].pos_prev = 0;
        self.opts[0].backs = self.reps;
        let mut len = len_end;
        loop {
            self.opts[len as usize].price = INFINITY_PRICE;
            len -= 1;
            if len < 2 {
                break;
            }
        }
        for (i, &rep_len) in rep_lens.iter().enumerate() {
            if rep_len < 2 {
                continue;
            }
            let price = rep_match_price + self.pure_rep_price(i, state, pos_state);
            let mut rep_len = rep_len;
            loop {
                let cur_and_len_price = price + self.rep_len_encoder.price(rep_len, pos_state);
                let opt = &mut self.opts[rep_len as usize];
                if cur_and_len_price < opt.price {
                    opt.price = cur_and_len_price;
                    opt.pos_prev = 0;
                    opt.back_prev = i as u32;
                    opt.prev_1_is_literal = false;
                }
                rep_len -= 1;
                if rep_len < 2 {
                    break;
                }
            }
        }
        let normal_match_price = match_price + range::bit_0_price(self.is_rep[state as usize]);
        let mut len = if rep_lens[0] >= 2 { rep_lens[0] + 1 } else { 2 };
        if len <= len_main {
            let mut i = 0;
            while len > self.matches[i].len {
                i += 1;
            }
            loop {
                let dist = self.matches[i].dist;
                let cur_and_len_price =
                    normal_match_price + self.dist_len_price(dist, len, pos_state);
                let opt = &mut self.opts[len as usize];
                if cur_and_len_price < opt.price {
                    opt.price = cur_and_len_price;
                    opt.pos_prev = 0;
                    opt.back_prev = dist + REPS as u32;
                    opt.prev_1_is_literal = false;
                }
                if len == self.matches[i].len {
                    i += 1;
                    if i == matches_count as usize {
                        break;
                    }
                }
                len += 1;
            }
        }
        Ok(len_end)
    }

    fn extend_to(&mut self, len_end: &mut u32, offset: u32) {
        while *len_end < offset {
            *len_end += 1;
            self.opts[*len_end as usize].price = INFINITY_PRICE;
        }
    }

    #[allow(clippy::too_many_arguments)]
    fn helper2(
        &mut self,
        mf: &Window,
        reps: &mut [u32; REPS],
        len_end: u32,
        position: u32,
        cur: u32,
        nice_len: u32,
        buf_avail_full: u32,
    ) -> u32 {
        let buffer = &mf.buffer;
        let buf = mf.read_pos as usize - 1;
        let mut len_end = len_end;
        let mut matches_count = self.matches_count;
        let mut new_len = self.longest_match_length;
        let at = cur as usize;
        let mut pos_prev = self.opts[at].pos_prev;
        let mut state;
        if self.opts[at].prev_1_is_literal {
            pos_prev -= 1;
            if self.opts[at].prev_2 {
                state = self.opts[self.opts[at].pos_prev_2 as usize].state;
                state = if (self.opts[at].back_prev_2 as usize) < REPS {
                    update_long_rep(state)
                } else {
                    update_match(state)
                };
            } else {
                state = self.opts[pos_prev as usize].state;
            }
            state = update_literal(state);
        } else {
            state = self.opts[pos_prev as usize].state;
        }
        if pos_prev == cur - 1 {
            state = if self.opts[at].back_prev == 0 {
                update_short_rep(state)
            } else {
                update_literal(state)
            };
        } else {
            let pos;
            if self.opts[at].prev_1_is_literal && self.opts[at].prev_2 {
                pos_prev = self.opts[at].pos_prev_2;
                pos = self.opts[at].back_prev_2;
                state = update_long_rep(state);
            } else {
                pos = self.opts[at].back_prev;
                state = if (pos as usize) < REPS {
                    update_long_rep(state)
                } else {
                    update_match(state)
                };
            }
            let backs = self.opts[pos_prev as usize].backs;
            if (pos as usize) < REPS {
                reps[0] = backs[pos as usize];
                let mut i = 1;
                while i <= pos as usize {
                    reps[i] = backs[i - 1];
                    i += 1;
                }
                while i < REPS {
                    reps[i] = backs[i];
                    i += 1;
                }
            } else {
                reps[0] = pos - REPS as u32;
                reps[1..REPS].copy_from_slice(&backs[..REPS - 1]);
            }
        }
        self.opts[at].state = state;
        self.opts[at].backs = *reps;
        let cur_price = self.opts[at].price;
        let current_byte = buffer[buf] as u32;
        let match_byte = buffer[buf - reps[0] as usize - 1] as u32;
        let pos_state = (position & self.pos_mask) as usize;
        let cur_and_1_price = cur_price
            + range::bit_0_price(self.is_match[state as usize][pos_state])
            + self.literal_price(
                position,
                buffer[buf - 1] as u32,
                !is_literal_state(state),
                match_byte,
                current_byte,
            );
        let mut next_is_literal = false;
        if cur_and_1_price < self.opts[at + 1].price {
            self.opts[at + 1].price = cur_and_1_price;
            self.opts[at + 1].pos_prev = cur;
            self.make_literal(at + 1);
            next_is_literal = true;
        }
        let match_price = cur_price + range::bit_1_price(self.is_match[state as usize][pos_state]);
        let rep_match_price = match_price + range::bit_1_price(self.is_rep[state as usize]);
        if match_byte == current_byte
            && !(self.opts[at + 1].pos_prev < cur && self.opts[at + 1].back_prev == 0)
        {
            let short_rep_price = rep_match_price + self.short_rep_price(state, pos_state);
            if short_rep_price <= self.opts[at + 1].price {
                self.opts[at + 1].price = short_rep_price;
                self.opts[at + 1].pos_prev = cur;
                self.make_short_rep(at + 1);
                next_is_literal = true;
            }
        }
        if buf_avail_full < 2 {
            return len_end;
        }
        let buf_avail = buf_avail_full.min(nice_len);
        if !next_is_literal && match_byte != current_byte {
            let back = buf - reps[0] as usize - 1;
            let limit = buf_avail_full.min(nice_len + 1);
            let len_test = equal_run(buffer, buf, back, 1, limit) - 1;
            if len_test >= 2 {
                let state_2 = update_literal(state);
                let pos_state_next = ((position + 1) & self.pos_mask) as usize;
                let next_rep_match_price = cur_and_1_price
                    + range::bit_1_price(self.is_match[state_2 as usize][pos_state_next])
                    + range::bit_1_price(self.is_rep[state_2 as usize]);
                let offset = cur + 1 + len_test;
                self.extend_to(&mut len_end, offset);
                let cur_and_len_price =
                    next_rep_match_price + self.rep_price(0, len_test, state_2, pos_state_next);
                let opt = &mut self.opts[offset as usize];
                if cur_and_len_price < opt.price {
                    opt.price = cur_and_len_price;
                    opt.pos_prev = cur + 1;
                    opt.back_prev = 0;
                    opt.prev_1_is_literal = true;
                    opt.prev_2 = false;
                }
            }
        }
        let mut start_len = 2;
        for (rep_index, &rep) in reps.iter().enumerate() {
            let back = buf - rep as usize - 1;
            if buffer[buf..buf + 2] != buffer[back..back + 2] {
                continue;
            }
            let mut len_test = equal_run(buffer, buf, back, 2, buf_avail);
            self.extend_to(&mut len_end, cur + len_test);
            let len_test_temp = len_test;
            let price = rep_match_price + self.pure_rep_price(rep_index, state, pos_state);
            loop {
                let cur_and_len_price = price + self.rep_len_encoder.price(len_test, pos_state);
                let opt = &mut self.opts[(cur + len_test) as usize];
                if cur_and_len_price < opt.price {
                    opt.price = cur_and_len_price;
                    opt.pos_prev = cur;
                    opt.back_prev = rep_index as u32;
                    opt.prev_1_is_literal = false;
                }
                len_test -= 1;
                if len_test < 2 {
                    break;
                }
            }
            len_test = len_test_temp;
            if rep_index == 0 {
                start_len = len_test + 1;
            }
            let mut len_test_2 = len_test + 1;
            let limit = buf_avail_full.min(len_test_2 + nice_len);
            if len_test_2 < limit {
                len_test_2 = equal_run(buffer, buf, back, len_test_2, limit);
            }
            len_test_2 -= len_test + 1;
            if len_test_2 >= 2 {
                let mut state_2 = update_long_rep(state);
                let mut pos_state_next = ((position + len_test) & self.pos_mask) as usize;
                let cur_and_len_literal_price = price
                    + self.rep_len_encoder.price(len_test, pos_state)
                    + range::bit_0_price(self.is_match[state_2 as usize][pos_state_next])
                    + self.literal_price(
                        position + len_test,
                        buffer[buf + len_test as usize - 1] as u32,
                        true,
                        buffer[back + len_test as usize] as u32,
                        buffer[buf + len_test as usize] as u32,
                    );
                state_2 = update_literal(state_2);
                pos_state_next = ((position + len_test + 1) & self.pos_mask) as usize;
                let next_rep_match_price = cur_and_len_literal_price
                    + range::bit_1_price(self.is_match[state_2 as usize][pos_state_next])
                    + range::bit_1_price(self.is_rep[state_2 as usize]);
                let offset = cur + len_test + 1 + len_test_2;
                self.extend_to(&mut len_end, offset);
                let cur_and_len_price =
                    next_rep_match_price + self.rep_price(0, len_test_2, state_2, pos_state_next);
                let opt = &mut self.opts[offset as usize];
                if cur_and_len_price < opt.price {
                    opt.price = cur_and_len_price;
                    opt.pos_prev = cur + len_test + 1;
                    opt.back_prev = 0;
                    opt.prev_1_is_literal = true;
                    opt.prev_2 = true;
                    opt.pos_prev_2 = cur;
                    opt.back_prev_2 = rep_index as u32;
                }
            }
        }
        if new_len > buf_avail {
            new_len = buf_avail;
            matches_count = 0;
            while new_len > self.matches[matches_count as usize].len {
                matches_count += 1;
            }
            self.matches[matches_count as usize].len = new_len;
            matches_count += 1;
        }
        if new_len >= start_len {
            let normal_match_price = match_price + range::bit_0_price(self.is_rep[state as usize]);
            self.extend_to(&mut len_end, cur + new_len);
            let mut i = 0;
            while start_len > self.matches[i].len {
                i += 1;
            }
            let mut len_test = start_len;
            loop {
                let cur_back = self.matches[i].dist;
                let mut cur_and_len_price =
                    normal_match_price + self.dist_len_price(cur_back, len_test, pos_state);
                let opt = &mut self.opts[(cur + len_test) as usize];
                if cur_and_len_price < opt.price {
                    opt.price = cur_and_len_price;
                    opt.pos_prev = cur;
                    opt.back_prev = cur_back + REPS as u32;
                    opt.prev_1_is_literal = false;
                }
                if len_test == self.matches[i].len {
                    let back = buf - cur_back as usize - 1;
                    let mut len_test_2 = len_test + 1;
                    let limit = buf_avail_full.min(len_test_2 + nice_len);
                    if len_test_2 < limit {
                        len_test_2 = equal_run(buffer, buf, back, len_test_2, limit);
                    }
                    len_test_2 -= len_test + 1;
                    if len_test_2 >= 2 {
                        let mut state_2 = update_match(state);
                        let mut pos_state_next = ((position + len_test) & self.pos_mask) as usize;
                        let cur_and_len_literal_price = cur_and_len_price
                            + range::bit_0_price(self.is_match[state_2 as usize][pos_state_next])
                            + self.literal_price(
                                position + len_test,
                                buffer[buf + len_test as usize - 1] as u32,
                                true,
                                buffer[back + len_test as usize] as u32,
                                buffer[buf + len_test as usize] as u32,
                            );
                        state_2 = update_literal(state_2);
                        pos_state_next = (pos_state_next + 1) & self.pos_mask as usize;
                        let next_rep_match_price = cur_and_len_literal_price
                            + range::bit_1_price(self.is_match[state_2 as usize][pos_state_next])
                            + range::bit_1_price(self.is_rep[state_2 as usize]);
                        let offset = cur + len_test + 1 + len_test_2;
                        self.extend_to(&mut len_end, offset);
                        cur_and_len_price = next_rep_match_price
                            + self.rep_price(0, len_test_2, state_2, pos_state_next);
                        let opt = &mut self.opts[offset as usize];
                        if cur_and_len_price < opt.price {
                            opt.price = cur_and_len_price;
                            opt.pos_prev = cur + len_test + 1;
                            opt.back_prev = 0;
                            opt.prev_1_is_literal = true;
                            opt.prev_2 = true;
                            opt.pos_prev_2 = cur;
                            opt.back_prev_2 = cur_back + REPS as u32;
                        }
                    }
                    i += 1;
                    if i == matches_count as usize {
                        break;
                    }
                }
                len_test += 1;
            }
        }
        len_end
    }

    /// The normal mode's choice at `position`: the cheapest way, by the
    /// price tables, through the matches of the next few thousand bytes,
    /// handed out a step per call.
    pub(super) fn optimum_normal(&mut self, mf: &mut Window, position: u32) -> (u32, u32) {
        if self.opts_end_index != self.opts_current_index {
            let at = self.opts_current_index as usize;
            let len = self.opts[at].pos_prev - self.opts_current_index;
            let back = self.opts[at].back_prev;
            self.opts_current_index = self.opts[at].pos_prev;
            return (back, len);
        }
        if mf.read_ahead == 0 {
            if self.match_price_count >= 1 << 7 {
                self.fill_dist_prices();
            }
            if self.align_price_count >= ALIGN_SIZE as u32 {
                self.fill_align_prices();
            }
        }
        let mut len_end = match self.helper1(mf, position) {
            Ok(len_end) => len_end,
            Err(choice) => return choice,
        };
        let mut reps = self.reps;
        let mut cur = 1;
        while cur < len_end {
            let (longest, count) = mf.find(&mut self.matches);
            self.longest_match_length = longest;
            self.matches_count = count;
            if longest >= mf.nice_len {
                break;
            }
            let buf_avail_full = (mf.avail() + 1).min(OPTS as u32 - 1 - cur);
            len_end = self.helper2(
                mf,
                &mut reps,
                len_end,
                position + cur,
                cur,
                mf.nice_len,
                buf_avail_full,
            );
            cur += 1;
        }
        self.backward(cur)
    }
}
