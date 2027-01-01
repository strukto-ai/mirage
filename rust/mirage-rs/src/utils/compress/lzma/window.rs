// Adapted from liblzma 5.8.1 (src/liblzma/lz: lz_encoder.c, lz_encoder.h,
// lz_encoder_hash.h and lz_encoder_mf.c).
// https://github.com/tukaani-project/xz/tree/v5.8.1
// Licensed under 0BSD. See licenses/third_party/xz.txt.

use std::ops::{Index, IndexMut};

use super::constants::MATCH_LEN_MAX;
use super::crc::CRC32;

const HASH_2_SIZE: usize = 1 << 10;
const HASH_3_SIZE: usize = 1 << 16;
const HASH_2_MASK: u32 = HASH_2_SIZE as u32 - 1;
const HASH_3_MASK: u32 = HASH_3_SIZE as u32 - 1;
const FIX_3_HASH_SIZE: usize = HASH_2_SIZE;
const FIX_4_HASH_SIZE: usize = HASH_2_SIZE + HASH_3_SIZE;
const PADDING: usize = 8;
const EMPTY: u32 = 0;
/// The links one part of a `Tree` holds, 256 KB of them.
const PART: usize = 1 << 16;

/// How the window finds earlier copies of what follows: hash chains over
/// three or four bytes, or binary trees over two, three or four.
#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub(in crate::utils::compress) enum MatchFinder {
    Hc3,
    Hc4,
    Bt2,
    Bt3,
    Bt4,
}

impl MatchFinder {
    /// The finder xz's `mf=` option names.
    pub(in crate::utils::compress) fn named(name: &[u8]) -> Option<Self> {
        [Self::Hc3, Self::Hc4, Self::Bt2, Self::Bt3, Self::Bt4]
            .into_iter()
            .find(|finder| finder.name().as_bytes() == name)
    }

    /// The name xz's `mf=` option gives it.
    pub(super) fn name(self) -> &'static str {
        match self {
            Self::Hc3 => "hc3",
            Self::Hc4 => "hc4",
            Self::Bt2 => "bt2",
            Self::Bt3 => "bt3",
            Self::Bt4 => "bt4",
        }
    }

    pub(super) fn hash_bytes(self) -> u32 {
        match self {
            Self::Bt2 => 2,
            Self::Hc3 | Self::Bt3 => 3,
            Self::Hc4 | Self::Bt4 => 4,
        }
    }

    fn is_tree(self) -> bool {
        matches!(self, Self::Bt2 | Self::Bt3 | Self::Bt4)
    }
}

#[derive(Clone, Copy, Default)]
pub(super) struct Match {
    pub(super) len: u32,
    pub(super) dist: u32,
}

pub(super) struct Sizes {
    pub(super) before: u32,
    pub(super) dict: u32,
    pub(super) after: u32,
    pub(super) nice_len: u32,
    pub(super) finder: MatchFinder,
    pub(super) depth: u32,
}

/// What a window of `Sizes` holds: the bytes it keeps around the read
/// position, the room it reserves beyond them, and its match finder's
/// hash and son tables.
pub(super) struct Tables {
    size: u32,
    keep_size_before: u32,
    keep_size_after: u32,
    cyclic_size: u32,
    hash_mask: u32,
    hash_count: usize,
    sons_count: usize,
    tree: bool,
}

impl Tables {
    pub(super) fn of(sizes: &Sizes) -> Self {
        let keep_size_before = sizes.before + sizes.dict;
        let keep_size_after = sizes.after + MATCH_LEN_MAX;
        let mut reserve = sizes.dict / 2;
        if reserve > 1 << 30 {
            reserve /= 2;
        }
        reserve += (sizes.before + MATCH_LEN_MAX + sizes.after) / 2 + (1 << 19);
        let cyclic_size = sizes.dict + 1;
        let hash_bytes = sizes.finder.hash_bytes();
        let mut hs = 0xFFFF;
        if hash_bytes > 2 {
            hs = sizes.dict - 1;
            hs |= hs >> 1;
            hs |= hs >> 2;
            hs |= hs >> 4;
            hs |= hs >> 8;
            hs >>= 1;
            hs |= 0xFFFF;
            if hs > 1 << 24 {
                if hash_bytes == 3 {
                    hs = (1 << 24) - 1;
                } else {
                    hs >>= 1;
                }
            }
        }
        let mut hash_count = hs as usize + 1;
        if hash_bytes > 2 {
            hash_count += HASH_2_SIZE;
        }
        if hash_bytes > 3 {
            hash_count += HASH_3_SIZE;
        }
        let tree = sizes.finder.is_tree();
        let mut sons_count = cyclic_size as usize;
        if tree {
            sons_count *= 2;
        }
        Self {
            size: keep_size_before + reserve + keep_size_after,
            keep_size_before,
            keep_size_after,
            cyclic_size,
            hash_mask: hs,
            hash_count,
            sons_count,
            tree,
        }
    }

    /// The bytes the window and its tables take, as liblzma counts them.
    pub(super) fn bytes(&self) -> u64 {
        (self.hash_count + self.sons_count) as u64 * 4 + u64::from(self.size)
    }

    /// The bytes of the tables a window is made with, before any input.
    pub(super) fn made(&self) -> u64 {
        let sons = if self.tree { 0 } else { self.sons_count };
        (self.hash_count + sons) as u64 * 4
    }
}

/// A tree finder's links, two for each position in the dictionary, in
/// parts made as the input reaches them: preset 9 has 512 MB of them, and
/// a short file fills next to none. A part never moves, as a WebAssembly
/// memory never gives back what a table that moved to grow leaves behind.
#[derive(Default)]
struct Tree {
    parts: Vec<Box<[u32; PART]>>,
}

impl Tree {
    /// Make the parts that hold the first `count` links.
    fn reach(&mut self, count: usize) {
        while self.parts.len() * PART < count {
            let part = vec![EMPTY; PART].try_into();
            self.parts.push(part.expect("a part's links"));
        }
    }
}

impl Index<usize> for Tree {
    type Output = u32;

    fn index(&self, link: usize) -> &u32 {
        &self.parts[link / PART][link % PART]
    }
}

impl IndexMut<usize> for Tree {
    fn index_mut(&mut self, link: usize) -> &mut u32 {
        &mut self.parts[link / PART][link % PART]
    }
}

/// The encoder's view of its input: the bytes it keeps (the dictionary
/// behind the read position and the lookahead in front of it) and the
/// match finder's tables over them. `buffer` holds the kept bytes and,
/// after them, a few zeros a comparison may run into.
pub(super) struct Window {
    pub(super) buffer: Vec<u8>,
    size: u32,
    keep_size_before: u32,
    keep_size_after: u32,
    offset: u32,
    pub(super) read_pos: u32,
    pub(super) read_ahead: u32,
    pub(super) read_limit: u32,
    pub(super) write_pos: u32,
    pending: u32,
    hash: Vec<u32>,
    /// A chain finder's links, one for each position in the dictionary.
    son: Vec<u32>,
    tree: Tree,
    cyclic_pos: u32,
    cyclic_size: u32,
    hash_mask: u32,
    depth: u32,
    pub(super) nice_len: u32,
    pub(super) match_len_max: u32,
    pub(super) finishing: bool,
    finder: MatchFinder,
}

pub(super) fn equal_run(buffer: &[u8], a: usize, b: usize, len: u32, limit: u32) -> u32 {
    let mut len = len;
    while len < limit && buffer[a + len as usize] == buffer[b + len as usize] {
        len += 1;
    }
    len
}

impl Window {
    pub(super) fn new(sizes: &Sizes) -> Self {
        let tables = Tables::of(sizes);
        let depth = match sizes.depth {
            0 if sizes.finder.is_tree() => 16 + sizes.nice_len / 2,
            0 => 4 + sizes.nice_len / 4,
            depth => depth,
        };
        Self {
            buffer: vec![0; PADDING],
            size: tables.size,
            keep_size_before: tables.keep_size_before,
            keep_size_after: tables.keep_size_after,
            offset: tables.cyclic_size,
            read_pos: 0,
            read_ahead: 0,
            read_limit: 0,
            write_pos: 0,
            pending: 0,
            hash: vec![EMPTY; tables.hash_count],
            son: vec![EMPTY; if tables.tree { 0 } else { tables.sons_count }],
            tree: Tree::default(),
            cyclic_pos: 0,
            cyclic_size: tables.cyclic_size,
            hash_mask: tables.hash_mask,
            depth,
            nice_len: sizes.nice_len,
            match_len_max: MATCH_LEN_MAX,
            finishing: false,
            finder: sizes.finder,
        }
    }

    /// Empties the window for another stream of the same sizes, its
    /// tables as they are: the positions the next bytes get start a
    /// whole dictionary past any the tables hold, which the finders pass
    /// over as they pass over an empty entry. liblzma clears the hash
    /// table here, which costs it the table for every block however
    /// small.
    pub(super) fn restart(&mut self) {
        let next = u64::from(self.position()) + u64::from(self.cyclic_size);
        if next + u64::from(self.cyclic_size) < u64::from(u32::MAX) {
            self.offset = next as u32;
        } else {
            self.hash.fill(EMPTY);
            self.son.fill(EMPTY);
            self.tree = Tree::default();
            self.offset = self.cyclic_size;
        }
        self.buffer.clear();
        self.buffer.resize(PADDING, 0);
        self.read_pos = 0;
        self.read_ahead = 0;
        self.read_limit = 0;
        self.write_pos = 0;
        self.pending = 0;
        self.cyclic_pos = 0;
        self.finishing = false;
    }

    pub(super) fn avail(&self) -> u32 {
        self.write_pos - self.read_pos
    }

    pub(super) fn unencoded(&self) -> u32 {
        self.write_pos - self.read_pos + self.read_ahead
    }

    pub(super) fn needs_input(&self) -> bool {
        !self.finishing && self.read_pos >= self.read_limit
    }

    fn move_window(&mut self) {
        let move_offset = (self.read_pos - self.keep_size_before) & !15;
        let end = self.write_pos as usize;
        self.buffer.copy_within(move_offset as usize..end, 0);
        self.offset = self.offset.wrapping_add(move_offset);
        self.read_pos -= move_offset;
        self.read_limit -= move_offset;
        self.write_pos -= move_offset;
        self.buffer.truncate(self.write_pos as usize);
        self.buffer.resize(self.write_pos as usize + PADDING, 0);
    }

    /// Takes what of `input` fits, `finish` marking it as the input's
    /// last; returns how much it took.
    pub(super) fn fill(&mut self, input: &[u8], finish: bool) -> usize {
        if self.read_pos >= self.size - self.keep_size_after {
            self.move_window();
        }
        let room = (self.size - self.write_pos) as usize;
        let taken = room.min(input.len());
        self.buffer.truncate(self.write_pos as usize);
        if self.buffer.capacity() < self.write_pos as usize + taken + PADDING {
            let wanted = (self.buffer.capacity() * 2)
                .max(self.write_pos as usize + taken + PADDING)
                .min(self.size as usize + PADDING);
            self.buffer.reserve_exact(wanted - self.buffer.len());
        }
        self.buffer.extend_from_slice(&input[..taken]);
        self.buffer.resize(self.buffer.len() + PADDING, 0);
        self.write_pos += taken as u32;
        if self.finder.is_tree() {
            // Each byte held may enter its position before the next comes.
            let entered = (self.pending + self.avail()).saturating_add(self.cyclic_pos);
            self.tree.reach(2 * entered.min(self.cyclic_size) as usize);
        }
        if finish && taken == input.len() {
            self.finishing = true;
            self.read_limit = self.write_pos;
        } else if self.write_pos > self.keep_size_after {
            self.read_limit = self.write_pos - self.keep_size_after;
        }
        if self.pending > 0 && self.read_pos < self.read_limit {
            let pending = self.pending;
            self.pending = 0;
            self.read_pos -= pending;
            self.skip_raw(pending);
        }
        taken
    }

    fn normalize(&mut self) {
        let subvalue = u32::MAX - self.cyclic_size;
        let tree = self.tree.parts.iter_mut().flat_map(|part| part.iter_mut());
        for value in self.hash.iter_mut().chain(&mut self.son).chain(tree) {
            *value = if *value <= subvalue {
                EMPTY
            } else {
                *value - subvalue
            };
        }
        self.offset = self.offset.wrapping_sub(subvalue);
    }

    fn move_pos(&mut self) {
        self.cyclic_pos += 1;
        if self.cyclic_pos == self.cyclic_size {
            self.cyclic_pos = 0;
        }
        self.read_pos += 1;
        if self.read_pos.wrapping_add(self.offset) == u32::MAX {
            self.normalize();
        }
    }

    fn move_pending(&mut self) {
        self.read_pos += 1;
        self.pending += 1;
    }

    fn len_limit(&mut self, len_min: u32) -> Option<u32> {
        let avail = self.avail();
        if self.nice_len <= avail {
            Some(self.nice_len)
        } else if avail < len_min {
            self.move_pending();
            None
        } else {
            Some(avail)
        }
    }

    fn position(&self) -> u32 {
        self.read_pos.wrapping_add(self.offset)
    }

    fn hashes(&self, cur: usize) -> (usize, usize, usize) {
        let b = &self.buffer[cur..cur + 4];
        let temp = CRC32[b[0] as usize] ^ b[1] as u32;
        let three = temp ^ ((b[2] as u32) << 8);
        match self.finder {
            MatchFinder::Bt2 => (0, 0, usize::from(u16::from_le_bytes([b[0], b[1]]))),
            MatchFinder::Hc3 | MatchFinder::Bt3 => (
                (temp & HASH_2_MASK) as usize,
                0,
                (three & self.hash_mask) as usize,
            ),
            MatchFinder::Hc4 | MatchFinder::Bt4 => (
                (temp & HASH_2_MASK) as usize,
                (three & HASH_3_MASK) as usize,
                ((three ^ (CRC32[b[3] as usize] << 5)) & self.hash_mask) as usize,
            ),
        }
    }

    fn cyclic_index(&self, delta: u32) -> usize {
        let wrap = if delta > self.cyclic_pos {
            self.cyclic_size
        } else {
            0
        };
        self.cyclic_pos.wrapping_sub(delta).wrapping_add(wrap) as usize
    }

    /// Finds the matches at the read position, each longer than the one
    /// before, and steps past it; returns the longest match's length,
    /// extended past `nice_len` when it reaches it, and the count.
    pub(super) fn find(&mut self, matches: &mut [Match]) -> (u32, u32) {
        let count = match self.finder {
            MatchFinder::Bt2 => self.hash2_find(matches),
            MatchFinder::Hc3 | MatchFinder::Bt3 => self.hash3_find(matches),
            MatchFinder::Hc4 | MatchFinder::Bt4 => self.hash4_find(matches),
        } as u32;
        let mut len_best = 0;
        if count > 0 {
            let last = matches[count as usize - 1];
            len_best = last.len;
            if len_best == self.nice_len {
                let limit = (self.avail() + 1).min(self.match_len_max);
                let p1 = self.read_pos as usize - 1;
                let p2 = p1 - last.dist as usize - 1;
                len_best = equal_run(&self.buffer, p1, p2, len_best, limit);
            }
        }
        self.read_ahead += 1;
        (len_best, count)
    }

    /// Steps past `amount` bytes the encoder has chosen, entering them in
    /// the tables.
    pub(super) fn skip(&mut self, amount: u32) {
        if amount != 0 {
            self.skip_raw(amount);
            self.read_ahead += amount;
        }
    }

    fn skip_raw(&mut self, amount: u32) {
        for _ in 0..amount {
            match self.finder {
                MatchFinder::Hc3 | MatchFinder::Hc4 => {
                    if self.avail() < self.finder.hash_bytes() {
                        self.move_pending();
                        continue;
                    }
                    let cur = self.read_pos as usize;
                    let pos = self.position();
                    let cur_match = self.enter(cur, pos);
                    let at = self.cyclic_pos as usize;
                    self.son[at] = cur_match;
                    self.move_pos();
                }
                MatchFinder::Bt2 | MatchFinder::Bt3 | MatchFinder::Bt4 => {
                    let Some(len_limit) = self.len_limit(self.finder.hash_bytes()) else {
                        continue;
                    };
                    let cur = self.read_pos as usize;
                    let pos = self.position();
                    let cur_match = self.enter(cur, pos);
                    self.tree_skip(len_limit, pos, cur, cur_match);
                    self.move_pos();
                }
            }
        }
    }

    fn enter(&mut self, cur: usize, pos: u32) -> u32 {
        let (h2, h3, hv) = self.hashes(cur);
        match self.finder {
            MatchFinder::Bt2 => {
                let cur_match = self.hash[hv];
                self.hash[hv] = pos;
                cur_match
            }
            MatchFinder::Hc3 | MatchFinder::Bt3 => {
                let cur_match = self.hash[FIX_3_HASH_SIZE + hv];
                self.hash[h2] = pos;
                self.hash[FIX_3_HASH_SIZE + hv] = pos;
                cur_match
            }
            MatchFinder::Hc4 | MatchFinder::Bt4 => {
                let cur_match = self.hash[FIX_4_HASH_SIZE + hv];
                self.hash[h2] = pos;
                self.hash[FIX_3_HASH_SIZE + h3] = pos;
                self.hash[FIX_4_HASH_SIZE + hv] = pos;
                cur_match
            }
        }
    }

    fn hash2_find(&mut self, matches: &mut [Match]) -> usize {
        let Some(len_limit) = self.len_limit(2) else {
            return 0;
        };
        let cur = self.read_pos as usize;
        let pos = self.position();
        let cur_match = self.enter(cur, pos);
        let count = self.tree_find(len_limit, pos, cur, cur_match, matches, 0, 1);
        self.move_pos();
        count
    }

    fn hash3_find(&mut self, matches: &mut [Match]) -> usize {
        let Some(len_limit) = self.len_limit(3) else {
            return 0;
        };
        let cur = self.read_pos as usize;
        let pos = self.position();
        let (h2, _, hv) = self.hashes(cur);
        let delta2 = pos.wrapping_sub(self.hash[h2]);
        let cur_match = self.hash[FIX_3_HASH_SIZE + hv];
        self.hash[h2] = pos;
        self.hash[FIX_3_HASH_SIZE + hv] = pos;
        let mut len_best = 2;
        let mut count = 0;
        if delta2 < self.cyclic_size && self.buffer[cur - delta2 as usize] == self.buffer[cur] {
            len_best = equal_run(
                &self.buffer,
                cur - delta2 as usize,
                cur,
                len_best,
                len_limit,
            );
            matches[0] = Match {
                len: len_best,
                dist: delta2 - 1,
            };
            count = 1;
            if len_best == len_limit {
                if self.finder.is_tree() {
                    self.tree_skip(len_limit, pos, cur, cur_match);
                } else {
                    let at = self.cyclic_pos as usize;
                    self.son[at] = cur_match;
                }
                self.move_pos();
                return 1;
            }
        }
        let count = if self.finder.is_tree() {
            self.tree_find(len_limit, pos, cur, cur_match, matches, count, len_best)
        } else {
            self.chain_find(len_limit, pos, cur, cur_match, matches, count, len_best)
        };
        self.move_pos();
        count
    }

    fn hash4_find(&mut self, matches: &mut [Match]) -> usize {
        let Some(len_limit) = self.len_limit(4) else {
            return 0;
        };
        let cur = self.read_pos as usize;
        let pos = self.position();
        let (h2, h3, hv) = self.hashes(cur);
        let mut delta2 = pos.wrapping_sub(self.hash[h2]);
        let delta3 = pos.wrapping_sub(self.hash[FIX_3_HASH_SIZE + h3]);
        let cur_match = self.hash[FIX_4_HASH_SIZE + hv];
        self.hash[h2] = pos;
        self.hash[FIX_3_HASH_SIZE + h3] = pos;
        self.hash[FIX_4_HASH_SIZE + hv] = pos;
        let mut len_best = 1;
        let mut count = 0;
        if delta2 < self.cyclic_size && self.buffer[cur - delta2 as usize] == self.buffer[cur] {
            len_best = 2;
            matches[0] = Match {
                len: 2,
                dist: delta2 - 1,
            };
            count = 1;
        }
        if delta2 != delta3
            && delta3 < self.cyclic_size
            && self.buffer[cur - delta3 as usize] == self.buffer[cur]
        {
            len_best = 3;
            matches[count].dist = delta3 - 1;
            count += 1;
            delta2 = delta3;
        }
        if count != 0 {
            len_best = equal_run(
                &self.buffer,
                cur,
                cur - delta2 as usize,
                len_best,
                len_limit,
            );
            matches[count - 1].len = len_best;
            if len_best == len_limit {
                if self.finder.is_tree() {
                    self.tree_skip(len_limit, pos, cur, cur_match);
                } else {
                    let at = self.cyclic_pos as usize;
                    self.son[at] = cur_match;
                }
                self.move_pos();
                return count;
            }
        }
        if len_best < 3 {
            len_best = 3;
        }
        let count = if self.finder.is_tree() {
            self.tree_find(len_limit, pos, cur, cur_match, matches, count, len_best)
        } else {
            self.chain_find(len_limit, pos, cur, cur_match, matches, count, len_best)
        };
        self.move_pos();
        count
    }

    #[allow(clippy::too_many_arguments)]
    fn chain_find(
        &mut self,
        len_limit: u32,
        pos: u32,
        cur: usize,
        cur_match: u32,
        matches: &mut [Match],
        count: usize,
        len_best: u32,
    ) -> usize {
        let (mut cur_match, mut count, mut len_best) = (cur_match, count, len_best);
        let at = self.cyclic_pos as usize;
        self.son[at] = cur_match;
        let mut depth = self.depth;
        loop {
            let delta = pos.wrapping_sub(cur_match);
            if depth == 0 || delta >= self.cyclic_size {
                return count;
            }
            depth -= 1;
            let pb = cur - delta as usize;
            cur_match = self.son[self.cyclic_index(delta)];
            let lb = len_best as usize;
            if self.buffer[pb + lb] == self.buffer[cur + lb] && self.buffer[pb] == self.buffer[cur]
            {
                let len = equal_run(&self.buffer, pb, cur, 1, len_limit);
                if len_best < len {
                    len_best = len;
                    matches[count] = Match {
                        len,
                        dist: delta - 1,
                    };
                    count += 1;
                    if len == len_limit {
                        return count;
                    }
                }
            }
        }
    }

    #[allow(clippy::too_many_arguments)]
    fn tree_find(
        &mut self,
        len_limit: u32,
        pos: u32,
        cur: usize,
        cur_match: u32,
        matches: &mut [Match],
        count: usize,
        len_best: u32,
    ) -> usize {
        let (mut cur_match, mut count, mut len_best) = (cur_match, count, len_best);
        let mut ptr0 = ((self.cyclic_pos as usize) << 1) + 1;
        let mut ptr1 = (self.cyclic_pos as usize) << 1;
        let (mut len0, mut len1) = (0u32, 0u32);
        let mut depth = self.depth;
        loop {
            let delta = pos.wrapping_sub(cur_match);
            if depth == 0 || delta >= self.cyclic_size {
                self.tree[ptr0] = EMPTY;
                self.tree[ptr1] = EMPTY;
                return count;
            }
            depth -= 1;
            let pair = self.cyclic_index(delta) << 1;
            let pb = cur - delta as usize;
            let mut len = len0.min(len1);
            if self.buffer[pb + len as usize] == self.buffer[cur + len as usize] {
                len = equal_run(&self.buffer, pb, cur, len + 1, len_limit);
                if len_best < len {
                    len_best = len;
                    matches[count] = Match {
                        len,
                        dist: delta - 1,
                    };
                    count += 1;
                    if len == len_limit {
                        self.tree[ptr1] = self.tree[pair];
                        self.tree[ptr0] = self.tree[pair + 1];
                        return count;
                    }
                }
            }
            if self.buffer[pb + len as usize] < self.buffer[cur + len as usize] {
                self.tree[ptr1] = cur_match;
                ptr1 = pair + 1;
                cur_match = self.tree[ptr1];
                len1 = len;
            } else {
                self.tree[ptr0] = cur_match;
                ptr0 = pair;
                cur_match = self.tree[ptr0];
                len0 = len;
            }
        }
    }

    fn tree_skip(&mut self, len_limit: u32, pos: u32, cur: usize, cur_match: u32) {
        let mut cur_match = cur_match;
        let mut ptr0 = ((self.cyclic_pos as usize) << 1) + 1;
        let mut ptr1 = (self.cyclic_pos as usize) << 1;
        let (mut len0, mut len1) = (0u32, 0u32);
        let mut depth = self.depth;
        loop {
            let delta = pos.wrapping_sub(cur_match);
            if depth == 0 || delta >= self.cyclic_size {
                self.tree[ptr0] = EMPTY;
                self.tree[ptr1] = EMPTY;
                return;
            }
            depth -= 1;
            let pair = self.cyclic_index(delta) << 1;
            let pb = cur - delta as usize;
            let mut len = len0.min(len1);
            if self.buffer[pb + len as usize] == self.buffer[cur + len as usize] {
                len = equal_run(&self.buffer, pb, cur, len + 1, len_limit);
                if len == len_limit {
                    self.tree[ptr1] = self.tree[pair];
                    self.tree[ptr0] = self.tree[pair + 1];
                    return;
                }
            }
            if self.buffer[pb + len as usize] < self.buffer[cur + len as usize] {
                self.tree[ptr1] = cur_match;
                ptr1 = pair + 1;
                cur_match = self.tree[ptr1];
                len1 = len;
            } else {
                self.tree[ptr0] = cur_match;
                ptr0 = pair;
                cur_match = self.tree[ptr0];
                len0 = len;
            }
        }
    }
}
