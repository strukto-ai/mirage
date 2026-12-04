use super::*;

const MAGIC: &[u8] = b"\xfd7zXZ\x00";
const RAW_HELLO: &[u8] = b"\x01\x00\x05hello\n\x00";
const LZMA2: u64 = 0x21;
const X86: u64 = 0x04;
const DICT_4KIB: &[u8] = &[0];
const CRC64: u8 = 4;
const SHA256: u8 = 10;
const SAMPLE_CHECK: [u8; 8] = [0x0b, 0x30, 0x55, 0x7a, 0x9f, 0xc4, 0xe9, 0x0e];
const HELLO_XZ: &[u8] = b"\xfd7zXZ\x00\x00\x04\xe6\xd6\xb4\x46\x04\xc0\x0a\x06\x21\x01\x16\x00\x00\x00\x00\x00\x00\x00\x00\x00\xaa\x30\x8e\xa6\x01\x00\x05hello\n\x00\x00\x00\xa5\x60\x97\xf1\x94\xf6\xfd\xe0\x00\x01\x26\x06\x3a\x93\x3b\x0a\x1f\xb6\xf3\x7d\x01\x00\x00\x00\x00\x04YZ";
const BASIC: Mode = Mode {
    verbosity: 2,
    robot: false,
};
const VERBOSE_ROBOT: Mode = Mode {
    verbosity: 3,
    robot: true,
};
const DEBUG_ROBOT: Mode = Mode {
    verbosity: 4,
    robot: true,
};
const DEBUG: Mode = Mode {
    verbosity: 4,
    robot: false,
};

fn crc(data: &[u8]) -> [u8; 4] {
    lzma::crc32(0, data).to_le_bytes()
}

fn vli(mut value: u64) -> Vec<u8> {
    let mut out = Vec::new();
    while value >= 0x80 {
        out.push((value & 0x7f) as u8 | 0x80);
        value >>= 7;
    }
    out.push(value as u8);
    out
}

fn pad4(mut data: Vec<u8>) -> Vec<u8> {
    data.resize(ceil4(data.len() as u64) as usize, 0);
    data
}

/// A block of `data` decoding to `uncompressed` bytes under `filters`,
/// its header naming its sizes when `sizes` says, and the sample check
/// field of a CRC64 stream.
struct Block {
    raw: Vec<u8>,
    unpadded: u64,
    uncompressed: u64,
}

fn block(filters: &[(u64, &[u8])], sizes: bool) -> Block {
    block_of(filters, sizes, RAW_HELLO, 6)
}

/// A block of `size` copies of `byte` as one uncompressed LZMA2 chunk.
fn stored(byte: u8, size: u16) -> Block {
    let mut data = vec![0x01];
    data.extend((size - 1).to_be_bytes());
    data.extend(vec![byte; usize::from(size)]);
    data.push(0);
    block_of(&[(LZMA2, DICT_4KIB)], true, &data, u64::from(size))
}

fn block_of(filters: &[(u64, &[u8])], sizes: bool, data: &[u8], uncompressed: u64) -> Block {
    let mut flags = filters.len() as u8 - 1;
    let mut body = Vec::new();
    if sizes {
        flags |= 0xc0;
        body.extend(vli(data.len() as u64));
        body.extend(vli(uncompressed));
    }
    for (id, props) in filters {
        body.extend(vli(*id));
        body.extend(vli(props.len() as u64));
        body.extend_from_slice(props);
    }
    let size = ceil4(2 + body.len() as u64 + 4) as usize;
    let mut head = vec![(size / 4 - 1) as u8, flags];
    head.extend(body);
    head.resize(size - 4, 0);
    let sum = crc(&head);
    head.extend(sum);
    let unpadded = (head.len() + data.len() + SAMPLE_CHECK.len()) as u64;
    let mut raw = head;
    raw.extend(pad4(data.to_vec()));
    raw.extend(SAMPLE_CHECK);
    Block {
        raw,
        unpadded,
        uncompressed,
    }
}

fn stream(header_flags: [u8; 2], blocks: &[Block]) -> Vec<u8> {
    stream_ending(header_flags, CRC64, blocks)
}

fn stream_ending(header_flags: [u8; 2], footer_check: u8, blocks: &[Block]) -> Vec<u8> {
    let mut out = MAGIC.to_vec();
    out.extend(header_flags);
    out.extend(crc(&header_flags));
    let mut records = vec![0];
    records.extend(vli(blocks.len() as u64));
    for block in blocks {
        out.extend(&block.raw);
        records.extend(vli(block.unpadded));
        records.extend(vli(block.uncompressed));
    }
    let mut index = pad4(records);
    let sum = crc(&index);
    index.extend(sum);
    let backward = (index.len() as u32 / 4 - 1).to_le_bytes();
    out.extend(&index);
    let mut footer = backward.to_vec();
    footer.extend([0, footer_check]);
    out.extend(crc(&footer));
    out.extend(footer);
    out.extend(b"YZ");
    out
}

fn hello() -> Vec<u8> {
    stream([0, CRC64], &[block(&[(LZMA2, DICT_4KIB)], true)])
}

/// What a lister in `mode` writes of `files` and their totals, why each
/// file stopped if it did, and the widest span it asked for.
fn list(mode: Mode, files: &[(&str, &[u8])]) -> (String, Vec<Option<&'static str>>, u64) {
    let mut lister = Lister::new(mode);
    let (mut out, mut errors, mut widest) = (Vec::new(), Vec::new(), 0);
    for (name, data) in files {
        lister.begin((*name).to_owned(), data.len() as u64);
        while let Some((at, size)) = lister.take_ask() {
            widest = widest.max(size);
            let span = &data[at as usize..(at + size) as usize];
            assert!(lister.respond(span.to_vec(), &mut out));
        }
        errors.push(lister.error());
    }
    out.extend_from_slice(lister.totals().as_bytes());
    (String::from_utf8(out).expect("utf-8"), errors, widest)
}

fn lines(text: &[&str]) -> String {
    text.iter().map(|line| format!("{line}\n")).collect()
}

#[test]
fn basic_mode_prints_its_heading_once_and_totals_past_one_file() {
    let (out, errors, _) = list(BASIC, &[("f.xz", HELLO_XZ), ("g.xz", HELLO_XZ)]);
    let expected = lines(&[
        "Strms  Blocks   Compressed Uncompressed  Ratio  Check   Filename",
        "    1       1         72 B          6 B    ---  CRC64   f.xz",
        "    1       1         72 B          6 B    ---  CRC64   g.xz",
        &"-".repeat(79),
        "    2       2        144 B         12 B    ---  CRC64   2 files",
    ]);
    assert_eq!(out, expected);
    assert_eq!(errors, [None, None]);
}

#[test]
fn one_file_prints_no_totals_outside_robot_mode() {
    let (out, _, _) = list(BASIC, &[("f.xz", HELLO_XZ)]);
    assert!(!out.contains("files"), "{out}");
}

#[test]
fn debug_mode_reads_each_block_header_and_check_field() {
    let (out, errors, _) = list(DEBUG, &[("f.xz", HELLO_XZ), ("f.xz", HELLO_XZ)]);
    let file = lines(&[
        "  Streams:           1",
        "  Blocks:            1",
        "  Compressed size:   72 B",
        "  Uncompressed size: 6 B",
        "  Ratio:             ---",
        "  Check:             CRC64",
        "  Stream Padding:    0 B",
        "  Streams:",
        "    Stream    Blocks      CompOffset    UncompOffset        CompSize      UncompSize  Ratio  Check      Padding",
        "         1         1               0               0              72               6    ---  CRC64            0",
        "  Blocks:",
        "    Stream     Block      CompOffset    UncompOffset       TotalSize      UncompSize  Ratio  Check      CheckVal          Header  Flags        CompSize    MemUsage  Filters",
        "         1         1              12               0              40               6  6.667  CRC64      e0fdf694f19760a5      20  cu                 10       9 MiB  --lzma2=dict=8MiB",
        "  Memory needed:     9 MiB",
        "  Sizes in headers:  Yes",
        "  Minimum XZ Utils version: 5.0.0",
    ]);
    let totals = lines(&[
        "",
        "Totals:",
        "  Number of files:   2",
        "  Streams:           2",
        "  Blocks:            2",
        "  Compressed size:   144 B",
        "  Uncompressed size: 12 B",
        "  Ratio:             ---",
        "  Check:             CRC64",
        "  Stream Padding:    0 B",
        "  Memory needed:     9 MiB",
        "  Sizes in headers:  Yes",
        "  Minimum XZ Utils version: 5.0.0",
    ]);
    assert_eq!(out, format!("{file}{file}{totals}"));
    assert_eq!(errors, [None, None]);
}

#[test]
fn robot_mode_tabulates_every_field_and_always_totals() {
    let (out, _, _) = list(DEBUG_ROBOT, &[("f.xz", HELLO_XZ), ("f.xz", HELLO_XZ)]);
    let file = lines(&[
        "name\tf.xz",
        "file\t1\t1\t72\t6\t---\tCRC64\t0",
        "stream\t1\t1\t0\t0\t72\t6\t---\tCRC64\t0",
        "block\t1\t1\t1\t12\t0\t40\t6\t6.667\tCRC64\te0fdf694f19760a5\t20\tcu\t10\t8454776\t--lzma2=dict=8MiB",
        "summary\t8454776\tyes\t50000002",
    ]);
    let totals = "totals\t2\t2\t144\t12\t---\tCRC64\t0\t2\t8454776\tyes\t50000002\n";
    assert_eq!(out, format!("{file}{file}{totals}"));
}

#[test]
fn a_corrupt_block_header_stops_the_table_at_that_block() {
    let mut file = hello();
    file[15] ^= 0xff;
    let (out, errors, _) = list(DEBUG, &[("bhcrc.xz", &file)]);
    assert!(
        out.ends_with("MemUsage  Filters\n"),
        "the block heading ends what is printed: {out}"
    );
    assert_eq!(errors, [Some("Compressed data is corrupt")]);
    let (out, _, _) = list(DEBUG_ROBOT, &[("bhcrc.xz", &file)]);
    let expected = lines(&[
        "name\tbhcrc.xz",
        "file\t1\t1\t64\t6\t---\tCRC64\t0",
        "stream\t1\t1\t0\t0\t64\t6\t---\tCRC64\t0",
        "totals\t0\t0\t0\t0\t---\tNone\t0\t0\t0\tyes\t50000002",
    ]);
    assert_eq!(
        out, expected,
        "a file that fails adds nothing to the totals"
    );
}

#[test]
fn a_block_its_check_leaves_no_room_for_a_header_is_corrupt() {
    for (check, unpadded) in [(CRC64, 5), (CRC64, 8), (SHA256, 29), (SHA256, 32)] {
        let tiny = Block {
            raw: vec![2; ceil4(unpadded) as usize],
            unpadded,
            uncompressed: 0,
        };
        let file = stream_ending([0, check], check, &[tiny]);
        let (out, errors, _) = list(DEBUG, &[("tiny.xz", &file)]);
        assert!(
            out.ends_with("MemUsage  Filters\n"),
            "check {check}, size {unpadded}: the block heading ends what is printed: {out}"
        );
        assert_eq!(errors, [Some("Compressed data is corrupt")]);
        let (out, errors, _) = list(DEBUG_ROBOT, &[("tiny.xz", &file)]);
        assert!(
            out.ends_with("totals\t0\t0\t0\t0\t---\tNone\t0\t0\t0\tyes\t50000002\n"),
            "check {check}, size {unpadded}: the file adds nothing to the totals: {out}"
        );
        assert_eq!(errors, [Some("Compressed data is corrupt")]);
    }
}

#[test]
fn reserved_stream_flags_are_unsupported_options() {
    let file = stream([0, 0x14], &[block(&[(LZMA2, DICT_4KIB)], true)]);
    let (out, errors, _) = list(DEBUG_ROBOT, &[("hflags.xz", &file)]);
    assert_eq!(
        out,
        "totals\t0\t0\t0\t0\t---\tNone\t0\t0\t0\tyes\t50000002\n"
    );
    assert_eq!(errors, [Some("Unsupported options")]);
}

#[test]
fn a_file_too_small_is_refused_before_any_read() {
    for (size, why) in [(0, FILE_EMPTY), (23, TOO_SMALL)] {
        let mut lister = Lister::new(BASIC);
        lister.begin("z".to_owned(), size);
        assert_eq!(lister.take_ask(), None);
        assert_eq!(lister.error(), Some(why));
    }
    let (_, errors, _) = list(BASIC, &[("z24", &[0; 24])]);
    assert_eq!(errors, [Some("File format not recognized")]);
}

#[test]
fn padding_is_found_from_the_end_a_window_at_a_time() {
    let mut file = hello();
    file.extend([0; 20_000]);
    file.extend(hello());
    file.extend([0; 8]);
    let (out, errors, widest) = list(VERBOSE_ROBOT, &[("p.xz", &file)]);
    let expected = lines(&[
        "name\tp.xz",
        "file\t2\t2\t20136\t12\t---\tCRC64\t20008",
        "stream\t1\t1\t0\t0\t64\t6\t---\tCRC64\t20000",
        "stream\t2\t1\t20064\t6\t64\t6\t---\tCRC64\t8",
        "block\t1\t1\t1\t12\t0\t32\t6\t5.333\tCRC64",
        "block\t2\t1\t2\t20076\t6\t32\t6\t5.333\tCRC64",
        "totals\t2\t2\t20136\t12\t---\tCRC64\t20008\t1",
    ]);
    assert_eq!(out, expected);
    assert_eq!(errors, [None]);
    assert!(widest <= WINDOW, "asked for {widest} bytes at once");
}

#[test]
fn padding_not_a_multiple_of_four_is_corrupt() {
    let mut file = hello();
    file.extend([0; 8190]);
    file.extend([0; 2]);
    let mut odd = hello();
    odd.extend([0; 6]);
    odd.extend(hello());
    odd.extend([0; 2]);
    let (_, errors, _) = list(BASIC, &[("ok.xz", &file), ("odd.xz", &odd)]);
    assert_eq!(errors, [None, Some("Compressed data is corrupt")]);
}

#[test]
fn a_header_followed_by_nothing_but_padding_is_corrupt() {
    let mut file = hello()[..HEADER_SIZE].to_vec();
    file.extend([0; 20]);
    let (_, errors, _) = list(BASIC, &[("zeros.xz", &file)]);
    assert_eq!(errors, [Some("Compressed data is corrupt")]);
}

#[test]
fn a_stream_header_naming_another_check_than_its_footer_is_corrupt() {
    let mixed = stream_ending([0, 1], CRC64, &[block(&[(LZMA2, DICT_4KIB)], true)]);
    let later = [hello(), mixed.clone()].concat();
    let (_, errors, _) = list(BASIC, &[("first.xz", &mixed), ("later.xz", &later)]);
    let corrupt = Some("Compressed data is corrupt");
    assert_eq!(errors, [corrupt, corrupt]);
}

#[test]
fn streams_past_a_window_are_read_back_a_window_at_a_time() {
    let big = stream([0, CRC64], &[stored(b'a', 20_000)]);
    let file = [big.clone(), big].concat();
    let (out, errors, widest) = list(DEBUG_ROBOT, &[("big.xz", &file)]);
    let expected = lines(&[
        "name\tbig.xz",
        "file\t2\t2\t40128\t40000\t1.003\tCRC64\t0",
        "stream\t1\t1\t0\t0\t20064\t20000\t1.003\tCRC64\t0",
        "stream\t2\t1\t20064\t20000\t20064\t20000\t1.003\tCRC64\t0",
        "block\t1\t1\t1\t12\t0\t20028\t20000\t1.001\tCRC64\t0ee9c49f7a55300b\t16\tcu\t20004\t70264\t--lzma2=dict=4KiB",
        "block\t2\t1\t2\t20076\t20000\t20028\t20000\t1.001\tCRC64\t0ee9c49f7a55300b\t16\tcu\t20004\t70264\t--lzma2=dict=4KiB",
        "summary\t70264\tyes\t50000002",
        "totals\t2\t2\t40128\t40000\t1.003\tCRC64\t0\t1\t70264\tyes\t50000002",
    ]);
    assert_eq!(out, expected);
    assert_eq!(errors, [None]);
    assert!(widest <= WINDOW, "asked for {widest} bytes at once");
}

#[test]
fn a_block_without_sizes_clears_sizes_in_headers() {
    let file = stream(
        [0, CRC64],
        &[
            block(&[(LZMA2, DICT_4KIB)], false),
            block(&[(LZMA2, DICT_4KIB)], true),
        ],
    );
    let (out, _, _) = list(DEBUG_ROBOT, &[("nosize.xz", &file)]);
    let expected = lines(&[
        "name\tnosize.xz",
        "file\t1\t2\t100\t12\t8.333\tCRC64\t0",
        "stream\t1\t2\t0\t0\t100\t12\t8.333\tCRC64\t0",
        "block\t1\t1\t1\t12\t0\t32\t6\t5.333\tCRC64\t0ee9c49f7a55300b\t12\t--\t10\t70264\t--lzma2=dict=4KiB",
        "block\t1\t2\t2\t44\t6\t32\t6\t5.333\tCRC64\t0ee9c49f7a55300b\t12\tcu\t10\t70264\t--lzma2=dict=4KiB",
        "summary\t70264\tno\t50000002",
        "totals\t1\t2\t100\t12\t8.333\tCRC64\t0\t1\t70264\tno\t50000002",
    ]);
    assert_eq!(out, expected);
}

#[test]
fn a_chain_liblzma_refuses_needs_the_most_memory_a_count_holds() {
    let file = stream(
        [0, CRC64],
        &[block(&[(LZMA2, DICT_4KIB), (X86, &[])], true)],
    );
    let (out, _, _) = list(DEBUG, &[("badchain.xz", &file)]);
    assert!(
        out.contains("10 17592186044416 MiB  --lzma2=dict=4KiB --x86\n"),
        "{out}"
    );
    assert!(
        out.contains("  Memory needed:     17592186044416 MiB\n"),
        "{out}"
    );
}

#[test]
fn sizes_print_as_xz_scales_them() {
    assert_eq!(nice(9999, true), "9999 B");
    assert_eq!(nice(10_000, true), "9.8 KiB (10000 B)");
    assert_eq!(nice(10_000, false), "9.8 KiB");
    assert_eq!(nice(20 << 40, false), "20.0 TiB");
    assert_eq!(nice(u64::MAX, false), "16777216.0 TiB");
    assert_eq!(ratio(1, 0), "---");
    assert_eq!(ratio(10_000, 1000), "---");
    assert_eq!(ratio(9999, 1000), "9.999");
    assert_eq!(round_up_to_mib(1 << 20), 1);
    assert_eq!(round_up_to_mib((1 << 20) + 1), 2);
}

#[test]
fn names_follow_the_ids_xz_gives_them() {
    assert_eq!(check_names(0, ","), "None");
    assert_eq!(check_names(1 << 1 | 1 << 10, ", "), "CRC32, SHA-256");
    assert_eq!(check_names(1 << 13, ","), "Unknown-13");
    assert_eq!(version_text(VERSION_EMPTY_LZMA2), "5.0.2");
    assert_eq!(version_text(VERSION_ARM64), "5.4.0");
    assert_eq!(version_text(50_000_000), "5.0.0alpha");
    assert_eq!(version_text(50_000_001), "5.0.0beta");
    assert_eq!(size_text(1 << 30), "1GiB");
    assert_eq!(size_text(3 << 9), "1536");
    assert_eq!(filter_text(&Spec::Bcj(Bcj::RiscV, 16)), "--riscv=start=16");
    assert_eq!(filter_text(&Spec::Delta(4)), "--delta=dist=4");
}

#[test]
fn a_check_field_shows_as_its_size_reads() {
    assert_eq!(check_value(&[1, 2, 3, 4]), "04030201");
    assert_eq!(check_value(&SAMPLE_CHECK), "0ee9c49f7a55300b");
    assert_eq!(check_value(&[0xab; 16]), "ab".repeat(16));
}
