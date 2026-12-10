use sha2::{Digest as _, Sha256};

use crate::header::{Canonical, Control, Digest, End, Entry};
use crate::limits::{FRAME_BYTES, HEADER_BYTES, MAGIC};
use crate::order::Order;
use crate::reason::Reason;

/// Writes an archive record by record into buffers its caller owns.
///
/// [`Encoder::new`] writes the magic and the control record, each
/// [`Encoder::entry`] one header, and [`Encoder::finish`] the end record.
/// A file's body goes between its header and the next record: the caller
/// writes the bytes and passes the same bytes to [`Encoder::body`], which
/// holds them to the header's size and digest. The encoder refuses what
/// the decoder would, in the same order and with the same [`Reason`], so
/// what it writes decodes.
/// After an error the encoder is spent.
pub struct Encoder {
    order: Order,
    digest: Sha256,
    metadata: u64,
    /// The current file's body bytes still to come, its digest so far, and
    /// the digest its header declares.
    body: u64,
    body_digest: Sha256,
    expected: Digest,
}

impl Encoder {
    pub fn new(control: &Control, out: &mut Vec<u8>) -> Result<Self, Reason> {
        let mut encoder = Self {
            order: Order::new(control.purpose),
            digest: Sha256::new(),
            metadata: 0,
            body: 0,
            body_digest: Sha256::new(),
            expected: Digest([0; 32]),
        };
        let record = encoder.frame(control)?;
        control.check()?;
        encoder.digest.update(MAGIC);
        out.extend_from_slice(MAGIC);
        encoder.commit(&record, out);
        Ok(encoder)
    }

    /// Writes the next entry's header. A file's body must follow before the
    /// next call.
    pub fn entry(&mut self, entry: &Entry, out: &mut Vec<u8>) -> Result<(), Reason> {
        if self.body != 0 {
            return Err(Reason::Size);
        }
        let record = self.frame(entry)?;
        entry.check()?;
        self.order.admit(entry)?;
        self.commit(&record, out);
        if let Entry::File(file) = entry {
            self.body = file.size;
            self.expected = file.sha256;
            self.body_digest = Sha256::new();
            if file.size == 0 {
                self.end_body()?;
            }
        }
        Ok(())
    }

    /// Hashes the next bytes of the current file's body, which the caller
    /// writes after its header.
    pub fn body(&mut self, chunk: &[u8]) -> Result<(), Reason> {
        self.body = self
            .body
            .checked_sub(chunk.len() as u64)
            .ok_or(Reason::Size)?;
        self.digest.update(chunk);
        self.body_digest.update(chunk);
        if self.body == 0 && !chunk.is_empty() {
            self.end_body()?;
        }
        Ok(())
    }

    fn end_body(&mut self) -> Result<(), Reason> {
        let digest = std::mem::replace(&mut self.body_digest, Sha256::new());
        if Digest(digest.finalize().into()) == self.expected {
            Ok(())
        } else {
            Err(Reason::Digest)
        }
    }

    /// Writes the end record, once the last body is complete.
    pub fn finish(self, out: &mut Vec<u8>) -> Result<End, Reason> {
        if self.body != 0 {
            return Err(Reason::Size);
        }
        let end = End {
            count: self.order.entries(),
            bytes: self.order.bytes(),
            sha256: Digest(self.digest.finalize().into()),
        };
        let mut raw = Vec::new();
        end.write_json(&mut raw);
        if self.metadata + raw.len() as u64 > HEADER_BYTES {
            return Err(Reason::Limit);
        }
        out.extend_from_slice(&(raw.len() as u32).to_be_bytes());
        out.extend_from_slice(&raw);
        Ok(end)
    }

    /// The header's length-prefixed record, held to the frame and header-byte
    /// limits first, as the decoder checks them before it reads a header.
    fn frame(&self, header: &impl Canonical) -> Result<Vec<u8>, Reason> {
        let mut record = vec![0; 4];
        header.write_json(&mut record);
        let length = record.len() - 4;
        if !(1..=FRAME_BYTES as usize).contains(&length) {
            return Err(Reason::HeaderLength);
        }
        if self.metadata + length as u64 > HEADER_BYTES {
            return Err(Reason::Limit);
        }
        record[..4].copy_from_slice(&(length as u32).to_be_bytes());
        Ok(record)
    }

    fn commit(&mut self, record: &[u8], out: &mut Vec<u8>) {
        self.metadata += (record.len() - 4) as u64;
        self.digest.update(record);
        out.extend_from_slice(record);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::decode::Decoder;
    use crate::header::{Directory, File, Purpose, Remove, Symlink};
    use crate::limits::ENTRY_LIMIT;

    fn control(purpose: Purpose) -> Control {
        let (epoch, attempt, base, target) = match purpose {
            Purpose::Hydrate => (None, None, None, Some(1)),
            Purpose::Apply => (None, None, Some(1), Some(2)),
            Purpose::Capture => (Some(1), Some("a".to_owned()), Some(1), None),
        };
        Control {
            purpose,
            root: "main".to_owned(),
            incarnation: "0123456789abcdef0123456789abcdef".to_owned(),
            epoch,
            attempt,
            base,
            target,
        }
    }

    fn directory(path: &str) -> Entry {
        Entry::Directory(Directory {
            path: path.to_owned(),
            mode: 0o755,
            mtime_ns: 1,
        })
    }

    fn file(path: &str, body: &[u8]) -> Entry {
        Entry::File(File {
            path: path.to_owned(),
            mode: 0o644,
            mtime_ns: 1,
            size: body.len() as u64,
            sha256: Digest::of(body),
        })
    }

    #[test]
    fn writes_what_the_decoder_reads() {
        let mut out = Vec::new();
        let mut encoder = Encoder::new(&control(Purpose::Capture), &mut out).unwrap();
        encoder.entry(&directory("a"), &mut out).unwrap();
        encoder.entry(&file("a/b", b"body"), &mut out).unwrap();
        encoder.body(b"bo").unwrap();
        encoder.body(b"dy").unwrap();
        out.extend_from_slice(b"body");
        let remove = Entry::Remove(Remove {
            path: "c".to_owned(),
        });
        encoder.entry(&remove, &mut out).unwrap();
        let end = encoder.finish(&mut out).unwrap();
        assert_eq!((end.count, end.bytes), (3, 4));
        let mut decoder = Decoder::new();
        let mut input = out.as_slice();
        while decoder.next(&mut input).unwrap().is_some() {}
        assert_eq!(decoder.finish(), Ok(()));
    }

    #[test]
    fn refuses_what_the_decoder_would() {
        let mut out = Vec::new();
        let mut encoder = Encoder::new(&control(Purpose::Hydrate), &mut out).unwrap();
        encoder.entry(&directory("b"), &mut out).unwrap();
        assert_eq!(encoder.entry(&directory("a"), &mut out), Err(Reason::Order));
        assert_eq!(
            encoder.entry(&directory("c/d"), &mut out),
            Err(Reason::Contradiction)
        );
        assert_eq!(encoder.entry(&directory("/e"), &mut out), Err(Reason::Path));

        let mut bad = control(Purpose::Hydrate);
        bad.base = Some(1);
        assert_eq!(Encoder::new(&bad, &mut out).err(), Some(Reason::Field));
    }

    #[test]
    fn holds_each_body_to_its_digest() {
        let mut out = Vec::new();
        let mut encoder = Encoder::new(&control(Purpose::Apply), &mut out).unwrap();
        encoder.entry(&file("a", b"x"), &mut out).unwrap();
        assert_eq!(encoder.body(b"y"), Err(Reason::Digest));

        let mut empty = file("b", b"");
        if let Entry::File(file) = &mut empty {
            file.sha256 = Digest::of(b"x");
        }
        let mut encoder = Encoder::new(&control(Purpose::Apply), &mut out).unwrap();
        assert_eq!(encoder.entry(&empty, &mut out), Err(Reason::Digest));
    }

    #[test]
    fn holds_each_body_to_its_size() {
        let mut out = Vec::new();
        let mut encoder = Encoder::new(&control(Purpose::Apply), &mut out).unwrap();
        encoder.entry(&file("a", b"xy"), &mut out).unwrap();
        assert_eq!(encoder.entry(&directory("b"), &mut out), Err(Reason::Size));
        assert_eq!(encoder.body(b"xyz"), Err(Reason::Size));
        encoder.body(b"x").unwrap();
        assert_eq!(encoder.finish(&mut out).err(), Some(Reason::Size));
    }

    #[test]
    fn refuses_past_its_limits() {
        let mut out = Vec::new();
        let mut encoder = Encoder::new(&control(Purpose::Apply), &mut out).unwrap();
        let long = Entry::Symlink(Symlink {
            path: "a".to_owned(),
            target: "t".repeat(FRAME_BYTES as usize),
        });
        assert_eq!(encoder.entry(&long, &mut out), Err(Reason::HeaderLength));

        let mut encoder = Encoder::new(&control(Purpose::Apply), &mut out).unwrap();
        for index in 0..ENTRY_LIMIT {
            encoder
                .entry(&directory(&format!("d{index:05}")), &mut out)
                .unwrap();
        }
        assert_eq!(encoder.entry(&directory("e"), &mut out), Err(Reason::Limit));
    }
}
