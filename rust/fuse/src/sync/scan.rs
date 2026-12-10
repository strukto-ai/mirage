//! Capture: walk the replica, decide which paths are durable, compare each
//! against the acknowledged baseline, and write what changed as an
//! `MSYNC1` delta.
//!
//! Precedence, first match wins: `.git` and paths durable in the
//! baseline; `include`; then `exclude` and automatic scratch. The walk
//! prunes a scratch folder and enters it again only for a durable
//! descendant or an anchored `include` whose literal prefix names it.
//! A durable path that vanished while its inode appears in scratch moved
//! there when the birth times match (or, with no birth time, when the
//! content does), and stays durable.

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
/// How far a file's stamps must trail the time its record was verified
/// before an unchanged stat is trusted: past any filesystem clock tick.
pub const RACY_NS: i128 = 1_000_000_000;
/// Whether a capture may use the stat shortcut at all. It ships off;
/// `MIRAGE_SYNC_SHORTCUT=1` turns it on for the differential test and the
/// benchmark until that test has found no mismatch against a full hash.
pub fn shortcut_enabled() -> bool {
    std::env::var_os("MIRAGE_SYNC_SHORTCUT").is_some_and(|value| value == "1")
}
const READ_BYTES: usize = 256 * 1024;
const CACHE_SIGNATURE: &[u8] = b"Signature: 8a477f597d28d172789f06886806bc55";

/// How a capture may trust what it already knows.
#[derive(Clone, Debug, Default)]
pub struct Options {
    /// Skip reading a file whose identity and stamps match its record
    /// (the stat shortcut). The caller turns it off when the clock is
    /// not sound.
    pub shortcut: bool,
    /// Files a run's process maps shared and writable right now.
    pub mapped: HashSet<(u64, u64)>,
    /// The realtime clock at the scan's start, which a file read in this
    /// scan records as its `verified_at`.
    pub started_at: i128,
}

/// What a capture produced.
pub struct Captured {
    pub baseline: Baseline,
    pub entries: u64,
    /// How many files the scan read to hash, not trusting their stat.
    pub hashed: u64,
    /// The top-level folders the walk pruned as scratch.
    pub scratch: Vec<String>,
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
                if kind == Kind::Directory {
                    if boundary == Boundary::Exclude && inherited != Boundary::Exclude {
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
/// new one on a reused inode: the same birth time, or where the
/// filesystem keeps none, the same kind, size, mtime and content.
fn same_object(tree: &Tree, record: &Record, path: &str, info: &Info) -> Result<bool> {
    if record.kind != info.kind() {
        return Ok(false);
    }
    if let (Some(before), Some(now)) = (record.btime, info.btime) {
        return Ok(before == now);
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

/// Whether `old` still describes the file `info` without reading it: the
/// same identity, size, stamps and permission bits, stamps older than the
/// racy margin before the record was verified, and no shared writable
/// mapping now or at the last capture.
fn unchanged(old: &Record, info: &Info, options: &Options) -> bool {
    options.shortcut
        && old.kind == Kind::File
        && old.id() == info.id()
        && old.size == info.size
        && old.mtime_ns == info.mtime_ns
        && old.ctime_ns == info.ctime_ns
        && old.perm == info.perm()
        && old.mtime_ns < old.verified_at - RACY_NS
        && old.ctime_ns < old.verified_at - RACY_NS
        && !old.mapped
        && !options.mapped.contains(&info.id())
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

/// Captures `tree` against `baseline` and writes the delta, an `MSYNC1`
/// archive under `control`, to `out`.
pub fn capture(
    tree: &Tree,
    baseline: &Baseline,
    rules: &Rules,
    control: &msync::Control,
    options: &Options,
    out: &mut impl Write,
) -> Result<Captured> {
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
    let mut buffer = Vec::new();
    let mut encoder = msync::Encoder::new(control, &mut buffer)?;
    let mut records = Vec::with_capacity(visible.len());
    let mut entries = 0u64;
    let mut hashed = 0u64;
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
            let entry = msync::Entry::Remove(msync::Remove {
                path: path.to_owned(),
            });
            encoder.entry(&entry, &mut buffer)?;
            entries += 1;
            omitted = Some(format!("{path}/"));
            continue;
        };
        let info = seen.info;
        let mut record = Record::from_info(path.to_owned(), &info, options.started_at);
        record.structural = seen.structural;
        record.mapped = options.mapped.contains(&info.id());
        match info.kind() {
            Kind::Symlink => {
                record.target = readlink(tree, path)?;
                if std::str::from_utf8(&record.target).is_err() || record.target.contains(&0) {
                    return Err(
                        Failure::new("archive", "Invalid MSYNC1 archive").with("reason", "field")
                    );
                }
            }
            Kind::File => match old {
                Some(old) if unchanged(old, &info, options) => {
                    record.sha256 = old.sha256;
                    record.verified_at = old.verified_at;
                }
                _ => {
                    let (size, digest) = read_file(tree, path, &info, &mut io::sink())?;
                    record.size = size;
                    record.sha256 = digest;
                    hashed += 1;
                }
            },
            _ => {}
        }
        if old.is_none_or(|old| !old.same_entry(&record)) {
            encoder.entry(&record.entry(), &mut buffer)?;
            out.write_all(&buffer)?;
            buffer.clear();
            if record.kind == Kind::File && record.size > 0 {
                let mut body = Body {
                    encoder: &mut encoder,
                    out: &mut *out,
                };
                read_file(tree, path, &info, &mut body).map_err(|failure| {
                    if failure.code == "io" && failure.message.contains("digest") {
                        ambiguous(path, "File changed during capture")
                    } else {
                        failure
                    }
                })?;
            }
            entries += 1;
        }
        if record.kind != Kind::Directory {
            omitted = Some(format!("{path}/"));
        }
        records.push(record);
    }
    encoder.finish(&mut buffer)?;
    out.write_all(&buffer)?;
    tree.verify()?;
    scratch.sort();
    Ok(Captured {
        baseline: Baseline::new(records),
        entries,
        hashed,
        scratch,
    })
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

    const SECOND: i128 = 1_000_000_000;

    fn info(ino: u64, mtime: i128, ctime: i128, btime: Option<(i64, u32)>) -> Info {
        Info {
            dev: 1,
            ino,
            mode: 0o100644,
            size: 4,
            mtime_ns: mtime,
            ctime_ns: ctime,
            btime,
        }
    }

    fn record(now: &Info, verified_at: i128) -> Record {
        Record::from_info("a".into(), now, verified_at)
    }

    fn shortcut() -> Options {
        Options {
            shortcut: true,
            ..Options::default()
        }
    }

    #[test]
    fn trusts_a_file_whose_stat_settled_before_it_was_verified() {
        let now = info(7, 100 * SECOND, 100 * SECOND, None);
        assert!(unchanged(&record(&now, 102 * SECOND), &now, &shortcut()));
        assert!(!unchanged(
            &record(&now, 102 * SECOND),
            &now,
            &Options::default()
        ));
    }

    #[test]
    fn reads_a_file_rewritten_in_the_tick_it_was_verified() {
        let now = info(7, 100 * SECOND, 100 * SECOND, None);
        let same_tick = record(&now, 100 * SECOND + SECOND / 2);
        assert!(!unchanged(&same_tick, &now, &shortcut()));
        let edge = record(&now, 101 * SECOND);
        assert!(!unchanged(&edge, &now, &shortcut()));
    }

    #[test]
    fn reads_a_file_whose_ctime_moved_after_touch_r() {
        let before = info(7, 100 * SECOND, 100 * SECOND, None);
        let touched = info(7, 100 * SECOND, 300 * SECOND, None);
        assert!(!unchanged(
            &record(&before, 200 * SECOND),
            &touched,
            &shortcut()
        ));
    }

    #[test]
    fn reads_a_file_mapped_shared_writable_now_or_at_the_last_capture() {
        let now = info(7, 100 * SECOND, 100 * SECOND, None);
        let mut mapped_now = shortcut();
        mapped_now.mapped.insert(now.id());
        assert!(!unchanged(&record(&now, 200 * SECOND), &now, &mapped_now));
        let mut mapped_before = record(&now, 200 * SECOND);
        mapped_before.mapped = true;
        assert!(!unchanged(&mapped_before, &now, &shortcut()));
    }

    #[test]
    fn reads_a_new_file_on_a_reused_inode() {
        let old = info(7, 100 * SECOND, 100 * SECOND, None);
        let reused = info(8, 100 * SECOND, 100 * SECOND, None);
        assert!(!unchanged(
            &record(&old, 200 * SECOND),
            &reused,
            &shortcut()
        ));
    }

    fn temp_tree(name: &str, content: &[u8]) -> (std::path::PathBuf, Tree) {
        let dir = std::env::temp_dir().join(format!("mirage-scan-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(dir.join("f"), content).unwrap();
        let tree = Tree::open(&dir, None).unwrap();
        (dir, tree)
    }

    #[test]
    fn takes_a_reused_inode_for_the_same_object_only_when_birth_times_match() {
        let (dir, tree) = temp_tree("btime", b"same");
        let now = tree.info("f").unwrap().unwrap();
        let mut old = record(&now, 0);
        old.btime = Some((1, 0));
        let mut candidate = now;
        candidate.btime = Some((2, 0));
        assert!(!same_object(&tree, &old, "f", &candidate).unwrap());
        candidate.btime = Some((1, 0));
        assert!(same_object(&tree, &old, "f", &candidate).unwrap());
        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn takes_a_reused_inode_without_birth_times_for_the_same_object_only_by_content() {
        let (dir, tree) = temp_tree("nobtime", b"same");
        let mut now = tree.info("f").unwrap().unwrap();
        now.btime = None;
        let mut old = record(&now, 0);
        old.sha256 = Sha256::digest(b"same").into();
        assert!(same_object(&tree, &old, "f", &now).unwrap());
        old.sha256 = Sha256::digest(b"diff").into();
        assert!(!same_object(&tree, &old, "f", &now).unwrap());
        let mut older = record(&now, 0);
        older.mtime_ns -= 1;
        assert!(!same_object(&tree, &older, "f", &now).unwrap());
        let _ = std::fs::remove_dir_all(dir);
    }
}
