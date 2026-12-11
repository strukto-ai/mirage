//! Capture: walk the replica, decide which paths are durable, compare each
//! against the acknowledged baseline, and write what changed as an
//! `MSYNC1` delta.
//!
//! A path's status follows the path and the rules alone: a path under an
//! included folder or matching `include` is durable, one matching
//! `exclude` is scratch, and any other is durable. The walk never enters
//! a scratch folder. Moves are not tracked: a durable file that moved
//! into scratch is removed, and one renamed in durable space is new.
//!
//! Every durable file is read and hashed on every capture.

use std::collections::HashMap;
use std::ffi::OsStr;
use std::fs::File;
use std::io::{self, Read, Write};
use std::os::fd::AsFd;
use std::os::unix::ffi::OsStrExt;

use rustix::fs::Mode;
use sha2::{Digest as _, Sha256};

use super::baseline::{Baseline, Record};
use super::failure::{Failure, Result};
use super::pattern::{Rules, Status};
use super::tree::{Info, Kind, Tree, join, no_entry, read_flags, split, stat_at, stat_fd};

/// The most entries one capture may walk.
pub const WALK_LIMIT: u64 = 1_000_000;
const READ_BYTES: usize = 256 * 1024;

/// What a capture found: the resulting tree's records, the delta from the
/// old baseline, and what the rules left out.
pub struct Captured {
    pub baseline: Baseline,
    changes: Vec<Change>,
    /// The top-most scratch entries: excluded folders, which the walk
    /// never enters, and excluded files.
    pub scratch: Vec<String>,
    /// The top-most stored paths the delta removes although they are still
    /// on the machine, because the rules now exclude them.
    pub excluded: Vec<String>,
}

/// One delta record, in archive order.
enum Change {
    Remove(String),
    Put(String),
}

fn limit(message: &str) -> Failure {
    Failure::new("limit", message.to_owned())
}

fn ambiguous(path: &str, message: &str) -> Failure {
    Failure::new("capture_ambiguous", message.to_owned()).with("path", path)
}

fn invalid_path() -> Failure {
    Failure::new("archive", "Invalid MSYNC1 archive").with("reason", "path")
}

/// The durable entries of the tree and its top-most scratch entries.
struct Walk {
    durable: HashMap<String, Info>,
    scratch: Vec<String>,
    walked: u64,
}

impl Walk {
    fn run(tree: &Tree, baseline: &Baseline, rules: &Rules) -> Result<Self> {
        let mut walk = Self {
            durable: HashMap::new(),
            scratch: Vec::new(),
            walked: 0,
        };
        // Each folder to read, and whether it sits in an included folder.
        let mut stack = vec![(String::new(), false)];
        while let Some((parent, in_included)) = stack.pop() {
            let fd = tree.directory(&parent)?;
            for name in super::tree::names(fd.as_fd())? {
                walk.walked += 1;
                if walk.walked > WALK_LIMIT {
                    return Err(limit("Capture walk limit exceeded"));
                }
                let info = match stat_at(fd.as_fd(), OsStr::from_bytes(&name)) {
                    Ok(info) => tree.check_device(info)?,
                    Err(errno) if no_entry(errno) => continue,
                    Err(errno) => return Err(errno.into()),
                };
                let text = String::from_utf8_lossy(&name).into_owned();
                let path = join(&parent, &text);
                let parts: Vec<&str> = path.split('/').collect();
                let Status::Durable { included } = rules.status(&parts, in_included) else {
                    if std::str::from_utf8(&name).is_ok() {
                        walk.scratch.push(path);
                    }
                    continue;
                };
                if info.kind() == Kind::Special {
                    if baseline.get(&path).is_some() {
                        return Err(Failure::new(
                            "special_replaced",
                            "Special file replaces a durable entry",
                        )
                        .with("path", path));
                    }
                    continue;
                }
                if std::str::from_utf8(&name).is_err() || path.len() > msync::PATH_BYTES {
                    return Err(invalid_path());
                }
                if info.kind() != Kind::Symlink
                    && !(0..=msync::MAX_MTIME as i128).contains(&info.mtime_ns)
                {
                    return Err(limit("Replica mtime exceeds the archive range"));
                }
                if info.kind() == Kind::Directory {
                    stack.push((path.clone(), included));
                }
                walk.durable.insert(path, info);
                if walk.durable.len() as u64 > msync::ENTRY_LIMIT {
                    return Err(limit("Capture entry limit exceeded"));
                }
            }
        }
        walk.scratch.sort();
        Ok(walk)
    }
}

/// Reads the file at `path` into `sink`, refusing one that is not the
/// object `info` describes or that changes while read.
fn read_file(
    tree: &Tree,
    path: &str,
    info: &Info,
    sink: &mut impl Write,
) -> Result<(u64, [u8; 32])> {
    let (parent, name) = split(path);
    let dir = tree.directory(parent)?;
    let fd = match rustix::fs::openat(&dir, name, read_flags(), Mode::empty()) {
        Ok(fd) => fd,
        Err(errno) if no_entry(errno) => {
            return Err(ambiguous(path, "File changed during capture"));
        }
        Err(errno) => return Err(errno.into()),
    };
    let before = tree.check_device(stat_fd(fd.as_fd())?)?;
    if before.id() != info.id() || before.kind() != Kind::File {
        return Err(ambiguous(path, "File changed during capture"));
    }
    let mut file = File::from(fd);
    let mut digest = Sha256::new();
    let mut buffer = vec![0; READ_BYTES];
    let mut size = 0u64;
    loop {
        let count = match file.read(&mut buffer) {
            Ok(0) => break,
            Ok(count) => count,
            Err(error) if error.kind() == io::ErrorKind::Interrupted => continue,
            Err(error) => return Err(error.into()),
        };
        digest.update(&buffer[..count]);
        sink.write_all(&buffer[..count])?;
        size += count as u64;
        if size > msync::MAX_INT {
            return Err(limit("Captured file exceeds the archive size range"));
        }
    }
    let after = stat_fd(file.as_fd())?;
    if (before.size, before.mtime_ns, before.ctime_ns) != (size, after.mtime_ns, after.ctime_ns) {
        return Err(ambiguous(path, "File changed during capture"));
    }
    Ok((size, digest.finalize().into()))
}

fn readlink(tree: &Tree, path: &str) -> Result<Vec<u8>> {
    let (parent, name) = split(path);
    let dir = tree.directory(parent)?;
    match rustix::fs::readlinkat(&dir, name, Vec::new()) {
        Ok(target) => Ok(target.into_bytes()),
        Err(errno) if no_entry(errno) => Err(ambiguous(path, "Link changed during capture")),
        Err(errno) => Err(errno.into()),
    }
}

/// Walks `tree`, hashes every durable file, and compares the result with
/// `baseline`.
pub fn capture(tree: &Tree, baseline: &Baseline, rules: &Rules) -> Result<Captured> {
    let Walk {
        durable, scratch, ..
    } = Walk::run(tree, baseline, rules)?;
    let mut paths: Vec<&str> = durable
        .keys()
        .map(String::as_str)
        .chain(baseline.records.iter().map(|r| r.path.as_str()))
        .collect();
    paths.sort_by(|a, b| msync::compare_paths(a, b));
    paths.dedup();
    let mut records = Vec::with_capacity(durable.len());
    let mut changes = Vec::new();
    let mut excluded = Vec::new();
    let mut omitted: Option<String> = None;
    for path in paths {
        if omitted
            .as_deref()
            .is_some_and(|prefix| path.starts_with(prefix))
        {
            continue;
        }
        let old = baseline.get(path);
        let Some(&info) = durable.get(path) else {
            if tree.info(path)?.is_some() {
                excluded.push(path.to_owned());
            }
            changes.push(Change::Remove(path.to_owned()));
            omitted = Some(format!("{path}/"));
            continue;
        };
        let mut record = Record::from_info(path.to_owned(), &info);
        match info.kind() {
            Kind::Symlink => {
                record.target = readlink(tree, path)?;
                if std::str::from_utf8(&record.target).is_err() || record.target.contains(&0) {
                    return Err(
                        Failure::new("archive", "Invalid MSYNC1 archive").with("reason", "field")
                    );
                }
            }
            Kind::File => {
                let (size, digest) = read_file(tree, path, &info, &mut io::sink())?;
                record.size = size;
                record.sha256 = digest;
            }
            _ => {}
        }
        if old.is_none_or(|old| !old.same_entry(&record)) {
            changes.push(Change::Put(path.to_owned()));
        }
        if record.kind != Kind::Directory {
            omitted = Some(format!("{path}/"));
        }
        records.push(record);
    }
    Ok(Captured {
        baseline: Baseline::new(records),
        changes,
        scratch,
        excluded,
    })
}

impl Captured {
    /// Writes the delta as an `MSYNC1` archive under `control`; how many
    /// entries it holds.
    pub fn write_delta(
        &self,
        tree: &Tree,
        control: &msync::Control,
        out: &mut impl Write,
    ) -> Result<u64> {
        let mut archive = Archive::new(tree, control, out)?;
        for change in &self.changes {
            match change {
                Change::Remove(path) => archive.remove(path)?,
                Change::Put(path) => {
                    let record = self
                        .baseline
                        .get(path)
                        .ok_or_else(|| ambiguous(path, "Captured entry vanished"))?;
                    archive.put(record)?;
                }
            }
        }
        archive.finish()
    }

    /// Writes the whole resulting tree as an `MSYNC1` archive under
    /// `control`, for a delta past the archive limits: every record in
    /// path order, each folder ahead of its entries, and no removes.
    pub fn write_image(
        &self,
        tree: &Tree,
        control: &msync::Control,
        out: &mut impl Write,
    ) -> Result<u64> {
        let mut archive = Archive::new(tree, control, out)?;
        for record in &self.baseline.records {
            archive.put(record)?;
        }
        archive.finish()
    }
}

/// An archive being written: headers through the encoder, file bodies read
/// again from the tree and held to their recorded size and digest.
struct Archive<'a, W: Write> {
    tree: &'a Tree,
    encoder: msync::Encoder,
    buffer: Vec<u8>,
    out: &'a mut W,
    entries: u64,
}

impl<'a, W: Write> Archive<'a, W> {
    fn new(tree: &'a Tree, control: &msync::Control, out: &'a mut W) -> Result<Self> {
        let mut buffer = Vec::new();
        let encoder = msync::Encoder::new(control, &mut buffer)?;
        Ok(Self {
            tree,
            encoder,
            buffer,
            out,
            entries: 0,
        })
    }

    fn header(&mut self, entry: &msync::Entry) -> Result<()> {
        self.encoder.entry(entry, &mut self.buffer)?;
        self.out.write_all(&self.buffer)?;
        self.buffer.clear();
        self.entries += 1;
        Ok(())
    }

    fn remove(&mut self, path: &str) -> Result<()> {
        self.header(&msync::Entry::Remove(msync::Remove {
            path: path.to_owned(),
        }))
    }

    fn put(&mut self, record: &Record) -> Result<()> {
        self.header(&record.entry())?;
        if record.kind != Kind::File || record.size == 0 {
            return Ok(());
        }
        let path = record.path.as_str();
        let info = self
            .tree
            .info(path)?
            .filter(|info| info.kind() == Kind::File)
            .ok_or_else(|| ambiguous(path, "File changed during capture"))?;
        let mut body = Body {
            encoder: &mut self.encoder,
            out: &mut *self.out,
        };
        read_file(self.tree, path, &info, &mut body).map_err(|failure| {
            if failure.code == "io" && failure.message.contains("digest") {
                ambiguous(path, "File changed during capture")
            } else {
                failure
            }
        })?;
        Ok(())
    }

    fn finish(mut self) -> Result<u64> {
        self.encoder.finish(&mut self.buffer)?;
        self.out.write_all(&self.buffer)?;
        self.tree.verify()?;
        Ok(self.entries)
    }
}

/// Streams a file body into the archive: the encoder holds it to the
/// header's size and digest while the bytes go to `out`.
struct Body<'a, W: Write> {
    encoder: &'a mut msync::Encoder,
    out: &'a mut W,
}

impl<W: Write> Write for Body<'_, W> {
    fn write(&mut self, chunk: &[u8]) -> io::Result<usize> {
        self.encoder
            .body(chunk)
            .map_err(|reason| io::Error::other(format!("body {reason}: digest or size changed")))?;
        self.out.write_all(chunk)?;
        Ok(chunk.len())
    }

    fn flush(&mut self) -> io::Result<()> {
        self.out.flush()
    }
}
