use bzip2::{Action, Compress, Compression, Status};

use super::crc::{Randomiser, update_crc};
use super::{Decoder, ENDS, Encoder, INTEGRITY, Notes, Pack, RawStream, TRAILING, Unpack};

#[derive(Default)]
struct Account {
    said: Vec<(u64, String)>,
    writes: Vec<usize>,
}

impl Account {
    fn take(&mut self, notes: Notes) {
        for (size, count) in notes.writes {
            self.writes.extend(std::iter::repeat_n(size, count));
        }
        for (at, text) in notes.said {
            match self.said.last_mut() {
                Some((last, said)) if *last == at => said.push_str(&text),
                _ => self.said.push((at, text)),
            }
        }
    }

    fn trace(&self) -> String {
        self.said.iter().map(|(_, text)| text.as_str()).collect()
    }

    fn offsets(&self) -> Vec<u64> {
        self.said.iter().map(|(at, _)| *at).collect()
    }
}

fn encode(data: &[u8], level: i32, verbosity: i32, width: usize) -> (Vec<u8>, String) {
    let (out, account) = encode_noted(data, level, verbosity, width);
    (out, account.trace())
}

fn encode_noted(data: &[u8], level: i32, verbosity: i32, width: usize) -> (Vec<u8>, Account) {
    let mut encoder = Encoder::new(level, verbosity);
    let mut account = Account::default();
    let mut window = vec![0; width];
    let mut out = Vec::new();
    for chunk in data.chunks(5000) {
        let mut at = 0;
        loop {
            let step = encoder.pack(&chunk[at..], &mut window, false).unwrap();
            account.take(encoder.take_notes());
            out.extend_from_slice(&window[..step.produced]);
            at += step.consumed;
            if at == chunk.len() && step.produced < width {
                break;
            }
        }
    }
    loop {
        let step = encoder.pack(&[], &mut window, true).unwrap();
        account.take(encoder.take_notes());
        out.extend_from_slice(&window[..step.produced]);
        if step.ended {
            break;
        }
    }
    (out, account)
}

fn library(data: &[u8], level: u32) -> Vec<u8> {
    let mut stream = Compress::new(Compression::new(level), 0);
    let mut out = Vec::with_capacity(data.len() + 1024);
    let mut at = 0;
    while at < data.len() {
        let before = stream.total_in();
        stream
            .compress_vec(&data[at..], &mut out, Action::Run)
            .unwrap();
        at += (stream.total_in() - before) as usize;
        out.reserve(64 * 1024);
    }
    loop {
        out.reserve(64 * 1024);
        if stream.compress_vec(&[], &mut out, Action::Finish).unwrap() == Status::StreamEnd {
            return out;
        }
    }
}

struct Decoded {
    data: Vec<u8>,
    failure: Option<String>,
    status: Option<i32>,
    trace: String,
    account: Account,
}

fn decode(data: &[u8], verbosity: i32, chunk: usize, width: usize) -> Decoded {
    let mut decoder = Decoder::new(verbosity);
    let mut window = vec![0; width];
    let mut out = Vec::new();
    let chunks: Vec<&[u8]> = data.chunks(chunk).collect();
    let last = chunks.len().saturating_sub(1);
    let mut failure = None;
    let mut status = None;
    let mut account = Account::default();
    'feed: for (index, piece) in chunks.iter().copied().chain([&[][..]]).enumerate() {
        let eof = index > last;
        let mut piece = piece;
        loop {
            let step = decoder.unpack(piece, &mut window, eof);
            account.take(decoder.take_notes());
            out.extend_from_slice(&window[..step.produced]);
            piece = &piece[step.consumed..];
            if let Some(failed) = step.failure {
                failure = Some(failed.reasons.concat());
                status = Some(failed.exit_code);
                break 'feed;
            }
            if step.ended || (piece.is_empty() && step.produced < width) {
                break;
            }
        }
    }
    Decoded {
        data: out,
        failure,
        status,
        trace: account.trace(),
        account,
    }
}

fn noise(len: usize, mut seed: u64) -> Vec<u8> {
    (0..len)
        .map(|_| {
            seed ^= seed << 13;
            seed ^= seed >> 7;
            seed ^= seed << 17;
            (seed >> 24) as u8
        })
        .collect()
}

fn seq_text(last: u32) -> Vec<u8> {
    (1..=last)
        .flat_map(|n| format!("{n}\n").into_bytes())
        .collect()
}

fn runs() -> Vec<u8> {
    (0..1200u32)
        .flat_map(|at| std::iter::repeat_n((at % 7) as u8 + b'a', (at % 300 + 1) as usize))
        .collect()
}

fn samples() -> Vec<(Vec<u8>, u32)> {
    let full = noise(99_982, 7);
    vec![
        (Vec::new(), 9),
        (b"hello\n".to_vec(), 9),
        (b"aaaaaaaaaa\n".to_vec(), 9),
        (vec![0; 300_000], 1),
        (b"abcd\n".repeat(50_000), 2),
        (noise(250_000, 3), 9),
        (runs(), 1),
        (full[..99_981].to_vec(), 1),
        (full.clone(), 1),
        ([&full[..], b"x"].concat(), 1),
        (seq_text(100_000), 1),
        (seq_text(100_000), 9),
    ]
}

#[test]
fn the_encoder_writes_the_bytes_libbzip2_writes() {
    for (data, level) in samples() {
        let (ours, _) = encode(&data, level as i32, 0, 4096);
        assert!(
            ours == library(&data, level),
            "{} bytes at -{level}",
            data.len()
        );
    }
    let (narrow, _) = encode(b"hello\n", 9, 0, 1);
    assert_eq!(narrow, library(b"hello\n", 9));
}

#[test]
fn the_decoder_reads_what_libbzip2_writes() {
    for (data, level) in samples() {
        let packed = library(&data, level);
        let whole = decode(&packed, 0, 16 * 1024, 4096);
        assert!(
            whole.data == data && whole.failure.is_none(),
            "{} bytes",
            data.len()
        );
    }
    let packed = library(&runs(), 1);
    let dribbled = decode(&packed, 0, 1, 7);
    assert!(dribbled.data == runs() && dribbled.failure.is_none());
}

#[test]
fn a_compressing_trace_is_libbzip2s() {
    let (_, trace) = encode(b"hello\n", 9, 4, 4096);
    assert_eq!(
        trace,
        "    block 1: crc = 0xc1c080e2, combined CRC = 0xc1c080e2, size = 6\n        bucket sorting ...\n        depth      1 has      2 unresolved strings\n        depth      2 has      0 unresolved strings\n        reconstructing block ...\n      6 in block, 7 after MTF & 1-2 coding, 5+2 syms in use\n      initial group 2, [0 .. 4], has 4 syms (57.1%)\n      initial group 1, [5 .. 6], has 3 syms (42.9%)\n      pass 1: size is 5, grp uses are 0 1 \n      pass 2: size is 2, grp uses are 0 1 \n      pass 3: size is 2, grp uses are 0 1 \n      pass 4: size is 2, grp uses are 0 1 \n      bytes: mapping 9, selectors 2, code lengths 4, codes 2\n    final combined CRC = 0xc1c080e2\n   "
    );
    let (_, trace) = encode(&seq_text(100_000), 1, 2, 4096);
    assert_eq!(
        trace,
        "    block 1: crc = 0xe9c1b4bd, combined CRC = 0xe9c1b4bd, size = 99981\n    block 2: crc = 0xda4cae21, combined CRC = 0x09cfc75a, size = 99981\n    block 3: crc = 0x08218dc2, combined CRC = 0x1bbe0376, size = 99981\n    block 4: crc = 0xbe9c2fcf, combined CRC = 0x89e02923, size = 99981\n    block 5: crc = 0xfbc1335c, combined CRC = 0xe801611b, size = 99981\n    block 6: crc = 0x1d6bf69f, combined CRC = 0xcd6934a8, size = 89161\n    final combined CRC = 0xcd6934a8\n   "
    );
    let (_, trace) = encode(&seq_text(100_000), 9, 3, 4096);
    assert_eq!(
        trace,
        "    block 1: crc = 0xb540ba5f, combined CRC = 0xb540ba5f, size = 589066\n      0 work, 589066 block, ratio  0.00\n      589066 in block, 534459 after MTF & 1-2 coding, 13+2 syms in use\n      initial group 6, [0 .. 7], has 93664 syms (17.5%)\n      initial group 5, [8 .. 9], has 33769 syms ( 6.3%)\n      initial group 4, [10 .. 10], has 386145 syms (72.2%)\n      initial group 3, [11 .. 11], has 20816 syms ( 3.9%)\n      initial group 2, [12 .. 12], has 61 syms ( 0.0%)\n      initial group 1, [13 .. 14], has 4 syms ( 0.0%)\n      pass 1: size is 262665, grp uses are 0 0 65 10386 237 2 \n      pass 2: size is 126052, grp uses are 1 0 291 9994 274 130 \n      pass 3: size is 124321, grp uses are 2 0 1385 8736 275 292 \n      pass 4: size is 122844, grp uses are 2 0 1507 7626 294 1261 \n      bytes: mapping 9, selectors 2079, code lengths 39, codes 121856\n    final combined CRC = 0xb540ba5f\n   "
    );
    let (_, trace) = encode(&b"abcd\n".repeat(50_000), 2, 2, 4096);
    assert_eq!(
        trace,
        "    block 1: crc = 0xd6327952, combined CRC = 0xd6327952, size = 199981\n    too repetitive; using fallback sorting algorithm\n    block 2: crc = 0x51db2813, combined CRC = 0xfdbfdab6, size = 50019\n    too repetitive; using fallback sorting algorithm\n    final combined CRC = 0xfdbfdab6\n   "
    );
    let (_, trace) = encode(b"", 9, 2, 4096);
    assert_eq!(trace, "    final combined CRC = 0x00000000\n   ");
    let (_, quiet) = encode(b"hello\n", 9, 1, 4096);
    assert_eq!(quiet, "");
}

#[test]
fn a_decoding_trace_is_libbzip2s() {
    let packed = library(&seq_text(100_000), 1);
    let read = decode(&packed, 3, 16 * 1024, 4096);
    assert_eq!(
        read.trace,
        "\n    [1: huff+mtf rt+rld {0xe9c1b4bd, 0xe9c1b4bd}]\n    [2: huff+mtf rt+rld {0xda4cae21, 0xda4cae21}]\n    [3: huff+mtf rt+rld {0x08218dc2, 0x08218dc2}]\n    [4: huff+mtf rt+rld {0xbe9c2fcf, 0xbe9c2fcf}]\n    [5: huff+mtf rt+rld {0xfbc1335c, 0xfbc1335c}]\n    [6: huff+mtf rt+rld {0x1d6bf69f, 0x1d6bf69f}]\n    combined CRCs: stored = 0xcd6934a8, computed = 0xcd6934a8"
    );
    let two = [library(b"a\n", 9), library(b"b\n", 9)].concat();
    let read = decode(&two, 2, 3, 4096);
    assert_eq!(read.data, b"a\nb\n");
    assert_eq!(
        read.trace,
        "\n    [1: huff+mtf rt+rld]\n    [1: huff+mtf rt+rld]"
    );
    let read = decode(&library(b"", 9), 3, 16, 4096);
    assert_eq!(
        read.trace,
        "\n    combined CRCs: stored = 0x00000000, computed = 0x00000000"
    );
    assert_eq!(decode(&packed, 1, 16 * 1024, 4096).trace, "");
}

#[test]
fn a_broken_block_is_traced_up_to_where_it_broke() {
    let mut hello = library(b"hello\n", 9);
    let cut = decode(&hello[..20], 2, 4, 64);
    assert_eq!(cut.trace, "\n    [1: huff+mtf ");
    assert_eq!(cut.failure.as_deref(), Some(ENDS));
    hello[30] = 0;
    let bad = decode(&hello, 3, 64, 64);
    assert_eq!(
        bad.trace,
        "\n    [1: huff+mtf rt+rld {0xc1c080e2, 0xe226bfe6}]"
    );
    assert_eq!(bad.failure.as_deref(), Some(INTEGRITY));
}

fn bit_at(data: &[u8], at: usize) -> u8 {
    (data[at / 8] >> (7 - at % 8)) & 1
}

fn set_bits(data: &mut [u8], at: usize, width: usize, value: u64) {
    for offset in 0..width {
        let bit = ((value >> (width - 1 - offset)) & 1) as u8;
        let index = at + offset;
        let mask = 1 << (7 - index % 8);
        data[index / 8] = (data[index / 8] & !mask) | (bit << (7 - index % 8));
    }
}

fn crc(data: &[u8]) -> u32 {
    !data
        .iter()
        .fold(0xffffffff, |crc, &byte| update_crc(crc, byte))
}

#[test]
fn a_randomised_block_is_unflipped() {
    let plain = noise(5000, 11);
    let mut randomiser = Randomiser::default();
    let flipped: Vec<u8> = plain
        .iter()
        .map(|byte| byte ^ randomiser.next_mask())
        .collect();
    assert!(
        flipped
            .windows(4)
            .all(|run| run.iter().any(|&b| b != run[0]))
    );
    let mut packed = library(&flipped, 9);
    set_bits(&mut packed, 80, 32, u64::from(crc(&plain)));
    set_bits(&mut packed, 112, 1, 1);
    let end = (0..packed.len() * 8 - 80)
        .rev()
        .find(|&at| {
            (0..48).fold(0u64, |word, bit| {
                word << 1 | u64::from(bit_at(&packed, at + bit))
            }) == 0x1772_4538_5090
        })
        .unwrap();
    set_bits(&mut packed, end + 48, 32, u64::from(crc(&plain)));
    let read = decode(&packed, 0, 1000, 4096);
    assert!(read.data == plain && read.failure.is_none());
}

#[test]
fn a_raw_stream_reads_a_zip_members_data() {
    let packed = library(b"hello\n", 9);
    let mut stream = RawStream::new();
    let mut window = [0; 64];
    assert_eq!(
        stream.decompress(&packed[..10], &mut window),
        Some((0, false))
    );
    assert_eq!(
        stream.decompress(&packed[10..], &mut window),
        Some((6, true))
    );
    assert_eq!(&window[..6], b"hello\n");
    let mut broken = packed.clone();
    broken[30] = 0;
    let mut stream = RawStream::new();
    let mut read = stream.decompress(&broken, &mut window);
    let mut garbage = 0;
    while let Some((made, false)) = read {
        garbage += made;
        read = stream.decompress(&[], &mut window);
    }
    assert_eq!(read, None);
    assert!(garbage > 6);
}

fn wrong_crc(packed: &[u8]) -> Vec<u8> {
    let mut broken = packed.to_vec();
    for byte in &mut broken[10..14] {
        *byte ^= 0xff;
    }
    broken
}

#[test]
fn the_decoder_writes_what_bzip2_writes() {
    let text = seq_text(2_000);
    for (chunk, width) in [(16 * 1024, 4096), (1, 7)] {
        let read = decode(&library(&text, 9), 0, chunk, width);
        assert!(read.data == text);
        assert_eq!(read.account.writes, [5000, 3893]);
    }
    let one = library(&text[..4096], 9);
    let two = decode(&[one.clone(), one].concat(), 0, 16 * 1024, 4096);
    assert_eq!(two.account.writes, [4096, 4096]);
    let empty = decode(&library(b"", 9), 0, 16 * 1024, 4096);
    assert!(empty.data.is_empty() && empty.account.writes.is_empty());
    let broken = wrong_crc(&library(b"hello\n", 9));
    let read = decode(&broken, 0, 16 * 1024, 4096);
    assert!(read.data.is_empty() && read.account.writes.is_empty());
    assert_eq!(read.failure.as_deref(), Some(INTEGRITY));
    let read = decode(
        &[library(b"hello\n", 9), broken].concat(),
        0,
        16 * 1024,
        4096,
    );
    assert_eq!(read.data, b"hello\n");
    assert_eq!(read.failure.as_deref(), Some(INTEGRITY));
    let cut = decode(
        &library(&seq_text(200_000), 1)[..100_000],
        0,
        16 * 1024,
        4096,
    );
    assert_eq!(cut.data.len(), 495_000);
    assert_eq!(cut.account.writes.iter().sum::<usize>(), 495_000);
    assert_eq!(cut.failure.as_deref(), Some(ENDS));
    let junk = decode(
        &[library(b"hello\n", 9), b"junk".to_vec()].concat(),
        0,
        16 * 1024,
        4096,
    );
    assert_eq!(junk.data, b"hello\n");
    assert_eq!(junk.account.writes, [6]);
    assert_eq!(junk.failure.as_deref(), Some(TRAILING));
    assert_eq!(junk.status, Some(0));
}

#[test]
fn a_chunk_that_ends_a_block_is_written_before_bzip2_reads_on() {
    let data = [vec![b'0'; 49], seq_text(100_000)].concat();
    let packed = library(&data, 1);
    for chunk in [16 * 1024, 1] {
        let read = decode(&packed, 2, chunk, 4096);
        assert!(read.data == data);
        assert_eq!(
            read.account.said[1..3],
            [
                (95_000, "]\n    [2: huff+mtf ".into()),
                (100_000, "rt+rld".into())
            ]
        );
    }
    let cut = decode(&packed[..23_941], 0, 16 * 1024, 4096);
    assert_eq!(
        (cut.data.len(), cut.failure.as_deref()),
        (100_000, Some(ENDS))
    );
    assert!(
        decode(&packed[..23_940], 0, 16 * 1024, 4096)
            .data
            .is_empty()
    );
}

#[test]
fn a_decoding_trace_piece_follows_the_writes_before_it() {
    let text = seq_text(200_000);
    let read = decode(&library(&text, 1), 2, 16 * 1024, 4096);
    assert!(read.data == text);
    assert_eq!(read.account.offsets()[..3], [0, 95_000, 195_000]);
    assert_eq!(read.account.said[1].1, "]\n    [2: huff+mtf rt+rld");
    assert_eq!(read.account.said.last().unwrap(), &(1_285_000, "]".into()));
    let quiet = decode(&library(&text, 1), 1, 16 * 1024, 4096);
    assert!(quiet.account.said.is_empty());
    assert_eq!(quiet.account.writes.len(), 258);
}

#[test]
fn an_encoder_writes_each_block_a_chunk_at_a_time() {
    let (data, account) = encode_noted(b"hello\n", 9, 0, 4096);
    assert_eq!(account.writes, [data.len()]);
    let (data, account) = encode_noted(&seq_text(100_000), 1, 2, 4096);
    let mut bounds = account.offsets();
    assert_eq!(bounds.len(), 6);
    assert_eq!(bounds[0], 0);
    bounds.push(data.len() as u64);
    let pieces: Vec<usize> = bounds
        .windows(2)
        .flat_map(|block| {
            let size = (block[1] - block[0]) as usize;
            let mut pieces = vec![5000; size / 5000];
            pieces.extend(Some(size % 5000).filter(|&rest| rest > 0));
            pieces
        })
        .collect();
    assert_eq!(account.writes, pieces);
    assert!(
        account
            .said
            .last()
            .unwrap()
            .1
            .ends_with("final combined CRC = 0xcd6934a8\n   ")
    );
}
