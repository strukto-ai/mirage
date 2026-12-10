//! The `msync_decode` and `msync_encode` streams: an `MSYNC1` archive, read
//! or written for a host through `rust/msync`, so both hosts accept and
//! write archives by the guest's rules.
//!
//! Both streams speak one framing with the host: each record is a four-byte
//! big-endian length, a JSON header, and for a file the body bytes its
//! `size` counts. `msync_decode` reads an archive and writes its records in
//! that framing, each header in its canonical spelling and the end record
//! last; a body's bytes pass through as they arrive, so its digest, and the
//! archive's, are only known good once the stream finishes. `msync_encode`
//! reads records in that framing, the control record first, and writes the
//! archive, its end record on `finish`.

use msync::{
    Control, Decoder, Digest, Directory, Encoder, Entry, Event, File, Purpose, Reason, Remove,
    Symlink, canonical,
};
use serde_json::{Map, Value};

use crate::{Stream, StreamError};

fn refused(reason: Reason) -> StreamError {
    StreamError::new(format!("msync: {reason}"))
}

fn malformed(message: &str) -> StreamError {
    StreamError::new(format!("msync: field: {message}"))
}

fn no_options(config: &[u8]) -> Result<(), StreamError> {
    match serde_json::from_slice::<Value>(config) {
        Ok(Value::Object(options)) if options.is_empty() => Ok(()),
        _ => Err(StreamError::new("msync: the stream takes no options")),
    }
}

fn frame(out: &mut Vec<u8>, header: &[u8]) {
    out.extend_from_slice(&(header.len() as u32).to_be_bytes());
    out.extend_from_slice(header);
}

pub(crate) fn open_decode(config: &[u8]) -> Result<Box<dyn Stream>, StreamError> {
    no_options(config)?;
    Ok(Box::new(Decode(Decoder::new())))
}

struct Decode(Decoder);

impl Stream for Decode {
    fn feed(&mut self, input: &[u8], out: &mut Vec<u8>) -> Result<(), StreamError> {
        let mut rest = input;
        while let Some(event) = self.0.next(&mut rest).map_err(refused)? {
            match event {
                Event::Control(control) => frame(out, &canonical(&control)),
                Event::Entry(entry) => frame(out, &canonical(&entry)),
                Event::Body(bytes) => out.extend_from_slice(bytes),
                Event::BodyEnd => {}
                Event::End(end) => frame(out, &canonical(&end)),
            }
        }
        Ok(())
    }

    fn finish(&mut self, _out: &mut Vec<u8>) -> Result<(), StreamError> {
        self.0.finish().map_err(refused)
    }
}

pub(crate) fn open_encode(config: &[u8]) -> Result<Box<dyn Stream>, StreamError> {
    no_options(config)?;
    Ok(Box::new(Encode {
        state: State::Length,
        pending: Vec::new(),
        encoder: None,
    }))
}

enum State {
    Length,
    Header(usize),
    Body(u64),
}

struct Encode {
    state: State,
    pending: Vec<u8>,
    encoder: Option<Encoder>,
}

impl Encode {
    fn record(&mut self, raw: &[u8], out: &mut Vec<u8>) -> Result<(), StreamError> {
        let header: Value =
            serde_json::from_slice(raw).map_err(|_| malformed("a header is not JSON"))?;
        let header = header
            .as_object()
            .ok_or_else(|| malformed("a header is not an object"))?;
        match &mut self.encoder {
            None => {
                let control = control_of(header)?;
                self.encoder = Some(Encoder::new(&control, out).map_err(refused)?);
                self.state = State::Length;
            }
            Some(encoder) => {
                let entry = entry_of(header)?;
                encoder.entry(&entry, out).map_err(refused)?;
                self.state = match entry {
                    Entry::File(file) if file.size > 0 => State::Body(file.size),
                    _ => State::Length,
                };
            }
        }
        Ok(())
    }
}

impl Stream for Encode {
    fn feed(&mut self, mut input: &[u8], out: &mut Vec<u8>) -> Result<(), StreamError> {
        while !input.is_empty() {
            match self.state {
                State::Length => {
                    let take = (4 - self.pending.len()).min(input.len());
                    self.pending.extend_from_slice(&input[..take]);
                    input = &input[take..];
                    if self.pending.len() == 4 {
                        let length = u32::from_be_bytes([
                            self.pending[0],
                            self.pending[1],
                            self.pending[2],
                            self.pending[3],
                        ]) as usize;
                        if length == 0 || length > msync::FRAME_BYTES as usize {
                            return Err(refused(Reason::HeaderLength));
                        }
                        self.pending.clear();
                        self.state = State::Header(length);
                    }
                }
                State::Header(length) => {
                    let take = (length - self.pending.len()).min(input.len());
                    self.pending.extend_from_slice(&input[..take]);
                    input = &input[take..];
                    if self.pending.len() == length {
                        let raw = std::mem::take(&mut self.pending);
                        self.record(&raw, out)?;
                    }
                }
                State::Body(left) => {
                    let take = (left.min(input.len() as u64)) as usize;
                    let chunk = &input[..take];
                    input = &input[take..];
                    let encoder = self.encoder.as_mut().ok_or(refused(Reason::Order))?;
                    encoder.body(chunk).map_err(refused)?;
                    out.extend_from_slice(chunk);
                    let left = left - take as u64;
                    self.state = if left == 0 {
                        State::Length
                    } else {
                        State::Body(left)
                    };
                }
            }
        }
        Ok(())
    }

    fn finish(&mut self, out: &mut Vec<u8>) -> Result<(), StreamError> {
        if !matches!(self.state, State::Length) || !self.pending.is_empty() {
            return Err(refused(Reason::Truncated));
        }
        let encoder = self.encoder.take().ok_or(refused(Reason::Truncated))?;
        encoder.finish(out).map_err(refused)?;
        Ok(())
    }
}

/// The header's fields, which must be exactly `keys`.
fn fields<'a>(header: &'a Map<String, Value>, keys: &[&str]) -> Result<Fields<'a>, StreamError> {
    if header.len() != keys.len() || keys.iter().any(|key| !header.contains_key(*key)) {
        return Err(malformed("unexpected or missing fields"));
    }
    Ok(Fields(header))
}

struct Fields<'a>(&'a Map<String, Value>);

impl Fields<'_> {
    fn text(&self, key: &str) -> Result<String, StreamError> {
        self.0
            .get(key)
            .and_then(Value::as_str)
            .map(str::to_owned)
            .ok_or_else(|| malformed(key))
    }

    fn integer(&self, key: &str) -> Result<u64, StreamError> {
        self.0
            .get(key)
            .and_then(Value::as_u64)
            .filter(|n| *n <= msync::MAX_INT)
            .ok_or_else(|| malformed(key))
    }

    fn optional_integer(&self, key: &str) -> Result<Option<u64>, StreamError> {
        match self.0.get(key) {
            None | Some(Value::Null) => Ok(None),
            Some(_) => self.integer(key).map(Some),
        }
    }

    fn mode(&self) -> Result<u16, StreamError> {
        u16::try_from(self.integer("mode")?).map_err(|_| malformed("mode"))
    }

    fn mtime_ns(&self) -> Result<u64, StreamError> {
        self.text("mtimeNs")?
            .parse::<u64>()
            .ok()
            .filter(|n| *n <= msync::MAX_MTIME)
            .ok_or_else(|| malformed("mtimeNs"))
    }

    fn digest(&self, key: &str) -> Result<Digest, StreamError> {
        let text = self.text(key)?;
        let digits = text.as_bytes();
        if digits.len() != 64 {
            return Err(malformed(key));
        }
        let mut bytes = [0u8; 32];
        for (byte, pair) in bytes.iter_mut().zip(digits.chunks(2)) {
            let high = nibble(pair[0]).ok_or_else(|| malformed(key))?;
            let low = nibble(pair[1]).ok_or_else(|| malformed(key))?;
            *byte = (high << 4) | low;
        }
        Ok(Digest(bytes))
    }
}

fn nibble(digit: u8) -> Option<u8> {
    match digit {
        b'0'..=b'9' => Some(digit - b'0'),
        b'a'..=b'f' => Some(digit - b'a' + 10),
        _ => None,
    }
}

fn control_of(header: &Map<String, Value>) -> Result<Control, StreamError> {
    if header.get("type").and_then(Value::as_str) != Some("control") {
        return Err(refused(Reason::Order));
    }
    let keys: Vec<&str> = header.keys().map(String::as_str).collect();
    let allowed = [
        "attempt",
        "base",
        "epoch",
        "incarnation",
        "purpose",
        "root",
        "target",
        "type",
    ];
    if keys.iter().any(|key| !allowed.contains(key)) {
        return Err(malformed("unexpected control fields"));
    }
    let fields = Fields(header);
    let purpose = match fields.text("purpose")?.as_str() {
        "hydrate" => Purpose::Hydrate,
        "apply" => Purpose::Apply,
        "capture" => Purpose::Capture,
        "image" => Purpose::Image,
        _ => return Err(malformed("purpose")),
    };
    let attempt = match header.get("attempt") {
        None | Some(Value::Null) => None,
        Some(_) => Some(fields.text("attempt")?),
    };
    Ok(Control {
        purpose,
        root: fields.text("root")?,
        incarnation: fields.text("incarnation")?,
        epoch: fields.optional_integer("epoch")?,
        attempt,
        base: fields.optional_integer("base")?,
        target: fields.optional_integer("target")?,
    })
}

fn entry_of(header: &Map<String, Value>) -> Result<Entry, StreamError> {
    let kind = header
        .get("type")
        .and_then(Value::as_str)
        .ok_or(refused(Reason::Kind))?;
    Ok(match kind {
        "directory" => {
            let f = fields(header, &["mode", "mtimeNs", "path", "type"])?;
            Entry::Directory(Directory {
                path: f.text("path")?,
                mode: f.mode()?,
                mtime_ns: f.mtime_ns()?,
            })
        }
        "file" => {
            let f = fields(
                header,
                &["mode", "mtimeNs", "path", "sha256", "size", "type"],
            )?;
            Entry::File(File {
                path: f.text("path")?,
                mode: f.mode()?,
                mtime_ns: f.mtime_ns()?,
                size: f.integer("size")?,
                sha256: f.digest("sha256")?,
            })
        }
        "symlink" => {
            let f = fields(header, &["path", "target", "type"])?;
            Entry::Symlink(Symlink {
                path: f.text("path")?,
                target: f.text("target")?,
            })
        }
        "remove" => {
            let f = fields(header, &["path", "type"])?;
            Entry::Remove(Remove {
                path: f.text("path")?,
            })
        }
        _ => return Err(refused(Reason::Kind)),
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    const ROOT: &str = "r1";
    const INCARNATION: &str = "0123456789abcdef0123456789abcdef";
    const EMPTY: &str = "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855";

    fn record(header: &str, body: &[u8]) -> Vec<u8> {
        let mut out = Vec::new();
        frame(&mut out, header.as_bytes());
        out.extend_from_slice(body);
        out
    }

    fn sha(bytes: &[u8]) -> String {
        Digest::of(bytes).to_string()
    }

    fn encode(records: &[Vec<u8>], chunk: usize) -> Result<Vec<u8>, StreamError> {
        let mut stream = open_encode(b"{}")?;
        let input: Vec<u8> = records.concat();
        let mut out = Vec::new();
        for piece in input.chunks(chunk.max(1)) {
            stream.feed(piece, &mut out)?;
        }
        stream.finish(&mut out)?;
        Ok(out)
    }

    fn decode(archive: &[u8], chunk: usize) -> Result<Vec<u8>, StreamError> {
        let mut stream = open_decode(b"{}")?;
        let mut out = Vec::new();
        for piece in archive.chunks(chunk.max(1)) {
            stream.feed(piece, &mut out)?;
        }
        stream.finish(&mut out)?;
        Ok(out)
    }

    fn apply_records() -> Vec<Vec<u8>> {
        let control = format!(
            r#"{{"type":"control","purpose":"apply","root":"{ROOT}","incarnation":"{INCARNATION}","base":3,"target":4}}"#
        );
        let body = b"hello\n";
        vec![
            record(&control, b""),
            record(
                r#"{"type":"directory","path":"a","mode":493,"mtimeNs":"1000"}"#,
                b"",
            ),
            record(
                &format!(
                    r#"{{"type":"file","path":"a/f","mode":420,"mtimeNs":"2000","size":6,"sha256":"{}"}}"#,
                    sha(body)
                ),
                body,
            ),
            record(
                &format!(
                    r#"{{"type":"file","path":"a/g","mode":420,"mtimeNs":"2000","size":0,"sha256":"{EMPTY}"}}"#
                ),
                b"",
            ),
            record(r#"{"type":"symlink","path":"b","target":"a/f"}"#, b""),
            record(r#"{"type":"remove","path":"c"}"#, b""),
        ]
    }

    #[test]
    fn encode_then_decode_round_trips_in_chunks_of_every_size() {
        let records = apply_records();
        let archive = encode(&records, 4096).expect("encodes");
        for chunk in [1, 2, 3, 7, 64, archive.len()] {
            assert_eq!(encode(&records, chunk).expect("encodes"), archive);
            let decoded = decode(&archive, chunk).expect("decodes");
            let mut again = open_encode(b"{}").unwrap();
            let mut rebuilt = Vec::new();
            let end_at = decoded.len() - end_length(&decoded);
            again.feed(&decoded[..end_at], &mut rebuilt).unwrap();
            again.finish(&mut rebuilt).unwrap();
            assert_eq!(rebuilt, archive, "chunk {chunk}");
        }
    }

    fn end_length(decoded: &[u8]) -> usize {
        let mut at = 0;
        let mut last = 0;
        let mut body = 0usize;
        while at < decoded.len() {
            if body > 0 {
                at += body;
                body = 0;
                continue;
            }
            let length = u32::from_be_bytes(decoded[at..at + 4].try_into().unwrap()) as usize;
            let header: Value = serde_json::from_slice(&decoded[at + 4..at + 4 + length]).unwrap();
            last = 4 + length;
            at += last;
            if header["type"] == "file" {
                body = header["size"].as_u64().unwrap() as usize;
            }
        }
        last
    }

    #[test]
    fn decode_writes_canonical_headers() {
        let archive = encode(&apply_records(), 4096).unwrap();
        let decoded = decode(&archive, 5).unwrap();
        let first = u32::from_be_bytes(decoded[..4].try_into().unwrap()) as usize;
        let control = std::str::from_utf8(&decoded[4..4 + first]).unwrap();
        assert_eq!(
            control,
            format!(
                r#"{{"attempt":null,"base":3,"epoch":null,"incarnation":"{INCARNATION}","purpose":"apply","root":"{ROOT}","target":4,"type":"control"}}"#
            )
        );
    }

    #[test]
    fn a_bad_body_digest_is_refused_with_its_reason() {
        let mut records = apply_records();
        records[2] = record(
            &format!(
                r#"{{"type":"file","path":"a/f","mode":420,"mtimeNs":"2000","size":6,"sha256":"{}"}}"#,
                sha(b"other\n")
            ),
            b"hello\n",
        );
        let err = encode(&records, 4096).unwrap_err();
        assert_eq!(err.message, "msync: digest");
    }

    #[test]
    fn records_out_of_order_are_refused() {
        let mut records = apply_records();
        records.swap(1, 4);
        let err = encode(&records, 4096).unwrap_err();
        assert_eq!(err.message, "msync: order");
    }

    #[test]
    fn a_whole_tree_refuses_a_remove() {
        let control = format!(
            r#"{{"type":"control","purpose":"hydrate","root":"{ROOT}","incarnation":"{INCARNATION}","target":4}}"#
        );
        let records = vec![
            record(&control, b""),
            record(r#"{"type":"remove","path":"c"}"#, b""),
        ];
        let err = encode(&records, 4096).unwrap_err();
        assert_eq!(err.message, "msync: contradiction");
    }

    #[test]
    fn unknown_fields_and_a_cut_input_are_refused() {
        let mut records = apply_records();
        records[1] = record(
            r#"{"type":"directory","path":"a","mode":493,"mtimeNs":"1000","extra":1}"#,
            b"",
        );
        assert!(encode(&records, 4096).is_err());
        let archive = encode(&apply_records(), 4096).unwrap();
        let err = decode(&archive[..archive.len() - 1], 16).unwrap_err();
        assert_eq!(err.message, "msync: truncated");
        let mut trailing = archive.clone();
        trailing.push(b'x');
        assert_eq!(
            decode(&trailing, 16).unwrap_err().message,
            "msync: trailing"
        );
    }

    #[test]
    fn options_are_refused() {
        assert!(open_decode(br#"{"x":1}"#).is_err());
        assert!(open_encode(b"[]").is_err());
    }
}
