// Adapted from liblzma 5.8.1 (src/liblzma/common: vli_encoder.c,
// vli_decoder.c and vli_size.c).
// https://github.com/tukaani-project/xz/tree/v5.8.1
// Licensed under 0BSD. See licenses/third_party/xz.txt.

use super::super::lzma::Ret;

const VLI_BYTES_MAX: usize = 9;

pub(super) fn vli(value: u64, out: &mut Vec<u8>) {
    let mut value = value;
    while value >= 0x80 {
        out.push((value as u8) | 0x80);
        value >>= 7;
    }
    out.push(value as u8);
}

pub(super) fn vli_size(value: u64) -> u64 {
    let mut size = 1;
    let mut value = value >> 7;
    while value != 0 {
        size += 1;
        value >>= 7;
    }
    size
}

/// liblzma's lzma_vli_decode called once on a whole field: Data for one
/// cut short, overlong or padded with a zero byte.
pub(super) fn vli_whole(input: &[u8], in_pos: &mut usize) -> Result<u64, Ret> {
    let mut value = 0u64;
    let mut count = 0;
    loop {
        let Some(&byte) = input.get(*in_pos) else {
            return Err(Ret::Data);
        };
        *in_pos += 1;
        value += u64::from(byte & 0x7F) << (count * 7);
        count += 1;
        if byte & 0x80 == 0 {
            return if byte == 0 && count > 1 {
                Err(Ret::Data)
            } else {
                Ok(value)
            };
        }
        if count == VLI_BYTES_MAX {
            return Err(Ret::Data);
        }
    }
}

/// liblzma's lzma_vli_decode resumed across calls: Ok for more input,
/// StreamEnd at the field's end.
pub(super) fn vli_part(value: &mut u64, at: &mut usize, input: &[u8], in_pos: &mut usize) -> Ret {
    if *at == 0 {
        *value = 0;
    }
    while let Some(&byte) = input.get(*in_pos) {
        *in_pos += 1;
        *value += u64::from(byte & 0x7F) << (*at * 7);
        *at += 1;
        if byte & 0x80 == 0 {
            return if byte == 0 && *at > 1 {
                Ret::Data
            } else {
                Ret::StreamEnd
            };
        }
        if *at == VLI_BYTES_MAX {
            return Ret::Data;
        }
    }
    Ret::Ok
}
