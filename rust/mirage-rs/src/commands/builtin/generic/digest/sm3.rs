/// The initial value GB/T 32905-2016 gives SM3.
const IV: [u32; 8] = [
    0x7380_166f,
    0x4914_b2b9,
    0x1724_42d7,
    0xda8a_0600,
    0xa96f_30bc,
    0x1631_38aa,
    0xe38d_ee4d,
    0xb0fb_0e4e,
];

const BLOCK: usize = 64;

/// SM3, the 256-bit hash of GB/T 32905-2016, as the standard describes it:
/// SHA-256's padding over 64-byte blocks, each expanded to 132 words and
/// compressed in 64 rounds.
pub(super) struct Sm3 {
    state: [u32; 8],
    pending: [u8; BLOCK],
    held: usize,
    size: u64,
}

impl Default for Sm3 {
    fn default() -> Self {
        Sm3 {
            state: IV,
            pending: [0; BLOCK],
            held: 0,
            size: 0,
        }
    }
}

fn p0(x: u32) -> u32 {
    x ^ x.rotate_left(9) ^ x.rotate_left(17)
}

fn p1(x: u32) -> u32 {
    x ^ x.rotate_left(15) ^ x.rotate_left(23)
}

fn compress(state: &mut [u32; 8], block: &[u8]) {
    let mut w = [0u32; 68];
    for (word, bytes) in w.iter_mut().zip(block.chunks_exact(4)) {
        *word = u32::from_be_bytes([bytes[0], bytes[1], bytes[2], bytes[3]]);
    }
    for j in 16..68 {
        w[j] = p1(w[j - 16] ^ w[j - 9] ^ w[j - 3].rotate_left(15))
            ^ w[j - 13].rotate_left(7)
            ^ w[j - 6];
    }
    let [mut a, mut b, mut c, mut d, mut e, mut f, mut g, mut h] = *state;
    for j in 0..64 {
        let constant: u32 = if j < 16 { 0x79cc_4519 } else { 0x7a87_9d8a };
        let ss1 = a
            .rotate_left(12)
            .wrapping_add(e)
            .wrapping_add(constant.rotate_left(j as u32 % 32))
            .rotate_left(7);
        let ss2 = ss1 ^ a.rotate_left(12);
        let (ff, gg) = if j < 16 {
            (a ^ b ^ c, e ^ f ^ g)
        } else {
            ((a & b) | (a & c) | (b & c), (e & f) | (!e & g))
        };
        let tt1 = ff
            .wrapping_add(d)
            .wrapping_add(ss2)
            .wrapping_add(w[j] ^ w[j + 4]);
        let tt2 = gg.wrapping_add(h).wrapping_add(ss1).wrapping_add(w[j]);
        d = c;
        c = b.rotate_left(9);
        b = a;
        a = tt1;
        h = g;
        g = f.rotate_left(19);
        f = e;
        e = p0(tt2);
    }
    for (word, next) in state.iter_mut().zip([a, b, c, d, e, f, g, h]) {
        *word ^= next;
    }
}

impl Sm3 {
    pub(super) fn update(&mut self, mut input: &[u8]) {
        self.size += input.len() as u64;
        if self.held > 0 {
            let take = (BLOCK - self.held).min(input.len());
            self.pending[self.held..self.held + take].copy_from_slice(&input[..take]);
            self.held += take;
            input = &input[take..];
            if self.held < BLOCK {
                return;
            }
            let block = self.pending;
            compress(&mut self.state, &block);
            self.held = 0;
        }
        let whole = input.len() / BLOCK * BLOCK;
        for block in input[..whole].chunks_exact(BLOCK) {
            compress(&mut self.state, block);
        }
        let rest = &input[whole..];
        self.pending[..rest.len()].copy_from_slice(rest);
        self.held = rest.len();
    }

    /// The digest of everything fed, leaving the hash ready to start over.
    pub(super) fn finish(&mut self) -> [u8; 32] {
        let bits = self.size.wrapping_mul(8);
        let mut tail = [0u8; 2 * BLOCK];
        tail[..self.held].copy_from_slice(&self.pending[..self.held]);
        tail[self.held] = 0x80;
        let used = if self.held + 9 > BLOCK {
            2 * BLOCK
        } else {
            BLOCK
        };
        tail[used - 8..used].copy_from_slice(&bits.to_be_bytes());
        for block in tail[..used].chunks_exact(BLOCK) {
            compress(&mut self.state, block);
        }
        let mut digest = [0u8; 32];
        for (bytes, word) in digest.chunks_exact_mut(4).zip(self.state) {
            bytes.copy_from_slice(&word.to_be_bytes());
        }
        *self = Sm3::default();
        digest
    }
}
