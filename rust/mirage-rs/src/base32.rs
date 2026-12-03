use serde::Deserialize;

use crate::base64::{Lines, scan_wrap};
use crate::scan_grammar::{Typed, Values};
use crate::{Stream, StreamError, parse_config};

const ALPHABET: &[u8; 32] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
const INVALID: &str = "base32: invalid input";
/// The input bytes one stack block of encoded digits stands for: whole
/// groups go a block at a time, as base64's do.
const BLOCK: usize = 5 * 1024;
/// The characters of one group, which stand for five bytes.
const GROUP: usize = 8;

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "snake_case", tag = "mode")]
enum Config {
    Encode {
        #[serde(deserialize_with = "crate::saturating_usize")]
        wrap: usize,
    },
    Decode {
        ignore_garbage: bool,
    },
}

pub(crate) fn scan(options: &[Typed]) -> Result<Values, StreamError> {
    scan_wrap("base32", options)
}

pub(crate) fn open(config: &[u8]) -> Result<Box<dyn Stream>, StreamError> {
    Ok(match parse_config::<Config>(config)? {
        Config::Encode { wrap } => Box::new(Encoder {
            lines: Lines::new(wrap),
            pending: [0; 4],
            held: 0,
        }),
        Config::Decode { ignore_garbage } => Box::new(Decoder {
            ignore_garbage,
            group: [0; GROUP],
            filled: 0,
        }),
    })
}

/// The eight characters of one group of at most five bytes: a short last
/// group spells only the digits its bits reach and pads the rest with `=`.
fn spelled(bytes: &[u8]) -> [u8; GROUP] {
    let mut word = [0u8; 8];
    word[3..3 + bytes.len()].copy_from_slice(bytes);
    let value = u64::from_be_bytes(word);
    let digits = (bytes.len() * 8).div_ceil(5);
    let mut group = [b'='; GROUP];
    for (slot, item) in group.iter_mut().enumerate().take(digits) {
        *item = ALPHABET[((value >> (35 - 5 * slot)) & 31) as usize];
    }
    group
}

/// GNU `base32`: 76 columns by default and `-w 0` for one unbroken line.
struct Encoder {
    lines: Lines,
    pending: [u8; 4],
    held: usize,
}

impl Stream for Encoder {
    fn feed(&mut self, mut input: &[u8], out: &mut Vec<u8>) -> Result<(), StreamError> {
        if self.held > 0 {
            let need = (5 - self.held).min(input.len());
            let mut group = [0u8; 5];
            group[..self.held].copy_from_slice(&self.pending[..self.held]);
            group[self.held..self.held + need].copy_from_slice(&input[..need]);
            input = &input[need..];
            if self.held + need < 5 {
                self.pending[..self.held + need].copy_from_slice(&group[..self.held + need]);
                self.held += need;
                return Ok(());
            }
            self.held = 0;
            self.lines.emit(&spelled(&group), out);
        }
        let whole = input.len() / 5 * 5;
        let mut block = [0; BLOCK / 5 * GROUP];
        for groups in input[..whole].chunks(BLOCK) {
            let encoded = &mut block[..groups.len() / 5 * GROUP];
            for (digits, group) in encoded.chunks_exact_mut(GROUP).zip(groups.chunks_exact(5)) {
                digits.copy_from_slice(&spelled(group));
            }
            self.lines.emit(encoded, out);
        }
        let tail = &input[whole..];
        self.pending[..tail.len()].copy_from_slice(tail);
        self.held = tail.len();
        Ok(())
    }

    fn finish(&mut self, out: &mut Vec<u8>) -> Result<(), StreamError> {
        if self.held > 0 {
            let pending = self.pending;
            let held = self.held;
            self.held = 0;
            self.lines.emit(&spelled(&pending[..held]), out);
        }
        self.lines.end(out);
        Ok(())
    }
}

/// Each byte's digit, or `NOT_A_DIGIT` for a byte outside the alphabet.
const DIGITS: [u8; 256] = {
    let mut digits = [NOT_A_DIGIT; 256];
    let mut index = 0;
    while index < ALPHABET.len() {
        digits[ALPHABET[index] as usize] = index as u8;
        index += 1;
    }
    digits
};
const NOT_A_DIGIT: u8 = 0x80;

/// GNU coreutils 9.7 `base32 -d`: newlines are skipped, `-i` skips any
/// other byte outside the alphabet and `=`, and what is left reads in
/// groups of eight across lines. A group writes the bytes its leading
/// digits complete, then holds only digits, or digits and the padding of
/// a short group: two, four, five or seven digits whose last leaves no
/// stray bit, then `=` to the group's end. A short last group with no `=`
/// reads as padded; one with an `=` is refused whole, writing nothing.
/// Decoding stops at the first refused group.
struct Decoder {
    ignore_garbage: bool,
    group: [u8; GROUP],
    filled: usize,
}

/// Write the bytes the leading digits of `chars` (one group, `whole` when
/// it holds all eight characters) complete, then refuse a group that is
/// not whole digits or a short group's padding.
fn group(chars: &[u8], whole: bool, out: &mut Vec<u8>) -> Result<(), StreamError> {
    if !whole && chars.contains(&b'=') {
        return Err(StreamError::new(INVALID));
    }
    let digits = chars
        .iter()
        .take_while(|&&byte| DIGITS[usize::from(byte)] != NOT_A_DIGIT)
        .count();
    let value = chars[..digits].iter().fold(0u64, |value, &byte| {
        (value << 5) | u64::from(DIGITS[usize::from(byte)])
    });
    let bits = digits * 5;
    let bytes = bits / 8;
    for at in 1..=bytes {
        out.push((value >> (bits - 8 * at)) as u8);
    }
    let padded = chars[digits..].iter().all(|&byte| byte == b'=');
    let short = matches!(digits, 2 | 4 | 5 | 7) && value & ((1 << (bits - 8 * bytes)) - 1) == 0;
    if digits == GROUP || (padded && short) {
        Ok(())
    } else {
        Err(StreamError::new(INVALID))
    }
}

/// Decode the whole groups of eight digits at the start of `input`, up to
/// the first group holding any other byte; returns the bytes read.
fn whole_groups(input: &[u8], block: &mut [u8; BLOCK], out: &mut Vec<u8>) -> usize {
    let mut read = 0;
    for window in input.chunks(BLOCK / 5 * GROUP) {
        let mut groups = 0;
        for (chars, bytes) in window.chunks_exact(GROUP).zip(block.chunks_exact_mut(5)) {
            let mut value = 0u64;
            let mut seen = 0u8;
            for &byte in chars {
                let digit = DIGITS[usize::from(byte)];
                seen |= digit;
                value = (value << 5) | u64::from(digit);
            }
            if seen & NOT_A_DIGIT != 0 {
                break;
            }
            bytes.copy_from_slice(&value.to_be_bytes()[3..]);
            groups += 1;
        }
        out.extend_from_slice(&block[..groups * 5]);
        read += groups * GROUP;
        if groups < window.len() / GROUP {
            break;
        }
    }
    read
}

impl Stream for Decoder {
    fn feed(&mut self, mut input: &[u8], out: &mut Vec<u8>) -> Result<(), StreamError> {
        out.reserve(input.len() / GROUP * 5 + 5);
        let mut block = [0; BLOCK];
        while let Some((&byte, rest)) = input.split_first() {
            if self.filled == 0 {
                let read = whole_groups(input, &mut block, out);
                if read > 0 {
                    input = &input[read..];
                    continue;
                }
            }
            input = rest;
            let digit = DIGITS[usize::from(byte)] != NOT_A_DIGIT;
            if byte == b'\n' || (self.ignore_garbage && !digit && byte != b'=') {
                continue;
            }
            self.group[self.filled] = byte;
            self.filled += 1;
            if self.filled == GROUP {
                self.filled = 0;
                group(&self.group, true, out)?;
            }
        }
        Ok(())
    }

    fn finish(&mut self, out: &mut Vec<u8>) -> Result<(), StreamError> {
        let filled = std::mem::take(&mut self.filled);
        if filled == 0 {
            return Ok(());
        }
        group(&self.group[..filled], false, out)
    }
}

#[cfg(test)]
mod tests {
    use crate::run;

    const ENCODE: &str = r#"{"mode":"encode","wrap":76}"#;
    const DECODE: &str = r#"{"mode":"decode","ignore_garbage":false}"#;
    const IGNORE: &str = r#"{"mode":"decode","ignore_garbage":true}"#;

    fn decoded(config: &str, input: &[u8]) -> (Vec<u8>, bool) {
        let (out, refused) = run("base32", config, &[input]);
        (out, refused.is_none())
    }

    #[test]
    fn encodes_like_gnu() {
        assert_eq!(run("base32", ENCODE, &[b"hello"]).0, b"NBSWY3DP\n");
        assert_eq!(
            run(
                "base32",
                ENCODE,
                &[b"\x00\x01\x02\x03\x04\x05\x06\x07\x08\x09\xff"]
            )
            .0,
            b"AAAQEAYEAUDAOCAJ74======\n"
        );
        for (input, spelled) in [
            (&b"f"[..], &b"MY======\n"[..]),
            (b"fo", b"MZXQ====\n"),
            (b"foo", b"MZXW6===\n"),
            (b"foob", b"MZXW6YQ=\n"),
            (b"fooba", b"MZXW6YTB\n"),
            (b"foobar", b"MZXW6YTBOI======\n"),
        ] {
            assert_eq!(run("base32", ENCODE, &[input]).0, spelled);
        }
        assert_eq!(
            run("base32", r#"{"mode":"encode","wrap":4}"#, &[b"hi"]).0,
            b"NBUQ\n====\n"
        );
        assert_eq!(
            run("base32", r#"{"mode":"encode","wrap":0}"#, &[b"hi"]).0,
            b"NBUQ===="
        );
        assert_eq!(run("base32", ENCODE, &[b""]).0, b"");
    }

    // Encoding goes a block of 5 KiB of input at a time and decoding a
    // window of whole groups, so an input several blocks long, fed whole
    // and in pieces that cut groups and lines, must encode the same and
    // decode back to itself.
    #[test]
    fn encodes_and_decodes_across_its_blocks() {
        let data: Vec<u8> = (0u32..12000).map(|n| (n * 31 + n / 7) as u8).collect();
        let (whole, _) = run("base32", ENCODE, &[&data]);
        let pieces: Vec<&[u8]> = data.chunks(1001).collect();
        assert_eq!(run("base32", ENCODE, &pieces).0, whole);
        let one_line: Vec<u8> = data.chunks(5).flat_map(super::spelled).collect();
        let wrapped: Vec<u8> = one_line
            .chunks(76)
            .flat_map(|line| line.iter().copied().chain(*b"\n"))
            .collect();
        assert_eq!(whole, wrapped);
        for encoded in [&wrapped, &one_line] {
            let pieces: Vec<&[u8]> = encoded.chunks(333).collect();
            assert_eq!(run("base32", DECODE, &[encoded]), (data.clone(), None));
            assert_eq!(run("base32", DECODE, &pieces), (data.clone(), None));
        }
    }

    // Outputs from GNU coreutils 9.7 base32 -d (debian:stable-slim): what
    // each input writes and whether it is accepted.
    #[test]
    fn decodes_like_gnu() {
        for (input, out, accepted) in [
            (&b"NBSWY3DP"[..], &b"hello"[..], true),
            (b"NBSWY3DPEE======", b"hello!", true),
            (b"NBSWY3DPEE", b"hello!", true),
            (b"NBSWY3DP\nEE======\n", b"hello!", true),
            (b"NBSWY3DPEE======NBSWY3DP", b"hello!hello", true),
            (b"NBSW*Y3DP", b"he", false),
            (b"nbswy3dp", b"", false),
            (b"NBSWY3D", b"hell", false),
            (b"NBSWY3", b"hel", false),
            (b"NBSWY", b"hel", true),
            (b"NBSW", b"he", false),
            (b"NBS", b"h", false),
            (b"NB", b"h", false),
            (b"N", b"", false),
            (b"NBSWY3DPE=======", b"hello", false),
            (b"NBSWY===", b"hel", true),
            (b"NBSWY3DPEF======", b"hello!", false),
            (b"NBSWY3DPEE====", b"hello", false),
            (b"NBSWY3DPEE=", b"hello", false),
            (b"NB======", b"h", false),
            (b"NBSWY3D=", b"hell", false),
            (b"NBSWY3DPEE======\n\nNB", b"hello!h", false),
            (b"NBSWY3DP=", b"hello", false),
            (b"=", b"", false),
            (b"NB SW Y3 DP", b"h", false),
            (b"NBSWY3DP\r\n", b"hello", false),
            (b"EEE=====", b"!", false),
            (b"EE====EE", b"!", false),
            (b"EE=====", b"", false),
            (b"NBSWY3=", b"", false),
            (b"NBSWY3=P", b"hel", false),
            (b"NBSWY=DP", b"hel", false),
            (b"NBSWY===NBSWY===", b"helhel", true),
            (b"NBSWY3DPE", b"hello", false),
            (b"NBSW=Y3D", b"he", false),
            (b"NBSWY3DPEE=====\n=", b"hello!", true),
            (b"NB\nSW\nY3\nDP", b"hello", true),
            (b"NBSWY3DPEE*", b"hello!", false),
            (b"EE*", b"!", false),
            (b"NBSWY3D*", b"hell", false),
            (b"EE\n", b"!", true),
            (b"E=E", b"", false),
            (b"NBSWY===\nNB", b"helh", false),
            (b"NBSWY3DPEE\nNB", b"hello!\x1a", false),
            (b"EE=====\n=EE", b"!!", true),
            (b"NBSWY3DPEB3W64TMMQ", b"hello world", true),
            (b"NBSWYA==", b"hel", false),
            (b"NBSWYA", b"hel", false),
            (b"NAA=====", b"h", false),
            (b"NAA", b"h", false),
            (b"A=======", b"", false),
            (b"A", b"", false),
            (b"NBSWY3A=", b"hell", true),
            (b"NBSQ", b"he", true),
        ] {
            assert_eq!(
                decoded(DECODE, input),
                (out.to_vec(), accepted),
                "{}",
                String::from_utf8_lossy(input)
            );
        }
        for (input, out, accepted) in [
            (&b"NBSW*Y3DP"[..], &b"hello"[..], true),
            (b"NBSWY3DPEE===*==", b"hello", false),
            (b"NB SW Y3 DP", b"hello", true),
            (b"NBS=WY3DP", b"h", false),
            (b"NBSWY3DPEE======*", b"hello!", true),
        ] {
            assert_eq!(
                decoded(IGNORE, input),
                (out.to_vec(), accepted),
                "{}",
                String::from_utf8_lossy(input)
            );
        }
        let (_, refused) = run("base32", DECODE, &[b"N"]);
        assert_eq!(
            refused.map(|err| err.message),
            Some("base32: invalid input".into())
        );
    }

    // Groups decode the same whether a whole run of them arrives at once
    // or a byte at a time, whatever the input holds.
    #[test]
    fn whole_groups_decode_as_one_byte_at_a_time_does() {
        let data: Vec<u8> = (0u32..3000).map(|n| (n * 7 + n / 13) as u8).collect();
        let (encoded, _) = run("base32", r#"{"mode":"encode","wrap":0}"#, &[&data]);
        let mut garbage = encoded.clone();
        garbage.insert(101, b'*');
        let cases = [
            encoded.clone(),
            encoded.chunks(37).collect::<Vec<_>>().join(&b'\n'),
            garbage,
            [b"NBSWY===".as_slice(), &encoded[..400]].concat(),
            [&encoded[..402], b"=".as_slice()].concat(),
            [&encoded[..404], b"====".as_slice(), &encoded[..8]].concat(),
        ];
        for config in [DECODE, IGNORE] {
            for case in &cases {
                let (whole, refused) = run("base32", config, &[case]);
                let bytes: Vec<&[u8]> = case.chunks(1).collect();
                let (single, single_refused) = run("base32", config, &bytes);
                assert_eq!(whole, single);
                assert_eq!(
                    refused.map(|err| err.message),
                    single_refused.map(|err| err.message)
                );
            }
        }
    }
}
