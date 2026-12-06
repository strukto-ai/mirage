// Follows the decoder of libbz2-rs-sys 0.2.5 (src/decompress.rs and the
// output half of src/bzlib.rs), a Rust translation of libbzip2 1.0.8.
// https://github.com/trifectatechfoundation/libbzip2-rs
// Licensed under the bzip2-1.0.6 license. See
// licenses/third_party/libbzip2-rs.txt. Altered: rewritten as a resumable
// decoder over owned buffers that writes its trace into a string.

use std::fmt::Write;

use super::constants::{
    BZ_G_SIZE, BZ_MAX_ALPHA_SIZE, BZ_MAX_SELECTORS, BZ_N_GROUPS, BZ_RUNA, BZ_RUNB,
};
use super::crc::{Randomiser, update_crc};
use super::huffman::create_decode_tables;

const BLOCK_MAGIC: [u8; 5] = [0x41, 0x59, 0x26, 0x53, 0x59];
const END_MAGIC: [u8; 5] = [0x72, 0x45, 0x38, 0x50, 0x90];
const LONGEST_CODE: u32 = 20;
const LONGEST_RUN: i32 = 2 * 1024 * 1024;

/// The input a decoder holds and has not read yet, as bits.
#[derive(Default)]
pub(super) struct Bits {
    data: Vec<u8>,
    at: usize,
    buf: u64,
    count: u32,
}

#[derive(Clone, Copy)]
struct Mark {
    at: usize,
    buf: u64,
    count: u32,
}

impl Bits {
    pub(super) fn push(&mut self, input: &[u8]) {
        if self.at == self.data.len() {
            self.data.clear();
            self.at = 0;
        } else if self.at >= 1 << 16 {
            self.data.drain(..self.at);
            self.at = 0;
        }
        self.data.extend_from_slice(input);
    }

    pub(super) fn is_empty(&self) -> bool {
        self.count == 0 && self.at == self.data.len()
    }

    /// Drops what is left of the byte being read, where a stream that
    /// ended pads its last bits.
    pub(super) fn align(&mut self) {
        let padding = self.count % 8;
        self.buf <<= padding;
        self.count -= padding;
    }

    fn refill(&mut self) {
        while self.count <= 56 && self.at < self.data.len() {
            self.buf |= u64::from(self.data[self.at]) << (56 - self.count);
            self.at += 1;
            self.count += 8;
        }
    }

    fn bits(&mut self, n: u32) -> Result<u32, Stop> {
        if self.count < n {
            self.refill();
            if self.count < n {
                return Err(Stop::Input);
            }
        }
        let value = (self.buf >> (64 - n)) as u32;
        self.buf <<= n;
        self.count -= n;
        Ok(value)
    }

    fn byte(&mut self) -> Result<u8, Stop> {
        Ok(self.bits(8)? as u8)
    }

    fn word(&mut self) -> Result<u32, Stop> {
        self.bits(32)
    }

    fn mark(&self) -> Mark {
        Mark {
            at: self.at,
            buf: self.buf,
            count: self.count,
        }
    }

    fn reset(&mut self, mark: Mark) {
        self.at = mark.at;
        self.buf = mark.buf;
        self.count = mark.count;
    }
}

/// Why a stream will not decode, in libbzip2's two kinds: no bzip2 magic
/// where a stream starts, or data that breaks the format or its CRCs.
#[derive(Debug, PartialEq, Eq)]
pub(super) enum Fault {
    Magic,
    Data,
}

/// Where a call left a stream that has not failed.
#[derive(Debug, PartialEq, Eq)]
pub(super) enum Progress {
    Input,
    Output,
    End,
}

enum Stop {
    Input,
    Fault(Fault),
}

impl From<Fault> for Stop {
    fn from(fault: Fault) -> Self {
        Stop::Fault(fault)
    }
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum Phase {
    Magic,
    Block,
    Header,
    Symbols,
    Output,
    Done,
}

struct Table {
    limit: [i32; BZ_MAX_ALPHA_SIZE],
    base: [i32; BZ_MAX_ALPHA_SIZE],
    perm: [u16; BZ_MAX_ALPHA_SIZE],
    min_len: u32,
}

/// One bzip2 stream being decoded: its blocks read symbol by symbol, so a
/// call that runs out of input resumes where it stopped, and each block's
/// output written as room allows. At a verbosity of 2 or more the trace
/// gets libbzip2's account of each block, at 3 its CRCs too.
pub(super) struct Inflater {
    verbosity: i32,
    phase: Phase,
    block_size_100k: usize,
    block_no: u32,
    stored_block_crc: u32,
    calculated_block_crc: u32,
    calculated_combined_crc: u32,
    randomiser: Option<Randomiser>,
    orig_ptr: usize,
    seq_to_unseq: [u8; 256],
    n_in_use: usize,
    n_selectors: usize,
    selector: Vec<u8>,
    tables: Vec<Table>,
    groups: usize,
    group_pos: usize,
    run: Option<(i32, i32)>,
    mtf: [u8; 256],
    unzftab: [usize; 256],
    tt: Vec<u32>,
    nblock: usize,
    t_pos: u32,
    k0: u8,
    nblock_used: usize,
    out_len: i32,
    out_ch: u8,
}

impl Inflater {
    pub(super) fn new(verbosity: i32) -> Self {
        Self {
            verbosity,
            phase: Phase::Magic,
            block_size_100k: 0,
            block_no: 0,
            stored_block_crc: 0,
            calculated_block_crc: 0,
            calculated_combined_crc: 0,
            randomiser: None,
            orig_ptr: 0,
            seq_to_unseq: [0; 256],
            n_in_use: 0,
            n_selectors: 0,
            selector: vec![0; usize::from(BZ_MAX_SELECTORS)],
            tables: Vec::new(),
            groups: 0,
            group_pos: 0,
            run: None,
            mtf: [0; 256],
            unzftab: [0; 256],
            tt: Vec::new(),
            nblock: 0,
            t_pos: 0,
            k0: 0,
            nblock_used: 0,
            out_len: 0,
            out_ch: 0,
        }
    }

    /// Decodes what `bits` holds into `output`, until the stream ends,
    /// the input runs out, `output` fills or the data fails. Returns the
    /// bytes written and where the stream stands.
    pub(super) fn run(
        &mut self,
        bits: &mut Bits,
        output: &mut [u8],
        trace: &mut String,
    ) -> (usize, Result<Progress, Fault>) {
        let mut produced = 0;
        loop {
            let step = match self.phase {
                Phase::Magic => self.whole(bits, Self::magic),
                Phase::Block => self.whole(bits, |state, bits| state.block_start(bits, trace)),
                Phase::Header => self.whole(bits, Self::header),
                Phase::Symbols => self.symbols(bits, trace),
                Phase::Output => match self.output(output, &mut produced, trace) {
                    Ok(true) => Ok(()),
                    Ok(false) => return (produced, Ok(Progress::Output)),
                    Err(fault) => Err(Stop::Fault(fault)),
                },
                Phase::Done => return (produced, Ok(Progress::End)),
            };
            match step {
                Ok(()) => {}
                Err(Stop::Input) => return (produced, Ok(Progress::Input)),
                Err(Stop::Fault(fault)) => return (produced, Err(fault)),
            }
        }
    }

    fn whole(
        &mut self,
        bits: &mut Bits,
        part: impl FnOnce(&mut Self, &mut Bits) -> Result<(), Stop>,
    ) -> Result<(), Stop> {
        let mark = bits.mark();
        let read = part(self, bits);
        if let Err(Stop::Input) = read {
            bits.reset(mark);
        }
        read
    }

    fn magic(&mut self, bits: &mut Bits) -> Result<(), Stop> {
        for want in *b"BZh" {
            if bits.byte()? != want {
                return Err(Fault::Magic.into());
            }
        }
        let level = bits.byte()?;
        if !(b'1'..=b'9').contains(&level) {
            return Err(Fault::Magic.into());
        }
        self.block_size_100k = usize::from(level - b'0');
        self.phase = Phase::Block;
        Ok(())
    }

    fn block_start(&mut self, bits: &mut Bits, trace: &mut String) -> Result<(), Stop> {
        let first = bits.byte()?;
        if first == 0x17 {
            for want in END_MAGIC {
                if bits.byte()? != want {
                    return Err(Fault::Data.into());
                }
            }
            let stored = bits.word()?;
            if self.verbosity >= 3 {
                let _ = write!(
                    trace,
                    "\n    combined CRCs: stored = 0x{stored:08x}, computed = 0x{:08x}",
                    self.calculated_combined_crc
                );
            }
            if stored != self.calculated_combined_crc {
                return Err(Fault::Data.into());
            }
            self.phase = Phase::Done;
            return Ok(());
        }
        if first != 0x31 {
            return Err(Fault::Data.into());
        }
        for want in BLOCK_MAGIC {
            if bits.byte()? != want {
                return Err(Fault::Data.into());
            }
        }
        self.block_no += 1;
        if self.verbosity >= 2 {
            let _ = write!(trace, "\n    [{}: huff+mtf ", self.block_no);
        }
        self.phase = Phase::Header;
        Ok(())
    }

    fn header(&mut self, bits: &mut Bits) -> Result<(), Stop> {
        self.stored_block_crc = bits.word()?;
        self.randomiser = (bits.bits(1)? == 1).then(Randomiser::default);
        self.orig_ptr = bits.bits(24)? as usize;
        if self.orig_ptr > 10 + 100000 * self.block_size_100k {
            return Err(Fault::Data.into());
        }

        let in_use16 = bits.bits(16)?;
        let mut in_use = [false; 256];
        for group in 0..16 {
            if in_use16 & (0x8000 >> group) != 0 {
                let used = bits.bits(16)?;
                for at in 0..16 {
                    in_use[group * 16 + at] = used & (0x8000 >> at) != 0;
                }
            }
        }
        self.n_in_use = 0;
        for (byte, used) in in_use.iter().enumerate() {
            if *used {
                self.seq_to_unseq[self.n_in_use] = byte as u8;
                self.n_in_use += 1;
            }
        }
        if self.n_in_use == 0 {
            return Err(Fault::Data.into());
        }
        let alpha_size = self.n_in_use + 2;

        let n_groups = bits.bits(3)? as usize;
        if !(2..=BZ_N_GROUPS).contains(&n_groups) {
            return Err(Fault::Data.into());
        }
        let n_selectors = bits.bits(15)? as usize;
        if n_selectors < 1 {
            return Err(Fault::Data.into());
        }
        let mut pos: [u8; BZ_N_GROUPS] = [0, 1, 2, 3, 4, 5];
        for at in 0..n_selectors {
            let mut j = 0;
            while bits.bits(1)? == 1 {
                j += 1;
                if j >= n_groups {
                    return Err(Fault::Data.into());
                }
            }
            if at < usize::from(BZ_MAX_SELECTORS) {
                let picked = pos[j];
                pos.copy_within(0..j, 1);
                pos[0] = picked;
                self.selector[at] = picked;
            }
        }
        self.n_selectors = n_selectors.min(usize::from(BZ_MAX_SELECTORS));

        self.tables.clear();
        for _ in 0..n_groups {
            let mut len = [0u8; BZ_MAX_ALPHA_SIZE];
            let mut curr = bits.bits(5)? as i32;
            for slot in len.iter_mut().take(alpha_size) {
                loop {
                    if !(1..=LONGEST_CODE as i32).contains(&curr) {
                        return Err(Fault::Data.into());
                    }
                    if bits.bits(1)? == 0 {
                        break;
                    }
                    if bits.bits(1)? == 0 {
                        curr += 1;
                    } else {
                        curr -= 1;
                    }
                }
                *slot = curr as u8;
            }
            let lengths = &len[..alpha_size];
            let min_len = *lengths.iter().min().expect("an alphabet has two symbols");
            let max_len = *lengths.iter().max().expect("an alphabet has two symbols");
            let mut table = Table {
                limit: [0; BZ_MAX_ALPHA_SIZE],
                base: [0; BZ_MAX_ALPHA_SIZE],
                perm: [0; BZ_MAX_ALPHA_SIZE],
                min_len: u32::from(min_len),
            };
            create_decode_tables(
                &mut table.limit,
                &mut table.base,
                &mut table.perm,
                lengths,
                min_len,
                max_len,
            );
            self.tables.push(table);
        }

        self.groups = 0;
        self.group_pos = 0;
        self.run = None;
        self.unzftab = [0; 256];
        self.mtf = std::array::from_fn(|at| at as u8);
        self.nblock = 0;
        let capacity = 100000 * self.block_size_100k;
        if self.tt.len() < capacity {
            self.tt = vec![0; capacity];
        }
        self.phase = Phase::Symbols;
        Ok(())
    }

    fn symbol(&mut self, bits: &mut Bits) -> Result<u16, Stop> {
        let (group, group_pos) = if self.group_pos == 0 {
            if self.groups >= self.n_selectors {
                return Err(Fault::Data.into());
            }
            (self.groups, BZ_G_SIZE)
        } else {
            (self.groups - 1, self.group_pos)
        };
        let table = &self.tables[usize::from(self.selector[group])];
        if bits.count < LONGEST_CODE {
            bits.refill();
        }
        let mut zn = table.min_len;
        loop {
            if bits.count < zn {
                return Err(Stop::Input);
            }
            if zn > LONGEST_CODE {
                return Err(Fault::Data.into());
            }
            let zvec = (bits.buf >> (64 - zn)) as i32;
            if zvec <= table.limit[zn as usize] {
                let index = zvec - table.base[zn as usize];
                if !(0..BZ_MAX_ALPHA_SIZE as i32).contains(&index) {
                    return Err(Fault::Data.into());
                }
                bits.buf <<= zn;
                bits.count -= zn;
                self.groups = group + 1;
                self.group_pos = group_pos - 1;
                return Ok(table.perm[index as usize]);
            }
            zn += 1;
        }
    }

    fn symbols(&mut self, bits: &mut Bits, trace: &mut String) -> Result<(), Stop> {
        let eob = (self.n_in_use + 1) as u16;
        let nblock_max = 100000 * self.block_size_100k;
        loop {
            let sym = self.symbol(bits)?;
            if sym == BZ_RUNA || sym == BZ_RUNB {
                let (es, n) = self.run.unwrap_or((-1, 1));
                if n >= LONGEST_RUN {
                    return Err(Fault::Data.into());
                }
                self.run = Some((es + (i32::from(sym) + 1) * n, n * 2));
                continue;
            }
            if let Some((es, _)) = self.run.take() {
                let uc = self.seq_to_unseq[usize::from(self.mtf[0])];
                let count = (es + 1) as usize;
                self.unzftab[usize::from(uc)] += count;
                if self.nblock + count > nblock_max {
                    return Err(Fault::Data.into());
                }
                self.tt[self.nblock..self.nblock + count].fill(u32::from(uc));
                self.nblock += count;
            }
            if sym == eob {
                break;
            }
            if self.nblock >= nblock_max {
                return Err(Fault::Data.into());
            }
            let at = usize::from(sym - 1);
            let picked = self.mtf[at];
            self.mtf.copy_within(0..at, 1);
            self.mtf[0] = picked;
            let uc = self.seq_to_unseq[usize::from(picked)];
            self.unzftab[usize::from(uc)] += 1;
            self.tt[self.nblock] = u32::from(uc);
            self.nblock += 1;
        }

        if self.orig_ptr >= self.nblock {
            return Err(Fault::Data.into());
        }
        if self.verbosity >= 2 {
            trace.push_str("rt+rld");
        }
        let mut cftab = [0usize; 257];
        for byte in 0..256 {
            cftab[byte + 1] = cftab[byte] + self.unzftab[byte];
        }
        for at in 0..self.nblock {
            let uc = (self.tt[at] & 0xff) as usize;
            self.tt[cftab[uc]] |= (at as u32) << 8;
            cftab[uc] += 1;
        }
        self.t_pos = self.tt[self.orig_ptr] >> 8;
        self.k0 = self.next_byte();
        self.nblock_used = 1;
        self.out_len = 0;
        self.out_ch = 0;
        self.calculated_block_crc = 0xffffffff;
        self.phase = Phase::Output;
        Ok(())
    }

    fn next_byte(&mut self) -> u8 {
        self.t_pos = self.tt[self.t_pos as usize];
        let byte = (self.t_pos & 0xff) as u8;
        self.t_pos >>= 8;
        match self.randomiser.as_mut() {
            Some(randomiser) => byte ^ randomiser.next_mask(),
            None => byte,
        }
    }

    /// Writes the block's bytes, undoing the first run-length coding, and
    /// checks its CRC once they are all out: true then, false when
    /// `output` filled first.
    fn output(
        &mut self,
        output: &mut [u8],
        produced: &mut usize,
        trace: &mut String,
    ) -> Result<bool, Fault> {
        let end = self.nblock + 1;
        loop {
            while self.out_len > 0 {
                if *produced == output.len() {
                    return Ok(false);
                }
                output[*produced] = self.out_ch;
                self.calculated_block_crc = update_crc(self.calculated_block_crc, self.out_ch);
                self.out_len -= 1;
                *produced += 1;
            }
            if self.nblock_used == end {
                break;
            }
            if self.nblock_used > end {
                return Err(Fault::Data);
            }
            self.out_len = 1;
            self.out_ch = self.k0;
            let mut k1 = self.next_byte();
            self.nblock_used += 1;
            if self.nblock_used == end {
                continue;
            }
            if k1 != self.k0 {
                self.k0 = k1;
                continue;
            }
            self.out_len = 2;
            k1 = self.next_byte();
            self.nblock_used += 1;
            if self.nblock_used == end {
                continue;
            }
            if k1 != self.k0 {
                self.k0 = k1;
                continue;
            }
            self.out_len = 3;
            k1 = self.next_byte();
            self.nblock_used += 1;
            if self.nblock_used == end {
                continue;
            }
            if k1 != self.k0 {
                self.k0 = k1;
                continue;
            }
            k1 = self.next_byte();
            self.nblock_used += 1;
            self.out_len = i32::from(k1) + 4;
            self.k0 = self.next_byte();
            self.nblock_used += 1;
        }

        let calculated = !self.calculated_block_crc;
        if self.verbosity >= 3 {
            let _ = write!(
                trace,
                " {{0x{:08x}, 0x{calculated:08x}}}",
                self.stored_block_crc
            );
        }
        if self.verbosity >= 2 {
            trace.push(']');
        }
        if calculated != self.stored_block_crc {
            return Err(Fault::Data);
        }
        self.calculated_combined_crc = self.calculated_combined_crc.rotate_left(1) ^ calculated;
        self.phase = Phase::Block;
        Ok(true)
    }
}
