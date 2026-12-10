//! Hydrate and apply: decode a host archive into a stage folder, record
//! the plan as pending, then remove deepest-first, make folders
//! parent-first, replace files and links through same-folder temporaries,
//! and set folder metadata last. A pending apply replays from its stage
//! after a crash. A folder the guest must enter but cannot (mode `0`) is
//! widened only after its original metadata is journaled.

use std::collections::{BTreeMap, HashMap};
use std::ffi::OsStr;
use std::fs::{self, File};
use std::io::{self, Read, Write};
use std::os::fd::{AsFd, BorrowedFd, OwnedFd};
use std::path::{Path, PathBuf};

use rustix::fs::{AtFlags, Mode, OFlags, Timespec, Timestamps};
use serde::{Deserialize, Serialize};
use sha2::{Digest as _, Sha256};

use super::baseline::{Baseline, Record};
use super::durable::atomic_write;
use super::failure::{Failure, Result};
use super::protocol::hex;
use super::tree::{Info, Kind, Tree, no_entry, split, stat_at, stat_fd};

const NAME_MAX: usize = 255;

/// A folder's metadata, as the plan and the undo journal keep it.
#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
pub struct Folder {
    pub path: String,
    pub mode: u16,
    pub mtime_ns: i128,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct Plan {
    /// Paths to remove with their kind, deepest first.
    pub remove: Vec<(String, String)>,
    /// Folders to make or restore, parents first.
    pub directories: Vec<Folder>,
}

/// One decoded archive: its control record and entries; each file's body
/// is staged as `<stage>/<index>`.
pub struct Decoded {
    pub control: msync::Control,
    pub entries: Vec<msync::Entry>,
}

fn archive(reason: &str) -> Failure {
    Failure::new("archive", "Invalid MSYNC1 archive").with("reason", reason)
}

/// Decodes `input` into `stage`, writing each file body to its index.
pub fn decode(input: &mut impl Read, stage: &Path, write_bodies: bool) -> Result<Decoded> {
    let mut decoder = msync::Decoder::new();
    let mut control = None;
    let mut entries = Vec::new();
    let mut body: Option<File> = None;
    let mut buffer = vec![0; 256 * 1024];
    loop {
        let count = input.read(&mut buffer)?;
        if count == 0 {
            break;
        }
        let mut chunk = &buffer[..count];
        while let Some(event) = decoder.next(&mut chunk)? {
            match event {
                msync::Event::Control(found) => control = Some(found),
                msync::Event::Entry(entry) => {
                    if write_bodies && matches!(entry, msync::Entry::File(_)) {
                        body = Some(File::create(stage.join(entries.len().to_string()))?);
                    }
                    entries.push(entry);
                }
                msync::Event::Body(bytes) => {
                    if let Some(file) = body.as_mut() {
                        file.write_all(bytes)?;
                    }
                }
                msync::Event::BodyEnd => {
                    if let Some(file) = body.take() {
                        file.sync_all()?;
                    }
                }
                msync::Event::End(_) => {}
            }
        }
    }
    decoder.finish()?;
    let control = control.ok_or_else(|| archive("truncated"))?;
    if write_bodies {
        for (index, entry) in entries.iter().enumerate() {
            if let msync::Entry::File(file) = entry
                && file.size == 0
            {
                File::create(stage.join(index.to_string()))?.sync_all()?;
            }
        }
    }
    Ok(Decoded { control, entries })
}

/// Refuses names the filesystem cannot hold and link targets it rejects,
/// before anything in the replica changes.
pub fn preflight(stage: &Path, entries: &[msync::Entry]) -> Result<()> {
    for entry in entries {
        if entry.path().split('/').any(|part| part.len() > NAME_MAX) {
            return Err(archive("path"));
        }
        if let msync::Entry::Symlink(link) = entry {
            if link.target.is_empty() {
                return Err(archive("field"));
            }
            let probe = stage.join("link-probe");
            match std::os::unix::fs::symlink(&link.target, &probe) {
                Ok(()) => fs::remove_file(&probe)?,
                Err(error) if matches!(error.raw_os_error(), Some(code) if code == rustix::io::Errno::INVAL.raw_os_error() || code == rustix::io::Errno::NAMETOOLONG.raw_os_error()) =>
                {
                    return Err(archive("field"));
                }
                Err(error) => return Err(error.into()),
            }
        }
    }
    Ok(())
}

fn kind_name(kind: Kind) -> &'static str {
    kind.as_str()
}

fn folder(path: &str, info: &Info) -> Folder {
    Folder {
        path: path.to_owned(),
        mode: info.perm(),
        mtime_ns: info.mtime_ns,
    }
}

/// The tree an apply changes, widening folders it must enter.
pub struct PatchTree {
    pub tree: Tree,
    stage: PathBuf,
    pub undo: BTreeMap<String, Folder>,
}

impl PatchTree {
    pub fn open(path: &Path, id: (u64, u64), stage: &Path) -> Result<Self> {
        let tree = Tree::open(path, Some(id))?;
        let mut undo = BTreeMap::new();
        for entry in fs::read_dir(stage)? {
            let entry = entry?;
            if entry.file_name().to_string_lossy().starts_with("undo-") {
                let journaled: Folder = serde_json::from_slice(&fs::read(entry.path())?)
                    .map_err(|_| Failure::new("io", "Invalid apply undo record"))?;
                undo.insert(journaled.path.clone(), journaled);
            }
        }
        Ok(Self {
            tree,
            stage: stage.to_owned(),
            undo,
        })
    }

    fn widen(&mut self, parent: BorrowedFd<'_>, name: Option<&str>, path: &str) -> Result<()> {
        let info = match name {
            None => stat_fd(parent)?,
            Some(name) => match stat_at(parent, OsStr::new(name)) {
                Ok(info) => info,
                Err(errno) if no_entry(errno) => return Ok(()),
                Err(errno) => return Err(errno.into()),
            },
        };
        if info.kind() != Kind::Directory {
            return Ok(());
        }
        self.tree.check_device(info)?;
        let mode = info.perm();
        if mode & 0o700 == 0o700 {
            return Ok(());
        }
        if !self.undo.contains_key(path) {
            let journaled = folder(path, &info);
            let key = hex(&Sha256::digest(path.as_bytes()));
            atomic_write(
                &self.stage.join(format!("undo-{key}.json")),
                &serde_json::to_vec(&journaled).unwrap_or_default(),
            )?;
            self.undo.insert(path.to_owned(), journaled);
        }
        let widened = Mode::from_raw_mode((mode | 0o700) as _);
        match name {
            None => rustix::fs::fchmod(parent, widened)?,
            Some(name) => {
                let fd = rustix::fs::openat(
                    parent,
                    name,
                    OFlags::RDONLY | OFlags::DIRECTORY | OFlags::NOFOLLOW | OFlags::CLOEXEC,
                    Mode::empty(),
                )
                .or_else(|_| {
                    rustix::fs::chmodat(parent, name, widened, AtFlags::empty())?;
                    rustix::fs::openat(
                        parent,
                        name,
                        OFlags::RDONLY | OFlags::DIRECTORY | OFlags::NOFOLLOW | OFlags::CLOEXEC,
                        Mode::empty(),
                    )
                })?;
                rustix::fs::fchmod(&fd, widened)?;
            }
        }
        Ok(())
    }

    /// Opens the folder at `path`, widening each component first.
    pub fn directory(&mut self, path: &str) -> Result<OwnedFd> {
        self.try_directory(path)?
            .ok_or_else(|| Failure::new("io", format!("Replica folder {path:?} is missing")))
    }

    fn try_directory(&mut self, path: &str) -> Result<Option<OwnedFd>> {
        let mut fd = rustix::io::dup(&self.tree.fd)?;
        if path.is_empty() {
            return Ok(Some(fd));
        }
        let mut end = 0;
        for part in path.split('/') {
            end += part.len();
            self.widen(fd.as_fd(), Some(part), &path[..end])?;
            let child = match rustix::fs::openat(&fd, part, super::tree::dir_flags(), Mode::empty())
            {
                Ok(child) => child,
                Err(errno) if no_entry(errno) => return Ok(None),
                Err(errno) => return Err(errno.into()),
            };
            self.tree.check_device(stat_fd(child.as_fd())?)?;
            fd = child;
            end += 1;
        }
        Ok(Some(fd))
    }

    /// The entry at `path`, widening the folders above it.
    pub fn info(&mut self, path: &str) -> Result<Option<Info>> {
        let (parent, name) = split(path);
        let Some(fd) = self.try_directory(parent)? else {
            return Ok(None);
        };
        match stat_at(fd.as_fd(), OsStr::new(name)) {
            Ok(info) => self.tree.check_device(info).map(Some),
            Err(errno) if no_entry(errno) => Ok(None),
            Err(errno) => Err(errno.into()),
        }
    }

    /// Every entry below the folder at `path`, widening as it descends.
    pub fn descendants(
        &mut self,
        path: &str,
        mut visit: impl FnMut(&str, Kind) -> Result<()>,
    ) -> Result<()> {
        let mut stack = vec![path.to_owned()];
        while let Some(parent) = stack.pop() {
            let fd = self.directory(&parent)?;
            for name in super::tree::names(fd.as_fd())? {
                let Ok(name) = String::from_utf8(name) else {
                    return Err(archive("path"));
                };
                let info = match stat_at(fd.as_fd(), OsStr::new(&name)) {
                    Ok(info) => self.tree.check_device(info)?,
                    Err(errno) if no_entry(errno) => continue,
                    Err(errno) => return Err(errno.into()),
                };
                let child = super::tree::join(&parent, &name);
                if info.kind() == Kind::Directory {
                    stack.push(child.clone());
                }
                visit(&child, info.kind())?;
            }
        }
        Ok(())
    }

    pub fn widen_root(&mut self) -> Result<()> {
        let fd = rustix::io::dup(&self.tree.fd)?;
        self.widen(fd.as_fd(), None, "")
    }
}

/// What the apply removes and which folders it makes or restores.
pub fn plan(tree: &mut PatchTree, entries: &[msync::Entry]) -> Result<Plan> {
    let entry_paths: std::collections::HashSet<&str> = entries.iter().map(|e| e.path()).collect();
    let mut removals: HashMap<String, Kind> = HashMap::new();
    let mut directories: HashMap<String, Folder> = HashMap::new();
    for entry in entries {
        let path = entry.path();
        let kind = entry_kind(entry);
        let (parent, _) = split(path);
        if !parent.is_empty() && !entry_paths.contains(parent) {
            match tree.info(parent)? {
                Some(info) if info.kind() == Kind::Directory => {
                    let restored = tree
                        .undo
                        .get(parent)
                        .cloned()
                        .unwrap_or_else(|| folder(parent, &info));
                    directories.insert(parent.to_owned(), restored);
                }
                _ if kind.is_some() => return Err(archive("contradiction")),
                _ => {}
            }
        }
        if let Some(info) = tree.info(path)?
            && kind != Some(info.kind())
        {
            removals.insert(path.to_owned(), info.kind());
            if info.kind() == Kind::Directory {
                tree.descendants(path, |child, child_kind| {
                    removals.insert(child.to_owned(), child_kind);
                    if removals.len() as u64 > msync::ENTRY_LIMIT {
                        return Err(Failure::new("limit", "Apply removal limit exceeded"));
                    }
                    Ok(())
                })?;
            }
        }
    }
    for entry in entries {
        if let msync::Entry::Directory(dir) = entry {
            directories.insert(
                dir.path.clone(),
                Folder {
                    path: dir.path.clone(),
                    mode: dir.mode,
                    mtime_ns: dir.mtime_ns as i128,
                },
            );
        }
    }
    let mut remove: Vec<(String, String)> = removals
        .into_iter()
        .map(|(path, kind)| (path, kind_name(kind).to_owned()))
        .collect();
    remove.sort_by(|a, b| {
        b.0.matches('/')
            .count()
            .cmp(&a.0.matches('/').count())
            .then_with(|| a.0.cmp(&b.0))
    });
    let mut directories: Vec<Folder> = directories.into_values().collect();
    directories.sort_by(|a, b| {
        a.path
            .matches('/')
            .count()
            .cmp(&b.path.matches('/').count())
            .then_with(|| a.path.cmp(&b.path))
    });
    Ok(Plan {
        remove,
        directories,
    })
}

/// The kind an entry leaves at its path, `None` for a removal.
fn entry_kind(entry: &msync::Entry) -> Option<Kind> {
    match entry {
        msync::Entry::Directory(_) => Some(Kind::Directory),
        msync::Entry::File(_) => Some(Kind::File),
        msync::Entry::Symlink(_) => Some(Kind::Symlink),
        msync::Entry::Remove(_) => None,
    }
}

fn install_metadata(fd: BorrowedFd<'_>, mode: u16, mtime_ns: i128) -> Result<()> {
    rustix::fs::fchmod(fd, Mode::from_raw_mode(mode as _))?;
    let time = Timespec {
        tv_sec: mtime_ns.div_euclid(1_000_000_000) as _,
        tv_nsec: mtime_ns.rem_euclid(1_000_000_000) as _,
    };
    rustix::fs::futimens(
        fd,
        &Timestamps {
            last_access: time,
            last_modification: time,
        },
    )?;
    rustix::fs::fsync(fd)?;
    Ok(())
}

/// Gives each folder its saved mode and mtime, deepest first, and returns
/// what each one holds once restored.
fn restore_directories(
    tree: &mut PatchTree,
    folders: &BTreeMap<String, Folder>,
) -> Result<HashMap<String, Info>> {
    let mut paths: Vec<&String> = folders.keys().collect();
    paths.sort_by_key(|path| {
        std::cmp::Reverse(path.matches('/').count() + usize::from(!path.is_empty()))
    });
    let mut restored = HashMap::new();
    for path in paths {
        let fd = tree.directory(path)?;
        let saved = &folders[path];
        install_metadata(fd.as_fd(), saved.mode, saved.mtime_ns)?;
        restored.insert(path.clone(), stat_fd(fd.as_fd())?);
    }
    Ok(restored)
}

fn unlink_if_exists(dir: BorrowedFd<'_>, name: &str) -> Result<()> {
    match rustix::fs::unlinkat(dir, name, AtFlags::empty()) {
        Ok(()) => Ok(()),
        Err(errno) if errno == rustix::io::Errno::NOENT => Ok(()),
        Err(errno) => Err(errno.into()),
    }
}

fn install_entry(
    tree: &mut PatchTree,
    stage: &Path,
    index: usize,
    entry: &msync::Entry,
) -> Result<()> {
    let (parent, name) = split(entry.path());
    let stage_name = stage
        .file_name()
        .map(|n| n.to_string_lossy().into_owned())
        .unwrap_or_default();
    let temporary = format!(".msync-{stage_name}-{index}");
    let dir = tree.directory(parent)?;
    unlink_if_exists(dir.as_fd(), &temporary)?;
    let installed = (|| {
        match entry {
            msync::Entry::Symlink(link) => {
                rustix::fs::symlinkat(link.target.as_str(), &dir, temporary.as_str())?;
            }
            msync::Entry::File(file) => {
                let out = rustix::fs::openat(
                    &dir,
                    temporary.as_str(),
                    OFlags::WRONLY
                        | OFlags::CREATE
                        | OFlags::EXCL
                        | OFlags::NOFOLLOW
                        | OFlags::CLOEXEC,
                    Mode::from_raw_mode(0o600),
                )?;
                let mut out = File::from(out);
                let mut source = File::open(stage.join(index.to_string()))?;
                io::copy(&mut source, &mut out)?;
                out.flush()?;
                install_metadata(out.as_fd(), file.mode, file.mtime_ns as i128)?;
            }
            _ => return Ok(()),
        }
        rustix::fs::renameat(&dir, temporary.as_str(), &dir, name)?;
        rustix::fs::fsync(&dir)?;
        Ok::<_, Failure>(())
    })();
    let cleaned = unlink_if_exists(dir.as_fd(), &temporary);
    installed?;
    cleaned
}

/// Removes, makes and installs what `plan` and `entries` name, and returns
/// the mode and mtime each touched folder must end with.
fn apply_plan(
    tree: &mut PatchTree,
    stage: &Path,
    entries: &[msync::Entry],
    plan: &Plan,
) -> Result<BTreeMap<String, Folder>> {
    for (path, kind) in &plan.remove {
        let (parent, name) = split(path);
        let Some(info) = tree.info(path)? else {
            // A replay can find the entry gone before its removal was flushed.
            if let Some(dir) = tree.try_directory(parent)? {
                rustix::fs::fsync(&dir)?;
            }
            continue;
        };
        if info.kind().as_str() != kind {
            continue;
        }
        let dir = tree.directory(parent)?;
        let flags = if info.kind() == Kind::Directory {
            AtFlags::REMOVEDIR
        } else {
            AtFlags::empty()
        };
        match rustix::fs::unlinkat(&dir, name, flags) {
            Ok(()) => {}
            Err(errno) if errno == rustix::io::Errno::NOENT => {}
            Err(errno) => return Err(errno.into()),
        }
        rustix::fs::fsync(&dir)?;
    }
    for wanted in &plan.directories {
        if tree.info(&wanted.path)?.is_none() {
            let (parent, name) = split(&wanted.path);
            let dir = tree.directory(parent)?;
            rustix::fs::mkdirat(&dir, name, Mode::from_raw_mode(0o700))?;
            rustix::fs::fsync(&dir)?;
        }
    }
    for (index, entry) in entries.iter().enumerate() {
        if matches!(entry, msync::Entry::File(_) | msync::Entry::Symlink(_)) {
            install_entry(tree, stage, index, entry)?;
        }
    }
    let mut final_folders = tree.undo.clone();
    for (path, _) in &plan.remove {
        final_folders.remove(path);
    }
    for wanted in &plan.directories {
        final_folders.insert(wanted.path.clone(), wanted.clone());
    }
    Ok(final_folders)
}

/// Plans the apply of `entries` and saves the plan in `stage`.
pub fn make_plan(
    root: &Path,
    id: (u64, u64),
    stage: &Path,
    entries: &[msync::Entry],
) -> Result<Plan> {
    let mut tree = PatchTree::open(root, id, stage)?;
    tree.widen_root()?;
    let plan = plan(&mut tree, entries)?;
    atomic_write(
        &stage.join("plan"),
        &serde_json::to_vec(&plan).unwrap_or_default(),
    )?;
    Ok(plan)
}

/// Applies a staged plan and returns the baseline after it: each entry
/// of the archive at its installed identity, merged over `current`.
pub fn apply(
    root: &Path,
    id: (u64, u64),
    stage: &Path,
    entries: &[msync::Entry],
    plan: &Plan,
    current: &Baseline,
) -> Result<Baseline> {
    let mut tree = PatchTree::open(root, id, stage)?;
    tree.widen_root()?;
    let final_folders = apply_plan(&mut tree, stage, entries, plan)?;
    // Reaching an installed entry widens its folders, so read every one
    // before the folders get their final modes.
    let mut installed = HashMap::new();
    for entry in entries {
        if matches!(entry, msync::Entry::File(_) | msync::Entry::Symlink(_)) {
            let path = entry.path();
            let info = tree
                .info(path)?
                .ok_or_else(|| Failure::new("io", format!("Applied entry {path:?} is missing")))?;
            installed.insert(path, info);
        }
    }
    let restored = restore_directories(&mut tree, &final_folders)?;
    tree.tree.verify()?;
    let overlay: HashMap<&str, &msync::Entry> = entries.iter().map(|e| (e.path(), e)).collect();
    let mut paths: Vec<&str> = current
        .records
        .iter()
        .map(|r| r.path.as_str())
        .chain(overlay.keys().copied())
        .collect();
    paths.sort_by(|a, b| msync::compare_paths(a, b));
    paths.dedup();
    let mut records = Vec::new();
    let mut omitted: Option<String> = None;
    for path in paths {
        if omitted
            .as_deref()
            .is_some_and(|prefix| path.starts_with(prefix))
        {
            continue;
        }
        let Some(entry) = overlay.get(path) else {
            if let Some(record) = current.get(path) {
                records.push(record.clone());
            }
            continue;
        };
        if !matches!(entry, msync::Entry::Directory(_)) {
            omitted = Some(format!("{path}/"));
        }
        if matches!(entry, msync::Entry::Remove(_)) {
            continue;
        }
        let info = installed
            .get(path)
            .or_else(|| restored.get(path))
            .ok_or_else(|| Failure::new("io", format!("Applied entry {path:?} is missing")))?;
        let mut record = Record::from_info(path.to_owned(), info);
        match entry {
            msync::Entry::File(file) => record.sha256 = file.sha256.0,
            msync::Entry::Symlink(link) => record.target = link.target.as_bytes().to_vec(),
            msync::Entry::Directory(_) | msync::Entry::Remove(_) => {}
        }
        records.push(record);
    }
    Ok(Baseline::new(records))
}

/// Reads a plan an earlier attempt saved, if any.
pub fn saved_plan(stage: &Path) -> Result<Option<Plan>> {
    match fs::read(stage.join("plan")) {
        Ok(raw) => {
            Ok(Some(serde_json::from_slice(&raw).map_err(|_| {
                Failure::new("io", "Invalid saved apply plan")
            })?))
        }
        Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(None),
        Err(error) => Err(error.into()),
    }
}

/// Restores the folders an abandoned apply widened.
pub fn restore_undo(root: &Path, id: (u64, u64), stage: &Path) -> Result<()> {
    let mut tree = PatchTree::open(root, id, stage)?;
    let undo = tree.undo.clone();
    restore_directories(&mut tree, &undo)?;
    Ok(())
}
