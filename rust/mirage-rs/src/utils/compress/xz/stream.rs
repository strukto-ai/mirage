// Adapted from liblzma 5.8.1 (src/liblzma: common/common.c,
// common/stream_decoder.c, common/stream_decoder_mt.c,
// common/block_decoder.c, common/block_header_decoder.c,
// common/block_util.c, common/filter_flags_decoder.c,
// common/stream_flags_decoder.c, common/stream_flags_common.c,
// common/index.h, common/index_hash.c, common/vli_decoder.c,
// common/alone_decoder.c and common/lzip_decoder.c).
// https://github.com/tukaani-project/xz/tree/v5.8.1
// Licensed under 0BSD. See licenses/third_party/xz.txt.

use sha2::{Digest, Sha256};

use super::super::lzma::{self, LzDecoder, Props, Ret, UNKNOWN};
use super::check::CheckState;
use super::constants::{
    BACKWARD_SIZE_MAX, BLOCK_HEADER_SIZE_MAX, CHECK_SIZES, FOOTER_MAGIC, HEADER_SIZE,
    INDEX_INDICATOR, LZIP_MAGIC, MAGIC, UNPADDED_SIZE_MAX, UNPADDED_SIZE_MIN, VLI_MAX,
};
use super::filter::{Filter, Spec, is_valid};
use super::vli::{vli_part, vli_size, vli_whole};

const FILTER_RESERVED_START: u64 = 1 << 62;

/// The decoder flags xz passes (LZMA_CONCATENATED and LZMA_IGNORE_CHECK):
/// whether the streams or members after the first are read, and whether
/// integrity checks go unverified, which also leaves an unsupported one
/// unmentioned.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(in crate::utils::compress) struct Flags {
    pub(in crate::utils::compress) concatenated: bool,
    pub(in crate::utils::compress) ignore_check: bool,
}

pub(super) fn check_size(check: u8) -> usize {
    CHECK_SIZES[usize::from(check & 0x0F)]
}

fn is_check_supported(check: u8) -> bool {
    matches!(check, 0 | 1 | 4 | 10)
}

fn check_state(check: u8) -> CheckState {
    match check {
        1 => CheckState::Crc32(0),
        4 => CheckState::Crc64(0),
        10 => CheckState::Sha256(Box::default()),
        _ => CheckState::None,
    }
}

fn ceil4(value: u64) -> u64 {
    value.saturating_add(3) & !3
}

fn read32le(bytes: &[u8]) -> u32 {
    u32::from_le_bytes([bytes[0], bytes[1], bytes[2], bytes[3]])
}

fn read64le(bytes: &[u8]) -> u64 {
    let mut word = [0; 8];
    word.copy_from_slice(&bytes[..8]);
    u64::from_le_bytes(word)
}

fn bufcpy(input: &[u8], in_pos: &mut usize, out: &mut [u8], out_pos: &mut usize) {
    let count = (input.len() - *in_pos).min(out.len() - *out_pos);
    out[*out_pos..*out_pos + count].copy_from_slice(&input[*in_pos..*in_pos + count]);
    *in_pos += count;
    *out_pos += count;
}

fn stream_flags(bytes: &[u8]) -> Result<u8, Ret> {
    if bytes[0] != 0 || bytes[1] & 0xF0 != 0 {
        return Err(Ret::Options);
    }
    Ok(bytes[1] & 0x0F)
}

pub(super) fn stream_header(bytes: &[u8]) -> Result<u8, Ret> {
    if !bytes.starts_with(MAGIC) {
        return Err(Ret::Format);
    }
    if lzma::crc32(0, &bytes[6..8]) != read32le(&bytes[8..]) {
        return Err(Ret::Data);
    }
    stream_flags(&bytes[6..8])
}

pub(super) fn stream_footer(bytes: &[u8]) -> Result<(u8, u64), Ret> {
    if &bytes[10..12] != FOOTER_MAGIC {
        return Err(Ret::Format);
    }
    if lzma::crc32(0, &bytes[4..10]) != read32le(bytes) {
        return Err(Ret::Data);
    }
    let check = stream_flags(&bytes[8..10])?;
    Ok((check, (u64::from(read32le(&bytes[4..])) + 1) * 4))
}

fn index_size_unpadded(count: u64, list: u64) -> u64 {
    1 + vli_size(count) + list + 4
}

fn index_size(count: u64, list: u64) -> u64 {
    ceil4(index_size_unpadded(count, list))
}

/// A block header's fields.
pub(super) struct BlockInfo {
    pub(super) header_size: usize,
    pub(super) compressed: u64,
    pub(super) uncompressed: u64,
    pub(super) filters: Vec<Spec>,
}

/// liblzma's lzma_block_unpadded_size: zero for sizes no block has.
fn unpadded_size(header_size: usize, compressed: u64, check: u8) -> u64 {
    if (compressed > VLI_MAX && compressed != UNKNOWN) || compressed == 0 {
        return 0;
    }
    if compressed == UNKNOWN {
        return UNKNOWN;
    }
    let unpadded = compressed + header_size as u64 + check_size(check) as u64;
    if unpadded > UNPADDED_SIZE_MAX {
        0
    } else {
        unpadded
    }
}

pub(super) fn block_header(bytes: &[u8], check: u8) -> Result<BlockInfo, Ret> {
    let header_size = bytes.len();
    let fields = &bytes[..header_size - 4];
    if lzma::crc32(0, fields) != read32le(&bytes[header_size - 4..]) {
        return Err(Ret::Data);
    }
    if fields[1] & 0x3C != 0 {
        return Err(Ret::Options);
    }
    let mut pos = 2;
    let compressed = if fields[1] & 0x40 != 0 {
        let size = vli_whole(fields, &mut pos)?;
        if unpadded_size(header_size, size, check) == 0 {
            return Err(Ret::Data);
        }
        size
    } else {
        UNKNOWN
    };
    let uncompressed = if fields[1] & 0x80 != 0 {
        vli_whole(fields, &mut pos)?
    } else {
        UNKNOWN
    };
    let mut filters = Vec::new();
    for _ in 0..=(fields[1] & 3) {
        let id = vli_whole(fields, &mut pos)?;
        if id >= FILTER_RESERVED_START {
            return Err(Ret::Data);
        }
        let props_size = vli_whole(fields, &mut pos)?;
        if ((fields.len() - pos) as u64) < props_size {
            return Err(Ret::Data);
        }
        let props = &fields[pos..pos + props_size as usize];
        pos += props_size as usize;
        filters.push(Spec::decode(id, props)?);
    }
    if fields[pos..].iter().any(|byte| *byte != 0) {
        return Err(Ret::Options);
    }
    Ok(BlockInfo {
        header_size,
        compressed,
        uncompressed,
        filters,
    })
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum BlockSeq {
    Code,
    Padding,
    Check,
}

/// liblzma's block decoder: the filters, the padding and the check.
struct BlockDecoder {
    seq: BlockSeq,
    next: Filter,
    header_size: usize,
    declared_compressed: u64,
    declared_uncompressed: u64,
    check: u8,
    compressed: u64,
    uncompressed: u64,
    compressed_limit: u64,
    uncompressed_limit: u64,
    state: Option<CheckState>,
    computed: Vec<u8>,
    raw_check: [u8; 64],
    check_pos: usize,
    ignore_check: bool,
}

impl BlockDecoder {
    fn new(info: BlockInfo, check: u8, ignore_check: bool) -> Result<Self, Ret> {
        let next = Filter::chain(&info.filters)?;
        Ok(Self {
            seq: BlockSeq::Code,
            next,
            header_size: info.header_size,
            declared_compressed: info.compressed,
            declared_uncompressed: info.uncompressed,
            check,
            compressed: 0,
            uncompressed: 0,
            compressed_limit: if info.compressed == UNKNOWN {
                (VLI_MAX & !3) - info.header_size as u64 - check_size(check) as u64
            } else {
                info.compressed
            },
            uncompressed_limit: if info.uncompressed == UNKNOWN {
                VLI_MAX
            } else {
                info.uncompressed
            },
            state: (!ignore_check).then(|| check_state(check)),
            computed: Vec::new(),
            raw_check: [0; 64],
            check_pos: 0,
            ignore_check,
        })
    }

    fn unpadded(&self) -> u64 {
        self.declared_compressed + self.header_size as u64 + check_size(self.check) as u64
    }

    fn code(
        &mut self,
        input: &[u8],
        in_pos: &mut usize,
        out: &mut [u8],
        out_pos: &mut usize,
    ) -> Ret {
        if self.seq == BlockSeq::Code {
            let in_start = *in_pos;
            let out_start = *out_pos;
            let in_stop = *in_pos
                + ((input.len() - *in_pos) as u64).min(self.compressed_limit - self.compressed)
                    as usize;
            let out_stop = *out_pos
                + ((out.len() - *out_pos) as u64).min(self.uncompressed_limit - self.uncompressed)
                    as usize;
            let ret = self
                .next
                .code(&input[..in_stop], in_pos, &mut out[..out_stop], out_pos);
            self.compressed += (*in_pos - in_start) as u64;
            self.uncompressed += (*out_pos - out_start) as u64;
            if ret == Ret::Ok {
                let comp_done = self.compressed == self.declared_compressed;
                let uncomp_done = self.uncompressed == self.declared_uncompressed;
                if (comp_done && uncomp_done)
                    || (comp_done && *out_pos < out.len())
                    || (uncomp_done && *in_pos < input.len())
                {
                    return Ret::Data;
                }
            }
            if let Some(state) = self.state.as_mut() {
                state.update(&out[out_start..*out_pos]);
            }
            if ret != Ret::StreamEnd {
                return ret;
            }
            let valid = |size: u64, reference: u64| reference == UNKNOWN || reference == size;
            if !valid(self.compressed, self.declared_compressed)
                || !valid(self.uncompressed, self.declared_uncompressed)
            {
                return Ret::Data;
            }
            self.declared_compressed = self.compressed;
            self.declared_uncompressed = self.uncompressed;
            self.seq = BlockSeq::Padding;
        }
        if self.seq == BlockSeq::Padding {
            while self.compressed & 3 != 0 {
                let Some(&byte) = input.get(*in_pos) else {
                    return Ret::Ok;
                };
                self.compressed += 1;
                *in_pos += 1;
                if byte != 0 {
                    return Ret::Data;
                }
            }
            if self.check == 0 {
                return Ret::StreamEnd;
            }
            if let Some(state) = self.state.take() {
                self.computed = state.finish();
            }
            self.seq = BlockSeq::Check;
        }
        let size = check_size(self.check);
        bufcpy(
            input,
            in_pos,
            &mut self.raw_check[..size],
            &mut self.check_pos,
        );
        if self.check_pos < size {
            return Ret::Ok;
        }
        if !self.ignore_check
            && is_check_supported(self.check)
            && self.raw_check[..size] != self.computed[..]
        {
            return Ret::Data;
        }
        Ret::StreamEnd
    }
}

/// The running sums liblzma's index hash keeps of a stream's blocks.
#[derive(Default)]
struct HashInfo {
    blocks_size: u64,
    uncompressed_size: u64,
    count: u64,
    index_list_size: u64,
    hash: Sha256,
}

impl HashInfo {
    fn append(&mut self, unpadded: u64, uncompressed: u64) {
        self.blocks_size = self.blocks_size.saturating_add(ceil4(unpadded));
        self.uncompressed_size = self.uncompressed_size.saturating_add(uncompressed);
        self.index_list_size += vli_size(unpadded) + vli_size(uncompressed);
        self.count += 1;
        self.hash.update(unpadded.to_le_bytes());
        self.hash.update(uncompressed.to_le_bytes());
    }
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum IndexSeq {
    Block,
    Count,
    Unpadded,
    Uncompressed,
    PaddingInit,
    Padding,
    Crc32,
}

/// liblzma's index hash: the index read back against the blocks seen.
struct IndexHash {
    seq: IndexSeq,
    blocks: HashInfo,
    records: HashInfo,
    remaining: u64,
    unpadded: u64,
    uncompressed: u64,
    pos: usize,
    crc32: u32,
}

impl IndexHash {
    fn new() -> Self {
        Self {
            seq: IndexSeq::Block,
            blocks: HashInfo::default(),
            records: HashInfo::default(),
            remaining: 0,
            unpadded: 0,
            uncompressed: 0,
            pos: 0,
            crc32: 0,
        }
    }

    fn size(&self) -> u64 {
        index_size(self.blocks.count, self.blocks.index_list_size)
    }

    fn append(&mut self, unpadded: u64, uncompressed: u64) -> Ret {
        self.blocks.append(unpadded, uncompressed);
        let blocks = &self.blocks;
        let index = index_size(blocks.count, blocks.index_list_size);
        let stream = (HEADER_SIZE as u64 * 2)
            .saturating_add(blocks.blocks_size)
            .saturating_add(index);
        if blocks.blocks_size > VLI_MAX
            || blocks.uncompressed_size > VLI_MAX
            || index > BACKWARD_SIZE_MAX
            || stream > VLI_MAX
        {
            return Ret::Data;
        }
        Ret::Ok
    }

    fn decode(&mut self, input: &[u8], in_pos: &mut usize) -> Ret {
        let in_start = *in_pos;
        let mut ret = Ret::Ok;
        'out: while *in_pos < input.len() {
            match self.seq {
                IndexSeq::Block => {
                    let byte = input[*in_pos];
                    *in_pos += 1;
                    if byte != INDEX_INDICATOR {
                        return Ret::Data;
                    }
                    self.seq = IndexSeq::Count;
                }
                IndexSeq::Count => {
                    ret = vli_part(&mut self.remaining, &mut self.pos, input, in_pos);
                    if ret != Ret::StreamEnd {
                        break 'out;
                    }
                    if self.remaining != self.blocks.count {
                        return Ret::Data;
                    }
                    ret = Ret::Ok;
                    self.pos = 0;
                    self.seq = if self.remaining == 0 {
                        IndexSeq::PaddingInit
                    } else {
                        IndexSeq::Unpadded
                    };
                }
                IndexSeq::Unpadded | IndexSeq::Uncompressed => {
                    let unpadded = self.seq == IndexSeq::Unpadded;
                    let size = if unpadded {
                        &mut self.unpadded
                    } else {
                        &mut self.uncompressed
                    };
                    ret = vli_part(size, &mut self.pos, input, in_pos);
                    if ret != Ret::StreamEnd {
                        break 'out;
                    }
                    ret = Ret::Ok;
                    self.pos = 0;
                    if unpadded {
                        if !(UNPADDED_SIZE_MIN..=UNPADDED_SIZE_MAX).contains(&self.unpadded) {
                            return Ret::Data;
                        }
                        self.seq = IndexSeq::Uncompressed;
                    } else {
                        self.records.append(self.unpadded, self.uncompressed);
                        if self.blocks.blocks_size < self.records.blocks_size
                            || self.blocks.uncompressed_size < self.records.uncompressed_size
                            || self.blocks.index_list_size < self.records.index_list_size
                        {
                            return Ret::Data;
                        }
                        self.remaining -= 1;
                        self.seq = if self.remaining == 0 {
                            IndexSeq::PaddingInit
                        } else {
                            IndexSeq::Unpadded
                        };
                    }
                }
                IndexSeq::PaddingInit | IndexSeq::Padding => {
                    if self.seq == IndexSeq::PaddingInit {
                        let unpadded =
                            index_size_unpadded(self.records.count, self.records.index_list_size);
                        self.pos = (4u64.wrapping_sub(unpadded) & 3) as usize;
                        self.seq = IndexSeq::Padding;
                    }
                    if self.pos > 0 {
                        self.pos -= 1;
                        let byte = input[*in_pos];
                        *in_pos += 1;
                        if byte != 0 {
                            return Ret::Data;
                        }
                        continue;
                    }
                    if self.blocks.blocks_size != self.records.blocks_size
                        || self.blocks.uncompressed_size != self.records.uncompressed_size
                        || self.blocks.index_list_size != self.records.index_list_size
                        || self.blocks.hash.clone().finalize()
                            != self.records.hash.clone().finalize()
                    {
                        return Ret::Data;
                    }
                    self.crc32 = lzma::crc32(self.crc32, &input[in_start..*in_pos]);
                    self.seq = IndexSeq::Crc32;
                    return self.read_crc32(input, in_pos);
                }
                IndexSeq::Crc32 => return self.read_crc32(input, in_pos),
            }
        }
        if *in_pos > in_start {
            self.crc32 = lzma::crc32(self.crc32, &input[in_start..*in_pos]);
        }
        ret
    }

    fn read_crc32(&mut self, input: &[u8], in_pos: &mut usize) -> Ret {
        loop {
            let Some(&byte) = input.get(*in_pos) else {
                return Ret::Ok;
            };
            *in_pos += 1;
            if (self.crc32 >> (self.pos * 8)) as u8 != byte {
                return Ret::Data;
            }
            self.pos += 1;
            if self.pos == 4 {
                return Ret::StreamEnd;
            }
        }
    }
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum StreamSeq {
    StreamHeader,
    BlockHeader,
    BlockInit,
    BlockRun,
    Index,
    StreamFooter,
    StreamPadding,
}

/// liblzma's .xz decoder as xz runs it: concatenated streams unless
/// --single-stream, and told of a check it cannot verify unless
/// --ignore-check.
pub(super) struct StreamDecoder {
    flags: Flags,
    seq: StreamSeq,
    block: Option<Box<BlockDecoder>>,
    check: u8,
    index: IndexHash,
    first_stream: bool,
    pos: usize,
    header_size: usize,
    buffer: Vec<u8>,
}

impl StreamDecoder {
    pub(super) fn new(flags: Flags) -> Self {
        Self {
            flags,
            seq: StreamSeq::StreamHeader,
            block: None,
            check: 0,
            index: IndexHash::new(),
            first_stream: true,
            pos: 0,
            header_size: 0,
            buffer: vec![0; BLOCK_HEADER_SIZE_MAX],
        }
    }

    fn code(
        &mut self,
        input: &[u8],
        in_pos: &mut usize,
        out: &mut [u8],
        out_pos: &mut usize,
        finish: bool,
    ) -> Ret {
        loop {
            match self.seq {
                StreamSeq::StreamHeader => {
                    bufcpy(
                        input,
                        in_pos,
                        &mut self.buffer[..HEADER_SIZE],
                        &mut self.pos,
                    );
                    if self.pos < HEADER_SIZE {
                        return Ret::Ok;
                    }
                    self.pos = 0;
                    self.check = match stream_header(&self.buffer[..HEADER_SIZE]) {
                        Ok(check) => check,
                        Err(Ret::Format) if !self.first_stream => return Ret::Data,
                        Err(ret) => return ret,
                    };
                    self.first_stream = false;
                    self.seq = StreamSeq::BlockHeader;
                    if !self.flags.ignore_check && !is_check_supported(self.check) {
                        return Ret::UnsupportedCheck;
                    }
                }
                StreamSeq::BlockHeader => {
                    let Some(&first) = input.get(*in_pos) else {
                        return Ret::Ok;
                    };
                    if self.pos == 0 {
                        if first == INDEX_INDICATOR {
                            self.seq = StreamSeq::Index;
                            continue;
                        }
                        self.header_size = (usize::from(first) + 1) * 4;
                    }
                    bufcpy(
                        input,
                        in_pos,
                        &mut self.buffer[..self.header_size],
                        &mut self.pos,
                    );
                    if self.pos < self.header_size {
                        return Ret::Ok;
                    }
                    self.pos = 0;
                    self.seq = StreamSeq::BlockInit;
                }
                StreamSeq::BlockInit => {
                    let info = match block_header(&self.buffer[..self.header_size], self.check) {
                        Ok(info) => info,
                        Err(ret) => return ret,
                    };
                    if !is_valid(&info.filters) {
                        return Ret::Options;
                    }
                    match BlockDecoder::new(info, self.check, self.flags.ignore_check) {
                        Ok(block) => self.block = Some(Box::new(block)),
                        Err(ret) => return ret,
                    }
                    self.seq = StreamSeq::BlockRun;
                }
                StreamSeq::BlockRun => {
                    let Some(block) = self.block.as_mut() else {
                        return Ret::Data;
                    };
                    let ret = block.code(input, in_pos, out, out_pos);
                    if ret != Ret::StreamEnd {
                        return ret;
                    }
                    let (unpadded, uncompressed) = (block.unpadded(), block.declared_uncompressed);
                    let ret = self.index.append(unpadded, uncompressed);
                    if ret != Ret::Ok {
                        return ret;
                    }
                    self.seq = StreamSeq::BlockHeader;
                }
                StreamSeq::Index => {
                    if *in_pos >= input.len() {
                        return Ret::Ok;
                    }
                    let ret = self.index.decode(input, in_pos);
                    if ret != Ret::StreamEnd {
                        return ret;
                    }
                    self.seq = StreamSeq::StreamFooter;
                }
                StreamSeq::StreamFooter => {
                    bufcpy(
                        input,
                        in_pos,
                        &mut self.buffer[..HEADER_SIZE],
                        &mut self.pos,
                    );
                    if self.pos < HEADER_SIZE {
                        return Ret::Ok;
                    }
                    self.pos = 0;
                    let (check, backward_size) = match stream_footer(&self.buffer[..HEADER_SIZE]) {
                        Ok(footer) => footer,
                        Err(Ret::Format) => return Ret::Data,
                        Err(ret) => return ret,
                    };
                    if self.index.size() != backward_size || check != self.check {
                        return Ret::Data;
                    }
                    if !self.flags.concatenated {
                        return Ret::StreamEnd;
                    }
                    self.seq = StreamSeq::StreamPadding;
                }
                StreamSeq::StreamPadding => {
                    loop {
                        let Some(&byte) = input.get(*in_pos) else {
                            if !finish {
                                return Ret::Ok;
                            }
                            return if self.pos == 0 {
                                Ret::StreamEnd
                            } else {
                                Ret::Data
                            };
                        };
                        if byte != 0 {
                            break;
                        }
                        *in_pos += 1;
                        self.pos = (self.pos + 1) & 3;
                    }
                    if self.pos != 0 {
                        *in_pos += 1;
                        return Ret::Data;
                    }
                    self.index = IndexHash::new();
                    self.seq = StreamSeq::StreamHeader;
                }
            }
        }
    }
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum AloneSeq {
    Properties,
    DictionarySize,
    UncompressedSize,
    Code,
}

/// liblzma's .lzma decoder, its header taken as xz does once it has
/// recognized the file.
pub(super) struct AloneDecoder {
    seq: AloneSeq,
    pos: usize,
    props: Props,
    dict_size: u32,
    uncompressed: u64,
    next: Option<LzDecoder>,
}

impl AloneDecoder {
    pub(super) fn new() -> Self {
        Self {
            seq: AloneSeq::Properties,
            pos: 0,
            props: Props {
                lc: 0,
                lp: 0,
                pb: 0,
            },
            dict_size: 0,
            uncompressed: 0,
            next: None,
        }
    }

    fn code(
        &mut self,
        input: &[u8],
        in_pos: &mut usize,
        out: &mut [u8],
        out_pos: &mut usize,
    ) -> Ret {
        while *out_pos < out.len() && (self.seq == AloneSeq::Code || *in_pos < input.len()) {
            match self.seq {
                AloneSeq::Properties => {
                    let Some(props) = Props::decode(input[*in_pos]) else {
                        return Ret::Format;
                    };
                    self.props = props;
                    self.seq = AloneSeq::DictionarySize;
                    *in_pos += 1;
                }
                AloneSeq::DictionarySize => {
                    self.dict_size |= u32::from(input[*in_pos]) << (self.pos * 8);
                    self.pos += 1;
                    if self.pos == 4 {
                        self.pos = 0;
                        self.seq = AloneSeq::UncompressedSize;
                    }
                    *in_pos += 1;
                }
                AloneSeq::UncompressedSize => {
                    self.uncompressed |= u64::from(input[*in_pos]) << (self.pos * 8);
                    *in_pos += 1;
                    self.pos += 1;
                    if self.pos < 8 {
                        continue;
                    }
                    self.next = Some(LzDecoder::lzma1(
                        self.props,
                        self.dict_size,
                        self.uncompressed,
                        true,
                    ));
                    self.pos = 0;
                    self.seq = AloneSeq::Code;
                }
                AloneSeq::Code => {
                    return match self.next.as_mut() {
                        Some(next) => next.code(input, in_pos, out, out_pos),
                        None => Ret::Data,
                    };
                }
            }
        }
        Ret::Ok
    }
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum LzipSeq {
    IdString,
    Version,
    DictSize,
    LzmaStream,
    MemberFooter,
}

/// liblzma's .lz decoder: members one after another unless
/// --single-stream, and whatever follows the last left alone.
pub(super) struct LzipDecoder {
    flags: Flags,
    seq: LzipSeq,
    version: u8,
    crc32: u32,
    uncompressed: u64,
    member_size: u64,
    first_member: bool,
    pos: usize,
    buffer: [u8; 20],
    next: Option<LzDecoder>,
}

impl LzipDecoder {
    pub(super) fn new(flags: Flags) -> Self {
        Self {
            flags,
            seq: LzipSeq::IdString,
            version: 0,
            crc32: 0,
            uncompressed: 0,
            member_size: 0,
            first_member: true,
            pos: 0,
            buffer: [0; 20],
            next: None,
        }
    }

    fn code(
        &mut self,
        input: &[u8],
        in_pos: &mut usize,
        out: &mut [u8],
        out_pos: &mut usize,
        finish: bool,
    ) -> Ret {
        loop {
            match self.seq {
                LzipSeq::IdString => {
                    while self.pos < LZIP_MAGIC.len() {
                        let Some(&byte) = input.get(*in_pos) else {
                            return if !self.first_member && finish {
                                Ret::StreamEnd
                            } else {
                                Ret::Ok
                            };
                        };
                        if byte != LZIP_MAGIC[self.pos] {
                            return if self.first_member {
                                Ret::Format
                            } else {
                                Ret::StreamEnd
                            };
                        }
                        *in_pos += 1;
                        self.pos += 1;
                    }
                    self.pos = 0;
                    self.crc32 = 0;
                    self.uncompressed = 0;
                    self.member_size = LZIP_MAGIC.len() as u64;
                    self.seq = LzipSeq::Version;
                }
                LzipSeq::Version => {
                    let Some(&version) = input.get(*in_pos) else {
                        return Ret::Ok;
                    };
                    *in_pos += 1;
                    self.version = version;
                    if version > 1 {
                        return Ret::Options;
                    }
                    self.member_size += 1;
                    self.seq = LzipSeq::DictSize;
                }
                LzipSeq::DictSize => {
                    let Some(&ds) = input.get(*in_pos) else {
                        return Ret::Ok;
                    };
                    *in_pos += 1;
                    self.member_size += 1;
                    let b2log = u32::from(ds & 0x1F);
                    let fracnum = u32::from(ds >> 5);
                    if !(12..=29).contains(&b2log) || (b2log == 12 && fracnum > 0) {
                        return Ret::Data;
                    }
                    let dict_size = (1u32 << b2log) - (fracnum << (b2log - 4));
                    let props = Props {
                        lc: 3,
                        lp: 0,
                        pb: 2,
                    };
                    self.next = Some(LzDecoder::lzma1(props, dict_size, UNKNOWN, true));
                    self.crc32 = 0;
                    self.seq = LzipSeq::LzmaStream;
                }
                LzipSeq::LzmaStream => {
                    let Some(next) = self.next.as_mut() else {
                        return Ret::Data;
                    };
                    let in_start = *in_pos;
                    let out_start = *out_pos;
                    let ret = next.code(input, in_pos, out, out_pos);
                    self.member_size += (*in_pos - in_start) as u64;
                    self.uncompressed += (*out_pos - out_start) as u64;
                    if !self.flags.ignore_check {
                        self.crc32 = lzma::crc32(self.crc32, &out[out_start..*out_pos]);
                    }
                    if ret != Ret::StreamEnd {
                        return ret;
                    }
                    self.seq = LzipSeq::MemberFooter;
                }
                LzipSeq::MemberFooter => {
                    let footer_size = if self.version == 0 { 12 } else { 20 };
                    bufcpy(
                        input,
                        in_pos,
                        &mut self.buffer[..footer_size],
                        &mut self.pos,
                    );
                    if self.pos < footer_size {
                        return Ret::Ok;
                    }
                    self.pos = 0;
                    self.member_size += footer_size as u64;
                    if (!self.flags.ignore_check && self.crc32 != read32le(&self.buffer))
                        || self.uncompressed != read64le(&self.buffer[4..])
                        || (self.version > 0 && self.member_size != read64le(&self.buffer[12..]))
                    {
                        return Ret::Data;
                    }
                    if !self.flags.concatenated {
                        return Ret::StreamEnd;
                    }
                    self.first_member = false;
                    self.seq = LzipSeq::IdString;
                }
            }
        }
    }
}

/// The decoders xz starts, by the format it recognized.
pub(super) enum Coder {
    Stream(Box<StreamDecoder>),
    Alone(Box<AloneDecoder>),
    Lzip(Box<LzipDecoder>),
    Raw(Filter),
}

/// liblzma's lzma_stream as xz drives it: a call that moves nothing
/// twice running is a buffer error, and a stream that ended stays ended.
pub(super) struct Strm {
    coder: Coder,
    allow_buf_error: bool,
    ended: bool,
    pub(super) total_in: u64,
}

impl Strm {
    pub(super) fn new(coder: Coder) -> Self {
        Self {
            coder,
            allow_buf_error: false,
            ended: false,
            total_in: 0,
        }
    }

    /// lzma_code: what the call came to, and the input it took and the
    /// output it made.
    pub(super) fn code(
        &mut self,
        input: &[u8],
        out: &mut [u8],
        finish: bool,
    ) -> (Ret, usize, usize) {
        if self.ended {
            return (Ret::StreamEnd, 0, 0);
        }
        let mut in_pos = 0;
        let mut out_pos = 0;
        let ret = match &mut self.coder {
            Coder::Stream(coder) => coder.code(input, &mut in_pos, out, &mut out_pos, finish),
            Coder::Alone(coder) => coder.code(input, &mut in_pos, out, &mut out_pos),
            Coder::Lzip(coder) => coder.code(input, &mut in_pos, out, &mut out_pos, finish),
            Coder::Raw(coder) => coder.code(input, &mut in_pos, out, &mut out_pos),
        };
        self.total_in += in_pos as u64;
        let ret = match ret {
            Ret::Ok if in_pos == 0 && out_pos == 0 => {
                if self.allow_buf_error {
                    Ret::Buf
                } else {
                    self.allow_buf_error = true;
                    Ret::Ok
                }
            }
            Ret::Ok | Ret::UnsupportedCheck => {
                self.allow_buf_error = false;
                ret
            }
            Ret::StreamEnd => {
                self.ended = true;
                self.allow_buf_error = false;
                ret
            }
            _ => ret,
        };
        (ret, in_pos, out_pos)
    }
}
