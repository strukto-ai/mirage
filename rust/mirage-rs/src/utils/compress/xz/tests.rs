use super::*;

const HELLO_XZ: &[u8] = b"\xfd7zXZ\x00\x00\x04\xe6\xd6\xb4\x46\x04\xc0\x0a\x06\x21\x01\x16\x00\x00\x00\x00\x00\x00\x00\x00\x00\xaa\x30\x8e\xa6\x01\x00\x05hello\n\x00\x00\x00\xa5\x60\x97\xf1\x94\xf6\xfd\xe0\x00\x01\x26\x06\x3a\x93\x3b\x0a\x1f\xb6\xf3\x7d\x01\x00\x00\x00\x00\x04YZ";
const HELLO_LZMA: &[u8] = b"\x5d\x00\x00\x80\x00\xff\xff\xff\xff\xff\xff\xff\xff\x00\x34\x19\x49\xee\x8d\xdd\x3d\x3a\xdf\xff\xff\xdd\x12\x00\x00";
const HELLO_LZIP: &[u8] = b"LZIP\x01\x0c\x00\x34\x19\x49\xee\x8d\xdd\x3d\x3a\xdf\xff\xff\xdd\x12\x00\x00\x20\x30\x3a\x36\x06\x00\x00\x00\x00\x00\x00\x00\x2a\x00\x00\x00\x00\x00\x00\x00";
const HELLO_RAW: &[u8] = b"\x01\x00\x05hello\n\x00";

pub(super) fn layout(container: Container) -> Layout {
    match container {
        Container::Xz { threaded, .. } => Layout::Xz { threaded },
        Container::Lzma => Layout::Lzma,
        Container::Raw => Layout::Raw,
    }
}

/// What preset `level` (6 for -1) settles for `container`.
fn preset(level: i32, extreme: bool, container: Container) -> Settled {
    let level = if level < 0 { 6 } else { level as u32 };
    Settled::preset(level, extreme, layout(container))
}

fn pack(level: i32, extreme: bool, container: Container, input: &[u8]) -> Vec<u8> {
    let encoder = Encoder::new(&preset(level, extreme, container), container).unwrap();
    let (out, refusal) = encode(encoder, input, 65536);
    assert!(refusal.is_none());
    out
}

pub(super) fn encode(
    mut encoder: Encoder,
    input: &[u8],
    width: usize,
) -> (Vec<u8>, Option<Failure>) {
    let mut out = Vec::new();
    let mut window = [0; 4096];
    let mut chunks = input.chunks(width);
    loop {
        let chunk = chunks.next();
        let input = chunk.unwrap_or_default();
        let step = encoder.step(input, &mut window, chunk.is_none()).unwrap();
        assert_eq!(step.consumed, input.len());
        out.extend_from_slice(&window[..step.produced]);
        if step.ended {
            return (out, step.failure);
        }
    }
}

fn xz(check: Check, threaded: bool) -> Container {
    Container::Xz { check, threaded }
}

pub(super) const CONCATENATED: Flags = Flags {
    concatenated: true,
    ignore_check: false,
};
const SINGLE_STREAM: Flags = Flags {
    concatenated: false,
    ignore_check: false,
};
const IGNORE_CHECK: Flags = Flags {
    concatenated: true,
    ignore_check: true,
};

/// What `decoder` makes of `input` fed `width` bytes a call: its output,
/// its failure, and the input it counts as taken.
pub(super) fn run(
    decoder: &mut Decoder,
    input: &[u8],
    width: usize,
) -> (Vec<u8>, Option<Failure>, Option<u64>) {
    let mut out = Vec::new();
    let mut window = vec![0; width.max(1)];
    let mut at = 0;
    loop {
        let end = (at + width).min(input.len());
        let eof = end == input.len();
        let step = decoder.step(&input[at..end], &mut window, eof).unwrap();
        at += step.consumed;
        out.extend_from_slice(&window[..step.produced]);
        if step.failure.is_some() || step.ended {
            return (out, step.failure, decoder.taken());
        }
    }
}

fn unpack(
    accept: Accept,
    passthrough: bool,
    input: &[u8],
    width: usize,
) -> (Vec<u8>, Option<String>) {
    let mut decoder = Decoder::new(accept, passthrough, CONCATENATED);
    let (out, failure, _) = run(&mut decoder, input, width);
    (out, failure.map(|failure| failure.reasons[0].clone()))
}

/// An .xz stream's flags rewritten to name check `id`, its header and
/// footer CRCs made good again.
fn with_check(stream: &[u8], id: u8) -> Vec<u8> {
    let mut out = stream.to_vec();
    out[7] = id;
    let crc = lzma::crc32(0, &out[6..8]);
    out[8..12].copy_from_slice(&crc.to_le_bytes());
    let footer = out.len() - 12;
    out[footer + 9] = id;
    let crc = lzma::crc32(0, &out[footer + 4..footer + 10]);
    out[footer..footer + 4].copy_from_slice(&crc.to_le_bytes());
    out
}

type Said = (Vec<String>, Vec<Option<[u64; 2]>>, i32, bool);

/// The output of `input` decoded under `flags`, and what the run said:
/// its lines, the counts each came at, its exit status and whether its
/// output stands.
fn said(input: &[u8], flags: Flags, width: usize) -> (Vec<u8>, Option<Said>) {
    let mut decoder = Decoder::new(Accept::Auto, false, flags);
    let (out, failure, _) = run(&mut decoder, input, width);
    let said = failure.map(|f| (f.reasons, f.progress, f.exit_code, f.keeps_output));
    (out, said)
}

#[test]
fn hello_is_the_stream_xz_writes_for_each_check_and_thread_count() {
    let six = |container| pack(-1, false, container, b"hello\n");
    assert_eq!(six(xz(Check::Crc64, true)), HELLO_XZ);
    assert_eq!(
        six(xz(Check::Crc64, false)),
        b"\xfd7zXZ\x00\x00\x04\xe6\xd6\xb4\x46\x02\x00\x21\x01\x16\x00\x00\x00\x74\x2f\xe5\xa3\x01\x00\x05hello\n\x00\x00\x00\xa5\x60\x97\xf1\x94\xf6\xfd\xe0\x00\x01\x1e\x06\xc1\x2f\xa4\x1d\x1f\xb6\xf3\x7d\x01\x00\x00\x00\x00\x04YZ"
    );
    assert_eq!(
        six(xz(Check::Crc32, true)),
        b"\xfd7zXZ\x00\x00\x01\x69\x22\xde\x36\x04\xc0\x0a\x06\x21\x01\x16\x00\x00\x00\x00\x00\x00\x00\x00\x00\xaa\x30\x8e\xa6\x01\x00\x05hello\n\x00\x00\x00\x20\x30\x3a\x36\x00\x01\x22\x06\x3e\x56\x57\x6e\x90\x42\x99\x0d\x01\x00\x00\x00\x00\x01YZ"
    );
    assert_eq!(
        six(xz(Check::None, true)),
        b"\xfd7zXZ\x00\x00\x00\xff\x12\xd9\x41\x04\xc0\x0a\x06\x21\x01\x16\x00\x00\x00\x00\x00\x00\x00\x00\x00\xaa\x30\x8e\xa6\x01\x00\x05hello\n\x00\x00\x00\x00\x01\x1e\x06\xc1\x2f\xa4\x1d\x06\x72\x9e\x7a\x01\x00\x00\x00\x00\x00YZ"
    );
    assert_eq!(six(xz(Check::Sha256, true)).len(), 96);
    assert_eq!(
        pack(0, true, xz(Check::Crc64, true), b"hello\n")[12..24],
        *b"\x03\xc0\x0a\x06\x21\x01\x0c\x00\x00\x00\x00\x00"
    );
    assert_eq!(six(Container::Lzma), HELLO_LZMA);
    assert_eq!(six(Container::Raw), HELLO_RAW);
}

#[test]
fn an_empty_input_is_a_stream_of_no_blocks() {
    assert_eq!(
        pack(-1, false, xz(Check::Crc64, true), b""),
        b"\xfd7zXZ\x00\x00\x04\xe6\xd6\xb4\x46\x00\x00\x00\x00\x1c\xdf\x44\x21\x1f\xb6\xf3\x7d\x01\x00\x00\x00\x00\x04YZ"
    );
    assert_eq!(pack(-1, false, Container::Raw, b""), b"\x00");
}

#[test]
fn threaded_blocks_split_at_three_dictionaries_and_round_trip() {
    let data: Vec<u8> = (0..2_500_000u32)
        .map(|i| (i % 251) as u8 ^ (i >> 16) as u8)
        .collect();
    let packed = pack(0, false, xz(Check::Crc32, true), &data);
    assert_eq!(unpack(Accept::Auto, false, &packed, 1 << 16), (data, None));
    let backward = u32::from_le_bytes(
        packed[packed.len() - 8..packed.len() - 4]
            .try_into()
            .unwrap(),
    );
    let index = packed.len() - 12 - 4 * (backward as usize + 1);
    assert_eq!(packed[index..index + 2], [0, 3]);
}

#[test]
fn a_stored_block_holds_its_input_in_uncompressed_chunks() {
    let input: Vec<u8> = (0..150_000u32)
        .map(|i| (i % 7) as u8 ^ (i >> 9) as u8)
        .collect();
    let options = lzma::Options::preset(0, false);
    let mut data = Vec::new();
    assert!(Lzma2Encoder::new(&options).encode(&input, true, &mut data));
    let mut check = Check::Crc32.start();
    check.update(&input);
    let settled = preset(0, false, xz(Check::Crc32, true));
    let block = Block {
        stages: Stages::new(&specs(&settled.chain)).unwrap(),
        lzma2: None,
        flagged: Flagged::of(&settled.chain).unwrap(),
        specs: specs(&settled.chain),
        check,
        uncompressed: input.len() as u64,
        compressed: 0,
        data,
    };
    let mut writer = XzStreamEncoder::new(&settled, Check::Crc32, true);
    let mut out = Vec::new();
    assert!(!writer.encode(&[], false, &mut out).unwrap());
    let start = out.len();
    writer.store(block, &mut out).unwrap();
    writer.end(&mut out);
    let header = (out[start] as usize + 1) * 4;
    assert!(
        out[start..start + header]
            .windows(3)
            .any(|filter| filter == [0x21, 0x01, 0x00])
    );
    let chunks = &out[start + header..];
    assert_eq!(chunks[..3], [1, 0xff, 0xff]);
    assert_eq!(chunks[3..3 + 65536], input[..65536]);
    assert_eq!(chunks[3 + 65536], 2);
    assert_eq!(unpack(Accept::Xz, false, &out, 4096), (input, None));
}

#[test]
fn a_lzma_header_is_judged_as_xz_judges_one() {
    let header = |props: u8, dict: u32, size: u64| {
        let mut head = vec![props];
        head.extend_from_slice(&dict.to_le_bytes());
        head.extend_from_slice(&size.to_le_bytes());
        head
    };
    assert!(is_lzma(&HELLO_LZMA[..13]));
    assert!(is_lzma(&header(0x5d, 3 << 20, u64::MAX)));
    assert!(is_lzma(&header(0x5d, u32::MAX, 1 << 38)));
    assert!(is_lzma(&header(0, 1, 0)));
    assert!(!is_lzma(&header(0x5d, 0, u64::MAX)));
    assert!(!is_lzma(&header(0x5d, 5 << 20, u64::MAX)));
    assert!(!is_lzma(&header(0x5d, 1 << 23, (1 << 38) + 1)));
    assert!(!is_lzma(&header(225, 1 << 23, u64::MAX)));
    assert!(!is_lzma(&header(4 + 9, 1 << 23, u64::MAX)));
    assert!(is_lzma(&header(4, 1 << 23, u64::MAX)));
    assert!(!is_lzma(&HELLO_LZMA[..12]));
}

#[test]
fn each_format_decodes_only_what_it_accepts() {
    let hello = || (b"hello\n".to_vec(), None);
    let refused = || (vec![], Some(FORMAT.to_string()));
    for width in [1, 5, 13, 4096] {
        let decode = |accept, input: &[u8]| unpack(accept, false, input, width);
        assert_eq!(decode(Accept::Auto, HELLO_XZ), hello());
        assert_eq!(decode(Accept::Auto, HELLO_LZMA), hello());
        assert_eq!(decode(Accept::Auto, HELLO_LZIP), hello());
        assert_eq!(decode(Accept::Xz, HELLO_XZ), hello());
        assert_eq!(decode(Accept::Xz, HELLO_LZMA), refused());
        assert_eq!(decode(Accept::Lzma, HELLO_LZMA), hello());
        assert_eq!(decode(Accept::Lzma, HELLO_XZ), refused());
        assert_eq!(decode(Accept::Lzma, HELLO_LZIP), refused());
        assert_eq!(decode(Accept::Lzip, HELLO_LZIP), hello());
        assert_eq!(decode(Accept::Lzip, HELLO_XZ), refused());
        assert_eq!(
            decode(Accept::Raw(vec![Spec::Lzma2(1 << 23)]), HELLO_RAW),
            hello()
        );
        assert_eq!(decode(Accept::Auto, HELLO_RAW), refused());
        assert_eq!(decode(Accept::Auto, b""), refused());
        assert_eq!(
            decode(Accept::Auto, b"LZIP\x02\x0cjunkjunk"),
            (vec![], Some(UNSUPPORTED.to_string()))
        );
        assert_eq!(
            decode(Accept::Raw(vec![Spec::Lzma2(1 << 23)]), b""),
            (vec![], Some(TRUNCATED.to_string()))
        );
        assert_eq!(
            decode(Accept::Auto, &HELLO_LZMA[..14]),
            (vec![], Some(TRUNCATED.to_string()))
        );
    }
}

#[test]
fn what_follows_a_stream_is_judged_by_its_format() {
    for width in [1, 7, 4096] {
        let decode = |accept, parts: &[&[u8]]| unpack(accept, false, &parts.concat(), width);
        let corrupt = (b"hello\n".to_vec(), Some(CORRUPT.to_string()));
        assert_eq!(decode(Accept::Auto, &[HELLO_LZMA, b"junk"]), corrupt);
        assert_eq!(
            decode(
                Accept::Raw(vec![Spec::Lzma2(1 << 23)]),
                &[HELLO_RAW, b"junk"]
            ),
            corrupt
        );
        assert_eq!(
            decode(Accept::Auto, &[HELLO_LZIP, b"junk"]),
            (b"hello\n".to_vec(), None)
        );
        assert_eq!(
            decode(Accept::Auto, &[HELLO_LZIP, b"LZIP"]),
            (b"hello\n".to_vec(), Some(TRUNCATED.to_string()))
        );
        for partial in [&b"L"[..], b"LX", b"LZ", b"LZI", b"\0"] {
            assert_eq!(
                decode(Accept::Auto, &[HELLO_LZIP, partial]),
                (b"hello\n".to_vec(), None)
            );
        }
        for header in [&b"LZIP\x01"[..], b"LZIP\x00", b"LZIP\x01\x0c"] {
            assert_eq!(
                decode(Accept::Auto, &[HELLO_LZIP, header]),
                (b"hello\n".to_vec(), Some(TRUNCATED.to_string()))
            );
        }
        assert_eq!(
            decode(Accept::Auto, &[HELLO_LZIP, b"LZIPjunkjunkjunkjunkjunk"]),
            (b"hello\n".to_vec(), Some(UNSUPPORTED.to_string()))
        );
        assert_eq!(
            decode(Accept::Auto, &[&HELLO_LZIP[..20]]).1,
            Some(TRUNCATED.to_string())
        );
        assert_eq!(
            decode(Accept::Auto, &[HELLO_LZIP, HELLO_LZIP]),
            (b"hello\nhello\n".to_vec(), None)
        );
        assert_eq!(
            decode(Accept::Auto, &[HELLO_XZ, b"\0\0\0\0", HELLO_XZ]),
            (b"hello\nhello\n".to_vec(), None)
        );
    }
}

#[test]
fn passthrough_copies_an_input_in_no_accepted_format() {
    for width in [1, 2, 4096] {
        assert_eq!(
            unpack(Accept::Auto, true, b"hello\n", width),
            (b"hello\n".to_vec(), None)
        );
        assert_eq!(
            unpack(Accept::Lzma, true, HELLO_XZ, width),
            (HELLO_XZ.to_vec(), None)
        );
        assert_eq!(unpack(Accept::Auto, true, b"", width), (vec![], None));
        assert_eq!(
            unpack(Accept::Auto, true, HELLO_XZ, width),
            (b"hello\n".to_vec(), None)
        );
        let long: Vec<u8> = (0..10_000u32).map(|i| (i * 7) as u8).collect();
        assert_eq!(unpack(Accept::Xz, true, &long, width), (long, None));
    }
}

#[test]
fn a_check_xz_cannot_verify_is_a_warning_said_with_the_counts_it_came_at() {
    let unknown = with_check(HELLO_XZ, 5);
    let warning = || UNSUPPORTED_CHECK.to_string();
    let twice = [&unknown[..], &unknown[..]].concat();
    let after = [HELLO_XZ, &unknown[..]].concat();
    for width in [1, 7, 4096] {
        assert_eq!(
            said(&unknown, CONCATENATED, width),
            (
                b"hello\n".to_vec(),
                Some((vec![warning()], vec![None], 2, true))
            )
        );
        assert_eq!(
            said(&twice, CONCATENATED, width),
            (
                b"hello\nhello\n".to_vec(),
                Some((
                    vec![warning(), warning()],
                    vec![None, Some([84, 6])],
                    2,
                    true
                ))
            )
        );
        assert_eq!(
            said(&after, CONCATENATED, width),
            (
                b"hello\nhello\n".to_vec(),
                Some((vec![warning()], vec![Some([84, 6])], 2, true))
            )
        );
        assert_eq!(
            said(&unknown[..40], CONCATENATED, width),
            (
                b"hello".to_vec(),
                Some((
                    vec![warning(), TRUNCATED.to_string()],
                    vec![None, Some([40, 5])],
                    1,
                    false
                ))
            )
        );
        assert_eq!(
            said(&twice, SINGLE_STREAM, width),
            (
                b"hello\n".to_vec(),
                Some((vec![warning()], vec![None], 2, true))
            )
        );
        assert_eq!(
            said(&twice, IGNORE_CHECK, width),
            (b"hello\nhello\n".to_vec(), None)
        );
    }
}

#[test]
fn a_failure_is_said_bare_until_both_counts_have_moved() {
    let corrupt = || CORRUPT.to_string();
    let mut bad_crc = HELLO_XZ.to_vec();
    bad_crc[8] ^= 0xff;
    let mut bad_check = HELLO_XZ.to_vec();
    bad_check[44] ^= 0xff;
    for width in [1, 4096] {
        for (cut, out) in [(10, &b""[..]), (13, b""), (33, b""), (40, b"hello")] {
            let at = (!out.is_empty()).then_some([cut as u64, out.len() as u64]);
            assert_eq!(
                said(&HELLO_XZ[..cut], CONCATENATED, width),
                (
                    out.to_vec(),
                    Some((vec![TRUNCATED.to_string()], vec![at], 1, false))
                ),
                "{cut}"
            );
        }
        assert_eq!(
            said(&bad_crc, CONCATENATED, width),
            (vec![], Some((vec![corrupt()], vec![None], 1, false)))
        );
        assert_eq!(
            said(&bad_check, CONCATENATED, width),
            (
                b"hello\n".to_vec(),
                Some((vec![corrupt()], vec![Some([52, 6])], 1, false))
            )
        );
        assert_eq!(
            said(&bad_check, IGNORE_CHECK, width),
            (b"hello\n".to_vec(), None)
        );
    }
}

#[test]
fn corrupt_and_cut_data_decode_as_far_as_xz_reads_them() {
    let data: String = (1..=300_000).map(|n| format!("{n}\n")).collect();
    for (threaded, corrupt_out, kib, percent) in [
        (true, 868_205, "29.5", "39.3"),
        (false, 868_357, "29.4", "39.2"),
    ] {
        let packed = pack(6, false, xz(Check::Crc64, threaded), data.as_bytes());
        let mut broken = packed.clone();
        broken[30_000] = b'X';
        let mut decoder = Decoder::new(Accept::Auto, false, CONCATENATED);
        let (out, failure, _) = run(&mut decoder, &broken, 65_536);
        let failure = failure.expect("corrupt data fails");
        assert_eq!(out.len(), corrupt_out, "threaded {threaded}");
        assert_eq!(failure.reasons, [CORRUPT]);
        let [Some([taken, made])] = failure.progress[..] else {
            panic!("one framed line, not {:?}", failure.progress);
        };
        assert_eq!(made, corrupt_out as u64);
        let shown = |value: f64| format!("{value:.1}");
        assert_eq!(shown(taken as f64 / 1024.0), kib);
        assert_eq!(shown(taken as f64 / packed.len() as f64 * 99.9), percent);
        if threaded {
            let mut decoder = Decoder::new(Accept::Auto, false, CONCATENATED);
            let (out, failure, _) = run(&mut decoder, &packed[..30_000], 4096);
            let failure = failure.expect("a cut stream fails");
            assert_eq!(out.len(), 866_897);
            assert_eq!(failure.reasons, [TRUNCATED]);
            assert_eq!(failure.progress, [Some([30_000, 866_897])]);
        }
    }
    let short: String = (1..=300).map(|n| format!("{n}\n")).collect();
    for (threaded, made) in [(true, 18), (false, 28)] {
        let packed = pack(6, false, xz(Check::Crc64, threaded), short.as_bytes());
        let (out, failure) = said(&packed[..60], CONCATENATED, 4096);
        assert_eq!(out, short.as_bytes()[..made]);
        assert_eq!(
            failure,
            Some((
                vec![TRUNCATED.to_string()],
                vec![Some([60, made as u64])],
                1,
                false
            ))
        );
    }
}

#[test]
fn single_stream_leaves_what_follows_the_first_unread() {
    let one = |input: &[u8], flags| {
        let mut decoder = Decoder::new(Accept::Auto, false, flags);
        let (out, failure, taken) = run(&mut decoder, input, 4096);
        (out, failure.map(|f| f.reasons), taken)
    };
    let hello = |taken: u64| (b"hello\n".to_vec(), None, Some(taken));
    let xz_twice = [HELLO_XZ, HELLO_XZ].concat();
    assert_eq!(one(&xz_twice, SINGLE_STREAM), hello(72));
    assert_eq!(one(&[HELLO_XZ, b"junk"].concat(), SINGLE_STREAM), hello(72));
    assert_eq!(
        one(&[HELLO_XZ, b"\0\0\0\0", HELLO_XZ].concat(), SINGLE_STREAM),
        hello(72)
    );
    assert_eq!(
        one(&[HELLO_LZMA, b"junk"].concat(), SINGLE_STREAM),
        hello(29)
    );
    assert_eq!(
        one(&[HELLO_LZIP, HELLO_LZIP].concat(), SINGLE_STREAM),
        hello(42)
    );
    assert_eq!(
        one(&[HELLO_LZIP, b"LZIP"].concat(), SINGLE_STREAM),
        hello(42)
    );
    assert_eq!(
        one(&xz_twice, CONCATENATED),
        (b"hello\nhello\n".to_vec(), None, Some(144))
    );
    for (tail, reason, taken) in [
        (&b"junk"[..], TRUNCATED, 76),
        (b"junkjunkjunk", CORRUPT, 84),
        (b"\0\0", CORRUPT, 74),
        (b"\0\0\0\0junk", TRUNCATED, 80),
    ] {
        assert_eq!(
            one(&[HELLO_XZ, tail].concat(), CONCATENATED),
            (
                b"hello\n".to_vec(),
                Some(vec![reason.to_string()]),
                Some(taken)
            )
        );
    }
}

#[test]
fn ignore_check_decodes_past_a_check_that_does_not_match() {
    let mut bad_crc = HELLO_LZIP.to_vec();
    bad_crc[22] ^= 0xff;
    let lzip = |flags| said(&bad_crc, flags, 4096);
    assert_eq!(
        lzip(CONCATENATED),
        (
            b"hello\n".to_vec(),
            Some((vec![CORRUPT.to_string()], vec![Some([42, 6])], 1, false))
        )
    );
    assert_eq!(lzip(IGNORE_CHECK), (b"hello\n".to_vec(), None));
    let mut bad_size = HELLO_LZIP.to_vec();
    bad_size[26] ^= 0xff;
    assert_eq!(
        said(&bad_size, IGNORE_CHECK, 4096).1.map(|f| f.0),
        Some(vec![CORRUPT.to_string()])
    );
}

#[test]
fn the_input_taken_stops_where_the_decoder_stopped() {
    let taken = |input: &[u8], passthrough| {
        let mut decoder = Decoder::new(Accept::Auto, passthrough, CONCATENATED);
        run(&mut decoder, input, 3).2
    };
    assert_eq!(taken(HELLO_XZ, false), Some(72));
    assert_eq!(taken(&[HELLO_LZIP, b"X"].concat(), false), Some(42));
    assert_eq!(taken(&[HELLO_LZIP, b"LX"].concat(), false), Some(43));
    assert_eq!(taken(&[HELLO_LZIP, b"\0\0\0\0"].concat(), false), Some(42));
    assert_eq!(taken(b"hello\n", true), Some(6));
    let long: Vec<u8> = (0..20_000u32).map(|i| (i * 7) as u8).collect();
    assert_eq!(taken(&long, true), Some(20_000));
}

/// A preset, whether -e, the LZMA1 and LZMA2 encoder bytes, their decoder
/// bytes, and the threaded encoder's bytes at 1, 2, 3, 4 and 16 threads.
type PresetCounts = (u32, bool, [u64; 2], [u64; 2], [u64; 5]);

/// liblzma 5.8.1's own counts on the pinned image for every preset, -e
/// or not: LZMA1 and LZMA2 encoders, their decoders, and the threaded
/// encoder at 1, 2, 3, 4 and 16 threads.
const MEMUSAGE: [PresetCounts; 20] = [
    (
        0,
        false,
        [2789727, 2855431],
        [328128, 328312],
        [6035471, 12037598, 18039725, 24041852, 96067376],
    ),
    (
        1,
        false,
        [8950111, 9015815],
        [1114560, 1114744],
        [18487503, 36941662, 55395821, 73849980, 295299888],
    ),
    (
        2,
        false,
        [16814431, 16880135],
        [2163136, 2163320],
        [35789295, 71545246, 107301197, 143057148, 572128560],
    ),
    (
        3,
        false,
        [32543071, 32608775],
        [4260288, 4260472],
        [70392879, 140752414, 211111949, 281471484, 1125785904],
    ),
    (
        4,
        false,
        [49320291, 49385995],
        [4260288, 4260472],
        [87170099, 174306854, 261443609, 348580364, 1394221424],
    ),
    (
        5,
        false,
        [97554787, 97620491],
        [8454592, 8454776],
        [173154483, 346275622, 519396761, 692517900, 2769971568],
    ),
    (
        6,
        false,
        [97554787, 97620491],
        [8454592, 8454776],
        [173154483, 346275622, 519396761, 692517900, 2769971568],
    ),
    (
        7,
        false,
        [194023779, 194089483],
        [16843200, 16843384],
        [345123251, 690213158, 1035303065, 1380392972, 5521471856],
    ),
    (
        8,
        false,
        [386961763, 387027467],
        [33620416, 33620600],
        [689060787, 1378088230, 2067115673, 2756143116, 11024472432],
    ),
    (
        9,
        false,
        [705728867, 705794571],
        [67174848, 67175032],
        [1309826995, 2619620646, 3929414297, 5239207948, 20956731760],
    ),
    (
        0,
        true,
        [4100451, 4166155],
        [328128, 328312],
        [7346195, 14659046, 21971897, 29284748, 117038960],
    ),
    (
        1,
        true,
        [13144419, 13210123],
        [1114560, 1114744],
        [22681811, 45330278, 67978745, 90627212, 362408816],
    ),
    (
        2,
        true,
        [25203043, 25268747],
        [2163136, 2163320],
        [44177907, 88322470, 132467033, 176611596, 706346352],
    ),
    (
        3,
        true,
        [49320291, 49385995],
        [4260288, 4260472],
        [87170099, 174306854, 261443609, 348580364, 1394221424],
    ),
    (
        4,
        true,
        [49320291, 49385995],
        [4260288, 4260472],
        [87170099, 174306854, 261443609, 348580364, 1394221424],
    ),
    (
        5,
        true,
        [97554787, 97620491],
        [8454592, 8454776],
        [173154483, 346275622, 519396761, 692517900, 2769971568],
    ),
    (
        6,
        true,
        [97554787, 97620491],
        [8454592, 8454776],
        [173154483, 346275622, 519396761, 692517900, 2769971568],
    ),
    (
        7,
        true,
        [194023779, 194089483],
        [16843200, 16843384],
        [345123251, 690213158, 1035303065, 1380392972, 5521471856],
    ),
    (
        8,
        true,
        [386961763, 387027467],
        [33620416, 33620600],
        [689060787, 1378088230, 2067115673, 2756143116, 11024472432],
    ),
    (
        9,
        true,
        [705728867, 705794571],
        [67174848, 67175032],
        [1309826995, 2619620646, 3929414297, 5239207948, 20956731760],
    ),
];

#[test]
fn each_preset_counts_the_memory_liblzma_counts() {
    for (level, extreme, encoders, decoders, threaded) in MEMUSAGE {
        let lzma1 = Settled::preset(level, extreme, Layout::Lzma);
        let lzma2 = Settled::preset(level, extreme, Layout::Raw);
        let at = format!("preset {level}, extreme {extreme}");
        assert_eq!(
            [lzma1.encoder_memory(), lzma2.encoder_memory()],
            encoders,
            "{at}"
        );
        assert_eq!(
            [lzma1.decoder_memory(), lzma2.decoder_memory()],
            decoders,
            "{at}"
        );
        let counts = [1, 2, 3, 4, 16].map(|threads| threaded_memory(&lzma2, threads));
        assert_eq!(counts, threaded, "{at}");
    }
}

#[test]
fn xz_vv_names_the_chain_threads_and_memory_as_xz_does() {
    assert_eq!(
        describe(
            &preset(-1, false, xz(Check::Crc64, true)),
            xz(Check::Crc64, true),
            1,
            false
        ),
        [
            "Filter chain: --lzma2=dict=8MiB,lc=3,lp=0,pb=2,mode=normal,nice=64,mf=bt4,depth=0",
            "Using up to 1 threads.",
            "166 MiB of memory is required. The limiter is disabled.",
            "Decompression will need 9 MiB of memory.",
        ]
    );
    assert_eq!(
        describe(
            &preset(0, false, xz(Check::Crc64, true)),
            xz(Check::Crc64, true),
            4,
            false
        ),
        [
            "Filter chain: --lzma2=dict=256KiB,lc=3,lp=0,pb=2,mode=fast,nice=128,mf=hc3,depth=4",
            "Using up to 4 threads.",
            "23 MiB of memory is required. The limiter is disabled.",
            "Decompression will need 1 MiB of memory.",
        ]
    );
    assert_eq!(
        describe(
            &preset(1, false, xz(Check::Crc64, true)),
            xz(Check::Crc64, true),
            2,
            false
        ),
        [
            "Filter chain: --lzma2=dict=1MiB,lc=3,lp=0,pb=2,mode=fast,nice=128,mf=hc4,depth=8",
            "Using up to 2 threads.",
            "36 MiB of memory is required. The limiter is disabled.",
            "Decompression will need 2 MiB of memory.",
        ]
    );
    assert_eq!(
        describe(
            &preset(6, false, xz(Check::Crc64, true)),
            xz(Check::Crc64, true),
            16384,
            false
        )[1..3],
        [
            "Using up to 16384 threads.",
            "2705018 MiB of memory is required. The limiter is disabled.",
        ]
    );
    assert_eq!(
        describe(
            &preset(-1, false, xz(Check::Crc64, false)),
            xz(Check::Crc64, false),
            1,
            false
        ),
        [
            "Filter chain: --lzma2=dict=8MiB,lc=3,lp=0,pb=2,mode=normal,nice=64,mf=bt4,depth=0",
            "94 MiB of memory is required. The limiter is disabled.",
            "Decompression will need 9 MiB of memory.",
        ]
    );
    assert_eq!(
        describe(&preset(3, true, Container::Lzma), Container::Lzma, 1, false),
        [
            "Filter chain: --lzma1=dict=4MiB,lc=3,lp=0,pb=2,mode=normal,nice=192,mf=bt4,depth=0",
            "48 MiB of memory is required. The limiter is disabled.",
            "Decompression will need 5 MiB of memory.",
        ]
    );
    assert_eq!(
        describe(&preset(-1, false, Container::Raw), Container::Raw, 1, false)[1],
        "94 MiB of memory is required. The limiter is disabled."
    );
}
