// Adapted from liblzma 5.8.1 (src/liblzma/check: check.h and check.c).
// https://github.com/tukaani-project/xz/tree/v5.8.1
// Licensed under 0BSD. See licenses/third_party/xz.txt.

use serde::Deserialize;
use sha2::{Digest, Sha256};

use super::super::lzma;

/// The integrity check an .xz stream ends each block with.
#[derive(Clone, Copy, Deserialize, PartialEq, Eq, Debug)]
#[serde(rename_all = "snake_case")]
pub(in crate::utils::compress) enum Check {
    None,
    Crc32,
    Crc64,
    Sha256,
}

impl Check {
    pub(super) fn id(self) -> u8 {
        match self {
            Self::None => 0,
            Self::Crc32 => 1,
            Self::Crc64 => 4,
            Self::Sha256 => 10,
        }
    }

    pub(super) fn size(self) -> u64 {
        match self {
            Self::None => 0,
            Self::Crc32 => 4,
            Self::Crc64 => 8,
            Self::Sha256 => 32,
        }
    }

    pub(super) fn start(self) -> CheckState {
        match self {
            Self::None => CheckState::None,
            Self::Crc32 => CheckState::Crc32(0),
            Self::Crc64 => CheckState::Crc64(0),
            Self::Sha256 => CheckState::Sha256(Box::default()),
        }
    }
}

pub(super) enum CheckState {
    None,
    Crc32(u32),
    Crc64(u64),
    Sha256(Box<Sha256>),
}

impl CheckState {
    pub(super) fn update(&mut self, data: &[u8]) {
        match self {
            Self::None => {}
            Self::Crc32(crc) => *crc = lzma::crc32(*crc, data),
            Self::Crc64(crc) => *crc = lzma::crc64(*crc, data),
            Self::Sha256(hasher) => hasher.update(data),
        }
    }

    pub(super) fn finish(self) -> Vec<u8> {
        match self {
            Self::None => Vec::new(),
            Self::Crc32(crc) => crc.to_le_bytes().to_vec(),
            Self::Crc64(crc) => crc.to_le_bytes().to_vec(),
            Self::Sha256(hasher) => hasher.finalize().to_vec(),
        }
    }
}
