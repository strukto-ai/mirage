//! The acknowledged baseline: one record per durable path, sorted by path
//! component, kept as an immutable file that a root manifest names. A
//! file ends with the SHA-256 of everything before it, so a torn or
//! corrupted file is refused instead of read.

use std::collections::HashMap;
use std::fs::File;
use std::io::{Read, Write};
use std::path::Path;

use sha2::{Digest as _, Sha256};

use super::failure::{Failure, Result};
use super::tree::{Info, Kind};

const MAGIC: &[u8; 8] = b"MSYNCBL1";

/// What a durable path held when the guest last proved it current.
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Record {
    pub path: String,
    pub kind: Kind,
    pub dev: u64,
    pub ino: u64,
    pub btime: Option<(i64, u32)>,
    pub perm: u16,
    pub mtime_ns: i128,
    pub ctime_ns: i128,
    pub size: u64,
    /// SHA-256 of a file's bytes; zero for other kinds.
    pub sha256: [u8; 32],
    /// A link's literal target; empty for other kinds.
    pub target: Vec<u8>,
    /// A shared writable mapping held this file at the last capture.
    pub mapped: bool,
    /// A folder emitted only as the ancestor of a durable entry; its new
    /// children still follow the scratch rules.
    pub structural: bool,
    /// The realtime clock, in nanoseconds, at which the record's stamps
    /// were last proven current.
    pub verified_at: i128,
}

impl Record {
    pub fn from_info(path: String, info: &Info, verified_at: i128) -> Self {
        Self {
            path,
            kind: info.kind(),
            dev: info.dev,
            ino: info.ino,
            btime: info.btime,
            perm: info.perm(),
            mtime_ns: info.mtime_ns,
            ctime_ns: info.ctime_ns,
            size: if info.kind() == Kind::File {
                info.size
            } else {
                0
            },
            sha256: [0; 32],
            target: Vec::new(),
            mapped: false,
            structural: false,
            verified_at,
        }
    }

    pub fn id(&self) -> (u64, u64) {
        (self.dev, self.ino)
    }

    /// The `MSYNC1` entry this record publishes.
    pub fn entry(&self) -> msync::Entry {
        let path = self.path.clone();
        match self.kind {
            Kind::Directory => msync::Entry::Directory(msync::Directory {
                path,
                mode: self.perm,
                mtime_ns: self.mtime_ns as u64,
            }),
            Kind::File => msync::Entry::File(msync::File {
                path,
                mode: self.perm,
                mtime_ns: self.mtime_ns as u64,
                size: self.size,
                sha256: msync::Digest(self.sha256),
            }),
            _ => msync::Entry::Symlink(msync::Symlink {
                path,
                target: String::from_utf8_lossy(&self.target).into_owned(),
            }),
        }
    }

    /// Whether `other` publishes the same entry: kind, permission bits,
    /// mtime, and size and digest or target.
    pub fn same_entry(&self, other: &Self) -> bool {
        self.kind == other.kind
            && match self.kind {
                Kind::Symlink => self.target == other.target,
                Kind::Directory => self.perm == other.perm && self.mtime_ns == other.mtime_ns,
                _ => {
                    self.perm == other.perm
                        && self.mtime_ns == other.mtime_ns
                        && self.size == other.size
                        && self.sha256 == other.sha256
                }
            }
    }
}

/// Every record, sorted by path component, with an index by path.
#[derive(Clone, Debug, Default)]
pub struct Baseline {
    pub records: Vec<Record>,
    index: HashMap<String, usize>,
}

impl PartialEq for Baseline {
    fn eq(&self, other: &Self) -> bool {
        self.records == other.records
    }
}

impl Baseline {
    pub fn new(mut records: Vec<Record>) -> Self {
        records.sort_by(|a, b| msync::compare_paths(&a.path, &b.path));
        let index = records
            .iter()
            .enumerate()
            .map(|(at, record)| (record.path.clone(), at))
            .collect();
        Self { records, index }
    }

    pub fn get(&self, path: &str) -> Option<&Record> {
        self.index.get(path).map(|&at| &self.records[at])
    }

    /// Writes the records to `path`, which must not exist yet.
    pub fn write(&self, path: &Path) -> Result<()> {
        let mut out = Vec::with_capacity(16 + self.records.len() * 128);
        out.extend_from_slice(MAGIC);
        out.extend_from_slice(&(self.records.len() as u64).to_be_bytes());
        for record in &self.records {
            put_bytes(&mut out, record.path.as_bytes());
            out.push(match record.kind {
                Kind::Directory => 0,
                Kind::File => 1,
                Kind::Symlink => 2,
                Kind::Special => 3,
            });
            out.push(
                u8::from(record.mapped)
                    | u8::from(record.structural) << 1
                    | u8::from(record.btime.is_some()) << 2,
            );
            out.extend_from_slice(&record.dev.to_be_bytes());
            out.extend_from_slice(&record.ino.to_be_bytes());
            let (seconds, nanos) = record.btime.unwrap_or((0, 0));
            out.extend_from_slice(&seconds.to_be_bytes());
            out.extend_from_slice(&nanos.to_be_bytes());
            out.extend_from_slice(&record.perm.to_be_bytes());
            out.extend_from_slice(&record.mtime_ns.to_be_bytes());
            out.extend_from_slice(&record.ctime_ns.to_be_bytes());
            out.extend_from_slice(&record.size.to_be_bytes());
            out.extend_from_slice(&record.sha256);
            put_bytes(&mut out, &record.target);
            out.extend_from_slice(&record.verified_at.to_be_bytes());
        }
        let digest: [u8; 32] = Sha256::digest(&out).into();
        out.extend_from_slice(&digest);
        let mut file = File::options().write(true).create_new(true).open(path)?;
        file.write_all(&out)?;
        file.sync_all()?;
        Ok(())
    }

    /// Reads a file [`Baseline::write`] wrote; a bad one is `baseline_lost`.
    pub fn read(path: &Path) -> Result<Self> {
        let lost = || Failure::new("baseline_lost", "The replica baseline is unreadable");
        let mut raw = Vec::new();
        File::open(path)
            .and_then(|mut file| file.read_to_end(&mut raw))
            .map_err(|_| lost())?;
        if raw.len() < MAGIC.len() + 8 + 32 || &raw[..MAGIC.len()] != MAGIC {
            return Err(lost());
        }
        let (body, digest) = raw.split_at(raw.len() - 32);
        if Sha256::digest(body).as_slice() != digest {
            return Err(lost());
        }
        let mut reader = Reader {
            raw: &body[MAGIC.len()..],
        };
        let count = reader.u64().ok_or_else(lost)?;
        let mut records = Vec::with_capacity(count.min(1 << 20) as usize);
        for _ in 0..count {
            records.push(reader.record().ok_or_else(lost)?);
        }
        if !reader.raw.is_empty() {
            return Err(lost());
        }
        Ok(Self::new(records))
    }
}

fn put_bytes(out: &mut Vec<u8>, bytes: &[u8]) {
    out.extend_from_slice(&(bytes.len() as u32).to_be_bytes());
    out.extend_from_slice(bytes);
}

struct Reader<'a> {
    raw: &'a [u8],
}

impl Reader<'_> {
    fn take<const N: usize>(&mut self) -> Option<[u8; N]> {
        let (head, rest) = self.raw.split_at_checked(N)?;
        self.raw = rest;
        head.try_into().ok()
    }

    fn u64(&mut self) -> Option<u64> {
        self.take().map(u64::from_be_bytes)
    }

    fn bytes(&mut self) -> Option<Vec<u8>> {
        let length = u32::from_be_bytes(self.take()?) as usize;
        let (head, rest) = self.raw.split_at_checked(length)?;
        self.raw = rest;
        Some(head.to_vec())
    }

    fn record(&mut self) -> Option<Record> {
        let path = String::from_utf8(self.bytes()?).ok()?;
        let kind = match self.take::<1>()?[0] {
            0 => Kind::Directory,
            1 => Kind::File,
            2 => Kind::Symlink,
            _ => Kind::Special,
        };
        let flags = self.take::<1>()?[0];
        let dev = self.u64()?;
        let ino = self.u64()?;
        let seconds = i64::from_be_bytes(self.take()?);
        let nanos = u32::from_be_bytes(self.take()?);
        Some(Record {
            path,
            kind,
            dev,
            ino,
            btime: (flags & 4 != 0).then_some((seconds, nanos)),
            perm: u16::from_be_bytes(self.take()?),
            mtime_ns: i128::from_be_bytes(self.take()?),
            ctime_ns: i128::from_be_bytes(self.take()?),
            size: self.u64()?,
            sha256: self.take()?,
            target: self.bytes()?,
            mapped: flags & 1 != 0,
            structural: flags & 2 != 0,
            verified_at: i128::from_be_bytes(self.take()?),
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn record(path: &str, kind: Kind) -> Record {
        Record {
            path: path.into(),
            kind,
            dev: 1,
            ino: 2,
            btime: Some((3, 4)),
            perm: 0o644,
            mtime_ns: 5,
            ctime_ns: 6,
            size: 7,
            sha256: [8; 32],
            target: b"t".to_vec(),
            mapped: true,
            structural: false,
            verified_at: 9,
        }
    }

    #[test]
    fn reads_what_it_wrote_and_refuses_a_torn_file() {
        let dir = std::env::temp_dir().join(format!("msync-baseline-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let baseline = Baseline::new(vec![
            record("a/b", Kind::File),
            record("a", Kind::Directory),
            Record {
                btime: None,
                ..record("a-b", Kind::Symlink)
            },
        ]);
        let path = dir.join("baseline-1");
        baseline.write(&path).unwrap();
        let read = Baseline::read(&path).unwrap();
        assert_eq!(read, baseline);
        assert_eq!(
            read.records
                .iter()
                .map(|r| r.path.as_str())
                .collect::<Vec<_>>(),
            ["a", "a/b", "a-b"]
        );
        assert!(Baseline::new(Vec::new()).write(&path).is_err());
        let mut raw = std::fs::read(&path).unwrap();
        raw.truncate(raw.len() - 1);
        std::fs::write(dir.join("torn"), raw).unwrap();
        assert_eq!(
            Baseline::read(&dir.join("torn")).unwrap_err().code,
            "baseline_lost"
        );
        std::fs::remove_dir_all(&dir).unwrap();
    }
}
