// Adapted from libbz2-rs-sys 0.2.5 (src/compress.rs, BZ2_blockSort from
// src/blocksort.rs and the compressing half of src/bzlib.rs), a Rust
// translation of libbzip2 1.0.8.
// https://github.com/trifectatechfoundation/libbzip2-rs
// Licensed under the bzip2-1.0.6 license. See
// licenses/third_party/libbzip2-rs.txt. Altered: names in snake case, the arrays kept in
// buffers of their own, and the trace written into a string.

use std::fmt::Write;

use super::constants::{
    BZ_MAX_ALPHA_SIZE, BZ_MAX_SELECTORS, BZ_N_GROUPS, BZ_N_ITERS, BZ_N_OVERSHOOT, BZ_RUNA, BZ_RUNB,
    FTAB_LEN,
};
use super::crc::update_crc;
use super::huffman;
use super::sort::{fallback_sort, main_sort, sized};

/// The bits of the stream not yet whole bytes, and the whole bytes the
/// current block has made.
pub(super) struct BitWriter {
    pub(super) zbits: Vec<u8>,
    live: i32,
    buff: u32,
}

impl BitWriter {
    fn flush_whole_bytes(&mut self) {
        while self.live >= 8 {
            self.zbits.push((self.buff >> 24) as u8);
            self.buff <<= 8;
            self.live -= 8;
        }
    }

    fn finish(&mut self) {
        while self.live > 0 {
            self.zbits.push((self.buff >> 24) as u8);
            self.buff <<= 8;
            self.live -= 8;
        }
    }

    fn write(&mut self, n: u8, v: u32) {
        self.flush_whole_bytes();
        self.buff |= v << (32 - self.live - i32::from(n));
        self.live += i32::from(n);
    }

    fn write_u8(&mut self, c: u8) {
        self.write(8, c as u32);
    }

    fn write_u32(&mut self, u: u32) {
        for byte in u.to_be_bytes() {
            self.write(8, byte as u32);
        }
    }

    fn num_z(&self) -> i32 {
        self.zbits.len() as i32
    }
}

/// One bzip2 stream being written: the block filling up through the
/// first run-length coding, and what sorting and coding it takes. At a
/// verbosity of 2 or more, `trace` gathers libbzip2's account of each
/// block.
pub(super) struct EState {
    pub(super) block_size_100k: i32,
    pub(super) work_factor: i32,
    pub(super) verbosity: i32,
    pub(super) nblock_max: i32,
    state_in_ch: u32,
    state_in_len: i32,
    pub(super) nblock: i32,
    pub(super) block: Vec<u8>,
    pub(super) quadrant: Vec<u16>,
    pub(super) ptr: Vec<u32>,
    pub(super) eclass: Vec<u32>,
    pub(super) ftab: Vec<u32>,
    mtfv: Vec<u16>,
    pub(super) orig_ptr: i32,
    n_in_use: i32,
    in_use: [bool; 256],
    unseq_to_seq: [u8; 256],
    pub(super) block_crc: u32,
    pub(super) combined_crc: u32,
    pub(super) block_no: i32,
    n_mtf: i32,
    mtf_freq: [i32; BZ_MAX_ALPHA_SIZE],
    selector: Vec<u8>,
    selector_mtf: Vec<u8>,
    len: [[u8; BZ_MAX_ALPHA_SIZE]; BZ_N_GROUPS],
    code: [[u32; BZ_MAX_ALPHA_SIZE]; BZ_N_GROUPS],
    rfreq: [[i32; BZ_MAX_ALPHA_SIZE]; BZ_N_GROUPS],
    len_pack: [[u32; 4]; BZ_MAX_ALPHA_SIZE],
    pub(super) writer: BitWriter,
    pub(super) trace: String,
}

impl EState {
    pub(super) fn new(block_size_100k: i32, verbosity: i32) -> Self {
        let n = 100000 * block_size_100k as usize;
        let mut state = Self {
            block_size_100k,
            work_factor: 30,
            verbosity,
            nblock_max: 100000 * block_size_100k - 19,
            state_in_ch: 256,
            state_in_len: 0,
            nblock: 0,
            block: vec![0; n + BZ_N_OVERSHOOT],
            quadrant: vec![0; n + BZ_N_OVERSHOOT],
            ptr: vec![0; n],
            eclass: Vec::new(),
            ftab: vec![0; FTAB_LEN],
            mtfv: vec![0; n + 1],
            orig_ptr: 0,
            n_in_use: 0,
            in_use: [false; 256],
            unseq_to_seq: [0; 256],
            block_crc: 0,
            combined_crc: 0,
            block_no: 0,
            n_mtf: 0,
            mtf_freq: [0; BZ_MAX_ALPHA_SIZE],
            selector: vec![0; usize::from(BZ_MAX_SELECTORS)],
            selector_mtf: vec![0; usize::from(BZ_MAX_SELECTORS)],
            len: [[0; BZ_MAX_ALPHA_SIZE]; BZ_N_GROUPS],
            code: [[0; BZ_MAX_ALPHA_SIZE]; BZ_N_GROUPS],
            rfreq: [[0; BZ_MAX_ALPHA_SIZE]; BZ_N_GROUPS],
            len_pack: [[0; 4]; BZ_MAX_ALPHA_SIZE],
            writer: BitWriter {
                zbits: Vec::new(),
                live: 0,
                buff: 0,
            },
            trace: String::new(),
        };
        state.prepare_new_block();
        state
    }

    pub(super) fn prepare_new_block(&mut self) {
        self.nblock = 0;
        self.writer.zbits.clear();
        self.block_crc = 0xffffffff;
        self.in_use.fill(false);
        self.block_no += 1;
    }

    pub(super) fn full(&self) -> bool {
        self.nblock >= self.nblock_max
    }

    fn add_pair_to_block(&mut self) {
        let ch = self.state_in_ch as u8;
        for _ in 0..self.state_in_len {
            self.block_crc = update_crc(self.block_crc, ch);
        }
        self.in_use[self.state_in_ch as usize] = true;
        let at = self.nblock as usize;
        match self.state_in_len {
            len @ 1..=3 => {
                self.block[at..at + len as usize].fill(ch);
                self.nblock += len;
            }
            len => {
                self.in_use[(len - 4) as usize] = true;
                self.block[at..at + 4].fill(ch);
                self.block[at + 4] = (len - 4) as u8;
                self.nblock += 5;
            }
        }
    }

    pub(super) fn flush_rl(&mut self) {
        if self.state_in_ch < 256 {
            self.add_pair_to_block();
        }
        self.state_in_ch = 256;
        self.state_in_len = 0;
    }

    pub(super) fn add_char_to_block(&mut self, byte: u8) {
        let zchh = u32::from(byte);
        if zchh != self.state_in_ch && self.state_in_len == 1 {
            let ch = self.state_in_ch as u8;
            self.block_crc = update_crc(self.block_crc, ch);
            self.in_use[self.state_in_ch as usize] = true;
            self.block[self.nblock as usize] = ch;
            self.nblock += 1;
            self.state_in_ch = zchh;
        } else if zchh != self.state_in_ch || self.state_in_len == 255 {
            if self.state_in_ch < 256 {
                self.add_pair_to_block();
            }
            self.state_in_ch = zchh;
            self.state_in_len = 1;
        } else {
            self.state_in_len += 1;
        }
    }
}

fn make_maps_e(s: &mut EState) {
    s.n_in_use = 0;
    for (i, in_use) in s.in_use.iter().enumerate() {
        if *in_use {
            s.unseq_to_seq[i] = s.n_in_use as u8;
            s.n_in_use += 1;
        }
    }
}

fn generate_mtf_values(s: &mut EState) {
    make_maps_e(s);
    let eob = s.n_in_use + 1;

    s.mtf_freq[..=eob as usize].fill(0);

    let mut wr = 0;
    let mut z_pend = 0;

    let mut yy: [u8; 256] = [0; 256];
    for i in 0..s.n_in_use {
        yy[i as usize] = i as u8;
    }

    for i in 0..s.nblock {
        debug_assert!(wr <= i, "generate_mtf_values(1)");
        let mut j = s.ptr[i as usize].wrapping_sub(1) as i32;
        if j < 0 {
            j += s.nblock;
        }
        let ll_i: u8 = s.unseq_to_seq[s.block[j as usize] as usize];
        debug_assert!((ll_i as i32) < s.n_in_use, "generate_mtf_values(2a)");

        if yy[0] == ll_i {
            z_pend += 1;
        } else {
            if z_pend > 0 {
                z_pend -= 1;
                loop {
                    if z_pend & 1 != 0 {
                        s.mtfv[wr as usize] = 1;
                        wr += 1;
                        s.mtf_freq[1] += 1;
                    } else {
                        s.mtfv[wr as usize] = 0;
                        wr += 1;
                        s.mtf_freq[0] += 1;
                    }
                    if z_pend < 2 {
                        break;
                    }
                    z_pend = (z_pend - 2) / 2;
                }
                z_pend = 0;
            }

            {
                let mut rtmp: u8;
                rtmp = yy[1];
                yy[1] = yy[0];
                j = 1;
                while ll_i != rtmp {
                    j += 1;
                    core::mem::swap(&mut rtmp, &mut yy[j as usize]);
                }
                yy[0] = rtmp;
                s.mtfv[wr as usize] = (j + 1) as u16;
                wr += 1;
                s.mtf_freq[(j + 1) as usize] += 1;
            }
        }
    }

    if z_pend > 0 {
        z_pend -= 1;
        loop {
            if z_pend & 1 != 0 {
                s.mtfv[wr as usize] = BZ_RUNB;
                wr += 1;
                s.mtf_freq[BZ_RUNB as usize] += 1;
            } else {
                s.mtfv[wr as usize] = BZ_RUNA;
                wr += 1;
                s.mtf_freq[BZ_RUNA as usize] += 1;
            }
            if z_pend < 2 {
                break;
            }
            z_pend = (z_pend - 2) / 2;
        }
    }

    s.mtfv[wr as usize] = eob as u16;
    wr += 1;
    s.mtf_freq[eob as usize] += 1;

    s.n_mtf = wr;
}

fn send_mtf_values(s: &mut EState) {
    const BZ_LESSER_ICOST: u8 = 0;
    const BZ_GREATER_ICOST: u8 = 15;

    let mut gs: i32;
    let mut ge: i32;
    let mut totc: i32;
    let mut bt: i32;
    let mut bc: i32;
    let mut n_selectors: usize = 0;
    let mut sel_ctr: usize;
    let mut n_bytes: i32;

    let mtfv = &s.mtfv;

    if s.verbosity >= 3 {
        let _ = writeln!(
            s.trace,
            "      {} in block, {} after MTF & 1-2 coding, {}+2 syms in use",
            s.nblock, s.n_mtf, s.n_in_use,
        );
    }

    let alpha_size = usize::try_from(s.n_in_use + 2).unwrap_or(0);

    for t in s.len.iter_mut() {
        t[..alpha_size].fill(BZ_GREATER_ICOST);
    }

    assert!(s.n_mtf > 0);
    let n_groups: usize = match s.n_mtf {
        0..200 => 2,
        200..600 => 3,
        600..1200 => 4,
        1200..2400 => 5,
        _ => 6,
    };

    let mut cost: [u16; 6] = [0; 6];
    let cost = &mut cost[..n_groups];

    let mut fave: [i32; 6] = [0; 6];
    let fave = &mut fave[..n_groups];

    {
        let mut t_freq: i32;
        let mut a_freq: i32;

        let mut n_part = n_groups;
        let mut rem_f = s.n_mtf;
        let mut gs = 0i32;

        while n_part > 0 {
            t_freq = rem_f / n_part as i32;
            ge = gs - 1;
            a_freq = 0;
            while a_freq < t_freq && ge < alpha_size as i32 - 1 {
                ge += 1;
                a_freq += s.mtf_freq[ge as usize];
            }
            if ge > gs && n_part != n_groups && n_part != 1 && (n_groups - n_part) % 2 == 1 {
                a_freq -= s.mtf_freq[ge as usize];
                ge -= 1;
            }

            if s.verbosity >= 3 {
                let _ = writeln!(
                    s.trace,
                    "      initial group {}, [{} .. {}], has {} syms ({:4.1}%)",
                    n_part,
                    gs,
                    ge,
                    a_freq,
                    100.0f64 * a_freq as f64 / s.n_mtf as f64,
                );
            }

            for v in 0..alpha_size {
                s.len[n_part - 1][v] = if (gs..=ge).contains(&(v as i32)) {
                    BZ_LESSER_ICOST
                } else {
                    BZ_GREATER_ICOST
                };
            }
            n_part -= 1;
            gs = ge + 1;
            rem_f -= a_freq;
        }
    }

    for iter in 0..BZ_N_ITERS {
        fave.fill(0);

        for t in 0..n_groups {
            s.rfreq[t][..alpha_size].fill(0);
        }

        if n_groups == 6 {
            for v in 0..alpha_size {
                s.len_pack[v][0] = ((s.len[1][v] as u32) << 16) | (s.len[0][v] as u32);
                s.len_pack[v][1] = ((s.len[3][v] as u32) << 16) | (s.len[2][v] as u32);
                s.len_pack[v][2] = ((s.len[5][v] as u32) << 16) | (s.len[4][v] as u32);
            }
        }

        n_selectors = 0;
        totc = 0;
        gs = 0;
        loop {
            if gs >= s.n_mtf {
                break;
            }
            ge = gs + 50 - 1;
            if ge >= s.n_mtf {
                ge = s.n_mtf - 1;
            }

            cost.fill(0);

            if n_groups == 6 && 50 == ge - gs + 1 {
                let mut cost01: u32 = 0;
                let mut cost23: u32 = 0;
                let mut cost45: u32 = 0;

                for chunk in mtfv[gs as usize..][..50].chunks_exact(10) {
                    for icv in chunk {
                        let [a, b, c, _] = s.len_pack[usize::from(*icv)];
                        cost01 = cost01.wrapping_add(a);
                        cost23 = cost23.wrapping_add(b);
                        cost45 = cost45.wrapping_add(c);
                    }
                }

                cost[0] = (cost01 & 0xffff) as u16;
                cost[1] = (cost01 >> 16) as u16;
                cost[2] = (cost23 & 0xffff) as u16;
                cost[3] = (cost23 >> 16) as u16;
                cost[4] = (cost45 & 0xffff) as u16;
                cost[5] = (cost45 >> 16) as u16;
            } else {
                for i in gs..=ge {
                    let icv_0: u16 = mtfv[i as usize];

                    for (t, c) in cost.iter_mut().enumerate() {
                        *c = (*c as i32 + s.len[t][icv_0 as usize] as i32) as u16;
                    }
                }
            }

            bc = 999999999;
            bt = -1;
            for (t, &c) in cost.iter().enumerate() {
                if (c as i32) < bc {
                    bc = c as i32;
                    bt = t as i32;
                }
            }
            totc += bc;
            fave[bt as usize] += 1;
            s.selector[n_selectors] = bt as u8;
            n_selectors += 1;

            if n_groups == 6 && 50 == ge - gs + 1 {
                for chunk in mtfv[gs as usize..][..50].chunks_exact(10) {
                    for &mtfv_i in chunk {
                        s.rfreq[bt as usize][usize::from(mtfv_i)] += 1;
                    }
                }
            } else {
                for i in gs..=ge {
                    s.rfreq[bt as usize][mtfv[i as usize] as usize] += 1;
                }
            }

            gs = ge + 1;
        }

        if s.verbosity >= 3 {
            let _ = write!(
                s.trace,
                "      pass {}: size is {}, grp uses are ",
                iter + 1,
                totc / 8,
            );
            for f in fave.iter() {
                let _ = write!(s.trace, "{} ", f);
            }
            let _ = writeln!(s.trace);
        }

        for t in 0..n_groups {
            huffman::make_code_lengths(&mut s.len[t], &s.rfreq[t], alpha_size, 17);
        }
    }

    assert!(n_groups < 8);
    assert!(n_selectors < 32768);
    assert!(n_selectors <= usize::from(BZ_MAX_SELECTORS));

    {
        let mut pos: [u8; BZ_N_GROUPS] = [0, 1, 2, 3, 4, 5];

        let mut tmp2: u8;
        let mut tmp: u8;

        for (i, &ll_i) in s.selector[..n_selectors].iter().enumerate() {
            let mut j = 0;
            tmp = pos[j as usize];
            while ll_i != tmp {
                j += 1;
                tmp2 = tmp;
                tmp = pos[j as usize];
                pos[j as usize] = tmp2;
            }
            pos[0] = tmp;
            s.selector_mtf[i] = j as u8;
        }
    }

    for (t, len) in s.len[..n_groups].iter().enumerate() {
        let len = &len[..alpha_size];

        let mut min_len = 32;
        let mut max_len = 0;

        for &l in len {
            max_len = Ord::max(max_len, l);
            min_len = Ord::min(min_len, l);
        }

        assert!(max_len <= 17);
        assert!(min_len >= 1);

        huffman::assign_codes(&mut s.code[t], len, min_len, max_len);
    }

    let writer = &mut s.writer;

    {
        let in_use16: [bool; 16] =
            core::array::from_fn(|i| s.in_use[i * 16..][..16].iter().any(|x| *x));

        n_bytes = writer.num_z();
        for in_use in in_use16 {
            writer.write(1, in_use as u32);
        }
        for (i, any_in_use) in in_use16.iter().enumerate() {
            if *any_in_use {
                for j in 0..16 {
                    writer.write(1, s.in_use[i * 16 + j] as u32);
                }
            }
        }
        if s.verbosity >= 3 {
            let _ = write!(
                s.trace,
                "      bytes: mapping {}, ",
                writer.num_z() - n_bytes,
            );
        }
    }

    n_bytes = writer.num_z();
    writer.write(3, n_groups as u32);
    writer.write(15, n_selectors as u32);

    for i in 0..n_selectors {
        for _ in 0..s.selector_mtf[i] {
            writer.write(1, 1);
        }
        writer.write(1, 0);
    }
    if s.verbosity >= 3 {
        let _ = write!(s.trace, "selectors {}, ", writer.num_z() - n_bytes);
    }

    n_bytes = writer.num_z();

    for t in 0..n_groups {
        let mut curr = s.len[t][0];
        writer.write(5, curr as u32);
        for i in 0..alpha_size {
            while curr < s.len[t][i] {
                writer.write(2, 2);
                curr += 1;
            }
            while curr > s.len[t][i] {
                writer.write(2, 3);
                curr -= 1;
            }
            writer.write(1, 0);
        }
    }
    if s.verbosity >= 3 {
        let _ = write!(s.trace, "code lengths {}, ", writer.num_z() - n_bytes);
    }

    n_bytes = writer.num_z();
    sel_ctr = 0;
    gs = 0;
    loop {
        if gs >= s.n_mtf {
            break;
        }
        ge = gs + 50 - 1;
        if ge >= s.n_mtf {
            ge = s.n_mtf - 1;
        }
        assert!((s.selector[sel_ctr] as usize) < n_groups);
        if n_groups == 6 && 50 == ge - gs + 1 {
            let lens = s.len[s.selector[sel_ctr] as usize];
            let codes = s.code[s.selector[sel_ctr] as usize];

            for chunk in mtfv[gs as usize..][..50].chunks_exact(10) {
                for &mtfv_i in chunk {
                    writer.write(lens[usize::from(mtfv_i)], codes[usize::from(mtfv_i)]);
                }
            }
        } else {
            for i in gs..=ge {
                writer.write(
                    s.len[s.selector[sel_ctr] as usize][mtfv[i as usize] as usize],
                    s.code[s.selector[sel_ctr] as usize][mtfv[i as usize] as usize],
                );
            }
        }
        gs = ge + 1;
        sel_ctr += 1;
    }
    assert!(sel_ctr == n_selectors);

    if s.verbosity >= 3 {
        let _ = writeln!(s.trace, "codes {}", writer.num_z() - n_bytes);
    }
}

/// Sorts the block's rotations into `ptr` and finds where the block
/// itself landed, the main sort first unless the block is short, the
/// fallback when the main sort runs over its budget.
fn block_sort(s: &mut EState) {
    let nblock = usize::try_from(s.nblock).expect("a block holds no negative count");
    let verb = s.verbosity;
    let ptr = &mut s.ptr[..];
    if nblock < 10000 {
        fallback_sort(
            ptr,
            &s.block,
            sized(&mut s.eclass, nblock),
            &mut s.ftab,
            nblock,
            verb,
            &mut s.trace,
        );
    } else {
        s.quadrant[..nblock + BZ_N_OVERSHOOT].fill(0);
        let wfact = s.work_factor.clamp(1, 100);
        let budget_init = nblock as i32 * ((wfact - 1) / 3);
        let mut budget = budget_init;

        main_sort(
            ptr,
            &mut s.block,
            &mut s.quadrant,
            &mut s.ftab,
            nblock,
            verb,
            &mut budget,
            &mut s.trace,
        );

        if verb >= 3 {
            let _ = writeln!(
                s.trace,
                "      {} work, {} block, ratio {:5.2}",
                budget_init - budget,
                nblock,
                (budget_init - budget) as f64 / nblock as f64
            );
        }

        if budget < 0 {
            if verb >= 2 {
                let _ = writeln!(
                    s.trace,
                    "    too repetitive; using fallback sorting algorithm"
                );
            }
            fallback_sort(
                ptr,
                &s.block,
                sized(&mut s.eclass, nblock),
                &mut s.ftab,
                nblock,
                verb,
                &mut s.trace,
            );
        }
    }

    s.orig_ptr = ptr[..nblock]
        .iter()
        .position(|&at| at == 0)
        .expect("one rotation is the block itself") as i32;
}

pub(super) fn compress_block(s: &mut EState, is_last_block: bool) {
    if s.nblock > 0 {
        s.block_crc = !s.block_crc;
        s.combined_crc = s.combined_crc.rotate_left(1);
        s.combined_crc ^= s.block_crc;
        if s.block_no > 1 {
            s.writer.zbits.clear();
        }

        if s.verbosity >= 2 {
            let _ = writeln!(
                s.trace,
                "    block {}: crc = 0x{:08x}, combined CRC = 0x{:08x}, size = {}",
                s.block_no, s.block_crc, s.combined_crc, s.nblock,
            );
        }

        block_sort(s);
    }

    {
        if s.block_no == 1 {
            let writer = &mut s.writer;

            writer.live = 0;
            writer.buff = 0;
            writer.write_u8(b'B');
            writer.write_u8(b'Z');
            writer.write_u8(b'h');
            writer.write_u8(b'0' + s.block_size_100k as u8);
        }

        if s.nblock > 0 {
            let writer = &mut s.writer;

            writer.write_u8(0x31);
            writer.write_u8(0x41);
            writer.write_u8(0x59);
            writer.write_u8(0x26);
            writer.write_u8(0x53);
            writer.write_u8(0x59);

            writer.write_u32(s.block_crc);

            writer.write(1, 0);

            writer.write(24, s.orig_ptr as u32);

            generate_mtf_values(s);

            send_mtf_values(s);
        }
    }

    if is_last_block {
        let writer = &mut s.writer;

        writer.write_u8(0x17);
        writer.write_u8(0x72);
        writer.write_u8(0x45);
        writer.write_u8(0x38);
        writer.write_u8(0x50);
        writer.write_u8(0x90);
        writer.write_u32(s.combined_crc);

        if s.verbosity >= 2 {
            let _ = write!(
                s.trace,
                "    final combined CRC = 0x{:08x}\n   ",
                s.combined_crc
            );
        }

        writer.finish();
    }
}
