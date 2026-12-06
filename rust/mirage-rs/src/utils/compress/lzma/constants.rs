// Adapted from liblzma 5.8.1 (src/liblzma: common/common.h,
// lzma/lzma_common.h and lzma/lzma2_encoder.h).
// https://github.com/tukaani-project/xz/tree/v5.8.1
// Licensed under 0BSD. See licenses/third_party/xz.txt.

pub(in crate::utils::compress) const MATCH_LEN_MAX: u32 = 273;
pub(in crate::utils::compress) const CHUNK_MAX: u32 = 1 << 16;
/// What liblzma 5.8.1 adds to every filter chain's count, for the
/// container's coders and its own overhead.
pub(in crate::utils::compress) const MEMUSAGE_BASE: u64 = 1 << 15;
