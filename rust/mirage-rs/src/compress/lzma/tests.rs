use super::encoder::Mode;
use super::window::MatchFinder;
use super::*;

fn unpack(mut decoder: LzDecoder, packed: &[u8]) -> Vec<u8> {
    let mut back = Vec::new();
    let mut in_pos = 0;
    loop {
        let mut out = vec![0; 1 << 16];
        let mut out_pos = 0;
        let before = in_pos;
        let ret = decoder.code(packed, &mut in_pos, &mut out, &mut out_pos);
        back.extend_from_slice(&out[..out_pos]);
        match ret {
            Ret::StreamEnd => return back,
            Ret::Ok if out_pos > 0 || in_pos > before => {}
            ret => panic!("{ret:?} after {} bytes", back.len()),
        }
    }
}

fn unpack_raw(packed: &[u8], dict_size: u32) -> Vec<u8> {
    unpack(LzDecoder::lzma2(dict_size), packed)
}

fn unpack_alone(packed: &[u8]) -> Vec<u8> {
    let props = Props::decode(packed[0]).unwrap();
    let dict_size = u32::from_le_bytes(packed[1..5].try_into().unwrap());
    let size = u64::from_le_bytes(packed[5..13].try_into().unwrap());
    unpack(
        LzDecoder::lzma1(props, dict_size, size, true),
        &packed[13..],
    )
}

fn raw(options: &Options, input: &[u8], width: usize) -> Vec<u8> {
    let mut encoder = Lzma2Encoder::new(options);
    let mut out = Vec::new();
    for chunk in input.chunks(width.max(1)) {
        assert!(!encoder.encode(chunk, false, &mut out));
    }
    assert!(encoder.encode(&[], true, &mut out));
    out
}

fn alone(options: &Options, input: &[u8]) -> Vec<u8> {
    let mut encoder = AloneEncoder::new(options);
    let mut out = Vec::new();
    assert!(encoder.encode(input, true, &mut out));
    out
}

fn sample() -> Vec<u8> {
    let mut seed = 7u32;
    let mut data = Vec::new();
    for round in 0..3000u32 {
        seed = seed.wrapping_mul(1_103_515_245).wrapping_add(12345);
        if seed % 3 == 0 {
            data.extend((0..seed % 40).map(|i| (seed >> (i % 24)) as u8));
        } else {
            data.extend(format!("line {} of {}\n", round % 97, seed % 13).bytes());
        }
    }
    data
}

#[test]
fn presets_are_xzs_filter_chains() {
    let fast = Options::preset(0, false);
    assert_eq!(fast.dict_size, 256 << 10);
    assert_eq!(
        (fast.mode, fast.nice_len, fast.finder, fast.depth),
        (Mode::Fast, 128, MatchFinder::Hc3, 4)
    );
    let normal = Options::preset(6, false);
    assert_eq!(normal.dict_size, 8 << 20);
    assert_eq!(
        (normal.mode, normal.nice_len, normal.finder, normal.depth),
        (Mode::Normal, 64, MatchFinder::Bt4, 0)
    );
    assert_eq!((normal.lc, normal.lp, normal.pb), (3, 0, 2));
    let extreme = Options::preset(3, true);
    assert_eq!(
        (extreme.mode, extreme.nice_len, extreme.depth),
        (Mode::Normal, 192, 0)
    );
    assert_eq!(Options::preset(9, true).nice_len, 273);
    assert_eq!(Options::preset(9, false).dict_size, 64 << 20);
}

#[test]
fn the_property_bytes_round_the_dictionary_up() {
    assert_eq!(Options::preset(6, false).lclppb(), 0x5d);
    assert_eq!(Options::preset(6, false).lzma2_props(), 0x16);
    assert_eq!(Options::preset(0, false).lzma2_props(), 0x0c);
    assert_eq!(Options::preset(9, false).lzma2_props(), 0x1c);
    let mut odd = Options::preset(6, false);
    odd.dict_size = (8 << 20) + 1;
    assert_eq!(odd.lzma2_props(), 0x17);
    odd.dict_size = 1;
    assert_eq!(odd.lzma2_props(), 0);
    odd.dict_size = u32::MAX;
    assert_eq!(odd.lzma2_props(), 40);
}

#[test]
fn small_inputs_are_the_bytes_xz_writes() {
    let six = Options::preset(6, false);
    assert_eq!(raw(&six, b"hello\n", 1), b"\x01\x00\x05hello\n\x00");
    assert_eq!(raw(&six, b"", 1), b"\x00");
    let hello = b"\x5d\x00\x00\x80\x00\xff\xff\xff\xff\xff\xff\xff\xff\x00\x34\x19\x49\xee\x8d\xdd\x3d\x3a\xdf\xff\xff\xdd\x12\x00\x00";
    assert_eq!(alone(&six, b"hello\n"), hello);
    assert_eq!(
        alone(&six, b""),
        b"\x5d\x00\x00\x80\x00\xff\xff\xff\xff\xff\xff\xff\xff\x00\x83\xff\xfb\xff\xff\xc0\x00\x00\x00"
    );
    assert_eq!(
        &alone(&Options::preset(0, true), b"hello\n")[..5],
        b"\x5d\x00\x00\x04\x00"
    );
    assert_eq!(
        &alone(&Options::preset(9, false), b"hello\n")[..5],
        b"\x5d\x00\x00\x00\x04"
    );
}

#[test]
fn every_preset_decodes_back_whatever_the_feed_width() {
    let data = sample();
    for level in 0..=9 {
        for extreme in [false, true] {
            let options = Options::preset(level, extreme);
            for width in [1 << 20, 4093] {
                let packed = raw(&options, &data, width);
                let back = unpack_raw(&packed, options.dict_size);
                assert!(back == data, "raw {level} {extreme} {width}");
            }
            let packed = alone(&options, &data);
            assert!(unpack_alone(&packed) == data, "alone {level} {extreme}");
        }
    }
}

#[test]
fn an_incompressible_run_goes_out_in_uncompressed_chunks() {
    let mut seed = 1u64;
    let noise: Vec<u8> = (0..200_000)
        .map(|_| {
            seed ^= seed << 13;
            seed ^= seed >> 7;
            seed ^= seed << 17;
            seed as u8
        })
        .collect();
    let options = Options::preset(1, false);
    let packed = raw(&options, &noise, 1 << 20);
    assert_eq!(packed[0], 1);
    assert!(packed.len() < noise.len() + noise.len() / 1000);
    assert!(unpack_raw(&packed, options.dict_size) == noise);
}

#[test]
fn the_checks_are_the_standard_polynomials() {
    assert_eq!(crc32(0, b"123456789"), 0xcbf4_3926);
    assert_eq!(crc32(crc32(0, b"1234"), b"56789"), 0xcbf4_3926);
    assert_eq!(crc64(0, b"123456789"), 0x995d_c9bb_df19_39fa);
    assert_eq!(crc64(crc64(0, b"12345"), b"6789"), 0x995d_c9bb_df19_39fa);
    assert_eq!(crc32(0, b""), 0);
}
