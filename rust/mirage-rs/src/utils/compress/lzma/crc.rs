// Adapted from liblzma 5.8.1 (src/liblzma/check: crc32_tablegen.c,
// crc64_tablegen.c, crc32_small.c and crc64_small.c).
// https://github.com/tukaani-project/xz/tree/v5.8.1
// Licensed under 0BSD. See licenses/third_party/xz.txt.

pub(super) const CRC32: [u32; 256] = crc_table32();
const CRC64: [u64; 256] = crc_table64();

const fn crc_table32() -> [u32; 256] {
    let mut table = [0u32; 256];
    let mut i = 0;
    while i < 256 {
        let mut value = i as u32;
        let mut bit = 0;
        while bit < 8 {
            value = if value & 1 == 1 {
                (value >> 1) ^ 0xEDB8_8320
            } else {
                value >> 1
            };
            bit += 1;
        }
        table[i] = value;
        i += 1;
    }
    table
}

const fn crc_table64() -> [u64; 256] {
    let mut table = [0u64; 256];
    let mut i = 0;
    while i < 256 {
        let mut value = i as u64;
        let mut bit = 0;
        while bit < 8 {
            value = if value & 1 == 1 {
                (value >> 1) ^ 0xC96C_5795_D787_0F42
            } else {
                value >> 1
            };
            bit += 1;
        }
        table[i] = value;
        i += 1;
    }
    table
}

/// CRC32 (IEEE 802.3), continued from `crc`, 0 to start.
pub(in crate::utils::compress) fn crc32(crc: u32, data: &[u8]) -> u32 {
    let mut crc = !crc;
    for &byte in data {
        crc = CRC32[((crc ^ byte as u32) & 0xFF) as usize] ^ (crc >> 8);
    }
    !crc
}

/// CRC64 (ECMA-182), continued from `crc`, 0 to start.
pub(in crate::utils::compress) fn crc64(crc: u64, data: &[u8]) -> u64 {
    let mut crc = !crc;
    for &byte in data {
        crc = CRC64[((crc ^ byte as u64) & 0xFF) as usize] ^ (crc >> 8);
    }
    !crc
}
