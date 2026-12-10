use serde_json::{Value, json};
use std::collections::{BTreeSet, HashMap, HashSet};
use std::ffi::CString;
use std::fs::{self, File, Metadata, OpenOptions};
use std::io::{self, BufRead, BufReader, Read, Write};
use std::os::fd::{AsRawFd, FromRawFd};
use std::os::unix::fs::{DirBuilderExt, OpenOptionsExt, PermissionsExt};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Mutex, MutexGuard};
use std::time::{Duration, Instant};

/// One step of a namespace change, as the journal records it. A path is
/// relative to the mount root, `""` the root itself, and names an entry of
/// the merged view; `staged` names a file in `work/`.
#[derive(Clone, Debug, PartialEq)]
pub enum Step {
    Place { staged: String, path: String },
    Move { from: String, to: String },
    Remove { path: String },
    Hide { path: String },
    Unhide { path: String },
    Opaque { path: String },
}

impl Step {
    fn encode(&self) -> Value {
        match self {
            Step::Place { staged, path } => json!(["place", staged, path]),
            Step::Move { from, to } => json!(["move", from, to]),
            Step::Remove { path } => json!(["remove", path]),
            Step::Hide { path } => json!(["hide", path]),
            Step::Unhide { path } => json!(["unhide", path]),
            Step::Opaque { path } => json!(["opaque", path]),
        }
    }

    fn decode(value: &Value) -> Option<Step> {
        let parts = value.as_array()?;
        let arg = |i: usize| -> Option<String> {
            let path = parts.get(i)?.as_str()?;
            valid(path).then(|| path.to_string())
        };
        let entry = |i: usize| arg(i).filter(|path| !path.is_empty());
        let step = match parts.first()?.as_str()? {
            "place" => Step::Place {
                staged: parts.get(1)?.as_str()?.to_string(),
                path: entry(2)?,
            },
            "move" => Step::Move {
                from: entry(1)?,
                to: entry(2)?,
            },
            "remove" => Step::Remove { path: arg(1)? },
            "hide" => Step::Hide { path: arg(1)? },
            "unhide" => Step::Unhide { path: arg(1)? },
            "opaque" => Step::Opaque { path: arg(1)? },
            _ => return None,
        };
        Some(step)
    }
}

/// Whether `path` is a path inside the mount as the engine takes one: `""`,
/// or names joined by `/` with no empty, `.` or `..` name.
pub fn valid(path: &str) -> bool {
    path.is_empty()
        || path
            .split('/')
            .all(|name| !name.is_empty() && name != "." && name != ".." && !name.contains('\0'))
}

/// `path`, a path of the workspace, relative to mount root `root` as the
/// engine takes it; None when it is not under the root.
pub fn relative(root: &str, path: &str) -> Option<String> {
    let trimmed = root.trim_end_matches('/');
    if path == root || path == trimmed {
        return Some(String::new());
    }
    path.strip_prefix(trimmed)
        .and_then(|rest| rest.strip_prefix('/'))
        .map(String::from)
}

/// The folder `path` is in and its name there; None for the root.
fn parent(path: &str) -> Option<(&str, &str)> {
    if path.is_empty() {
        return None;
    }
    Some(path.rsplit_once('/').unwrap_or(("", path)))
}

fn join(dir: &str, name: &str) -> String {
    if dir.is_empty() {
        name.to_string()
    } else {
        format!("{dir}/{name}")
    }
}

/// Whether `path` is `at` or under it.
fn within(at: &str, path: &str) -> bool {
    at.is_empty() || path == at || path.starts_with(&format!("{at}/"))
}

/// `path`, which is `from` or under it, moved to `to`.
fn moved(path: &str, from: &str, to: &str) -> String {
    let rest = &path[from.len()..];
    if to.is_empty() {
        rest.trim_start_matches('/').to_string()
    } else {
        format!("{to}{rest}")
    }
}

/// What hides the lower layer: the names whited out of each folder, and the
/// folders whose lower entries are hidden whole.
#[derive(Default, Debug, PartialEq)]
pub struct Overlay {
    whiteouts: HashMap<String, BTreeSet<String>>,
    opaque: HashSet<String>,
}

impl Overlay {
    fn hidden(&self, path: &str) -> bool {
        parent(path).is_some_and(|(dir, name)| {
            self.whiteouts
                .get(dir)
                .is_some_and(|names| names.contains(name))
        })
    }

    /// Whether anything hides the store at `at` or under it.
    fn holds_under(&self, at: &str) -> bool {
        self.whiteouts.keys().any(|dir| within(at, dir))
            || self.opaque.iter().any(|dir| within(at, dir))
    }

    /// Whether `steps` change what hides the store, so they go through the
    /// journal: a change that only places, moves or removes upper entries
    /// is one rename or removal, which the filesystem makes whole.
    fn changed_by(&self, steps: &[Step]) -> bool {
        steps.iter().any(|step| match step {
            Step::Place { .. } => false,
            Step::Hide { path } => !self.hidden(path),
            Step::Unhide { path } => self.hidden(path),
            Step::Opaque { path } => !self.opaque.contains(path),
            Step::Move { from, to } => self.holds_under(from) || self.holds_under(to),
            Step::Remove { path } => self.holds_under(path),
        })
    }

    fn drop_under(&mut self, at: &str) {
        self.whiteouts.retain(|dir, _| !within(at, dir));
        self.opaque.retain(|dir| !within(at, dir));
    }

    fn apply(&mut self, step: &Step) {
        match step {
            Step::Place { .. } => {}
            Step::Move { from, to } => {
                self.drop_under(to);
                let whiteouts: Vec<(String, BTreeSet<String>)> = self
                    .whiteouts
                    .iter()
                    .filter(|(dir, _)| within(from, dir))
                    .map(|(dir, names)| (dir.clone(), names.clone()))
                    .collect();
                let opaque: Vec<String> = self
                    .opaque
                    .iter()
                    .filter(|dir| within(from, dir))
                    .cloned()
                    .collect();
                self.drop_under(from);
                for (dir, names) in whiteouts {
                    self.whiteouts.insert(moved(&dir, from, to), names);
                }
                for dir in opaque {
                    self.opaque.insert(moved(&dir, from, to));
                }
            }
            Step::Remove { path } => self.drop_under(path),
            Step::Hide { path } => {
                if let Some((dir, name)) = parent(path) {
                    self.whiteouts
                        .entry(dir.to_string())
                        .or_default()
                        .insert(name.to_string());
                }
            }
            Step::Unhide { path } => {
                if let Some((dir, name)) = parent(path)
                    && let Some(names) = self.whiteouts.get_mut(dir)
                {
                    names.remove(name);
                    if names.is_empty() {
                        self.whiteouts.remove(dir);
                    }
                }
            }
            Step::Opaque { path } => {
                self.opaque.insert(path.clone());
            }
        }
    }

    fn is_empty(&self) -> bool {
        self.whiteouts.is_empty() && self.opaque.is_empty()
    }

    /// The steps that rebuild this overlay from nothing.
    fn steps(&self) -> Vec<Step> {
        let mut steps: Vec<Step> = self
            .whiteouts
            .iter()
            .flat_map(|(dir, names)| {
                names.iter().map(move |name| Step::Hide {
                    path: join(dir, name),
                })
            })
            .collect();
        steps.extend(
            self.opaque
                .iter()
                .map(|dir| Step::Opaque { path: dir.clone() }),
        );
        steps
    }
}

/// What the merged view holds at a path, as far as the upper layer and its
/// overlay say. `Lower` leaves the answer to the host's store.
#[derive(Debug)]
pub enum View {
    /// An upper entry; `lower` when the store's entry at this path would
    /// show were the upper one gone, and `opaque` for a folder that hides
    /// the store's entries under it.
    Upper {
        meta: Metadata,
        lower: bool,
        opaque: bool,
    },
    /// Whited out, or under an opaque folder: nothing is there.
    Gone,
    /// An upper entry that is not a folder sits on the way to it.
    NotDir,
    /// The upper symlink at `at` sits on the way to it.
    Symlink { at: String },
    /// Nothing in the upper layer: the store answers.
    Lower,
}

/// A folder's entries as the upper layer holds them: its own entries, the
/// names it hides of the store's, and whether the store's entries show.
#[derive(Debug)]
pub struct Listing {
    pub rows: Vec<(String, Metadata)>,
    pub hide: BTreeSet<String>,
    pub lower: bool,
}

/// The store's rows of a folder merged with the upper layer's: the store's
/// rows the upper layer neither hides nor replaces, then its own.
pub fn merge<A>(
    lower: Vec<(String, A)>,
    upper: Vec<(String, A)>,
    hide: &BTreeSet<String>,
) -> Vec<(String, A)> {
    let replaced: HashSet<String> = upper.iter().map(|(name, _)| name.clone()).collect();
    lower
        .into_iter()
        .filter(|(name, _)| !hide.contains(name) && !replaced.contains(name))
        .chain(upper)
        .collect()
}

/// The bytes and entries the upper layer may hold, and what it holds.
pub struct Quota {
    max_bytes: u64,
    max_entries: u64,
    used: Mutex<(u64, u64)>,
}

impl Quota {
    /// Take `bytes` more and `entries` more, either below zero to give
    /// back; a change that only gives back never fails, and one past a
    /// limit changes nothing and fails with `ENOSPC`.
    pub fn reserve(&self, bytes: i64, entries: i64) -> io::Result<()> {
        let mut used = locked(&self.used);
        let next = |held: u64, delta: i64| held.saturating_add_signed(delta);
        let (b, e) = (next(used.0, bytes), next(used.1, entries));
        if (bytes > 0 && b > self.max_bytes) || (entries > 0 && e > self.max_entries) {
            return Err(io::Error::from_raw_os_error(libc::ENOSPC));
        }
        *used = (b, e);
        Ok(())
    }

    /// The bytes and entries held now.
    pub fn used(&self) -> (u64, u64) {
        *locked(&self.used)
    }

    /// The bytes and entries the upper layer may hold.
    pub fn limits(&self) -> (u64, u64) {
        (self.max_bytes, self.max_entries)
    }
}

fn locked<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    mutex
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
}

/// The overlay and the journal it is kept in, under one lock: a change
/// that alters the overlay appends its record, applies it, then appends an
/// empty record saying it is done, before the next change, so only a last
/// record with nothing after it can be left half applied. The overlay
/// takes a change once its steps are made on disk.
struct Namespace {
    overlay: Overlay,
    journal: File,
    // A recorded change did not finish: the next open finishes it, and no
    // other change is made over it until then.
    unfinished: bool,
}

/// A machine's own layer over a mount: files, folders and symlinks under
/// `tree/`, files being made under `work/`, and a journal of the changes
/// that place them and hide the store's entries, in a folder of the
/// machine's disk. `id` names this layer; a new one is minted when the
/// folder holds none.
pub struct Upper {
    dir: PathBuf,
    // The folder, locked for as long as this process keeps the layer.
    _lock: File,
    id: String,
    namespace: Mutex<Namespace>,
    staged: AtomicU64,
    pub quota: Quota,
}

/// The most bytes the files of a layer hold together, and the most
/// entries it holds.
pub const MAX_BYTES: u64 = 10 << 30;
pub const MAX_ENTRIES: u64 = 1_000_000;

/// How long an open waits for another process to let go of the layer: a
/// client the host replaced lets go when it dies.
const LOCK_WAIT: Duration = Duration::from_secs(30);

/// How long an open waiting for the layer pauses between tries.
const LOCK_RETRY: Duration = Duration::from_millis(20);

/// How large the journal grows before a change rewrites it.
const JOURNAL_BYTES: u64 = 1 << 20;

const TREE: &str = "tree";
const WORK: &str = "work";
const JOURNAL: &str = "journal";
const ID: &str = "id";

impl Upper {
    /// Open the layer in `dir`, making it when absent, once no other
    /// process holds it: replay its journal, finish the change the last
    /// record names, drop what `work/` holds, and keep the journal as the
    /// overlay it rebuilt.
    pub fn open(dir: &Path, max_bytes: u64, max_entries: u64) -> io::Result<Upper> {
        fs::DirBuilder::new()
            .recursive(true)
            .mode(0o700)
            .create(dir)?;
        let lock = lock(dir, LOCK_WAIT, || std::thread::sleep(LOCK_RETRY))?;
        Upper::load(dir, lock, max_bytes, max_entries)
    }

    fn load(dir: &Path, lock: File, max_bytes: u64, max_entries: u64) -> io::Result<Upper> {
        for sub in [TREE, WORK] {
            fs::DirBuilder::new()
                .recursive(true)
                .mode(0o700)
                .create(dir.join(sub))?;
        }
        let id = identity(dir)?;
        let records = replay(&dir.join(JOURNAL))?;
        let mut overlay = Overlay::default();
        for step in records.iter().flatten() {
            overlay.apply(step);
        }
        if let Some(last) = records.last() {
            for step in last {
                apply(dir, step)?;
            }
        }
        empty(&dir.join(WORK))?;
        let journal = compact(dir, &overlay)?;
        let (bytes, entries) = held(&dir.join(TREE))?;
        Ok(Upper {
            dir: dir.to_path_buf(),
            _lock: lock,
            id,
            namespace: Mutex::new(Namespace {
                overlay,
                journal,
                unfinished: false,
            }),
            staged: AtomicU64::new(0),
            quota: Quota {
                max_bytes,
                max_entries,
                used: Mutex::new((bytes, entries)),
            },
        })
    }

    pub fn id(&self) -> &str {
        &self.id
    }

    /// Whether the layer holds any entry or hides any of the store's.
    pub fn nonempty(&self) -> io::Result<bool> {
        let namespace = locked(&self.namespace);
        let tree = self.tree("");
        Ok(!namespace.overlay.is_empty()
            || despite_modes(std::slice::from_ref(&tree), None, || {
                Ok(fs::read_dir(&tree)?.next().is_some())
            })?)
    }

    /// Make folder `rel` under `tree/` with `mode`, as the store holds it,
    /// whatever mode the machine gave the folder it is in; one already
    /// there stays as it is.
    pub fn make_folder(&self, rel: &str, mode: u32) -> io::Result<()> {
        let at = self.tree(rel);
        let _namespace = locked(&self.namespace);
        despite_modes(&above(&self.dir, &at), None, || match fs::DirBuilder::new()
            .mode(0o700)
            .create(&at)
        {
            Ok(()) => fs::set_permissions(&at, fs::Permissions::from_mode(mode & 0o7777)),
            Err(err) if err.kind() == io::ErrorKind::AlreadyExists => Ok(()),
            Err(err) => Err(err),
        })
    }

    /// Where `path` sits under `tree/`.
    pub fn tree(&self, path: &str) -> PathBuf {
        let tree = self.dir.join(TREE);
        if path.is_empty() {
            tree
        } else {
            tree.join(path)
        }
    }

    /// A new name in `work/` for a file, folder or symlink being made, and
    /// where it sits.
    fn stage(&self) -> (String, PathBuf) {
        let name = self.staged.fetch_add(1, Ordering::Relaxed).to_string();
        let at = self.dir.join(WORK).join(&name);
        (name, at)
    }

    /// Make a new entry in `work/` with `make`, charged `bytes` and one
    /// entry, and give it `mode`: None for a symlink, as a chmod would
    /// change its target. Its name in `work/` and what `make` gave back;
    /// after a failure nothing of it stays in `work/` or in the quota.
    pub fn staged<T, E: From<io::Error>>(
        &self,
        bytes: u64,
        mode: Option<u32>,
        make: impl FnOnce(&Path) -> Result<T, E>,
    ) -> Result<(String, T), E> {
        self.quota.reserve(bytes as i64, 1)?;
        let (name, at) = self.stage();
        let made = make(&at).and_then(|made| {
            if let Some(mode) = mode {
                fs::set_permissions(&at, fs::Permissions::from_mode(mode & 0o7777))?;
            }
            Ok(made)
        });
        if made.is_err() {
            let _ = match fs::symlink_metadata(&at) {
                Ok(meta) if meta.is_dir() => remove_all(&at),
                Ok(_) => fs::remove_file(&at),
                Err(_) => Ok(()),
            };
            let _ = self.quota.reserve(-(bytes as i64), -1);
        }
        made.map(|made| (name, made))
    }

    /// Make `steps` as one change. One that alters the overlay is made
    /// once its record is in the journal, even if this process dies before
    /// the steps are applied, as the next open finishes them. A journal
    /// past JOURNAL_BYTES is rewritten as the overlay it holds. After a
    /// recorded change fails partway, every change fails with EIO.
    pub fn commit(&self, steps: Vec<Step>) -> io::Result<()> {
        let mut guard = locked(&self.namespace);
        let namespace = &mut *guard;
        if namespace.unfinished {
            return Err(io::Error::from_raw_os_error(libc::EIO));
        }
        let recorded = namespace.overlay.changed_by(&steps);
        if recorded {
            namespace.unfinished = true;
            append(&mut namespace.journal, &steps)?;
        }
        for step in &steps {
            apply(&self.dir, step)?;
        }
        for step in &steps {
            namespace.overlay.apply(step);
        }
        if recorded {
            append(&mut namespace.journal, &[])?;
            if namespace.journal.metadata()?.len() > JOURNAL_BYTES {
                namespace.journal = compact(&self.dir, &namespace.overlay)?;
            }
            namespace.unfinished = false;
        }
        Ok(())
    }

    /// What the merged view holds at `path`, from the upper layer.
    pub fn view(&self, path: &str) -> io::Result<View> {
        if !valid(path) {
            return Err(io::Error::from_raw_os_error(libc::EINVAL));
        }
        let namespace = locked(&self.namespace);
        let overlay = &namespace.overlay;
        let mut hidden = false;
        let mut at = String::new();
        let mut upper = true;
        let names: Vec<&str> = if path.is_empty() {
            Vec::new()
        } else {
            path.split('/').collect()
        };
        for (i, name) in names.iter().enumerate() {
            if overlay.opaque.contains(&at) {
                hidden = true;
            }
            at = join(&at, name);
            if overlay.hidden(&at) {
                hidden = true;
            }
            if !upper {
                continue;
            }
            match fs::symlink_metadata(self.tree(&at)) {
                Err(err) if err.kind() == io::ErrorKind::NotFound => upper = false,
                Err(err) => return Err(err),
                Ok(meta) if meta.is_dir() || i + 1 == names.len() => {}
                Ok(meta) if meta.file_type().is_symlink() => return Ok(View::Symlink { at }),
                Ok(_) => return Ok(View::NotDir),
            }
        }
        if upper {
            let meta = fs::symlink_metadata(self.tree(path))?;
            let opaque = overlay.opaque.contains(path);
            return Ok(View::Upper {
                meta,
                lower: !hidden,
                opaque,
            });
        }
        Ok(if hidden { View::Gone } else { View::Lower })
    }

    /// The upper layer's side of folder `path`, which the merged view
    /// holds as a folder.
    pub fn list(&self, path: &str) -> io::Result<Listing> {
        let (lower, upper) = match self.view(path)? {
            View::Upper { meta, .. } if !meta.is_dir() => {
                return Err(io::Error::from_raw_os_error(libc::ENOTDIR));
            }
            View::Upper { lower, opaque, .. } => (lower && !opaque, true),
            View::Lower => (true, false),
            View::Gone => return Err(io::Error::from_raw_os_error(libc::ENOENT)),
            View::NotDir | View::Symlink { .. } => {
                return Err(io::Error::from_raw_os_error(libc::ENOTDIR));
            }
        };
        let namespace = locked(&self.namespace);
        let hide = namespace
            .overlay
            .whiteouts
            .get(path)
            .cloned()
            .unwrap_or_default();
        drop(namespace);
        let mut rows = Vec::new();
        if upper {
            for entry in fs::read_dir(self.tree(path))? {
                let entry = entry?;
                let Some(name) = entry.file_name().to_str().map(String::from) else {
                    continue;
                };
                rows.push((name, entry.metadata()?));
            }
            rows.sort_by(|a, b| a.0.cmp(&b.0));
        }
        Ok(Listing { rows, hide, lower })
    }

    /// Open upper file `path` to read, following no symlink on the way to
    /// it or at it, and refusing anything but a regular file.
    pub fn open_file(&self, path: &str) -> io::Result<File> {
        if path.is_empty() || !valid(path) {
            return Err(io::Error::from_raw_os_error(libc::EINVAL));
        }
        let mut at = File::open(self.tree(""))?;
        let names: Vec<&str> = path.split('/').collect();
        for (i, name) in names.iter().enumerate() {
            let kind = if i + 1 == names.len() {
                libc::O_NONBLOCK
            } else {
                libc::O_DIRECTORY
            };
            let flags = libc::O_RDONLY | libc::O_NOFOLLOW | libc::O_CLOEXEC | kind;
            let name =
                CString::new(*name).map_err(|_| io::Error::from_raw_os_error(libc::EINVAL))?;
            let fd = unsafe { libc::openat(at.as_raw_fd(), name.as_ptr(), flags) };
            if fd < 0 {
                return Err(io::Error::last_os_error());
            }
            at = unsafe { File::from_raw_fd(fd) };
        }
        let meta = at.metadata()?;
        if meta.is_dir() {
            return Err(io::Error::from_raw_os_error(libc::EISDIR));
        }
        if !meta.is_file() {
            return Err(io::Error::from_raw_os_error(libc::EINVAL));
        }
        Ok(at)
    }

    /// Append `steps` to the journal as a record and stop, as a process
    /// that dies right after does.
    #[cfg(test)]
    fn record_only(&self, steps: &[Step]) -> io::Result<()> {
        append(&mut locked(&self.namespace).journal, steps)
    }

    #[cfg(test)]
    fn overlay_steps(&self) -> BTreeSet<String> {
        locked(&self.namespace)
            .overlay
            .steps()
            .iter()
            .map(|s| s.encode().to_string())
            .collect()
    }
}

/// `dir`, locked against every other open of it, waiting up to `wait` for
/// the one that holds it to let go, with `pause` between tries.
fn lock(dir: &Path, wait: Duration, mut pause: impl FnMut()) -> io::Result<File> {
    let file = File::open(dir)?;
    let deadline = Instant::now() + wait;
    loop {
        if unsafe { libc::flock(file.as_raw_fd(), libc::LOCK_EX | libc::LOCK_NB) } == 0 {
            return Ok(file);
        }
        let err = io::Error::last_os_error();
        match err.raw_os_error() {
            Some(libc::EWOULDBLOCK) | Some(libc::EINTR) if Instant::now() < deadline => pause(),
            Some(libc::EWOULDBLOCK) => return Err(io::Error::from_raw_os_error(libc::EBUSY)),
            _ => return Err(err),
        }
    }
}

/// This layer's id: the one `dir` holds, or a new random one written there
/// first.
fn identity(dir: &Path) -> io::Result<String> {
    let at = dir.join(ID);
    match fs::read_to_string(&at) {
        Ok(id) if !id.trim().is_empty() => return Ok(id.trim().to_string()),
        Ok(_) => fs::remove_file(&at)?,
        Err(err) if err.kind() == io::ErrorKind::NotFound => {}
        Err(err) => return Err(err),
    }
    let mut bytes = [0u8; 16];
    File::open("/dev/urandom")?.read_exact(&mut bytes)?;
    let id: String = bytes.iter().map(|b| format!("{b:02x}")).collect();
    let mut file = OpenOptions::new()
        .write(true)
        .create_new(true)
        .mode(0o600)
        .open(&at)?;
    file.write_all(id.as_bytes())?;
    Ok(id)
}

/// The records in the journal at `at`, in order. A last line the process
/// died writing is dropped; any other that does not read is an error.
fn replay(at: &Path) -> io::Result<Vec<Vec<Step>>> {
    let file = match File::open(at) {
        Ok(file) => file,
        Err(err) if err.kind() == io::ErrorKind::NotFound => return Ok(Vec::new()),
        Err(err) => return Err(err),
    };
    let mut lines = Vec::new();
    let mut reader = BufReader::new(file);
    loop {
        let mut line = String::new();
        if reader.read_line(&mut line)? == 0 {
            break;
        }
        lines.push(line);
    }
    let mut records = Vec::new();
    let last = lines.len().saturating_sub(1);
    for (i, line) in lines.iter().enumerate() {
        let record = line
            .strip_suffix('\n')
            .and_then(|line| serde_json::from_str::<Value>(line).ok())
            .and_then(|value| {
                value
                    .as_array()?
                    .iter()
                    .map(Step::decode)
                    .collect::<Option<Vec<Step>>>()
            });
        match record {
            Some(record) => records.push(record),
            None if i == last => {}
            None => {
                return Err(io::Error::new(
                    io::ErrorKind::InvalidData,
                    format!("upper journal: record {} does not read", i + 1),
                ));
            }
        }
    }
    Ok(records)
}

/// Write `steps` to the journal as one line.
fn append(journal: &mut File, steps: &[Step]) -> io::Result<()> {
    let record = Value::Array(steps.iter().map(Step::encode).collect());
    let mut line = serde_json::to_vec(&record).map_err(io::Error::other)?;
    line.push(b'\n');
    journal.write_all(&line)
}

/// Make `step`'s change to `tree/` unless it is already made.
fn apply(dir: &Path, step: &Step) -> io::Result<()> {
    let tree = |path: &str| {
        let tree = dir.join(TREE);
        if path.is_empty() {
            tree
        } else {
            tree.join(path)
        }
    };
    let found = |at: &Path| {
        despite_modes(&above(dir, at), None, || match fs::symlink_metadata(at) {
            Ok(meta) => Ok(Some(meta)),
            Err(err) if err.kind() == io::ErrorKind::NotFound => Ok(None),
            Err(err) => Err(err),
        })
    };
    match step {
        Step::Place { staged, path } => {
            let (from, to) = (dir.join(WORK).join(staged), tree(path));
            if found(&from)?.is_some() {
                let mut dirs = above(dir, &to);
                dirs.push(from.clone());
                despite_modes(&dirs, Some((&from, &to)), || fs::rename(&from, &to))?;
            }
        }
        Step::Move { from, to } => {
            let (from, to) = (tree(from), tree(to));
            if found(&from)?.is_some() {
                let mut dirs = above(dir, &from);
                dirs.extend(above(dir, &to));
                dirs.push(from.clone());
                despite_modes(&dirs, Some((&from, &to)), || fs::rename(&from, &to))?;
            }
        }
        Step::Remove { path } => {
            let at = tree(path);
            match found(&at)? {
                Some(meta) if meta.is_dir() => {
                    despite_modes(&above(dir, &at), None, || remove_all(&at))?
                }
                Some(_) => despite_modes(&above(dir, &at), None, || fs::remove_file(&at))?,
                None => {}
            }
        }
        Step::Hide { .. } | Step::Unhide { .. } | Step::Opaque { .. } => {}
    }
    Ok(())
}

/// Remove everything in `dir`.
fn empty(dir: &Path) -> io::Result<()> {
    for entry in fs::read_dir(dir)? {
        let entry = entry?;
        if entry.file_type()?.is_dir() {
            remove_all(&entry.path())?;
        } else {
            fs::remove_file(entry.path())?;
        }
    }
    Ok(())
}

/// The folders from `tree/` in the layer folder `dir` down to the one
/// that holds `at`, whose modes a change at `at` must get past.
fn above(dir: &Path, at: &Path) -> Vec<PathBuf> {
    let tree = dir.join(TREE);
    let mut dirs: Vec<PathBuf> = at
        .ancestors()
        .skip(1)
        .take_while(|up| up.starts_with(&tree))
        .map(Path::to_path_buf)
        .collect();
    dirs.reverse();
    dirs
}

/// Run `change`, a listing, rename or removal under `tree/`. When a
/// folder's mode, which the machine sets, refuses this process, run it
/// again with the folders `dirs` opened to it in turn, outermost first,
/// then give each its mode back: at `moved`'s second path for the one a
/// rename moved there.
fn despite_modes<T>(
    dirs: &[PathBuf],
    moved: Option<(&Path, &Path)>,
    change: impl Fn() -> io::Result<T>,
) -> io::Result<T> {
    match change() {
        Err(err) if err.kind() == io::ErrorKind::PermissionDenied => {}
        done => return done,
    }
    let mut dirs = dirs.to_vec();
    dirs.sort();
    dirs.dedup();
    dirs.sort_by_key(|dir| dir.components().count());
    let mut modes = Vec::new();
    let mut opened = Ok(());
    for dir in &dirs {
        let Some(meta) = fs::symlink_metadata(dir).ok().filter(|meta| meta.is_dir()) else {
            continue;
        };
        let mode = meta.permissions().mode() & 0o7777;
        opened = fs::set_permissions(dir, fs::Permissions::from_mode(mode | 0o700));
        if opened.is_err() {
            break;
        }
        modes.push((dir, mode));
    }
    let done = opened.and_then(|()| change());
    for (dir, mode) in modes.iter().rev() {
        let at = match moved {
            Some((from, to)) if done.is_ok() && dir.as_path() == from => to,
            _ => dir.as_path(),
        };
        let _ = fs::set_permissions(at, fs::Permissions::from_mode(*mode));
    }
    done
}

/// Remove the folder `at` and everything in it, whatever modes the
/// machine gave the folders in it.
fn remove_all(at: &Path) -> io::Result<()> {
    despite_modes(&[at.to_path_buf()], None, || empty(at))?;
    fs::remove_dir(at)
}

/// Replace the journal with one record that rebuilds `overlay`, and open
/// it to append to.
fn compact(dir: &Path, overlay: &Overlay) -> io::Result<File> {
    let fresh = dir.join(format!("{JOURNAL}.new"));
    {
        let mut file = File::create(&fresh)?;
        let steps = overlay.steps();
        if !steps.is_empty() {
            append(&mut file, &steps)?;
            append(&mut file, &[])?;
        }
        file.sync_all()?;
    }
    fs::rename(&fresh, dir.join(JOURNAL))?;
    OpenOptions::new().append(true).open(dir.join(JOURNAL))
}

/// The bytes the files under `dir` hold and how many entries it has,
/// whatever modes the machine gave the folders in it.
fn held(dir: &Path) -> io::Result<(u64, u64)> {
    despite_modes(&[dir.to_path_buf()], None, || {
        let (mut bytes, mut entries) = (0, 0);
        for entry in fs::read_dir(dir)? {
            let entry = entry?;
            let meta = entry.metadata()?;
            entries += 1;
            if meta.is_dir() {
                let (more, under) = held(&entry.path())?;
                bytes += more;
                entries += under;
            } else if meta.is_file() {
                bytes += meta.len();
            }
        }
        Ok((bytes, entries))
    })
}

#[cfg(test)]
pub(crate) mod tests {
    use super::*;
    use std::os::unix::fs::symlink;

    /// A folder of its own under the system's temporary folder, removed
    /// when the test ends.
    pub(crate) struct Scratch(pub(crate) PathBuf);

    impl Scratch {
        pub(crate) fn new() -> Scratch {
            static NEXT: AtomicU64 = AtomicU64::new(0);
            let at = std::env::temp_dir().join(format!(
                "mirage-upper-{}-{}",
                std::process::id(),
                NEXT.fetch_add(1, Ordering::Relaxed)
            ));
            let _ = fs::remove_dir_all(&at);
            Scratch(at)
        }
    }

    impl Drop for Scratch {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }

    pub(crate) fn opened(scratch: &Scratch) -> Upper {
        Upper::open(&scratch.0, 1 << 20, 100).unwrap()
    }

    /// Make a file holding `data` at `path`, as a create does.
    pub(crate) fn create(upper: &Upper, path: &str, data: &[u8]) {
        let (staged, at) = upper.stage();
        fs::write(at, data).unwrap();
        upper
            .commit(vec![
                Step::Unhide { path: path.into() },
                Step::Place {
                    staged,
                    path: path.into(),
                },
            ])
            .unwrap();
    }

    pub(crate) fn mkdir(upper: &Upper, path: &str, opaque: bool) {
        let (staged, at) = upper.stage();
        fs::create_dir(at).unwrap();
        let mut steps = vec![
            Step::Unhide { path: path.into() },
            Step::Place {
                staged,
                path: path.into(),
            },
        ];
        if opaque {
            steps.push(Step::Opaque { path: path.into() });
        }
        upper.commit(steps).unwrap();
    }

    fn kind(view: &View) -> &'static str {
        match view {
            View::Upper { meta, .. } if meta.is_dir() => "upper dir",
            View::Upper { .. } => "upper",
            View::Gone => "gone",
            View::NotDir => "notdir",
            View::Symlink { .. } => "symlink",
            View::Lower => "lower",
        }
    }

    #[test]
    fn a_layer_keeps_its_id_across_opens() {
        let scratch = Scratch::new();
        let first = opened(&scratch);
        let id = first.id().to_string();
        assert_eq!(id.len(), 32);
        assert!(!first.nonempty().unwrap());
        drop(first);
        let again = opened(&scratch);
        assert_eq!(again.id(), id);
        create(&again, "a", b"x");
        assert!(again.nonempty().unwrap());
    }

    #[test]
    fn a_second_open_waits_until_the_first_lets_go() {
        let scratch = Scratch::new();
        let mut first = Some(opened(&scratch));
        assert_eq!(
            lock(&scratch.0, Duration::ZERO, || {})
                .unwrap_err()
                .raw_os_error(),
            Some(libc::EBUSY)
        );
        let mut tries = 0;
        lock(&scratch.0, LOCK_WAIT, || {
            tries += 1;
            first = None;
        })
        .unwrap();
        assert_eq!(tries, 1);
    }

    #[test]
    fn a_folder_the_machine_made_read_only_is_removed_with_all_in_it() {
        let scratch = Scratch::new();
        let upper = opened(&scratch);
        mkdir(&upper, "d", false);
        mkdir(&upper, "d/e", false);
        create(&upper, "d/e/f", b"x");
        for dir in ["d/e", "d"] {
            fs::set_permissions(upper.tree(dir), fs::Permissions::from_mode(0o555)).unwrap();
        }
        upper
            .commit(vec![Step::Remove { path: "d".into() }])
            .unwrap();
        assert!(!upper.nonempty().unwrap());
    }

    #[test]
    fn a_stage_that_fails_leaves_nothing_staged_or_charged() {
        let scratch = Scratch::new();
        let upper = opened(&scratch);
        let failed: io::Result<_> = upper.staged(3, Some(0o644), |at| {
            fs::write(at, b"abc")?;
            Err::<(), _>(io::Error::from_raw_os_error(libc::EIO))
        });
        assert!(failed.is_err());
        assert_eq!(fs::read_dir(scratch.0.join(WORK)).unwrap().count(), 0);
        assert_eq!(upper.quota.used(), (0, 0));
        let (_, ()) = upper
            .staged(0, Some(0o640), |at| fs::write(at, b""))
            .unwrap();
        let (name, _) = fs::read_dir(scratch.0.join(WORK))
            .unwrap()
            .map(|entry| entry.unwrap())
            .map(|entry| (entry.file_name(), entry.metadata().unwrap()))
            .next()
            .unwrap();
        let mode = fs::metadata(scratch.0.join(WORK).join(name))
            .unwrap()
            .permissions()
            .mode();
        assert_eq!(mode & 0o777, 0o640);
        assert_eq!(upper.quota.used(), (0, 1));
    }

    #[test]
    fn a_folders_mode_never_stops_a_change_the_layer_makes() {
        let scratch = Scratch::new();
        let upper = opened(&scratch);
        mkdir(&upper, "d", false);
        mkdir(&upper, "e", false);
        create(&upper, "d/gone", b"");
        mkdir(&upper, "d/sub", false);
        let shut = |dir: &str| {
            fs::set_permissions(upper.tree(dir), fs::Permissions::from_mode(0o555)).unwrap()
        };
        for dir in ["d", "d/sub", "e"] {
            shut(dir);
        }
        upper
            .commit(vec![Step::Hide { path: "d/x".into() }])
            .unwrap();
        create(&upper, "d/x", b"x");
        upper
            .commit(vec![Step::Remove {
                path: "d/gone".into(),
            }])
            .unwrap();
        upper
            .commit(vec![Step::Move {
                from: "d/sub".into(),
                to: "e/sub".into(),
            }])
            .unwrap();
        let mode = |dir: &str| fs::metadata(upper.tree(dir)).unwrap().permissions().mode() & 0o777;
        assert_eq!((mode("d"), mode("e"), mode("e/sub")), (0o555, 0o555, 0o555));
        assert_eq!(fs::read(upper.tree("d/x")).unwrap(), b"x");
        assert!(!upper.tree("d/gone").exists());
        upper.commit(vec![Step::Hide { path: "y".into() }]).unwrap();
    }

    #[test]
    fn a_folder_the_machine_shut_neither_hides_a_step_nor_stops_a_reopen() {
        if unsafe { libc::geteuid() } == 0 {
            return;
        }
        let scratch = Scratch::new();
        let upper = opened(&scratch);
        mkdir(&upper, "d", false);
        create(&upper, "d/gone", b"");
        create(&upper, "d/kept", b"abc");
        let (staged, at) = upper.stage();
        fs::create_dir(&at).unwrap();
        fs::set_permissions(&at, fs::Permissions::from_mode(0o555)).unwrap();
        upper
            .commit(vec![Step::Place {
                staged,
                path: "d/made".into(),
            }])
            .unwrap();
        fs::set_permissions(upper.tree("d"), fs::Permissions::from_mode(0o000)).unwrap();
        upper
            .commit(vec![Step::Remove {
                path: "d/gone".into(),
            }])
            .unwrap();
        drop(upper);
        let upper = opened(&scratch);
        assert_eq!(upper.quota.used(), (3, 3));
        let mode = |at: &str| fs::metadata(upper.tree(at)).unwrap().permissions().mode() & 0o777;
        assert_eq!(mode("d"), 0);
        fs::set_permissions(upper.tree("d"), fs::Permissions::from_mode(0o700)).unwrap();
        assert_eq!(mode("d/made"), 0o555);
        assert!(!upper.tree("d/gone").exists());
    }

    #[test]
    fn a_folder_moved_out_of_a_folder_the_machine_shut_keeps_its_mode() {
        if unsafe { libc::geteuid() } == 0 {
            return;
        }
        let scratch = Scratch::new();
        let upper = opened(&scratch);
        mkdir(&upper, "d", false);
        mkdir(&upper, "d/sub", false);
        fs::set_permissions(upper.tree("d/sub"), fs::Permissions::from_mode(0o555)).unwrap();
        fs::set_permissions(upper.tree("d"), fs::Permissions::from_mode(0o000)).unwrap();
        upper
            .commit(vec![Step::Move {
                from: "d/sub".into(),
                to: "moved".into(),
            }])
            .unwrap();
        let mode = |at: &str| fs::metadata(upper.tree(at)).unwrap().permissions().mode() & 0o777;
        assert_eq!(mode("d"), 0);
        assert_eq!(mode("moved"), 0o555);
        fs::set_permissions(upper.tree("d"), fs::Permissions::from_mode(0o700)).unwrap();
    }

    #[test]
    fn a_step_gets_past_every_folder_the_machine_shut_above_it() {
        if unsafe { libc::geteuid() } == 0 {
            return;
        }
        let scratch = Scratch::new();
        let upper = opened(&scratch);
        mkdir(&upper, "d", false);
        mkdir(&upper, "d/sub", false);
        create(&upper, "d/sub/f", b"abc");
        fs::set_permissions(upper.tree("d/sub"), fs::Permissions::from_mode(0o555)).unwrap();
        fs::set_permissions(upper.tree("d"), fs::Permissions::from_mode(0o000)).unwrap();
        upper
            .commit(vec![Step::Move {
                from: "d/sub/f".into(),
                to: "d/f".into(),
            }])
            .unwrap();
        upper.make_folder("d/made", 0o750).unwrap();
        let mode = |at: &str| fs::metadata(upper.tree(at)).unwrap().permissions().mode() & 0o777;
        assert_eq!(mode("d"), 0);
        fs::set_permissions(upper.tree("d"), fs::Permissions::from_mode(0o700)).unwrap();
        assert_eq!(mode("d/sub"), 0o555);
        assert_eq!(mode("d/made"), 0o750);
        assert_eq!(fs::read(upper.tree("d/f")).unwrap(), b"abc");
    }

    #[test]
    fn a_root_the_machine_shut_still_reopens_with_its_changes() {
        if unsafe { libc::geteuid() } == 0 {
            return;
        }
        let scratch = Scratch::new();
        let upper = opened(&scratch);
        fs::write(upper.tree("a"), b"x").unwrap();
        fs::set_permissions(upper.tree(""), fs::Permissions::from_mode(0o111)).unwrap();
        drop(upper);
        let upper = opened(&scratch);
        assert!(upper.nonempty().unwrap());
        let mode = fs::metadata(upper.tree("")).unwrap().permissions().mode() & 0o777;
        assert_eq!(mode, 0o111);
        fs::set_permissions(upper.tree(""), fs::Permissions::from_mode(0o700)).unwrap();
    }

    #[test]
    fn the_store_answers_a_path_the_layer_holds_nothing_at() {
        let scratch = Scratch::new();
        let upper = opened(&scratch);
        assert_eq!(kind(&upper.view("a/b").unwrap()), "lower");
        assert_eq!(kind(&upper.view("").unwrap()), "upper dir");
    }

    #[test]
    fn an_upper_entry_wins_and_says_whether_the_store_would_show_under_it() {
        let scratch = Scratch::new();
        let upper = opened(&scratch);
        create(&upper, "a", b"xyz");
        let View::Upper { meta, lower, .. } = upper.view("a").unwrap() else {
            panic!("no upper entry")
        };
        assert_eq!(meta.len(), 3);
        assert!(lower);
    }

    #[test]
    fn a_whiteout_hides_the_store_at_the_path_and_under_it() {
        let scratch = Scratch::new();
        let upper = opened(&scratch);
        upper.commit(vec![Step::Hide { path: "d".into() }]).unwrap();
        assert_eq!(kind(&upper.view("d").unwrap()), "gone");
        assert_eq!(kind(&upper.view("d/x/y").unwrap()), "gone");
        assert_eq!(kind(&upper.view("e").unwrap()), "lower");
    }

    #[test]
    fn a_name_the_store_holds_that_looks_like_a_marker_stays_usable() {
        let scratch = Scratch::new();
        let upper = opened(&scratch);
        upper.commit(vec![Step::Hide { path: "x".into() }]).unwrap();
        assert_eq!(kind(&upper.view(".wh.x").unwrap()), "lower");
    }

    #[test]
    fn an_opaque_folder_hides_the_stores_entries_under_it_but_not_its_own() {
        let scratch = Scratch::new();
        let upper = opened(&scratch);
        mkdir(&upper, "d", true);
        create(&upper, "d/mine", b"");
        assert_eq!(kind(&upper.view("d/theirs").unwrap()), "gone");
        assert_eq!(kind(&upper.view("d/mine").unwrap()), "upper");
        let View::Upper { lower, .. } = upper.view("d/mine").unwrap() else {
            unreachable!()
        };
        assert!(!lower);
        let listing = upper.list("d").unwrap();
        assert!(!listing.lower);
        assert_eq!(listing.rows.len(), 1);
    }

    #[test]
    fn a_merged_folder_lists_the_store_minus_its_whiteouts_plus_its_own() {
        let scratch = Scratch::new();
        let upper = opened(&scratch);
        mkdir(&upper, "d", false);
        create(&upper, "d/b", b"mine");
        upper
            .commit(vec![Step::Hide { path: "d/c".into() }])
            .unwrap();
        let listing = upper.list("d").unwrap();
        assert!(listing.lower);
        let lower = vec![
            ("a".to_string(), 1),
            ("b".to_string(), 1),
            ("c".to_string(), 1),
        ];
        let mine = listing.rows.iter().map(|(n, _)| (n.clone(), 2)).collect();
        assert_eq!(
            merge(lower, mine, &listing.hide),
            vec![("a".to_string(), 1), ("b".to_string(), 2)]
        );
    }

    #[test]
    fn a_file_on_the_way_is_not_a_folder_and_a_symlink_names_where_it_stops() {
        let scratch = Scratch::new();
        let upper = opened(&scratch);
        create(&upper, "f", b"");
        assert_eq!(kind(&upper.view("f/x").unwrap()), "notdir");
        let (staged, at) = upper.stage();
        symlink("/elsewhere", at).unwrap();
        upper
            .commit(vec![Step::Place {
                staged,
                path: "l".into(),
            }])
            .unwrap();
        assert_eq!(kind(&upper.view("l/x/y").unwrap()), "symlink");
        assert_eq!(kind(&upper.view("l").unwrap()), "upper");
    }

    #[test]
    fn a_path_that_climbs_out_is_refused() {
        let scratch = Scratch::new();
        let upper = opened(&scratch);
        for path in ["..", "a/../b", "/a", "a//b", "a/"] {
            assert!(upper.view(path).is_err(), "{path}");
        }
    }

    #[test]
    fn a_change_recorded_before_the_process_died_is_finished_at_the_next_open() {
        let scratch = Scratch::new();
        let upper = opened(&scratch);
        create(&upper, "a", b"one");
        let (staged, at) = upper.stage();
        fs::write(at, b"two").unwrap();
        upper
            .record_only(&[
                Step::Hide { path: "a".into() },
                Step::Remove { path: "a".into() },
                Step::Unhide { path: "b".into() },
                Step::Place {
                    staged,
                    path: "b".into(),
                },
            ])
            .unwrap();
        drop(upper);
        let again = opened(&scratch);
        assert_eq!(kind(&again.view("a").unwrap()), "gone");
        assert_eq!(fs::read(again.tree("b")).unwrap(), b"two");
        assert_eq!(fs::read_dir(scratch.0.join(WORK)).unwrap().count(), 0);
    }

    #[test]
    fn a_recorded_change_that_fails_partway_shows_nothing_and_holds_the_layer() {
        let scratch = Scratch::new();
        let upper = opened(&scratch);
        upper
            .commit(vec![Step::Hide { path: "d/a".into() }])
            .unwrap();
        let (staged, at) = upper.stage();
        fs::write(at, b"new").unwrap();
        let place = vec![
            Step::Unhide { path: "d/a".into() },
            Step::Place {
                staged,
                path: "d/a".into(),
            },
        ];
        assert!(upper.commit(place).is_err());
        assert_eq!(kind(&upper.view("d/a").unwrap()), "gone");
        let later = upper.commit(vec![Step::Hide { path: "b".into() }]);
        assert_eq!(later.unwrap_err().raw_os_error(), Some(libc::EIO));
        drop(upper);
        fs::create_dir(scratch.0.join(TREE).join("d")).unwrap();
        let again = opened(&scratch);
        assert_eq!(fs::read(again.tree("d/a")).unwrap(), b"new");
        assert_eq!(kind(&again.view("b").unwrap()), "lower");
        again.commit(vec![Step::Hide { path: "b".into() }]).unwrap();
    }

    #[test]
    fn a_change_never_recorded_leaves_nothing_behind() {
        let scratch = Scratch::new();
        let upper = opened(&scratch);
        let (_, at) = upper.stage();
        fs::write(at, b"half made").unwrap();
        drop(upper);
        let again = opened(&scratch);
        assert_eq!(fs::read_dir(scratch.0.join(WORK)).unwrap().count(), 0);
        assert!(!again.nonempty().unwrap());
    }

    #[test]
    fn a_record_cut_short_is_dropped_and_one_in_the_middle_is_an_error() {
        let scratch = Scratch::new();
        let upper = opened(&scratch);
        upper.commit(vec![Step::Hide { path: "a".into() }]).unwrap();
        drop(upper);
        let journal = scratch.0.join(JOURNAL);
        let mut file = OpenOptions::new().append(true).open(&journal).unwrap();
        file.write_all(br#"[["hide","b"#).unwrap();
        drop(file);
        let again = opened(&scratch);
        assert_eq!(kind(&again.view("a").unwrap()), "gone");
        assert_eq!(kind(&again.view("b").unwrap()), "lower");
        drop(again);
        fs::write(&journal, b"not json\n[[\"hide\",\"a\"]]\n").unwrap();
        assert!(Upper::open(&scratch.0, 1, 1).is_err());
    }

    #[test]
    fn an_open_keeps_the_overlay_it_rebuilt_as_the_whole_journal() {
        let scratch = Scratch::new();
        let upper = opened(&scratch);
        for name in ["a", "b", "c"] {
            upper
                .commit(vec![Step::Hide { path: name.into() }])
                .unwrap();
        }
        upper
            .commit(vec![Step::Unhide { path: "b".into() }])
            .unwrap();
        let before = upper.overlay_steps();
        drop(upper);
        let again = opened(&scratch);
        assert_eq!(again.overlay_steps(), before);
        let lines = fs::read_to_string(scratch.0.join(JOURNAL)).unwrap();
        assert_eq!(lines.lines().count(), 2);
    }

    #[test]
    fn a_change_that_hides_nothing_writes_no_record() {
        let scratch = Scratch::new();
        let upper = opened(&scratch);
        create(&upper, "a", b"");
        mkdir(&upper, "d", false);
        assert_eq!(fs::metadata(scratch.0.join(JOURNAL)).unwrap().len(), 0);
    }

    #[test]
    fn a_finished_change_is_not_made_again_over_the_ones_after_it() {
        let scratch = Scratch::new();
        let upper = opened(&scratch);
        create(&upper, "a", b"first");
        upper
            .commit(vec![
                Step::Move {
                    from: "a".into(),
                    to: "b".into(),
                },
                Step::Hide { path: "z".into() },
            ])
            .unwrap();
        create(&upper, "a", b"second");
        drop(upper);
        let again = opened(&scratch);
        assert_eq!(fs::read(again.tree("a")).unwrap(), b"second");
        assert_eq!(fs::read(again.tree("b")).unwrap(), b"first");
    }

    #[test]
    fn a_move_carries_what_hides_the_store_under_it_and_drops_what_was_at_its_target() {
        let mut overlay = Overlay::default();
        for step in [
            Step::Hide { path: "a/x".into() },
            Step::Opaque {
                path: "a/sub".into(),
            },
            Step::Hide { path: "b/y".into() },
            Step::Move {
                from: "a".into(),
                to: "b".into(),
            },
        ] {
            overlay.apply(&step);
        }
        assert!(overlay.hidden("b/x"));
        assert!(!overlay.hidden("b/y"));
        assert!(!overlay.hidden("a/x"));
        assert!(overlay.opaque.contains("b/sub"));
        assert!(!overlay.opaque.contains("a/sub"));
    }

    #[test]
    fn a_removal_drops_what_hid_the_store_under_it_but_not_its_own_whiteout() {
        let mut overlay = Overlay::default();
        for step in [
            Step::Hide { path: "d/x".into() },
            Step::Opaque { path: "d".into() },
            Step::Remove { path: "d".into() },
            Step::Hide { path: "d".into() },
        ] {
            overlay.apply(&step);
        }
        assert!(overlay.hidden("d"));
        assert!(!overlay.hidden("d/x"));
        assert!(!overlay.opaque.contains("d"));
    }

    #[test]
    fn a_move_into_the_tree_replaces_an_empty_folder_and_survives_a_second_apply() {
        let scratch = Scratch::new();
        let upper = opened(&scratch);
        mkdir(&upper, "src", true);
        create(&upper, "src/f", b"1");
        mkdir(&upper, "dst", true);
        let step = Step::Move {
            from: "src".into(),
            to: "dst".into(),
        };
        upper.commit(vec![step.clone()]).unwrap();
        apply(&scratch.0, &step).unwrap();
        assert_eq!(fs::read(upper.tree("dst/f")).unwrap(), b"1");
        assert_eq!(kind(&upper.view("src").unwrap()), "lower");
    }

    #[test]
    fn the_quota_refuses_growth_past_a_limit_and_never_refuses_giving_back() {
        let scratch = Scratch::new();
        let upper = Upper::open(&scratch.0, 10, 2).unwrap();
        upper.quota.reserve(10, 2).unwrap();
        let full = upper.quota.reserve(1, 0).unwrap_err();
        assert_eq!(full.raw_os_error(), Some(libc::ENOSPC));
        assert!(upper.quota.reserve(0, 1).is_err());
        assert_eq!(upper.quota.used(), (10, 2));
        upper.quota.reserve(-20, -5).unwrap();
        assert_eq!(upper.quota.used(), (0, 0));
    }

    #[test]
    fn an_open_counts_what_the_layer_already_holds() {
        let scratch = Scratch::new();
        let upper = opened(&scratch);
        mkdir(&upper, "d", true);
        create(&upper, "d/f", b"12345");
        drop(upper);
        assert_eq!(opened(&scratch).quota.used(), (5, 2));
    }

    #[test]
    fn a_step_reads_back_as_written() {
        for step in [
            Step::Place {
                staged: "3".into(),
                path: "a/b".into(),
            },
            Step::Move {
                from: "a".into(),
                to: "b".into(),
            },
            Step::Remove { path: "a".into() },
            Step::Hide { path: "a".into() },
            Step::Unhide { path: "a".into() },
            Step::Opaque { path: "".into() },
        ] {
            assert_eq!(Step::decode(&step.encode()), Some(step));
        }
        assert_eq!(Step::decode(&json!(["hide", "../x"])), None);
        assert_eq!(Step::decode(&json!(["place", "1", ""])), None);
    }
}
