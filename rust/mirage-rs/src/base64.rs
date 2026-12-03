use serde::Deserialize;

use serde_json::Value as Json;

use crate::number;
use crate::scan_grammar::{Typed, Values, unknown};
use crate::{Stream, StreamError, parse_config, quoted};

const ALPHABET: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
const INVALID: &str = "base64: invalid input";
/// The input bytes a stack block of encoded digits stands for. Encoding
/// and decoding append a block or a window of groups at a time, never a
/// group. Each append stores the vector's length, and that store stalls
/// behind the group's own when the buffer sits in a transparent huge page,
/// where glibc 2.42 and later leave it once the heap has grown.
const BLOCK: usize = 3 * 1024;
/// The digits one decoded window covers.
const WINDOW: usize = 256;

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
    scan_wrap("base64", options)
}

/// `-w` as GNU base64 and base32 9.7 read each one typed: a whole signed
/// decimal, refused below 0, and a width past `intmax_t` is no wrapping at
/// all. `program` names the command in a refusal.
pub(crate) fn scan_wrap(program: &str, options: &[Typed]) -> Result<Values, StreamError> {
    let mut values = Values::new();
    for (name, raw) in options {
        if name != "wrap" {
            return Err(unknown(program, name));
        }
        let Some(wrap) = number::signed_decimal(raw).filter(|&wrap| wrap >= 0) else {
            let refused = format!("{program}: invalid wrap size: '{}'", quoted(raw));
            return Err(StreamError::refusal(refused.as_bytes(), 1));
        };
        let wrap = u64::try_from(wrap)
            .ok()
            .filter(|&wrap| wrap <= i64::MAX as u64);
        values.insert(name.clone(), Json::from(wrap.unwrap_or(0)));
    }
    Ok(values)
}

pub(crate) fn open(config: &[u8]) -> Result<Box<dyn Stream>, StreamError> {
    Ok(match parse_config::<Config>(config)? {
        Config::Encode { wrap } => Box::new(Encoder {
            lines: Lines::new(wrap),
            pending: [0; 2],
            held: 0,
        }),
        Config::Decode { ignore_garbage } => Box::new(Decoder {
            ignore_garbage,
            digits: 0,
            value: 0,
            padding: false,
        }),
    })
}

/// Encoded digits in lines of `width` (0 for one unbroken line), as GNU
/// base64 and base32 write them: a final newline only when the last line
/// is not empty.
pub(crate) struct Lines {
    width: usize,
    column: usize,
}

impl Lines {
    pub(crate) fn new(width: usize) -> Self {
        Lines { width, column: 0 }
    }

    pub(crate) fn emit(&mut self, encoded: &[u8], out: &mut Vec<u8>) {
        if self.width == 0 {
            out.extend_from_slice(encoded);
            return;
        }
        let start = out.len();
        let first = self.width - self.column;
        let breaks = match encoded.len().checked_sub(first) {
            Some(past) => 1 + past / self.width,
            None => 0,
        };
        out.resize(start + encoded.len() + breaks, b'\n');
        let room = &mut out[start..];
        let mut at = 0;
        let mut rest = encoded;
        while !rest.is_empty() {
            let take = rest.len().min(self.width - self.column);
            room[at..at + take].copy_from_slice(&rest[..take]);
            at += take;
            rest = &rest[take..];
            self.column += take;
            if self.column == self.width {
                at += 1;
                self.column = 0;
            }
        }
    }

    pub(crate) fn end(&mut self, out: &mut Vec<u8>) {
        if self.width > 0 && self.column > 0 {
            out.push(b'\n');
            self.column = 0;
        }
    }
}

/// GNU `base64`: 76 columns by default and `-w 0` for one unbroken line.
struct Encoder {
    lines: Lines,
    pending: [u8; 2],
    held: usize,
}

impl Encoder {
    fn group(&mut self, bytes: &[u8], out: &mut Vec<u8>) {
        let mut quad = [b'='; 4];
        let value = (u32::from(bytes[0]) << 16)
            | (u32::from(*bytes.get(1).unwrap_or(&0)) << 8)
            | u32::from(*bytes.get(2).unwrap_or(&0));
        let digits = bytes.len() + 1;
        for (slot, item) in quad.iter_mut().enumerate().take(digits) {
            *item = ALPHABET[((value >> (18 - 6 * slot)) & 63) as usize];
        }
        self.lines.emit(&quad, out);
    }
}

impl Stream for Encoder {
    fn feed(&mut self, mut input: &[u8], out: &mut Vec<u8>) -> Result<(), StreamError> {
        if self.held > 0 {
            let need = (3 - self.held).min(input.len());
            let mut group = [0u8; 3];
            group[..self.held].copy_from_slice(&self.pending[..self.held]);
            group[self.held..self.held + need].copy_from_slice(&input[..need]);
            input = &input[need..];
            if self.held + need < 3 {
                self.pending[..self.held + need].copy_from_slice(&group[..self.held + need]);
                self.held += need;
                return Ok(());
            }
            self.held = 0;
            self.group(&group, out);
        }
        let whole = input.len() / 3 * 3;
        let mut block = [0; BLOCK / 3 * 4];
        for groups in input[..whole].chunks(BLOCK) {
            let encoded = &mut block[..groups.len() / 3 * 4];
            for (digits, group) in encoded.chunks_exact_mut(4).zip(groups.chunks_exact(3)) {
                let value =
                    (u32::from(group[0]) << 16) | (u32::from(group[1]) << 8) | u32::from(group[2]);
                digits.copy_from_slice(&[
                    ALPHABET[(value >> 18) as usize],
                    ALPHABET[((value >> 12) & 63) as usize],
                    ALPHABET[((value >> 6) & 63) as usize],
                    ALPHABET[(value & 63) as usize],
                ]);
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
            self.group(&pending[..held], out);
        }
        self.lines.end(out);
        Ok(())
    }
}

/// GNU coreutils 9.7 `base64 -d`: newlines are skipped, `-i` skips any
/// other byte outside the alphabet, unpadded tails and concatenated padded
/// blocks decode, and an invalid byte keeps the prefix decoded before it.
struct Decoder {
    ignore_garbage: bool,
    digits: u32,
    value: u32,
    padding: bool,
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

fn digit_of(byte: u8) -> Option<u32> {
    let digit = DIGITS[usize::from(byte)];
    (digit != NOT_A_DIGIT).then_some(u32::from(digit))
}

/// `bytes` in base64 on one line, its last group padded with `=`.
pub(crate) fn encode(bytes: &[u8]) -> Vec<u8> {
    let mut out = Vec::with_capacity(bytes.len().div_ceil(3) * 4);
    for group in bytes.chunks(3) {
        let value = (u32::from(group[0]) << 16)
            | (u32::from(*group.get(1).unwrap_or(&0)) << 8)
            | u32::from(*group.get(2).unwrap_or(&0));
        for slot in 0..4 {
            out.push(if slot <= group.len() {
                ALPHABET[((value >> (18 - 6 * slot)) & 63) as usize]
            } else {
                b'='
            });
        }
    }
    out
}

/// The bytes a whole padded base64 word stands for, or None when the word
/// holds a byte outside the alphabet, is not whole groups of four, or has
/// padding anywhere but the end of its last group.
pub(crate) fn decode_padded(word: &[u8]) -> Option<Vec<u8>> {
    if word.len() % 4 != 0 {
        return None;
    }
    let pad = word.iter().rev().take_while(|&&byte| byte == b'=').count();
    if pad > 2 {
        return None;
    }
    let mut out = Vec::with_capacity(word.len() / 4 * 3);
    let digits = &word[..word.len() - pad];
    let mut value = 0u32;
    for (at, &byte) in digits.iter().enumerate() {
        value = (value << 6) | digit_of(byte)?;
        if at % 4 == 3 {
            out.extend_from_slice(&value.to_be_bytes()[1..]);
            value = 0;
        }
    }
    match digits.len() % 4 {
        0 => {}
        2 => out.push((value >> 4) as u8),
        3 => out.extend_from_slice(&((value >> 2) as u16).to_be_bytes()),
        _ => return None,
    }
    Some(out)
}

/// Decode the whole groups of four digits at the start of `input`, up to
/// the first group holding any other byte; returns the bytes decoded.
fn whole_groups(input: &[u8], block: &mut [u8; WINDOW / 4 * 3], out: &mut Vec<u8>) -> usize {
    let mut read = 0;
    for window in input.chunks(WINDOW) {
        let mut groups = 0;
        for (group, bytes) in window.chunks_exact(4).zip(block.chunks_exact_mut(3)) {
            let [a, b, c, d] = [0, 1, 2, 3].map(|at| DIGITS[usize::from(group[at])]);
            if (a | b | c | d) & NOT_A_DIGIT != 0 {
                break;
            }
            let value =
                (u32::from(a) << 18) | (u32::from(b) << 12) | (u32::from(c) << 6) | u32::from(d);
            bytes.copy_from_slice(&value.to_be_bytes()[1..]);
            groups += 1;
        }
        out.extend_from_slice(&block[..groups * 3]);
        read += groups * 4;
        if groups < window.len() / 4 {
            break;
        }
    }
    read
}

impl Decoder {
    fn stray_bits(&self) -> bool {
        self.digits != 0 && self.value & ((1 << (2 * (4 - self.digits))) - 1) != 0
    }

    fn byte(&mut self, byte: u8, out: &mut Vec<u8>) -> Result<(), StreamError> {
        let digit = digit_of(byte);
        if byte == b'\n' || (self.ignore_garbage && digit.is_none() && byte != b'=') {
            return Ok(());
        }
        if self.padding {
            if byte != b'=' {
                return Err(StreamError::new(INVALID));
            }
            self.padding = false;
        } else if let Some(digit) = digit {
            self.value = (self.value << 6) | digit;
            self.digits += 1;
            if self.digits >= 2 {
                out.push(((self.value >> (2 * (4 - self.digits))) & 255) as u8);
            }
            if self.digits == 4 {
                self.digits = 0;
                self.value = 0;
            }
        } else if byte == b'=' && (self.digits == 2 || self.digits == 3) {
            if self.stray_bits() {
                return Err(StreamError::new(INVALID));
            }
            self.padding = self.digits == 2;
            self.digits = 0;
            self.value = 0;
        } else {
            return Err(StreamError::new(INVALID));
        }
        Ok(())
    }
}

impl Stream for Decoder {
    fn feed(&mut self, mut input: &[u8], out: &mut Vec<u8>) -> Result<(), StreamError> {
        out.reserve(input.len() / 4 * 3 + 3);
        let mut block = [0; WINDOW / 4 * 3];
        while let Some((&byte, rest)) = input.split_first() {
            if self.digits == 0 && !self.padding {
                let read = whole_groups(input, &mut block, out);
                if read > 0 {
                    input = &input[read..];
                    continue;
                }
            }
            self.byte(byte, out)?;
            input = rest;
        }
        Ok(())
    }

    fn finish(&mut self, _out: &mut Vec<u8>) -> Result<(), StreamError> {
        if self.padding || self.digits == 1 || self.stray_bits() {
            return Err(StreamError::new(INVALID));
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use crate::run;

    const ENCODE: &str = r#"{"mode":"encode","wrap":76}"#;
    const DECODE: &str = r#"{"mode":"decode","ignore_garbage":false}"#;

    #[test]
    fn encodes_across_chunk_boundaries() {
        let data: Vec<u8> = (0u8..=255).cycle().take(1000).collect();
        let (whole, _) = run("base64", ENCODE, &[&data]);
        let pieces: Vec<&[u8]> = data.chunks(7).collect();
        let (split, _) = run("base64", ENCODE, &pieces);
        assert_eq!(whole, split);
        assert!(whole.ends_with(b"\n"));
        assert!(whole.split(|&b| b == b'\n').all(|line| line.len() <= 76));
    }

    // Encoding goes a block of 3 KiB of input at a time and decoding a
    // window of 256 digits, so an input several blocks long, fed whole and
    // in pieces that cut groups and lines, must encode as group-by-group
    // encoding does and decode back to itself.
    #[test]
    fn encodes_and_decodes_across_its_blocks() {
        let data: Vec<u8> = (0u32..7000).map(|n| (n * 31 + n / 7) as u8).collect();
        let digits: Vec<u8> = data
            .chunks(3)
            .flat_map(|group| {
                let value = group
                    .iter()
                    .chain([0, 0].iter())
                    .take(3)
                    .fold(0u32, |acc, &byte| acc << 8 | u32::from(byte));
                (0..4).map(move |slot| {
                    if slot <= group.len() {
                        super::ALPHABET[(value >> (18 - 6 * slot) & 63) as usize]
                    } else {
                        b'='
                    }
                })
            })
            .collect();
        let wrapped: Vec<u8> = digits
            .chunks(76)
            .flat_map(|line| line.iter().copied().chain(*b"\n"))
            .collect();
        let pieces: Vec<&[u8]> = data.chunks(1001).collect();
        assert_eq!(run("base64", ENCODE, &[&data]).0, wrapped);
        assert_eq!(run("base64", ENCODE, &pieces).0, wrapped);
        let unwrapped = r#"{"mode":"encode","wrap":0}"#;
        assert_eq!(run("base64", unwrapped, &pieces).0, digits);
        for encoded in [&wrapped, &digits] {
            let pieces: Vec<&[u8]> = encoded.chunks(333).collect();
            assert_eq!(run("base64", DECODE, &[encoded]), (data.clone(), None));
            assert_eq!(run("base64", DECODE, &pieces), (data.clone(), None));
        }
    }

    // A wrap width as large as the address space (`-w` past it saturates)
    // leaves the column and a block's length summing past `usize` on
    // wasm32, so the line breaks a block needs are counted without adding
    // them: ten digits finish the line, and the rest start the next.
    #[test]
    fn a_line_near_the_widest_wrap_breaks_once() {
        let mut encoder = super::Encoder {
            lines: super::Lines {
                width: usize::MAX,
                column: usize::MAX - 10,
            },
            pending: [0; 2],
            held: 0,
        };
        let mut out = Vec::new();
        crate::Stream::feed(&mut encoder, &[0; 30], &mut out).unwrap();
        assert_eq!(out, [&[b'A'; 10][..], b"\n", &[b'A'; 30]].concat());
    }

    #[test]
    fn encodes_like_gnu() {
        assert_eq!(run("base64", ENCODE, &[b"hello"]).0, b"aGVsbG8=\n");
        assert_eq!(
            run("base64", r#"{"mode":"encode","wrap":0}"#, &[b"hi"]).0,
            b"aGk="
        );
        assert_eq!(
            run("base64", r#"{"mode":"encode","wrap":4}"#, &[b"hello"]).0,
            b"aGVs\nbG8=\n"
        );
        assert_eq!(run("base64", ENCODE, &[b""]).0, b"");
    }

    #[test]
    fn whole_groups_decode_as_one_byte_at_a_time_does() {
        let data: Vec<u8> = (0u32..3000).map(|n| (n * 7 + n / 13) as u8).collect();
        let (encoded, _) = run("base64", r#"{"mode":"encode","wrap":0}"#, &[&data]);
        assert_eq!(run("base64", DECODE, &[&encoded]).0, data);
        let mut garbage = encoded.clone();
        garbage.insert(101, b'*');
        let cases = [
            encoded.clone(),
            encoded.chunks(37).collect::<Vec<_>>().join(&b'\n'),
            garbage,
            [b"aGk=aGk=".as_slice(), &encoded[..400]].concat(),
            [&encoded[..403], b"=".as_slice()].concat(),
            [&encoded[..402], b"==".as_slice(), &encoded[..8]].concat(),
        ];
        for ignore in [false, true] {
            let config = format!(r#"{{"mode":"decode","ignore_garbage":{ignore}}}"#);
            for case in &cases {
                let (whole, refused) = run("base64", &config, &[case]);
                let bytes: Vec<&[u8]> = case.chunks(1).collect();
                let (single, single_refused) = run("base64", &config, &bytes);
                assert_eq!(whole, single);
                assert_eq!(
                    refused.map(|err| err.message),
                    single_refused.map(|err| err.message)
                );
            }
        }
    }

    #[test]
    fn decodes_like_gnu() {
        assert_eq!(
            run("base64", DECODE, &[b"aGVs", b"bG8=\n"]),
            (b"hello".to_vec(), None)
        );
        assert_eq!(run("base64", DECODE, &[b"aGk"]).0, b"hi");
        assert_eq!(run("base64", DECODE, &[b"aGk=aGk="]).0, b"hihi");
        let (out, err) = run("base64", DECODE, &[b"aGVs*bG8="]);
        assert_eq!(out, b"hel");
        assert_eq!(err.map(|e| e.message), Some("base64: invalid input".into()));
        let ignore = r#"{"mode":"decode","ignore_garbage":true}"#;
        assert_eq!(run("base64", ignore, &[b"aG*Vs"]).0, b"hel");
        assert!(run("base64", DECODE, &[b"a"]).1.is_some());
        assert!(run("base64", DECODE, &[b"aGl="]).1.is_some());
    }
}
