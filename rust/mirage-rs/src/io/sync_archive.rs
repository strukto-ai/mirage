//! The `msync_decode` and `msync_encode` streams: an `MSYNC1` archive, read
//! or written for a host through `rust/msync`, so both hosts accept and
//! write archives by the guest's rules.
//!
//! `msync_decode` reads an archive and writes, for each chunk it is fed, a
//! JSON array of the events in that chunk: each header in its canonical
//! spelling, the end record last, and for a run of body bytes
//! `{"type":"body","offset":o,"length":n}`, where the run lies in the chunk
//! the host fed and still holds. A body's digest, and the archive's, are only
//! known good once the stream finishes; `finish` then writes the archive's
//! own SHA-256 in hex, its transfer digest.
//!
//! `msync_encode` reads two inputs through `feed_input`: `HEADER_INPUT`, one
//! JSON header per call, the control record first; and `BODY_INPUT`, the
//! next bytes of the current file's body, which it checks and the host
//! writes itself. A call on the wrong input is refused by the archive's
//! rules. It writes each header's record, and the end record on `finish`.

use std::io::Write;

use msync::{
    Canonical, Control, Decoder, Digest, Directory, Encoder, Entry, Event, File, Purpose, Reason,
    Remove, Symlink,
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

pub(crate) fn open_decode(config: &[u8]) -> Result<Box<dyn Stream>, StreamError> {
    no_options(config)?;
    Ok(Box::new(Decode(Decoder::new())))
}

struct Decode(Decoder);

impl Stream for Decode {
    fn feed(&mut self, input: &[u8], out: &mut Vec<u8>) -> Result<(), StreamError> {
        let mut rest = input;
        out.push(b'[');
        let mut first = true;
        while let Some(event) = self.0.next(&mut rest).map_err(refused)? {
            if matches!(event, Event::BodyEnd) {
                continue;
            }
            if !std::mem::take(&mut first) {
                out.push(b',');
            }
            match event {
                Event::Control(control) => control.write_json(out),
                Event::Entry(entry) => entry.write_json(out),
                Event::Body(bytes) => {
                    let offset = input.len() - rest.len() - bytes.len();
                    let length = bytes.len();
                    write!(
                        out,
                        r#"{{"type":"body","offset":{offset},"length":{length}}}"#
                    )
                    .expect("writing to a Vec cannot fail");
                }
                Event::End(end) => end.write_json(out),
                Event::BodyEnd => {}
            }
        }
        out.push(b']');
        Ok(())
    }

    fn finish(&mut self, out: &mut Vec<u8>) -> Result<(), StreamError> {
        let digest = self.0.transfer_digest().map_err(refused)?;
        write!(out, "{digest}").expect("writing to a Vec cannot fail");
        Ok(())
    }
}

/// `msync_encode`'s input for one JSON header per call, the control record first.
const HEADER_INPUT: usize = 0;
/// `msync_encode`'s input for the next bytes of the current file's body.
const BODY_INPUT: usize = 1;

pub(crate) fn open_encode(config: &[u8]) -> Result<Box<dyn Stream>, StreamError> {
    no_options(config)?;
    Ok(Box::new(Encode(None)))
}

/// The archive being written, from its control record on.
struct Encode(Option<Encoder>);

impl Stream for Encode {
    fn feed(&mut self, _input: &[u8], _out: &mut Vec<u8>) -> Result<(), StreamError> {
        Err(StreamError::new(
            "msync_encode reads a header or a body through feed_input",
        ))
    }

    fn feed_input(
        &mut self,
        index: usize,
        input: &[u8],
        out: &mut Vec<u8>,
    ) -> Result<(), StreamError> {
        match (index, &mut self.0) {
            (HEADER_INPUT, None) => {
                let control = control_of(&header_of(input)?)?;
                self.0 = Some(Encoder::new(&control, out).map_err(refused)?);
            }
            (HEADER_INPUT, Some(encoder)) => {
                let entry = entry_of(&header_of(input)?)?;
                encoder.entry(&entry, out).map_err(refused)?;
            }
            (BODY_INPUT, Some(encoder)) => encoder.body(input).map_err(refused)?,
            (BODY_INPUT, None) => return Err(refused(Reason::Order)),
            _ => {
                return Err(StreamError::new(format!(
                    "msync_encode has no input {index}"
                )));
            }
        }
        Ok(())
    }

    fn finish(&mut self, out: &mut Vec<u8>) -> Result<(), StreamError> {
        let encoder = self.0.take().ok_or(refused(Reason::Truncated))?;
        encoder.finish(out).map_err(refused)?;
        Ok(())
    }
}

/// One header input, at most `FRAME_BYTES` of JSON naming an object.
fn header_of(input: &[u8]) -> Result<Map<String, Value>, StreamError> {
    if !(1..=msync::FRAME_BYTES as usize).contains(&input.len()) {
        return Err(refused(Reason::HeaderLength));
    }
    match serde_json::from_slice(input) {
        Ok(Value::Object(header)) => Ok(header),
        Ok(_) => Err(malformed("a header is not an object")),
        Err(_) => Err(malformed("a header is not JSON")),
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

    type Record = (String, Vec<u8>);

    fn record(header: &str, body: &[u8]) -> Record {
        (header.to_owned(), body.to_vec())
    }

    fn sha(bytes: &[u8]) -> String {
        Digest::of(bytes).to_string()
    }

    /// Encodes `records` as a host does: each header in one call, each body
    /// in `chunk`-byte calls, the host writing the body bytes itself.
    fn encode(records: &[Record], chunk: usize) -> Result<Vec<u8>, StreamError> {
        let mut stream = open_encode(b"{}")?;
        let mut out = Vec::new();
        for (header, body) in records {
            stream.feed_input(HEADER_INPUT, header.as_bytes(), &mut out)?;
            for piece in body.chunks(chunk.max(1)) {
                stream.feed_input(BODY_INPUT, piece, &mut out)?;
                out.extend_from_slice(piece);
            }
        }
        stream.finish(&mut out)?;
        Ok(out)
    }

    /// Decodes `archive` fed in `chunk`-byte pieces into the records it
    /// holds, each body's bytes taken from the piece at the range its event
    /// names, and its transfer digest.
    fn decode(archive: &[u8], chunk: usize) -> Result<(Vec<Record>, String), StreamError> {
        let mut stream = open_decode(b"{}")?;
        let mut records: Vec<Record> = Vec::new();
        for piece in archive.chunks(chunk.max(1)) {
            let mut out = Vec::new();
            stream.feed(piece, &mut out)?;
            let events: Vec<Value> = serde_json::from_slice(&out).expect("a JSON array");
            for event in events {
                match event["type"].as_str() {
                    Some("body") => {
                        let offset = event["offset"].as_u64().unwrap() as usize;
                        let length = event["length"].as_u64().unwrap() as usize;
                        let (_, body) = records.last_mut().expect("a body after its file");
                        body.extend_from_slice(&piece[offset..offset + length]);
                    }
                    Some("end") => {}
                    _ => records.push((event.to_string(), Vec::new())),
                }
            }
        }
        let mut digest = Vec::new();
        stream.finish(&mut digest)?;
        Ok((records, String::from_utf8(digest).unwrap()))
    }

    fn apply_records() -> Vec<Record> {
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
            let (decoded, digest) = decode(&archive, chunk).expect("decodes");
            assert_eq!(digest, sha(&archive), "chunk {chunk}");
            assert_eq!(encode(&decoded, 4096).unwrap(), archive, "chunk {chunk}");
        }
    }

    #[test]
    fn decode_writes_canonical_headers() {
        let archive = encode(&apply_records(), 4096).unwrap();
        let mut stream = open_decode(b"{}").unwrap();
        let mut out = Vec::new();
        stream
            .feed(&archive[..archive.len() - 1], &mut out)
            .unwrap();
        let text = std::str::from_utf8(&out).unwrap();
        assert!(text.starts_with(&format!(
            r#"[{{"attempt":null,"base":3,"epoch":null,"incarnation":"{INCARNATION}","purpose":"apply","root":"{ROOT}","target":4,"type":"control"}},"#
        )));
        let mut digest = Vec::new();
        assert_eq!(
            stream.finish(&mut digest).unwrap_err().message,
            "msync: truncated"
        );
        assert!(digest.is_empty());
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

    /// An encoder that took the headers of `apply_records` through `a/f`,
    /// whose six body bytes are now due.
    fn awaiting_a_body() -> Box<dyn Stream> {
        let mut stream = open_encode(b"{}").unwrap();
        for (header, _) in &apply_records()[..3] {
            stream
                .feed_input(HEADER_INPUT, header.as_bytes(), &mut Vec::new())
                .unwrap();
        }
        stream
    }

    #[test]
    fn a_call_on_the_wrong_input_is_refused() {
        let refusal = |result: Result<(), StreamError>| result.unwrap_err().message;
        let out = &mut Vec::new();
        let next = apply_records()[3].0.clone();
        let mut fresh = open_encode(b"{}").unwrap();
        assert_eq!(
            refusal(fresh.feed_input(BODY_INPUT, b"x", out)),
            "msync: order"
        );
        assert_eq!(
            refusal(awaiting_a_body().feed_input(HEADER_INPUT, next.as_bytes(), out)),
            "msync: size"
        );
        assert_eq!(
            refusal(awaiting_a_body().feed_input(BODY_INPUT, b"hello\n!", out)),
            "msync: size"
        );
        assert_eq!(refusal(awaiting_a_body().finish(out)), "msync: size");
        assert_eq!(
            refusal(awaiting_a_body().feed_input(2, b"x", out)),
            "msync_encode has no input 2"
        );
        assert!(refusal(awaiting_a_body().feed(b"x", out)).contains("feed_input"));
    }

    #[test]
    fn a_header_past_the_frame_limit_is_refused() {
        let out = &mut Vec::new();
        let long = vec![b' '; msync::FRAME_BYTES as usize + 1];
        for header in [&long[..], b""] {
            let mut stream = open_encode(b"{}").unwrap();
            let err = stream.feed_input(HEADER_INPUT, header, out).unwrap_err();
            assert_eq!(err.message, "msync: header_length");
        }
    }

    #[test]
    fn options_are_refused() {
        assert!(open_decode(br#"{"x":1}"#).is_err());
        assert!(open_encode(b"[]").is_err());
    }
}
