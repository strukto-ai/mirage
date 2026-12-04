// Adapted from liblzma 5.8.1 (src/liblzma/rangecoder: range_common.h,
// range_encoder.h, price.h and the table price_tablegen.c computes).
// https://github.com/tukaani-project/xz/tree/v5.8.1
// Licensed under 0BSD. See licenses/third_party/xz.txt.

const MODEL_BITS: u32 = 11;
const MODEL_TOTAL: u32 = 1 << MODEL_BITS;
const MOVE_BITS: u32 = 5;
const TOP: u32 = 1 << 24;
const REDUCING_BITS: u32 = 4;
const PRICE_SHIFT_BITS: u32 = 4;

pub(super) const INFINITY_PRICE: u32 = 1 << 30;
pub(super) const PROBABILITY_START: u16 = (MODEL_TOTAL >> 1) as u16;

const PRICES: [u8; (MODEL_TOTAL >> REDUCING_BITS) as usize] = prices();

/// The cost of coding a bit, in sixteenths of a bit, for each band of a
/// probability: the band's middle squared four times over, counting the
/// halvings that keep it under 2^16.
const fn prices() -> [u8; (MODEL_TOTAL >> REDUCING_BITS) as usize] {
    let mut table = [0u8; (MODEL_TOTAL >> REDUCING_BITS) as usize];
    let mut i = (1 << REDUCING_BITS) / 2;
    while i < MODEL_TOTAL {
        let mut w = i;
        let mut bits = 0;
        let mut round = 0;
        while round < PRICE_SHIFT_BITS {
            w *= w;
            bits <<= 1;
            while w >= 1 << 16 {
                w >>= 1;
                bits += 1;
            }
            round += 1;
        }
        table[(i >> REDUCING_BITS) as usize] = ((MODEL_BITS << PRICE_SHIFT_BITS) - 15 - bits) as u8;
        i += 1 << REDUCING_BITS;
    }
    table
}

pub(super) fn bit_price(probability: u16, bit: u32) -> u32 {
    let flip = 0u32.wrapping_sub(bit) & (MODEL_TOTAL - 1);
    PRICES[((probability as u32 ^ flip) >> REDUCING_BITS) as usize] as u32
}

pub(super) fn bit_0_price(probability: u16) -> u32 {
    PRICES[(probability as u32 >> REDUCING_BITS) as usize] as u32
}

pub(super) fn bit_1_price(probability: u16) -> u32 {
    PRICES[((probability as u32 ^ (MODEL_TOTAL - 1)) >> REDUCING_BITS) as usize] as u32
}

pub(super) fn tree_price(probabilities: &[u16], levels: u32, symbol: u32) -> u32 {
    let mut price = 0;
    let mut symbol = symbol + (1 << levels);
    loop {
        let bit = symbol & 1;
        symbol >>= 1;
        price += bit_price(probabilities[symbol as usize], bit);
        if symbol == 1 {
            return price;
        }
    }
}

pub(super) fn reverse_tree_price(probabilities: &[u16], levels: u32, symbol: u32) -> u32 {
    let mut price = 0;
    let mut index = 1;
    let mut symbol = symbol;
    for _ in 0..levels {
        let bit = symbol & 1;
        symbol >>= 1;
        price += bit_price(probabilities[index], bit);
        index = (index << 1) + bit as usize;
    }
    price
}

pub(super) fn direct_price(bits: u32) -> u32 {
    bits << PRICE_SHIFT_BITS
}

/// LZMA's range encoder, writing its bytes straight to `out`. A bit is
/// normalized for before it is coded, never after, so `out` and `pending`
/// read between symbols as liblzma's queued coder leaves them.
pub(super) struct RangeEncoder {
    low: u64,
    cache_size: u64,
    range: u32,
    cache: u8,
    pub(super) out: Vec<u8>,
}

impl RangeEncoder {
    pub(super) fn new() -> Self {
        Self {
            low: 0,
            cache_size: 1,
            range: u32::MAX,
            cache: 0,
            out: Vec::new(),
        }
    }

    pub(super) fn reset(&mut self) {
        self.low = 0;
        self.cache_size = 1;
        self.range = u32::MAX;
        self.cache = 0;
    }

    fn shift_low(&mut self) {
        if (self.low as u32) < 0xFF00_0000 || (self.low >> 32) != 0 {
            loop {
                self.out
                    .push(self.cache.wrapping_add((self.low >> 32) as u8));
                self.cache = 0xFF;
                self.cache_size -= 1;
                if self.cache_size == 0 {
                    break;
                }
            }
            self.cache = ((self.low >> 24) & 0xFF) as u8;
        }
        self.cache_size += 1;
        self.low = (self.low & 0x00FF_FFFF) << 8;
    }

    fn normalize(&mut self) {
        if self.range < TOP {
            self.shift_low();
            self.range <<= 8;
        }
    }

    pub(super) fn bit(&mut self, probability: &mut u16, bit: u32) {
        self.normalize();
        let p = *probability as u32;
        if bit == 0 {
            self.range = (self.range >> MODEL_BITS) * p;
            *probability = (p + ((MODEL_TOTAL - p) >> MOVE_BITS)) as u16;
        } else {
            let bound = p * (self.range >> MODEL_BITS);
            self.low += bound as u64;
            self.range -= bound;
            *probability = (p - (p >> MOVE_BITS)) as u16;
        }
    }

    pub(super) fn tree(&mut self, probabilities: &mut [u16], levels: u32, symbol: u32) {
        let mut index = 1;
        for level in (0..levels).rev() {
            let bit = (symbol >> level) & 1;
            self.bit(&mut probabilities[index], bit);
            index = (index << 1) + bit as usize;
        }
    }

    pub(super) fn reverse_tree(&mut self, probabilities: &mut [u16], levels: u32, symbol: u32) {
        let mut index = 1;
        let mut symbol = symbol;
        for _ in 0..levels {
            let bit = symbol & 1;
            symbol >>= 1;
            self.bit(&mut probabilities[index], bit);
            index = (index << 1) + bit as usize;
        }
    }

    pub(super) fn direct(&mut self, value: u32, bits: u32) {
        for bit in (0..bits).rev() {
            self.normalize();
            self.range >>= 1;
            if (value >> bit) & 1 == 1 {
                self.low += self.range as u64;
            }
        }
    }

    /// Writes out what the coder still holds and starts it afresh, the
    /// end of an LZMA stream or LZMA2 chunk.
    pub(super) fn flush(&mut self) {
        self.normalize();
        self.range = u32::MAX;
        for _ in 0..5 {
            self.shift_low();
        }
        self.reset();
    }

    /// The most bytes a flush could still add.
    pub(super) fn pending(&self) -> u64 {
        self.cache_size + 5 - 1
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn an_even_bit_costs_one_bit_and_a_likelier_one_less() {
        assert_eq!(bit_0_price(1024), 16, "sixteen sixteenths at even odds");
        assert_eq!(
            bit_1_price(1024),
            17,
            "a one reads the band just under even"
        );
        assert_eq!(bit_0_price(8), 128, "the rarest band costs eight bits");
        assert_eq!(bit_0_price(2040), 1);
        assert!(PRICES.windows(2).all(|pair| pair[0] >= pair[1]));
    }

    #[test]
    fn coded_bits_decode_back() {
        let mut encoder = RangeEncoder::new();
        let mut probabilities = [PROBABILITY_START; 256];
        for symbol in [0u32, 255, 7, 128, 128, 128] {
            encoder.tree(&mut probabilities, 8, symbol);
        }
        encoder.direct(0b1011, 4);
        encoder.flush();
        let mut code = u32::from_be_bytes(encoder.out[1..5].try_into().unwrap());
        let mut range = u32::MAX;
        let mut at = 5;
        let mut probabilities = [PROBABILITY_START; 256];
        let next = |code: &mut u32, range: &mut u32, at: &mut usize| {
            if *range < TOP {
                *range <<= 8;
                *code = (*code << 8) | encoder.out[*at] as u32;
                *at += 1;
            }
        };
        let mut symbols = Vec::new();
        for _ in 0..6 {
            let mut index = 1usize;
            for _ in 0..8 {
                next(&mut code, &mut range, &mut at);
                let p = probabilities[index] as u32;
                let bound = (range >> MODEL_BITS) * p;
                if code < bound {
                    range = bound;
                    probabilities[index] = (p + ((MODEL_TOTAL - p) >> MOVE_BITS)) as u16;
                    index <<= 1;
                } else {
                    code -= bound;
                    range -= bound;
                    probabilities[index] = (p - (p >> MOVE_BITS)) as u16;
                    index = (index << 1) + 1;
                }
            }
            symbols.push(index as u32 - 256);
        }
        let mut direct = 0;
        for _ in 0..4 {
            next(&mut code, &mut range, &mut at);
            range >>= 1;
            let bit = u32::from(code >= range);
            code -= range * bit;
            direct = (direct << 1) | bit;
        }
        assert_eq!(symbols, [0, 255, 7, 128, 128, 128]);
        assert_eq!(direct, 0b1011);
    }
}
