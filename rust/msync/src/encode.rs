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
/// what it writes decodes. A refused record writes nothing, and after an
/// error every call returns that error.
pub struct Encoder {
    order: Order,
    /// The first error, which every later call returns.
    failed: Option<Reason>,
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
            failed: None,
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
        let result = self.ready().and_then(|()| self.write_entry(entry, out));
        self.latch(result)
    }

    /// Hashes the next bytes of the current file's body, which the caller
    /// writes after its header.
    pub fn body(&mut self, chunk: &[u8]) -> Result<(), Reason> {
        let result = self.ready().and_then(|()| self.hash_body(chunk));
        self.latch(result)
    }

    fn ready(&self) -> Result<(), Reason> {
        self.failed.map_or(Ok(()), Err)
    }

    fn latch(&mut self, result: Result<(), Reason>) -> Result<(), Reason> {
        if let Err(reason) = result {
            self.failed = Some(reason);
        }
        result
    }

    fn write_entry(&mut self, entry: &Entry, out: &mut Vec<u8>) -> Result<(), Reason> {
        if self.body != 0 {
            return Err(Reason::Size);
        }
        let record = self.frame(entry)?;
        entry.check()?;
        self.order.admit(entry)?;
        if let Entry::File(file) = entry {
            if file.size == 0 && file.sha256 != Digest::of(b"") {
                return Err(Reason::Digest);
            }
            self.body = file.size;
            self.expected = file.sha256;
            self.body_digest = Sha256::new();
        }
        self.commit(&record, out);
        Ok(())
    }

    fn hash_body(&mut self, chunk: &[u8]) -> Result<(), Reason> {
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
        self.ready()?;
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
            Purpose::Capture | Purpose::Image => (Some(1), Some("a".to_owned()), Some(1), None),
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
        let after_b = || {
            let mut out = Vec::new();
            let mut encoder = Encoder::new(&control(Purpose::Hydrate), &mut out).unwrap();
            encoder.entry(&directory("b"), &mut out).unwrap();
            (encoder, out)
        };
        for (entry, reason) in [
            (directory("a"), Reason::Order),
            (directory("c/d"), Reason::Contradiction),
            (directory("/e"), Reason::Path),
        ] {
            let (mut encoder, mut out) = after_b();
            assert_eq!(encoder.entry(&entry, &mut out), Err(reason));
        }

        let mut bad = control(Purpose::Hydrate);
        bad.base = Some(1);
        assert_eq!(
            Encoder::new(&bad, &mut Vec::new()).err(),
            Some(Reason::Field)
        );
    }

    #[test]
    fn refuses_a_remove_or_an_orphan_in_a_whole_tree() {
        let remove = Entry::Remove(Remove {
            path: "a".to_owned(),
        });
        for purpose in [Purpose::Hydrate, Purpose::Image] {
            let mut out = Vec::new();
            let mut encoder = Encoder::new(&control(purpose), &mut out).unwrap();
            assert_eq!(encoder.entry(&remove, &mut out), Err(Reason::Contradiction));
            let mut encoder = Encoder::new(&control(purpose), &mut out).unwrap();
            assert_eq!(
                encoder.entry(&directory("a/b"), &mut out),
                Err(Reason::Contradiction)
            );
        }
        let mut out = Vec::new();
        let mut encoder = Encoder::new(&control(Purpose::Capture), &mut out).unwrap();
        encoder.entry(&remove, &mut out).unwrap();
    }

    #[test]
    fn holds_each_body_to_its_digest() {
        let mut out = Vec::new();
        let mut encoder = Encoder::new(&control(Purpose::Apply), &mut out).unwrap();
        encoder.entry(&file("a", b"x"), &mut out).unwrap();
        assert_eq!(encoder.body(b"y"), Err(Reason::Digest));
        assert_eq!(
            encoder.entry(&directory("b"), &mut out),
            Err(Reason::Digest)
        );
        assert_eq!(encoder.finish(&mut out).err(), Some(Reason::Digest));
    }

    #[test]
    fn writes_nothing_for_an_empty_file_with_another_digest() {
        let mut empty = file("b", b"");
        if let Entry::File(file) = &mut empty {
            file.sha256 = Digest::of(b"x");
        }
        let mut out = Vec::new();
        let mut encoder = Encoder::new(&control(Purpose::Apply), &mut out).unwrap();
        let written = out.len();
        assert_eq!(encoder.entry(&empty, &mut out), Err(Reason::Digest));
        assert_eq!(out.len(), written);
        assert_eq!(
            encoder.entry(&directory("c"), &mut out),
            Err(Reason::Digest)
        );
        assert_eq!(out.len(), written);
        assert_eq!(encoder.finish(&mut out).err(), Some(Reason::Digest));
    }

    #[test]
    fn holds_each_body_to_its_size() {
        let started = || {
            let mut out = Vec::new();
            let mut encoder = Encoder::new(&control(Purpose::Apply), &mut out).unwrap();
            encoder.entry(&file("a", b"xy"), &mut out).unwrap();
            (encoder, out)
        };
        let (mut encoder, mut out) = started();
        assert_eq!(encoder.entry(&directory("b"), &mut out), Err(Reason::Size));
        let (mut encoder, _) = started();
        assert_eq!(encoder.body(b"xyz"), Err(Reason::Size));
        let (mut encoder, mut out) = started();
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
        let written = out.len();
        assert_eq!(encoder.entry(&directory("e"), &mut out), Err(Reason::Limit));
        assert_eq!(out.len(), written);
        assert_eq!(encoder.finish(&mut out).err(), Some(Reason::Limit));
    }

    const LINKS: usize = 129;

    fn length(header: &dyn Canonical) -> u64 {
        let mut raw = Vec::new();
        header.write_json(&mut raw);
        raw.len() as u64
    }

    /// The end record of an archive of [`LINKS`] links, its digest aside.
    fn links_end() -> End {
        End {
            count: LINKS as u64,
            bytes: 0,
            sha256: Digest([0; 32]),
        }
    }

    /// Links whose headers, with the control and end records, fill the
    /// header budget exactly, then `extra` more bytes on the last link.
    /// Every frame stays within `FRAME_BYTES`.
    fn budget_links(extra: u64) -> Vec<Entry> {
        const COUNT: usize = LINKS;
        let link = |index: usize, target: usize| {
            Entry::Symlink(Symlink {
                path: format!("l{index:04}"),
                target: "t".repeat(target),
            })
        };
        let budget = HEADER_BYTES - length(&control(Purpose::Apply)) - length(&links_end());
        let empty = length(&link(0, 0));
        let share = budget / COUNT as u64;
        let mut links: Vec<Entry> = (0..COUNT)
            .map(|index| {
                let size = share + u64::from((index as u64) < budget % COUNT as u64);
                link(index, (size - empty) as usize)
            })
            .collect();
        if let Some(Entry::Symlink(last)) = links.last_mut() {
            last.target.push_str(&"t".repeat(extra as usize));
        }
        assert!(
            links
                .iter()
                .all(|entry| length(entry) <= u64::from(FRAME_BYTES))
        );
        links
    }

    /// Encodes `links` and returns the bytes written, the end record or
    /// the refusal, and the entry refused, if one was.
    fn encode_links(links: &[Entry]) -> (Vec<u8>, Result<End, Reason>, Option<Entry>) {
        let mut out = Vec::new();
        let mut encoder = Encoder::new(&control(Purpose::Apply), &mut out).unwrap();
        for entry in links {
            if let Err(reason) = encoder.entry(entry, &mut out) {
                return (out, Err(reason), Some(entry.clone()));
            }
        }
        let end = encoder.finish(&mut out);
        (out, end, None)
    }

    fn decode(archive: &[u8]) -> Result<(), Reason> {
        let mut decoder = Decoder::new();
        let mut input = archive;
        while decoder.next(&mut input)?.is_some() {}
        decoder.finish()
    }

    fn frame_of(header: &impl Canonical) -> Vec<u8> {
        let mut raw = Vec::new();
        header.write_json(&mut raw);
        let mut out = (raw.len() as u32).to_be_bytes().to_vec();
        out.extend_from_slice(&raw);
        out
    }

    #[test]
    fn fills_the_header_budget_exactly() {
        let (archive, end, _) = encode_links(&budget_links(0));
        assert!(end.is_ok());
        assert_eq!(decode(&archive), Ok(()));
    }

    #[test]
    fn refuses_an_entry_past_the_header_budget() {
        let (mut archive, end, refused) = encode_links(&budget_links(length(&links_end()) + 1));
        assert_eq!(end.err(), Some(Reason::Limit));
        let refused = refused.expect("an entry was refused");
        assert_eq!(refused.path(), "l0128");
        archive.extend_from_slice(&frame_of(&refused));
        assert_eq!(decode(&archive), Err(Reason::Limit));
    }

    #[test]
    fn refuses_an_end_record_past_the_header_budget() {
        let (mut archive, end, refused) = encode_links(&budget_links(1));
        assert_eq!(end.err(), Some(Reason::Limit));
        assert!(refused.is_none(), "every entry fit; the end record did not");
        archive.extend_from_slice(&frame_of(&links_end()));
        assert_eq!(decode(&archive), Err(Reason::Limit));
    }

    #[test]
    fn keeps_its_first_error_for_a_body_digest() {
        let mut out = Vec::new();
        let mut encoder = Encoder::new(&control(Purpose::Apply), &mut out).unwrap();
        encoder.entry(&file("a", b"x"), &mut out).unwrap();
        encoder.body(b"x").unwrap();
        out.push(b'y');
        encoder.finish(&mut out).unwrap();
        let mut decoder = Decoder::new();
        let mut input = out.as_slice();
        let reason = loop {
            match decoder.next(&mut input) {
                Ok(Some(_)) => {}
                Ok(None) => panic!("the body was accepted"),
                Err(reason) => break reason,
            }
        };
        assert_eq!(reason, Reason::Digest);
        assert_eq!(decoder.next(&mut input), Err(Reason::Digest));
        assert_eq!(decoder.finish(), Err(Reason::Digest));
    }

    #[test]
    fn keeps_its_first_error_for_trailing_bytes() {
        let mut out = Vec::new();
        let encoder = Encoder::new(&control(Purpose::Apply), &mut out).unwrap();
        encoder.finish(&mut out).unwrap();
        out.push(0);
        let mut decoder = Decoder::new();
        let mut input = out.as_slice();
        let reason = loop {
            match decoder.next(&mut input) {
                Ok(Some(_)) => {}
                Ok(None) => panic!("the trailing byte was accepted"),
                Err(reason) => break reason,
            }
        };
        assert_eq!(reason, Reason::Trailing);
        assert_eq!(decoder.next(&mut &[][..]), Err(Reason::Trailing));
        assert_eq!(decoder.finish(), Err(Reason::Trailing));
    }
}
