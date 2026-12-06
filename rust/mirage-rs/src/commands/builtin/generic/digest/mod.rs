use blake2::Blake2bVarCore;
use blake2::digest::Output;
use blake2::digest::block_api::{Buffer, UpdateCore, VariableOutputCore};
use md5::Md5;
use serde::Deserialize;
use sha1::Sha1;
use sha2::{Digest, Sha224, Sha256, Sha384, Sha512};

use crate::commands::builtin::utils::number;
use crate::{Stream, StreamError, constants::OUTPUT, parse_config, quoted};

mod check;
mod names;
mod sm3;
mod sums;
#[cfg(test)]
mod tests;

/// How a digest is written: lowercase hex, padded base64, or its bytes.
/// The CRC and the 16-bit sums write their number and size as text either
/// way but hex, and their number's bytes, most significant first, raw.
#[derive(Clone, Copy, Default, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
enum Encoding {
    #[default]
    Hex,
    Base64,
    Raw,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Config {
    /// The digest; a checksum list read with none takes any digest a tag
    /// names.
    #[serde(default)]
    algorithm: Option<String>,
    #[serde(default)]
    check_lines: bool,
    /// BLAKE2b's digest length in bits as -l was typed, one character per
    /// byte; none is 512.
    #[serde(default, deserialize_with = "crate::latin1_opt")]
    length: Option<Vec<u8>>,
    /// The command a refusal of the length names; b2sum when none is.
    #[serde(default)]
    command: Option<String>,
    /// Read the length only as a whole number, as cksum's option loop does
    /// with each -l it meets, before it knows the digest.
    #[serde(default)]
    number_only: bool,
    #[serde(default)]
    encoding: Encoding,
    /// A checksum list read as cksum reads one: blanks before a tag's
    /// name, and base64 digests.
    #[serde(default)]
    cksum: bool,
    /// The form of untagged lines the lists read before this one settled.
    #[serde(default)]
    reversed: Option<bool>,
    /// The tag the lists read before this one last named.
    #[serde(default)]
    tag: Option<String>,
}

/// The most bits BLAKE2b gives.
const FULL_LENGTH: u128 = 512;

/// -l as the option loop reads it (coreutils 9.7): a whole decimal past
/// blanks and one `+`, 0 or 512 and past it the whole 512, one under 512
/// a multiple of 8 unless only the number is read.
fn length(raw: Option<&[u8]>, command: &str, number_only: bool) -> Result<usize, StreamError> {
    let Some(raw) = raw else {
        return Ok(FULL_LENGTH as usize);
    };
    let refused = format!("{command}: invalid length: '{}'", quoted(raw));
    let bits =
        number::unsigned_decimal(raw).ok_or_else(|| StreamError::refusal(refused.as_bytes(), 1))?;
    if bits == 0 || bits >= FULL_LENGTH || number_only {
        return Ok(FULL_LENGTH as usize);
    }
    if bits % 8 != 0 {
        let refused = format!("{refused}\n{command}: length is not a multiple of 8");
        return Err(StreamError::refusal(refused.as_bytes(), 1));
    }
    Ok(bits as usize)
}

pub(crate) fn open(config: &[u8]) -> Result<Box<dyn Stream>, StreamError> {
    let config: Config = parse_config(config)?;
    if config.check_lines {
        let fixed = config.algorithm.as_deref().map(names::tag_of);
        let tag = match fixed {
            Some(Some(tag)) => tag.to_owned(),
            Some(None) => {
                let other = config.algorithm.unwrap_or_default();
                return Err(StreamError::new(format!("unknown digest: {other}")));
            }
            None => config.tag.unwrap_or_else(|| "CRC".to_owned()),
        };
        return Ok(Box::new(CheckLines {
            grammar: check::Grammar {
                algorithm: config.algorithm,
                cksum: config.cksum,
            },
            state: check::State {
                reversed: config.reversed,
                tag,
            },
            records: crate::commands::builtin::utils::records::Records::default(),
            line: 0,
            busy: false,
        }));
    }
    let Some(algorithm) = config.algorithm else {
        return Err(StreamError::new("no digest named"));
    };
    let kind = match algorithm.as_str() {
        "md5" => Kind::Md5(Md5::new()),
        "sha1" => Kind::Sha1(Sha1::new()),
        "sha224" => Kind::Sha224(Sha224::new()),
        "sha256" => Kind::Sha256(Sha256::new()),
        "sha384" => Kind::Sha384(Sha384::new()),
        "sha512" => Kind::Sha512(Sha512::new()),
        "sm3" => Kind::Sm3(Box::default()),
        "crc" => Kind::Crc(sums::Crc::default()),
        "crc32b" => Kind::Crc32b(flate2::Crc::new(), 0),
        "bsd" => Kind::Bsd(sums::Bsd::default()),
        "sysv" => Kind::Sysv(sums::Sysv::default()),
        names::BLAKE2B => {
            let command = config.command.as_deref().unwrap_or("b2sum");
            let bits = length(config.length.as_deref(), command, config.number_only)?;
            let bytes = bits / 8;
            let core = Blake2bVarCore::new(bytes)
                .map_err(|_| StreamError::new(format!("bad digest length: {bits}")))?;
            Kind::Blake2b(Box::new((core, Buffer::<Blake2bVarCore>::default(), bytes)))
        }
        other => return Err(StreamError::new(format!("unknown digest: {other}"))),
    };
    Ok(Box::new(Hasher {
        kind,
        encoding: config.encoding,
    }))
}

/// The checksum of everything fed, written on finish as `encoding` says.
struct Hasher {
    kind: Kind,
    encoding: Encoding,
}

enum Kind {
    Md5(Md5),
    Sha1(Sha1),
    Sha224(Sha224),
    Sha256(Sha256),
    Sha384(Sha384),
    Sha512(Sha512),
    Sm3(Box<sm3::Sm3>),
    /// BLAKE2b at a length set at run time, its pending partial block and
    /// its length in bytes.
    Blake2b(Box<(Blake2bVarCore, Buffer<Blake2bVarCore>, usize)>),
    Crc(sums::Crc),
    /// The CRC-32 of zlib and the bytes it covered.
    Crc32b(flate2::Crc, u64),
    Bsd(sums::Bsd),
    Sysv(sums::Sysv),
}

fn hex(digest: &[u8], out: &mut Vec<u8>) {
    const DIGITS: &[u8; 16] = b"0123456789abcdef";
    for byte in digest {
        out.push(DIGITS[usize::from(byte >> 4)]);
        out.push(DIGITS[usize::from(byte & 15)]);
    }
}

impl Hasher {
    fn digest(&mut self, digest: &[u8], out: &mut Vec<u8>) {
        match self.encoding {
            Encoding::Hex => hex(digest, out),
            Encoding::Base64 => {
                out.extend_from_slice(&crate::commands::builtin::generic::base64::encode(digest))
            }
            Encoding::Raw => out.extend_from_slice(digest),
        }
    }
}

/// A sum as an encoding writes it: its number's bytes raw, else its text.
fn number(encoding: Encoding, text: String, bytes: &[u8], out: &mut Vec<u8>) {
    if encoding == Encoding::Raw {
        out.extend_from_slice(bytes);
    } else {
        out.extend_from_slice(text.as_bytes());
    }
}

impl Stream for Hasher {
    fn feed(&mut self, input: &[u8], _out: &mut Vec<u8>) -> Result<(), StreamError> {
        match &mut self.kind {
            Kind::Md5(h) => h.update(input),
            Kind::Sha1(h) => h.update(input),
            Kind::Sha224(h) => h.update(input),
            Kind::Sha256(h) => h.update(input),
            Kind::Sha384(h) => h.update(input),
            Kind::Sha512(h) => h.update(input),
            Kind::Sm3(h) => h.update(input),
            Kind::Blake2b(state) => {
                let (core, buffer, _) = &mut **state;
                buffer.digest_blocks(input, |blocks| core.update_blocks(blocks));
            }
            Kind::Crc(h) => h.update(input),
            Kind::Crc32b(h, size) => {
                h.update(input);
                *size += input.len() as u64;
            }
            Kind::Bsd(h) => h.update(input),
            Kind::Sysv(h) => h.update(input),
        }
        Ok(())
    }

    fn finish(&mut self, out: &mut Vec<u8>) -> Result<(), StreamError> {
        let encoding = self.encoding;
        let digest: Vec<u8> = match &mut self.kind {
            Kind::Md5(h) => h.finalize_reset().to_vec(),
            Kind::Sha1(h) => h.finalize_reset().to_vec(),
            Kind::Sha224(h) => h.finalize_reset().to_vec(),
            Kind::Sha256(h) => h.finalize_reset().to_vec(),
            Kind::Sha384(h) => h.finalize_reset().to_vec(),
            Kind::Sha512(h) => h.finalize_reset().to_vec(),
            Kind::Sm3(h) => h.finish().to_vec(),
            Kind::Blake2b(state) => {
                let (core, buffer, bytes) = &mut **state;
                let mut digest = Output::<Blake2bVarCore>::default();
                core.finalize_variable_core(buffer, &mut digest);
                digest[..*bytes].to_vec()
            }
            Kind::Crc(h) => {
                let (crc, size) = h.sum();
                number(encoding, format!("{crc} {size}"), &crc.to_be_bytes(), out);
                return Ok(());
            }
            Kind::Crc32b(h, size) => {
                let crc = h.sum();
                number(encoding, format!("{crc} {size}"), &crc.to_be_bytes(), out);
                return Ok(());
            }
            Kind::Bsd(h) => {
                let (sum, size) = h.sum();
                let blocks = sums::blocks(size, 1024);
                number(
                    encoding,
                    format!("{sum:05} {blocks:5}"),
                    &sum.to_be_bytes(),
                    out,
                );
                return Ok(());
            }
            Kind::Sysv(h) => {
                let (sum, size) = h.sum();
                let blocks = sums::blocks(size, 512);
                number(encoding, format!("{sum} {blocks}"), &sum.to_be_bytes(), out);
                return Ok(());
            }
        };
        self.digest(&digest, out);
        Ok(())
    }

    /// `{"bits": N}`, the checksum's length.
    fn metadata(&self, out: &mut Vec<u8>) {
        let bits = match &self.kind {
            Kind::Md5(_) => 128,
            Kind::Sha1(_) => 160,
            Kind::Sha224(_) => 224,
            Kind::Sha256(_) | Kind::Sm3(_) => 256,
            Kind::Sha384(_) => 384,
            Kind::Sha512(_) => 512,
            Kind::Blake2b(state) => state.2 * 8,
            Kind::Crc(_) | Kind::Crc32b(..) => 32,
            Kind::Bsd(_) | Kind::Sysv(_) => 16,
        };
        out.extend_from_slice(serde_json::json!({ "bits": bits }).to_string().as_bytes());
    }
}

/// Checksum-list grammar, shared by both hosts. Paths stay on the host,
/// which hashes through the same dispatcher as any other file read. Each
/// line that is not skipped answers one record: its number, what it
/// names or null, the tag a malformed line is reported under, and the
/// form untagged lines take from here on.
struct CheckLines {
    grammar: check::Grammar,
    state: check::State,
    records: crate::commands::builtin::utils::records::Records,
    line: u64,
    busy: bool,
}

impl CheckLines {
    fn pump(&mut self, out: &mut Vec<u8>) -> Result<(), StreamError> {
        let start = out.len();
        self.busy = true;
        while out.len() - start < OUTPUT {
            let crate::commands::builtin::utils::records::Take::Record(line) =
                self.records.next_span(b'\n')
            else {
                self.busy = false;
                break;
            };
            self.line += 1;
            let line = String::from_utf8_lossy(line);
            let parsed = match check::read(&line, &self.grammar, &mut self.state) {
                check::Line::Skip => continue,
                check::Line::Malformed => None,
                check::Line::Parsed(parsed) => {
                    Some([parsed.digest, parsed.name, parsed.algorithm, parsed.shown])
                }
            };
            let record = serde_json::json!({
                "line": self.line,
                "parsed": parsed,
                "tag": self.state.tag,
                "reversed": self.state.reversed,
            });
            serde_json::to_writer(&mut *out, &record)
                .map_err(|err| StreamError::new(err.to_string()))?;
            out.push(b'\n');
        }
        Ok(())
    }
}

impl Stream for CheckLines {
    fn feed(&mut self, input: &[u8], out: &mut Vec<u8>) -> Result<(), StreamError> {
        self.records
            .push(input)
            .map_err(|_| StreamError::refusal(b"read error", 1))?;
        self.pump(out)
    }
    fn finish(&mut self, out: &mut Vec<u8>) -> Result<(), StreamError> {
        self.records.end();
        self.pump(out)
    }
    fn busy(&self) -> bool {
        self.busy
    }
    fn drain(&mut self, out: &mut Vec<u8>) -> Result<(), StreamError> {
        self.pump(out)
    }
}
