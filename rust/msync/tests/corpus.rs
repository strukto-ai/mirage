//! The shared corpus: every case, assembled from its text parts, must hash to
//! its digest; an invalid case must be refused for its reason however the
//! input is chunked; a valid one must decode to its frames and re-encode to
//! the same bytes.
//!
//! `corpus.json` lists each case's `parts` in order. A part is a string (its
//! UTF-8 bytes), `{"hex": h}` (raw bytes), `{"repeat": h, "count": n}` (raw
//! bytes `n` times), or `{"frame": text}` (a record header: `text` as UTF-8
//! behind its u32 big-endian length), which `count` and `width` repeat with
//! `{index}` replaced by the zero-padded index. The builder only
//! concatenates, so the digest pins the bytes for every reader.

use msync::{Canonical, Decoder, Encoder, Entry, Event, canonical};
use serde_json::Value;
use sha2::{Digest as _, Sha256};

struct Case {
    name: String,
    reason: Option<String>,
    bytes: Vec<u8>,
    frames: Vec<String>,
}

fn hex(text: &str) -> Vec<u8> {
    (0..text.len())
        .step_by(2)
        .map(|at| u8::from_str_radix(&text[at..at + 2], 16).unwrap())
        .collect()
}

fn cases() -> Vec<Case> {
    let corpus: Value = serde_json::from_str(include_str!("corpus.json")).unwrap();
    corpus
        .as_array()
        .unwrap()
        .iter()
        .map(|case| {
            let mut bytes = Vec::new();
            let mut frames = Vec::new();
            for part in case["parts"].as_array().unwrap() {
                if let Some(text) = part.as_str() {
                    bytes.extend_from_slice(text.as_bytes());
                } else if let Some(raw) = part.get("hex") {
                    bytes.extend(hex(raw.as_str().unwrap()));
                } else if let Some(unit) = part.get("repeat") {
                    let count = part["count"].as_u64().unwrap() as usize;
                    bytes.extend(hex(unit.as_str().unwrap()).repeat(count));
                } else {
                    let template = part["frame"].as_str().unwrap();
                    let count = part.get("count").and_then(Value::as_u64);
                    for index in 0..count.unwrap_or(1) {
                        let text = match count {
                            Some(_) => {
                                let width = part["width"].as_u64().unwrap() as usize;
                                template.replace("{index}", &format!("{index:0width$}"))
                            }
                            None => template.to_owned(),
                        };
                        bytes.extend_from_slice(&(text.len() as u32).to_be_bytes());
                        bytes.extend_from_slice(text.as_bytes());
                        frames.push(text);
                    }
                }
            }
            let name = case["name"].as_str().unwrap().to_owned();
            let digest: String = Sha256::digest(&bytes)
                .iter()
                .map(|byte| format!("{byte:02x}"))
                .collect();
            assert_eq!(digest, case["sha256"].as_str().unwrap(), "{name}: digest");
            Case {
                name,
                reason: case.get("reason").map(|r| r.as_str().unwrap().to_owned()),
                bytes,
                frames,
            }
        })
        .collect()
}

/// A decoded archive: its headers in canonical JSON, and each file's body.
#[derive(Debug, Default, PartialEq)]
struct Decoded {
    headers: Vec<Vec<u8>>,
    control: Option<msync::Control>,
    entries: Vec<(Entry, Vec<u8>)>,
}

/// Splits `bytes` into chunks whose sizes cycle through `sizes`.
fn split<'a>(mut bytes: &'a [u8], sizes: &[usize]) -> Vec<&'a [u8]> {
    let mut chunks = Vec::new();
    for size in sizes.iter().cycle() {
        if bytes.is_empty() {
            break;
        }
        let (chunk, rest) = bytes.split_at((*size).min(bytes.len()));
        chunks.push(chunk);
        bytes = rest;
    }
    chunks
}

/// Decodes `bytes` fed in chunks of the given sizes, in turn. Each file
/// must end with exactly one `BodyEnd`, right after its last body byte, and
/// a whole archive's transfer digest must be the SHA-256 of `bytes`.
fn decode(bytes: &[u8], sizes: &[usize]) -> Result<Decoded, msync::Reason> {
    let mut decoder = Decoder::new();
    let mut decoded = Decoded::default();
    let mut open: Option<u64> = None;
    for mut input in split(bytes, sizes) {
        while let Some(event) = decoder.next(&mut input)? {
            match event {
                Event::Control(control) => {
                    decoded.headers.push(canonical(&control));
                    decoded.control = Some(control);
                }
                Event::Entry(entry) => {
                    assert_eq!(open, None, "entry inside a body");
                    if let Entry::File(file) = &entry {
                        open = Some(file.size);
                    }
                    decoded.headers.push(canonical(&entry));
                    decoded.entries.push((entry, Vec::new()));
                }
                Event::Body(body) => {
                    let left = open.as_mut().expect("body outside a file");
                    *left -= body.len() as u64;
                    decoded.entries.last_mut().unwrap().1.extend(body);
                }
                Event::BodyEnd => assert_eq!(open.take(), Some(0), "early or extra BodyEnd"),
                Event::End(end) => decoded.headers.push(canonical(&end)),
            }
        }
    }
    let transfer = decoder.transfer_digest()?;
    assert_eq!(transfer, msync::Digest::of(bytes), "transfer digest");
    assert_eq!(open, None, "file without BodyEnd");
    Ok(decoded)
}

fn encode(decoded: &Decoded) -> Vec<u8> {
    let mut out = Vec::new();
    let mut encoder = Encoder::new(decoded.control.as_ref().unwrap(), &mut out).unwrap();
    for (entry, body) in &decoded.entries {
        encoder.entry(entry, &mut out).unwrap();
        encoder.body(body).unwrap();
        out.extend_from_slice(body);
    }
    let end = encoder.finish(&mut out).unwrap();
    let mut raw = Vec::new();
    end.write_json(&mut raw);
    assert_eq!(&raw, decoded.headers.last().unwrap());
    out
}

/// Chunk sizes each case is fed in: every size up to the case's length for
/// a small case; for a large one, sizes that straddle length prefixes and
/// headers, a host's 96 KiB window, and an uneven mix.
fn chunkings(len: usize) -> Vec<Vec<usize>> {
    if len <= 8192 {
        return (1..=len.max(1)).map(|size| vec![size]).collect();
    }
    vec![
        vec![1],
        vec![3],
        vec![4],
        vec![4096],
        vec![96 * 1024],
        vec![1, 7, 2, 600, 5, 65_543],
    ]
}

#[test]
fn every_case_decodes_as_its_reason_says() {
    let cases = cases();
    assert_eq!(cases.len(), 64);
    for case in &cases {
        let whole = decode(&case.bytes, &[case.bytes.len().max(1)]);
        for sizes in chunkings(case.bytes.len()) {
            assert_eq!(
                decode(&case.bytes, &sizes),
                whole,
                "{}: chunk sizes {sizes:?}",
                case.name
            );
        }
        match (&case.reason, whole) {
            (Some(reason), Err(found)) => assert_eq!(found.as_str(), reason, "{}", case.name),
            (Some(reason), Ok(_)) => panic!("{}: decoded, expected {reason}", case.name),
            (None, Err(found)) => panic!("{}: refused as {found}", case.name),
            (None, Ok(decoded)) => {
                let frames: Vec<&[u8]> = case.frames.iter().map(|f| f.as_bytes()).collect();
                let headers: Vec<&[u8]> = decoded.headers.iter().map(Vec::as_slice).collect();
                assert_eq!(headers, frames, "{}: headers", case.name);
                for (entry, body) in &decoded.entries {
                    if let Entry::File(file) = entry {
                        assert_eq!(msync::Digest::of(body), file.sha256, "{}", case.name);
                    }
                }
                assert_eq!(encode(&decoded), case.bytes, "{}: re-encoded", case.name);
            }
        }
    }
}
