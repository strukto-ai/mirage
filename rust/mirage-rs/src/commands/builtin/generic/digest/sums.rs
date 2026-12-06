/// The generator POSIX names for `cksum`'s CRC.
const POLYNOMIAL: u32 = 0x04c1_1db7;

const TABLE: [u32; 256] = {
    let mut table = [0u32; 256];
    let mut index = 0;
    while index < 256 {
        let mut crc = (index as u32) << 24;
        let mut bit = 0;
        while bit < 8 {
            crc = if crc & 0x8000_0000 != 0 {
                (crc << 1) ^ POLYNOMIAL
            } else {
                crc << 1
            };
            bit += 1;
        }
        table[index] = crc;
        index += 1;
    }
    table
};

/// The POSIX `cksum` CRC: the bytes, then the length in as few bytes as
/// hold it, least significant first, and the remainder's complement.
#[derive(Default)]
pub(super) struct Crc {
    crc: u32,
    size: u64,
}

impl Crc {
    fn step(crc: u32, byte: u8) -> u32 {
        (crc << 8) ^ TABLE[usize::from((crc >> 24) as u8 ^ byte)]
    }

    pub(super) fn update(&mut self, input: &[u8]) {
        let mut crc = self.crc;
        for &byte in input {
            crc = Self::step(crc, byte);
        }
        self.crc = crc;
        self.size += input.len() as u64;
    }

    pub(super) fn sum(&self) -> (u32, u64) {
        let mut crc = self.crc;
        let mut size = self.size;
        while size > 0 {
            crc = Self::step(crc, size as u8);
            size >>= 8;
        }
        (!crc, self.size)
    }
}

/// The BSD 16-bit checksum: rotate right one bit, then add the byte.
#[derive(Default)]
pub(super) struct Bsd {
    sum: u16,
    size: u64,
}

impl Bsd {
    pub(super) fn update(&mut self, input: &[u8]) {
        let mut sum = self.sum;
        for &byte in input {
            sum = sum.rotate_right(1).wrapping_add(u16::from(byte));
        }
        self.sum = sum;
        self.size += input.len() as u64;
    }

    pub(super) fn sum(&self) -> (u16, u64) {
        (self.sum, self.size)
    }
}

/// The System V checksum: the bytes added up, folded to 16 bits.
#[derive(Default)]
pub(super) struct Sysv {
    total: u32,
    size: u64,
}

impl Sysv {
    pub(super) fn update(&mut self, input: &[u8]) {
        let mut total = self.total;
        for &byte in input {
            total = total.wrapping_add(u32::from(byte));
        }
        self.total = total;
        self.size += input.len() as u64;
    }

    pub(super) fn sum(&self) -> (u16, u64) {
        let folded = (self.total & 0xffff) + (self.total >> 16);
        (((folded & 0xffff) + (folded >> 16)) as u16, self.size)
    }
}

/// The blocks of `unit` bytes a file of `size` bytes takes, the last one
/// counted whole.
pub(super) fn blocks(size: u64, unit: u64) -> u64 {
    size.div_ceil(unit)
}
