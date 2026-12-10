//! Capture: walk the replica, decide which paths are durable, compare each
//! against the acknowledged baseline, and write what changed as an
//! `MSYNC1` delta.
//!
//! Precedence, first match wins: `.git` and paths durable in the
//! baseline; `include`; then `exclude` and automatic scratch. The walk
//! prunes a scratch folder and enters it again only for a durable
//! descendant or an anchored `include` whose leading components match it.
//! A durable path that vanished while its inode appears in scratch moved
//! there when its kind, size, mtime and content match, and stays durable.
//!
//! Every durable file is read and hashed on every capture.

use std::collections::{HashMap, HashSet};
use std::ffi::OsStr;
use std::fs::File;
use std::io::{self, Read, Write};
use std::os::fd::{AsFd, BorrowedFd};
use std::os::unix::ffi::OsStrExt;

use rustix::fs::Mode;
use sha2::{Digest as _, Sha256};

use super::baseline::{Baseline, Record};
use super::failure::{Failure, Result};
use super::pattern::Rules;
use super::tree::{Info, Kind, Tree, join, no_entry, read_flags, split, stat_at, stat_fd};

/// The most entries one capture may walk, the move search included.
pub const WALK_LIMIT: u64 = 1_000_000;
const READ_BYTES: usize = 256 * 1024;
const CACHE_SIGNATURE: &[u8] = b"Signature: 8a477f597d28d172789f06886806bc55";

/// What a capture found: the resulting tree's records, the delta from the
/// old baseline, and the scratch set.
pub struct Captured {
    pub baseline: Baseline,
    changes: Vec<Change>,
    /// The top-most excluded entries: folders the walk pruned or entered
    /// only for durable paths, and excluded files.
    pub scratch: Vec<String>,
}

/// One delta record, in archive order.
enum Change {
    Remove(String),
    Put(String),
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
enum Boundary {
    None,
    Include,
    Exclude,
}

struct Visible {
    info: Info,
    structural: bool,
}

struct Walk<'a> {
    tree: &'a Tree,
    baseline: &'a Baseline,
    rules: &'a Rules,
    ancestors: HashSet<&'a str>,
    durable_ids: HashSet<(u64, u64)>,
    visible: HashMap<String, Visible>,
    candidates: HashMap<(u64, u64), Vec<(String, Info)>>,
    pruned: Vec<String>,
    /// The top-most excluded folders, pruned or entered for a durable
    /// descendant or an anchored `include`.
    scratch: Vec<String>,
    walked: u64,
}

fn limit(message: &str) -> Failure {
    Failure::new("limit", message.to_owned())
}

fn ambiguous(path: &str, message: &str) -> Failure {
    Failure::new("capture_ambiguous", message.to_owned()).with("path", path)
}

fn kind_of(fd: BorrowedFd<'_>, name: &str) -> Result<Option<Kind>> {
    match stat_at(fd, OsStr::new(name)) {
        Ok(info) => Ok(Some(info.kind())),
        Err(errno) if no_entry(errno) => Ok(None),
        Err(errno) => Err(errno.into()),
    }
}

/// Whether the folder open at `fd`, named `name`, is automatic scratch.
fn auto_scratch(name: &[u8], fd: BorrowedFd<'_>) -> Result<bool> {
    if name == b"node_modules" || name == b"__pycache__" {
        return Ok(true);
    }
    if kind_of(fd, "pyvenv.cfg")? == Some(Kind::File)
        || kind_of(fd, "conda-meta")? == Some(Kind::Directory)
    {
        return Ok(true);
    }
    if kind_of(fd, "CACHEDIR.TAG")? != Some(Kind::File) {
        return Ok(false);
    }
    let marker = match rustix::fs::openat(fd, "CACHEDIR.TAG", read_flags(), Mode::empty()) {
        Ok(marker) => marker,
        Err(errno) if no_entry(errno) => return Ok(false),
        Err(errno) => return Err(errno.into()),
    };
    let mut head = Vec::with_capacity(CACHE_SIGNATURE.len());
    File::from(marker)
        .take(CACHE_SIGNATURE.len() as u64)
        .read_to_end(&mut head)?;
    Ok(head == CACHE_SIGNATURE)
}

impl<'a> Walk<'a> {
    fn new(tree: &'a Tree, baseline: &'a Baseline, rules: &'a Rules) -> Self {
        let mut ancestors = HashSet::new();
        for record in &baseline.records {
            let mut path = record.path.as_str();
            while let Some((parent, _)) = path.rsplit_once('/') {
                ancestors.insert(parent);
                path = parent;
            }
        }
        Self {
            tree,
            baseline,
            rules,
            ancestors,
            durable_ids: baseline.records.iter().map(Record::id).collect(),
            visible: HashMap::new(),
            candidates: HashMap::new(),
            pruned: Vec::new(),
            scratch: Vec::new(),
            walked: 0,
        }
    }

    fn count(&mut self) -> Result<()> {
        self.walked += 1;
        if self.walked > WALK_LIMIT {
            return Err(limit("Capture walk limit exceeded"));
        }
        Ok(())
    }

    fn add(&mut self, path: String, info: Info, structural: bool) -> Result<()> {
        if path.len() > msync::PATH_BYTES {
            return Err(Failure::new("archive", "Invalid MSYNC1 archive").with("reason", "path"));
        }
        if info.kind() != Kind::Symlink && !(0..=msync::MAX_MTIME as i128).contains(&info.mtime_ns)
        {
            return Err(limit("Replica mtime exceeds the archive range"));
        }
        let structural = structural && info.kind() == Kind::Directory;
        self.visible.insert(path, Visible { info, structural });
        if self.visible.len() as u64 > msync::ENTRY_LIMIT {
            return Err(limit("Capture entry limit exceeded"));
        }
        Ok(())
    }

    fn scan_visible(&mut self) -> Result<()> {
        let mut stack = vec![(String::new(), Boundary::None)];
        while let Some((parent, inherited)) = stack.pop() {
            let fd = self.tree.directory(&parent)?;
            for name in super::tree::names(fd.as_fd())? {
                self.count()?;
                let info = match stat_at(fd.as_fd(), OsStr::from_bytes(&name)) {
                    Ok(info) => self.tree.check_device(info)?,
                    Err(errno) if no_entry(errno) => continue,
                    Err(errno) => return Err(errno.into()),
                };
                let text = String::from_utf8_lossy(&name).into_owned();
                let path = join(&parent, &text);
                let old = self.baseline.get(&path);
                let kind = info.kind();
                if kind == Kind::Special {
                    if old.is_some() {
                        return Err(Failure::new(
                            "special_replaced",
                            "Special file replaces a durable entry",
                        )
                        .with("path", path));
                    }
                    continue;
                }
                if self.durable_ids.contains(&info.id()) && old.map(Record::id) != Some(info.id()) {
                    self.candidates
                        .entry(info.id())
                        .or_default()
                        .push((path.clone(), info));
                }
                let parts: Vec<&str> = path.split('/').collect();
                let mut boundary = inherited;
                if boundary == Boundary::Include || name == b".git" || self.rules.included(&parts) {
                    boundary = Boundary::Include;
                } else if boundary == Boundary::Exclude || self.rules.excluded(&parts) {
                    boundary = Boundary::Exclude;
                }
                let structural = kind == Kind::Directory
                    && old.is_none_or(|old| old.structural || old.kind != Kind::Directory);
                let child = if kind == Kind::Directory {
                    match rustix::fs::openat(
                        &fd,
                        OsStr::from_bytes(&name),
                        super::tree::dir_flags(),
                        Mode::empty(),
                    ) {
                        Ok(child) => Some(child),
                        Err(errno) if no_entry(errno) => continue,
                        Err(errno) => return Err(errno.into()),
                    }
                } else {
                    None
                };
                if boundary == Boundary::None
                    && structural
                    && let Some(child) = &child
                    && auto_scratch(&name, child.as_fd())?
                {
                    boundary = Boundary::Exclude;
                }
                let retained = boundary != Boundary::Exclude || old.is_some();
                if std::str::from_utf8(&name).is_err() {
                    if retained {
                        return Err(Failure::new("archive", "Invalid MSYNC1 archive")
                            .with("reason", "path"));
                    }
                    continue;
                }
                if retained {
                    self.add(
                        path.clone(),
                        info,
                        boundary == Boundary::Exclude && structural,
                    )?;
                }
                let top_excluded = boundary == Boundary::Exclude && inherited != Boundary::Exclude;
                if top_excluded && kind != Kind::Directory && !retained {
                    self.scratch.push(path.clone());
                }
                if kind == Kind::Directory {
                    if top_excluded {
                        self.scratch.push(path.clone());
                    }
                    if boundary != Boundary::Exclude
                        || self.ancestors.contains(path.as_str())
                        || self.rules.reaches_into(&parts)
                    {
                        stack.push((path, boundary));
                    } else {
                        self.pruned.push(path);
                    }
                }
            }
        }
        Ok(())
    }

    /// Finds where each durable path that vanished went, searching pruned
    /// folders only while one is unaccounted for.
    fn find_moves(&mut self) -> Result<()> {
        let mut wanted: HashMap<(u64, u64), Vec<&Record>> = HashMap::new();
        for record in &self.baseline.records {
            if self.visible.get(&record.path).map(|v| v.info.id()) != Some(record.id()) {
                wanted.entry(record.id()).or_default().push(record);
            }
        }
        if wanted.is_empty() {
            return Ok(());
        }
        let first_wanted = || {
            wanted
                .values()
                .flatten()
                .map(|record| record.path.as_str())
                .min()
                .unwrap_or("")
                .to_owned()
        };
        let pruned = std::mem::take(&mut self.pruned);
        let mut found: Vec<(String, Info)> = Vec::new();
        let mut walked = self.walked;
        for branch in &pruned {
            let searched = self.tree.descendants(branch, |path, info| {
                walked += 1;
                if walked > WALK_LIMIT {
                    return Err(limit("Move search limit exceeded"));
                }
                if wanted.contains_key(&info.id()) {
                    found.push((path.to_owned(), info));
                }
                Ok(())
            });
            if let Err(failure) = searched {
                if failure.code == "limit" || failure.code == "io" {
                    return Err(ambiguous(
                        &first_wanted(),
                        "Cannot establish where a durable entry moved",
                    ));
                }
                return Err(failure);
            }
        }
        self.walked = walked;
        self.pruned = pruned;
        for (path, info) in found {
            self.candidates
                .entry(info.id())
                .or_default()
                .push((path, info));
        }
        for (id, rows) in &wanted {
            let mut moves = Vec::new();
            for (path, info) in self.candidates.get(id).into_iter().flatten() {
                if rows
                    .iter()
                    .any(|record| same_object(self.tree, record, path, info).unwrap_or(false))
                {
                    moves.push((path.clone(), *info));
                }
            }
            if moves.len() > 1 || (!moves.is_empty() && rows.len() > 1) {
                let path = rows.iter().map(|r| r.path.as_str()).min().unwrap_or("");
                return Err(ambiguous(path, "Durable inode has several possible paths"));
            }
            for (path, info) in moves {
                if !self.visible.contains_key(&path) {
                    self.add(path, info, true)?;
                }
            }
        }
        Ok(())
    }

    fn add_ancestors(&mut self) -> Result<()> {
        let paths: Vec<String> = self.visible.keys().cloned().collect();
        for path in paths {
            let mut current = path.as_str();
            while let Some((parent, _)) = current.rsplit_once('/') {
                if self.visible.contains_key(parent) {
                    break;
                }
                let info = self
                    .tree
                    .info(parent)?
                    .ok_or_else(|| ambiguous(parent, "Folder vanished during capture"))?;
                self.add(parent.to_owned(), info, true)?;
                current = parent;
            }
        }
        Ok(())
    }
}

/// Whether the candidate at `path` is the object `record` names, not a
/// new one on a reused inode: the same kind and mtime and, for a file,
/// the same size and content.
fn same_object(tree: &Tree, record: &Record, path: &str, info: &Info) -> Result<bool> {
    if record.kind != info.kind() {
        return Ok(false);
    }
    if record.kind == Kind::File {
        if record.size != info.size || record.mtime_ns != info.mtime_ns {
            return Ok(false);
        }
        let (_, digest) = read_file(tree, path, info, &mut io::sink())?;
        return Ok(digest == record.sha256);
    }
    Ok(record.mtime_ns == info.mtime_ns)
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
    let mut walk = Walk::new(tree, baseline, rules);
    walk.scan_visible()?;
    walk.find_moves()?;
    walk.add_ancestors()?;
    let Walk {
        visible,
        mut scratch,
        ..
    } = walk;
    let mut paths: Vec<&str> = visible
        .keys()
        .map(String::as_str)
        .chain(baseline.records.iter().map(|r| r.path.as_str()))
        .collect();
    paths.sort_by(|a, b| msync::compare_paths(a, b));
    paths.dedup();
    let mut records = Vec::with_capacity(visible.len());
    let mut changes = Vec::new();
    let mut omitted: Option<String> = None;
    for path in paths {
        if omitted
            .as_deref()
            .is_some_and(|prefix| path.starts_with(prefix))
        {
            continue;
        }
        let old = baseline.get(path);
        let Some(seen) = visible.get(path) else {
            changes.push(Change::Remove(path.to_owned()));
            omitted = Some(format!("{path}/"));
            continue;
        };
        let info = seen.info;
        let mut record = Record::from_info(path.to_owned(), &info);
        record.structural = seen.structural;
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
    scratch.sort();
    Ok(Captured {
        baseline: Baseline::new(records),
        changes,
        scratch,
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
    /// `control`, for a delta past the archive limits.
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
            .filter(|info| info.id() == record.id())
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

#[cfg(test)]
mod tests {
    use super::*;

    fn temp_tree(name: &str, content: &[u8]) -> (std::path::PathBuf, Tree) {
        let dir = std::env::temp_dir().join(format!("mirage-scan-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(dir.join("f"), content).unwrap();
        let tree = Tree::open(&dir, None).unwrap();
        (dir, tree)
    }

    #[test]
    fn takes_a_reused_inode_for_the_same_object_only_by_content() {
        let (dir, tree) = temp_tree("content", b"same");
        let now = tree.info("f").unwrap().unwrap();
        let mut old = Record::from_info("f".into(), &now);
        old.sha256 = Sha256::digest(b"same").into();
        assert!(same_object(&tree, &old, "f", &now).unwrap());
        old.sha256 = Sha256::digest(b"diff").into();
        assert!(!same_object(&tree, &old, "f", &now).unwrap());
        let mut older = Record::from_info("f".into(), &now);
        older.mtime_ns -= 1;
        assert!(!same_object(&tree, &older, "f", &now).unwrap());
        let _ = std::fs::remove_dir_all(dir);
    }
}
