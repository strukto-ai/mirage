// Adapted from liblzma 5.8.1 (src/liblzma: common/stream_flags_common.c,
// common/lzip_decoder.c, common/index.h, common/index_decoder.c,
// check/check.c, api/lzma/vli.h, api/lzma/block.h and
// api/lzma/stream_flags.h).
// https://github.com/tukaani-project/xz/tree/v5.8.1
// Licensed under 0BSD. See licenses/third_party/xz.txt.

pub(super) const MAGIC: &[u8] = b"\xfd7zXZ\0";
pub(super) const LZIP_MAGIC: &[u8] = b"LZIP";
pub(super) const FOOTER_MAGIC: &[u8] = b"YZ";
pub(super) const HEADER_SIZE: usize = 12;
pub(super) const VLI_MAX: u64 = u64::MAX / 2;
pub(super) const UNPADDED_SIZE_MIN: u64 = 5;
pub(super) const UNPADDED_SIZE_MAX: u64 = VLI_MAX & !3;
pub(super) const BACKWARD_SIZE_MAX: u64 = 1 << 34;
pub(super) const BLOCK_HEADER_SIZE_MAX: usize = 1024;
pub(super) const INDEX_INDICATOR: u8 = 0;
pub(super) const CHECK_SIZES: [usize; 16] =
    [0, 4, 4, 4, 8, 8, 8, 16, 16, 16, 32, 32, 32, 64, 64, 64];
