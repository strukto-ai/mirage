//! The guest's state and every operation on it, each under one file lock.
//!
//! `<home>/state/` holds the admission file (its state and the generation
//! mark, the highest generation ever opened or closed), the freezer hold
//! intent, one folder per run, and per root a manifest and immutable
//! baseline files. Every root change is one manifest replacement: a seal
//! writes the archive and a proposed baseline and then the manifest naming
//! them, an ACK makes the proposed baseline current, and an apply writes
//! the baseline after the patch with the manifest that names it.

use std::collections::HashSet;
use std::fs::{self, File};
use std::io::{self, BufWriter, Write};
use std::os::fd::AsFd;
use std::path::{Path, PathBuf};
use std::time::Duration;

use serde::{Deserialize, Serialize};
use serde_json::{Map, Value, json};
use sha2::{Digest as _, Sha256};

use super::baseline::Baseline;
use super::cgroup::Cgroups;
use super::durable::{atomic_write, create_dir_durable, now_ns, sync_dir};
use super::fail;
use super::failure::{Failure, Result};
use super::patch;
use super::pattern::Rules;
use super::protocol::{
    CONTROL_VERSION, FRAME_BYTES, MSYNC_REVISION, STATE_SCHEMA, SYNC_ADMISSION, SYNC_TRANSFERS,
    hex, json_bytes,
};
use super::scan;
use super::transfer::{self, Xfer};
use super::tree::Tree;

/// Where the guest keeps its state and finds the run cgroups.
#[derive(Clone, Debug)]
pub struct Paths {
    pub home: PathBuf,
    pub cgroup_home: PathBuf,
    pub cgroup_root: PathBuf,
}

/// A host patch the guest staged and has not finished applying.
#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
pub struct Pending {
    pub purpose: String,
    pub base: Option<u64>,
    pub target: u64,
    pub digest: String,
    pub stage: String,
}

/// How many finished runs a root remembers, so a replay of one launches
/// nothing. An older run is retired: a replay of it is refused.
const RECENT_RUNS: usize = 64;

/// A run `pre` claimed and armed, not yet sealed.
#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
pub struct Armed {
    pub run: String,
    pub generation: u64,
    pub epoch: u64,
    pub base: u64,
    pub scratch: Value,
}

/// Why a seal may stand as the run's boundary: the run groups held no
/// process, or every process was frozen while the scan read.
#[derive(Clone, Copy, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum Proof {
    Empty,
    Frozen,
}

/// A sealed capture awaiting ACK or `discard_attempt`.
#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
pub struct Sealed {
    pub attempt: String,
    pub epoch: u64,
    pub base: u64,
    pub scratch: Value,
    pub exit: Option<i32>,
    pub proof: Proof,
    /// The processes the freeze held, when the proof is `frozen`.
    pub blockers: Vec<Value>,
    pub archive: Value,
    pub entries: u64,
    pub noop: bool,
    /// The archive is the whole resulting tree, not a delta.
    pub image: bool,
    pub baseline: String,
    pub carry: Option<Value>,
    /// The top-most scratch entries the capture left out, as many as
    /// [`SEAL_PATHS_BYTES`] holds.
    pub scratch_set: Vec<String>,
    /// How many more scratch entries `scratch_set` leaves out.
    #[serde(default)]
    pub scratch_omitted: u64,
    /// The top-most stored paths the archive removes because the rules now
    /// exclude them; they stay on the machine. As many as
    /// [`SEAL_PATHS_BYTES`] holds.
    pub excluded: Vec<String>,
    /// How many more such paths `excluded` leaves out.
    #[serde(default)]
    pub excluded_omitted: u64,
}

/// The most bytes one path list of a seal takes in its reply, so the reply
/// fits the control frame beside blockers at their own cap.
const SEAL_PATHS_BYTES: usize = FRAME_BYTES / 8;

/// The leading `paths` that fit [`SEAL_PATHS_BYTES`] as JSON, and how many
/// more there were.
fn bounded_paths(mut paths: Vec<String>) -> (Vec<String>, u64) {
    let mut bytes = 2;
    let kept = paths
        .iter()
        .take_while(|path| {
            bytes += json_bytes(&json!(path)).len() + 1;
            bytes <= SEAL_PATHS_BYTES
        })
        .count();
    let omitted = (paths.len() - kept) as u64;
    paths.truncate(kept);
    (paths, omitted)
}

impl Sealed {
    /// The transfers the guest published for this seal.
    fn transfer_ids(&self) -> Vec<String> {
        [Some(&self.archive), self.carry.as_ref()]
            .into_iter()
            .flatten()
            .filter_map(|xfer| xfer["id"].as_str().map(str::to_owned))
            .collect()
    }

    pub fn sha256(&self) -> &str {
        self.archive["sha256"].as_str().unwrap_or("")
    }

    pub fn reply(&self) -> Map<String, Value> {
        let mut reply = Map::new();
        reply.insert("archive".into(), self.archive.clone());
        reply.insert("entries".into(), self.entries.into());
        reply.insert("noop".into(), self.noop.into());
        reply.insert("image".into(), self.image.into());
        reply.insert("exit".into(), json!(self.exit));
        reply.insert("proof".into(), json!(self.proof));
        reply.insert("blockers".into(), Value::Array(self.blockers.clone()));
        reply.insert("carry".into(), json!(self.carry));
        reply.insert("scratch".into(), json!(self.scratch_set));
        reply.insert("scratch_omitted".into(), self.scratch_omitted.into());
        reply.insert("excluded".into(), json!(self.excluded));
        reply.insert("excluded_omitted".into(), self.excluded_omitted.into());
        reply
    }
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
pub struct Ack {
    pub attempt: String,
    pub sha256: String,
    pub revision: u64,
}

/// How a finished run ended.
#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
#[serde(tag = "state", rename_all = "snake_case")]
pub enum Outcome {
    /// Its seal was published at `revision` and acknowledged.
    Acked { revision: u64 },
    /// Its seal was dropped; the next capture covers its changes.
    Discarded,
    /// `post` could not seal it. The baseline stayed, so the next capture
    /// covers its changes.
    Failed {
        code: String,
        message: String,
        exit: Option<i32>,
        blockers: Vec<Value>,
    },
}

/// What the guest knows of one run.
pub enum Claim<'a> {
    Armed,
    Sealed(&'a Sealed),
    Finished(&'a Outcome),
}

/// Everything the guest knows about one root.
#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
pub struct Manifest {
    pub schema: u64,
    pub root: String,
    pub path: String,
    pub identity: (u64, u64),
    pub incarnation: String,
    pub cursor: Option<u64>,
    pub baseline: Option<String>,
    pub next_baseline: u64,
    pub hydrated: Option<(u64, String)>,
    pub last_apply: Option<(u64, u64, String)>,
    pub pending: Option<Pending>,
    pub armed: Option<Armed>,
    pub sealed: Option<Sealed>,
    /// The last ACK, which a repeat of it finds already applied.
    pub ack: Option<Ack>,
    /// The most recent finished runs, oldest first.
    pub finished: Vec<(String, Outcome)>,
    /// The transfers of the last settled seal. The write that settles a
    /// seal names them, so a crash before they are gone leaves them for a
    /// retry or `reclaim` to remove.
    #[serde(default)]
    pub settled: Vec<String>,
}

impl Manifest {
    pub fn record(&self) -> Value {
        json!({
            "root": self.root,
            "path": self.path,
            "incarnation": self.incarnation,
            "cursor": self.cursor,
            "pending": self.pending.as_ref().map(|p| p.target),
            "sealed": self.sealed.as_ref().map(|s| json!({"attempt": s.attempt, "sha256": s.sha256()})),
            "armed": self.armed.as_ref().map(|a| a.run.clone()),
        })
    }

    /// What the guest knows of `run`, if it ever armed it.
    pub fn claim(&self, run: &str) -> Option<Claim<'_>> {
        if self.armed.as_ref().is_some_and(|armed| armed.run == run) {
            return Some(Claim::Armed);
        }
        if let Some(sealed) = self.sealed.as_ref().filter(|s| s.attempt == run) {
            return Some(Claim::Sealed(sealed));
        }
        self.finished
            .iter()
            .rev()
            .find(|(name, _)| name == run)
            .map(|(_, outcome)| Claim::Finished(outcome))
    }
}

pub struct Guest {
    pub paths: Paths,
    pub state: PathBuf,
    pub roots: PathBuf,
    pub transfers: PathBuf,
    pub admission_file: PathBuf,
    pub cgroups: Cgroups,
}

/// Held for one operation: the state lock.
pub struct Locked {
    _file: File,
}

fn fence(message: &str) -> Failure {
    Failure::new("fence", message.to_owned())
}

fn sealed_pending(sealed: &Sealed) -> Failure {
    Failure::new("sealed_pending", "A capture is awaiting acknowledgment")
        .with("attempt", sealed.attempt.clone())
}

/// A refusal for a run this root never claimed that already ran: on
/// another root, or so long ago that its outcome is gone.
fn spent_run(run: &str) -> Failure {
    fence("The run already ran").with("run", run.to_owned())
}

/// A refusal for a run that already finished.
pub fn finished_run(run: &str, outcome: &Outcome) -> Failure {
    Failure::new("claimed", "The run already finished")
        .with("run", run.to_owned())
        .with("disposition", json!(outcome))
}

impl Guest {
    pub fn new(paths: &Paths) -> Self {
        let absolute = |path: &PathBuf| {
            fs::canonicalize(path)
                .or_else(|_| std::path::absolute(path))
                .unwrap_or_else(|_| path.clone())
        };
        let home = absolute(&paths.home);
        let state = home.join("state");
        Self {
            roots: state.join("roots"),
            transfers: home.join(SYNC_TRANSFERS),
            admission_file: home.join(SYNC_ADMISSION),
            cgroups: Cgroups {
                home: absolute(&paths.cgroup_home),
                root: absolute(&paths.cgroup_root),
                intent: state.join("freeze.json"),
            },
            state,
            paths: Paths {
                home,
                cgroup_home: absolute(&paths.cgroup_home),
                cgroup_root: absolute(&paths.cgroup_root),
            },
        }
    }

    /// Makes the layout, takes the state lock, and checks the schema.
    pub fn lock(&self) -> Result<Locked> {
        create_dir_durable(&self.roots)?;
        create_dir_durable(&self.transfers)?;
        let file = File::options()
            .create(true)
            .append(true)
            .open(self.state.join("lock"))?;
        rustix::fs::flock(file.as_fd(), rustix::fs::FlockOperation::LockExclusive)?;
        let schema = self.state.join("schema");
        match fs::read_to_string(&schema) {
            Ok(text) if text.trim() == STATE_SCHEMA.to_string() => {}
            Ok(text) => {
                return Err(Failure::new("state_schema", "Unknown guest state schema")
                    .with("schema", text.trim().to_owned()));
            }
            Err(error) if error.kind() == io::ErrorKind::NotFound => {
                atomic_write(&schema, format!("{STATE_SCHEMA}\n").as_bytes())?;
            }
            Err(error) => return Err(error.into()),
        }
        if !self.admission_file.exists() {
            atomic_write(&self.admission_file, b"closed 0\n")?;
        }
        Ok(Locked { _file: file })
    }

    pub fn admission(&self) -> Result<(bool, u64)> {
        read_admission(&self.admission_file)
    }

    fn admission_json(&self) -> Result<Value> {
        let (open, generation) = self.admission()?;
        Ok(json!({"state": if open { "open" } else { "closed" }, "generation": generation}))
    }

    fn set_admission(&self, open: bool, generation: u64) -> Result<Value> {
        let state = if open { "open" } else { "closed" };
        atomic_write(
            &self.admission_file,
            format!("{state} {generation}\n").as_bytes(),
        )?;
        Ok(json!({"state": state, "generation": generation}))
    }

    /// Refuses `generation` unless it is above the generation mark, the
    /// highest generation ever opened or closed.
    pub fn require_fresh(&self, generation: u64) -> Result<()> {
        let (_, mark) = self.admission()?;
        if generation <= mark {
            return Err(fence("Generation is at or below the generation mark").with("mark", mark));
        }
        Ok(())
    }

    /// Opens admission at `generation`, which `pre` has fenced.
    pub fn open_generation(&self, generation: u64) -> Result<()> {
        self.set_admission(true, generation)?;
        Ok(())
    }

    /// Closes admission and raises the generation mark to at least
    /// `generation`, so no exec carrying it can start afterwards.
    pub fn close_through(&self, generation: u64) -> Result<Value> {
        let (_, mark) = self.admission()?;
        self.set_admission(false, mark.max(generation))
    }

    /// Where one run keeps its supervisor lock and what its shell carries
    /// back.
    pub fn run_dir(&self, run: &str) -> PathBuf {
        self.state.join(format!("run-{run}"))
    }

    /// Where the guest marks the runs that left a root's recent runs.
    fn retired(&self) -> PathBuf {
        self.state.join("retired")
    }

    /// Records `run`'s outcome. A run that leaves the recent runs is
    /// retired before the manifest write that drops it.
    fn finish_run(&self, manifest: &mut Manifest, run: &str, outcome: Outcome) -> Result<()> {
        manifest.finished.retain(|(name, _)| name != run);
        let leaving = (manifest.finished.len() + 1).saturating_sub(RECENT_RUNS);
        if leaving > 0 {
            let retired = self.retired();
            create_dir_durable(&retired)?;
            for (old, _) in &manifest.finished[..leaving] {
                File::create(retired.join(old))?;
            }
            sync_dir(&retired)?;
            manifest.finished.drain(..leaving);
        }
        manifest.finished.push((run.to_owned(), outcome));
        Ok(())
    }

    /// Refuses `run` if `root` never claimed it but it already ran.
    pub fn require_unspent(&self, root: &str, run: &str) -> Result<()> {
        let retired = self.retired().join(run).try_exists()?;
        if retired
            || self
                .manifests()?
                .iter()
                .any(|m| m.root != root && m.claim(run).is_some())
        {
            return Err(spent_run(run));
        }
        Ok(())
    }

    /// Takes run `run`'s supervisor lock, held until the returned file
    /// closes, which the kernel does when the supervisor dies.
    pub fn hold_exec(&self, run: &str) -> Result<File> {
        let dir = self.run_dir(run);
        fs::create_dir_all(&dir)?;
        let file = File::options()
            .create(true)
            .append(true)
            .open(dir.join("exec.lock"))?;
        match rustix::fs::flock(&file, rustix::fs::FlockOperation::NonBlockingLockExclusive) {
            Ok(()) => Ok(file),
            Err(rustix::io::Errno::WOULDBLOCK) => Err(Failure::new(
                "exec_active",
                "Another supervisor holds this run",
            )
            .with("run", run.to_owned())),
            Err(errno) => Err(errno.into()),
        }
    }

    /// Whether a live supervisor holds run `run`'s lock.
    pub fn exec_active(&self, run: &str) -> Result<bool> {
        let file = match File::open(self.run_dir(run).join("exec.lock")) {
            Ok(file) => file,
            Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(false),
            Err(error) => return Err(error.into()),
        };
        match rustix::fs::flock(&file, rustix::fs::FlockOperation::NonBlockingLockExclusive) {
            Ok(()) => Ok(false),
            Err(rustix::io::Errno::WOULDBLOCK) => Ok(true),
            Err(errno) => Err(errno.into()),
        }
    }

    pub fn close_admission(&self, generation: u64) -> Result<Value> {
        let (open, mark) = self.admission()?;
        if open && generation < mark {
            return Err(fence("Admission generation has advanced"));
        }
        Ok(json!({"admission": self.close_through(generation)?}))
    }

    pub fn open_admission(&self, generation: u64) -> Result<Value> {
        if self.manifests()?.iter().any(|m| m.pending.is_some()) {
            return Err(Failure::new("pending_apply", "A replica apply is pending"));
        }
        let (open, mark) = self.admission()?;
        if open && mark == generation {
            // The open that wrote this may have failed before flushing it.
            if let Some(folder) = self.admission_file.parent() {
                sync_dir(folder)?;
            }
            return Ok(json!({"admission": self.admission_json()?}));
        }
        if generation <= mark {
            return Err(fence("Admission generation has advanced"));
        }
        Ok(json!({"admission": self.set_admission(true, generation)?}))
    }

    fn require_closed(&self) -> Result<()> {
        if self.admission()?.0 {
            return Err(Failure::new(
                "admission_open",
                "Close admission before settling the replicas",
            ));
        }
        Ok(())
    }

    fn root_dir(&self, root: &str) -> PathBuf {
        self.roots.join(root)
    }

    pub fn manifests(&self) -> Result<Vec<Manifest>> {
        let mut out = Vec::new();
        let mut names = fs::read_dir(&self.roots)?
            .map(|entry| entry.map(|e| e.file_name()))
            .collect::<io::Result<Vec<_>>>()?;
        names.sort();
        for name in names {
            if let Some(manifest) = self.load(&name.to_string_lossy())? {
                out.push(manifest);
            }
        }
        Ok(out)
    }

    fn load(&self, root: &str) -> Result<Option<Manifest>> {
        match fs::read(self.root_dir(root).join("manifest")) {
            Ok(raw) => serde_json::from_slice(&raw)
                .map(Some)
                .map_err(|_| Failure::new("baseline_lost", "The replica manifest is unreadable")),
            Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(None),
            Err(error) => Err(error.into()),
        }
    }

    pub fn get_root(&self, root: &str, incarnation: &str) -> Result<Manifest> {
        match self.load(root)? {
            Some(manifest) if manifest.incarnation == incarnation => Ok(manifest),
            _ => Err(fence("Unknown replica incarnation")),
        }
    }

    pub fn write_root(&self, manifest: &Manifest) -> Result<Value> {
        let dir = self.root_dir(&manifest.root);
        create_dir_durable(&dir)?;
        let raw = serde_json::to_vec(manifest).map_err(|e| Failure::new("io", e.to_string()))?;
        atomic_write(&dir.join("manifest"), &raw)?;
        Ok(manifest.record())
    }

    pub fn baseline(&self, manifest: &Manifest) -> Result<Baseline> {
        match &manifest.baseline {
            None => Ok(Baseline::default()),
            Some(name) => Baseline::read(&self.root_dir(&manifest.root).join(name)),
        }
    }

    /// Writes `baseline` as the root's next immutable baseline file and
    /// returns its name.
    fn write_baseline(&self, manifest: &mut Manifest, baseline: &Baseline) -> Result<String> {
        let name = format!("baseline-{}", manifest.next_baseline);
        manifest.next_baseline += 1;
        let path = self.root_dir(&manifest.root).join(&name);
        let _ = fs::remove_file(&path);
        baseline.write(&path)?;
        sync_dir(&self.root_dir(&manifest.root))?;
        Ok(name)
    }

    /// Deletes staging, baseline files and run folders nothing names or
    /// holds.
    pub fn reclaim(&self) -> Result<()> {
        let manifests = self.manifests()?;
        let staged: Vec<&str> = manifests
            .iter()
            .filter_map(|m| m.pending.as_ref().map(|p| p.stage.as_str()))
            .collect();
        for entry in fs::read_dir(&self.state)? {
            let entry = entry?;
            let name = entry.file_name().to_string_lossy().into_owned();
            if (name.starts_with("patch-") || name.starts_with("capture-"))
                && !staged.contains(&name.as_str())
            {
                fs::remove_dir_all(entry.path())?;
            }
        }
        let live: HashSet<&str> = manifests
            .iter()
            .flat_map(|m| {
                m.armed
                    .iter()
                    .map(|a| a.run.as_str())
                    .chain(m.sealed.iter().map(|s| s.attempt.as_str()))
            })
            .collect();
        for entry in fs::read_dir(&self.state)? {
            let entry = entry?;
            let name = entry.file_name().to_string_lossy().into_owned();
            if let Some(run) = name.strip_prefix("run-")
                && !live.contains(run)
                && !self.exec_active(run)?
            {
                fs::remove_dir_all(entry.path())?;
            }
        }
        for manifest in &manifests {
            self.drop_settled(manifest)?;
            let keep: Vec<&str> = manifest
                .baseline
                .iter()
                .map(String::as_str)
                .chain(manifest.sealed.as_ref().map(|s| s.baseline.as_str()))
                .collect();
            for entry in fs::read_dir(self.root_dir(&manifest.root))? {
                let entry = entry?;
                let name = entry.file_name().to_string_lossy().into_owned();
                if name.starts_with("baseline-") && !keep.contains(&name.as_str()) {
                    fs::remove_file(entry.path())?;
                }
            }
        }
        Ok(())
    }

    /// Admission, the run groups and the replicas (`root`'s alone when
    /// named). Naming `run` adds what each replica's root knows of it as
    /// `claim`: `armed`, `sealed`, `finished`, or null when it never claimed
    /// the run. Once admission is closed past the run's generation, null
    /// means its line never started and never will.
    pub fn state_op(&self, root: Option<&str>, run: Option<&str>) -> Result<Value> {
        let mut roots = Vec::new();
        for manifest in self.manifests()? {
            if root.is_some_and(|r| r != manifest.root) {
                continue;
            }
            let mut record = manifest.record();
            let active = match &manifest.armed {
                Some(armed) => self.exec_active(&armed.run)?,
                None => false,
            };
            record["exec_active"] = active.into();
            if let Some(run) = run {
                record["claim"] = match manifest.claim(run) {
                    Some(Claim::Armed) => "armed".into(),
                    Some(Claim::Sealed(_)) => "sealed".into(),
                    Some(Claim::Finished(_)) => "finished".into(),
                    None if self.retired().join(run).try_exists()? => "finished".into(),
                    None => Value::Null,
                };
            }
            roots.push(record);
        }
        Ok(json!({
            "admission": self.admission_json()?,
            "group": self.cgroups.state(None)?.to_json(),
            "roots": roots,
        }))
    }

    pub fn probe(&self) -> Result<Value> {
        let exe = std::env::current_exe()
            .and_then(fs::read)
            .map(|bytes| hex(&Sha256::digest(&bytes)))
            .unwrap_or_default();
        Ok(json!({
            "version": CONTROL_VERSION,
            "msync": MSYNC_REVISION,
            "state_schema": STATE_SCHEMA,
            "package_version": env!("CARGO_PKG_VERSION"),
            "sha256": exe,
            "cgroup": self.cgroups.probe(),
            "admission": self.admission_json()?,
            "roots": self.manifests()?.iter().map(Manifest::record).collect::<Vec<_>>(),
        }))
    }

    pub fn freeze(&self, timeout_ms: u64) -> Result<Value> {
        self.require_closed()?;
        Ok(json!({"group": self.cgroups.freeze(Duration::from_millis(timeout_ms))?.to_json()}))
    }

    pub fn thaw(&self) -> Result<Value> {
        Ok(json!({"group": self.cgroups.thaw()?.to_json()}))
    }

    fn check_root_path(&self, raw: &str) -> Result<PathBuf> {
        let bad = || {
            Failure::new(
                "bad_request",
                "Replica path must be absolute and normalized",
            )
        };
        if !raw.starts_with('/') || raw.starts_with("//") || raw.contains('\0') {
            return Err(bad());
        }
        if raw != "/"
            && (raw.ends_with('/') || raw[1..].split('/').any(|p| matches!(p, "" | "." | "..")))
        {
            return Err(bad());
        }
        let path = PathBuf::from(raw);
        let home = &self.paths.home;
        let resolved = resolve_missing_tail(&path);
        if resolved == *home || home.starts_with(&resolved) || resolved.starts_with(home) {
            return Err(Failure::new(
                "bad_request",
                "Replica path overlaps the sync home",
            ));
        }
        if let Some(parent) = path.parent()
            && resolve_missing_tail(parent) != parent
        {
            return Err(Failure::new(
                "unexpected_tree",
                "Replica parent crosses a symlink",
            ));
        }
        Ok(path)
    }

    /// Copies a patch's archive into a fresh stage, decodes it, and checks
    /// it against the operation's control record.
    fn stage(
        &self,
        expected: &msync::Control,
        source: &Xfer,
    ) -> Result<(PathBuf, Vec<msync::Entry>)> {
        let stage = self
            .state
            .join(format!("patch-{}-{}", std::process::id(), now_ns()));
        fs::create_dir(&stage)?;
        let staged = (|| {
            let archive = stage.join("archive");
            {
                let mut out = BufWriter::new(File::create(&archive)?);
                transfer::read(&self.transfers, source, &mut out)?;
                out.into_inner()
                    .map_err(|e| Failure::from(e.into_error()))?
                    .sync_all()?;
            }
            let decoded = patch::decode(&mut File::open(&archive)?, &stage, true)?;
            if decoded.control != *expected {
                return Err(fence("Archive control does not match the operation"));
            }
            patch::preflight(&stage, &decoded.entries)?;
            sync_dir(&stage)?;
            sync_dir(&self.state)?;
            Ok(decoded.entries)
        })();
        match staged {
            Ok(entries) => Ok((stage, entries)),
            Err(failure) => {
                let _ = fs::remove_dir_all(&stage);
                Err(failure)
            }
        }
    }

    fn record_pending(
        &self,
        manifest: &mut Manifest,
        control: &msync::Control,
        digest: &str,
        stage: &Path,
    ) -> Result<()> {
        manifest.pending = Some(Pending {
            purpose: purpose_name(control.purpose).to_owned(),
            base: control.base,
            target: control.target.unwrap_or(0),
            digest: digest.to_owned(),
            stage: stage
                .file_name()
                .map(|n| n.to_string_lossy().into_owned())
                .unwrap_or_default(),
        });
        self.write_root(manifest)?;
        fail::point("pending_recorded");
        Ok(())
    }

    /// Finishes the pending patch, which must be the one `control` and
    /// `digest` name.
    fn resume(
        &self,
        manifest: &mut Manifest,
        control: &msync::Control,
        digest: &str,
    ) -> Result<Value> {
        let pending = manifest
            .pending
            .clone()
            .ok_or_else(|| fence("No apply is pending"))?;
        if pending.purpose != purpose_name(control.purpose)
            || pending.base != control.base
            || Some(pending.target) != control.target
            || pending.digest != digest
        {
            return Err(Failure::new(
                "pending_apply",
                "Replay the pending apply before changing the replica",
            ));
        }
        let stage = self.state.join(&pending.stage);
        let entries =
            patch::decode(&mut File::open(stage.join("archive"))?, &stage, false)?.entries;
        let root = PathBuf::from(&manifest.path);
        let plan = match patch::saved_plan(&stage)? {
            Some(plan) => plan,
            None => match patch::make_plan(&root, manifest.identity, &stage, &entries) {
                Ok(plan) => plan,
                Err(failure) if failure.code == "archive" || failure.code == "limit" => {
                    patch::restore_undo(&root, manifest.identity, &stage)?;
                    manifest.pending = None;
                    self.write_root(manifest)?;
                    let _ = fs::remove_dir_all(&stage);
                    return Err(failure);
                }
                Err(failure) => return Err(failure),
            },
        };
        fail::point("plan_saved");
        let current = self.baseline(manifest)?;
        let after = patch::apply(&root, manifest.identity, &stage, &entries, &plan, &current)?;
        fail::point("applied");
        let previous = manifest.baseline.clone();
        manifest.baseline = Some(self.write_baseline(manifest, &after)?);
        let revision = control.target.unwrap_or(0);
        manifest.cursor = Some(revision);
        manifest.pending = None;
        match control.purpose {
            msync::Purpose::Hydrate => manifest.hydrated = Some((revision, digest.to_owned())),
            _ => {
                manifest.last_apply = Some((control.base.unwrap_or(0), revision, digest.to_owned()))
            }
        }
        let reply = self.write_root(manifest)?;
        fail::point("apply_committed");
        let _ = fs::remove_dir_all(&stage);
        if let Some(previous) = previous
            && manifest.baseline.as_deref() != Some(previous.as_str())
        {
            let _ = fs::remove_file(self.root_dir(&manifest.root).join(previous));
        }
        Ok(reply)
    }

    pub fn hydrate(
        &self,
        root: &str,
        raw_path: &str,
        incarnation: &str,
        revision: u64,
        archive: &Xfer,
    ) -> Result<Value> {
        let path = self.check_root_path(raw_path)?;
        let control = msync::Control {
            purpose: msync::Purpose::Hydrate,
            root: root.to_owned(),
            incarnation: incarnation.to_owned(),
            epoch: None,
            attempt: None,
            base: None,
            target: Some(revision),
        };
        if let Some(mut manifest) = self.load(root)? {
            if manifest.incarnation != incarnation || manifest.path != raw_path {
                return Err(fence("Replica incarnation or path differs"));
            }
            if manifest.pending.is_some() {
                return self.resume(&mut manifest, &control, &archive.sha256);
            }
            if manifest.hydrated != Some((revision, archive.sha256.clone())) {
                return Err(fence("Replica has already been hydrated"));
            }
            Tree::open(&path, Some(manifest.identity))?.verify()?;
            return Ok(manifest.record());
        }
        for other in self.manifests()? {
            let other = PathBuf::from(&other.path);
            if other.starts_with(&path) || path.starts_with(&other) {
                return Err(fence("Replica overlaps another replica"));
            }
        }
        let (stage, _) = self.stage(&control, archive)?;
        let made = (|| {
            match create_dir_durable(&path) {
                Ok(()) => {}
                Err(error) if error.kind() == io::ErrorKind::AlreadyExists => {}
                Err(error) => return Err(Failure::from(error)),
            }
            let tree = Tree::open(&path, None)?;
            if !super::tree::names(tree.fd.as_fd())?.is_empty() {
                return Err(Failure::new("unexpected_tree", "Replica root is not empty"));
            }
            Ok(tree.id())
        })();
        let identity = match made {
            Ok(identity) => identity,
            Err(failure) => {
                let _ = fs::remove_dir_all(&stage);
                return Err(failure);
            }
        };
        let mut manifest = Manifest {
            schema: STATE_SCHEMA,
            root: root.to_owned(),
            path: raw_path.to_owned(),
            identity,
            incarnation: incarnation.to_owned(),
            cursor: None,
            baseline: None,
            next_baseline: 1,
            hydrated: None,
            last_apply: None,
            pending: None,
            armed: None,
            sealed: None,
            ack: None,
            finished: Vec::new(),
            settled: Vec::new(),
        };
        self.record_pending(&mut manifest, &control, &archive.sha256, &stage)?;
        self.resume(&mut manifest, &control, &archive.sha256)
    }

    /// Brings the replica from `base` to `revision` with `source`:
    /// resumes the pending apply it names, finds it already applied, or
    /// applies it to an idle replica at `base`. The caller has checked
    /// admission.
    pub fn apply_patch(
        &self,
        manifest: &mut Manifest,
        base: u64,
        revision: u64,
        source: &Xfer,
    ) -> Result<Value> {
        let control = msync::Control {
            purpose: msync::Purpose::Apply,
            root: manifest.root.clone(),
            incarnation: manifest.incarnation.clone(),
            epoch: None,
            attempt: None,
            base: Some(base),
            target: Some(revision),
        };
        if manifest.pending.is_some() {
            self.cgroups.require(false)?;
            return self.resume(manifest, &control, &source.sha256);
        }
        if let Some(sealed) = &manifest.sealed {
            return Err(sealed_pending(sealed));
        }
        Tree::open(Path::new(&manifest.path), Some(manifest.identity))?;
        if manifest.cursor == Some(revision)
            && manifest.last_apply == Some((base, revision, source.sha256.clone()))
        {
            return Ok(manifest.record());
        }
        if manifest.cursor != Some(base) || revision < base {
            return Err(fence("Apply base does not match the replica cursor"));
        }
        self.cgroups.require(false)?;
        let (stage, _) = self.stage(&control, source)?;
        self.record_pending(manifest, &control, &source.sha256, &stage)?;
        self.resume(manifest, &control, &source.sha256)
    }

    pub fn apply(
        &self,
        root: &str,
        incarnation: &str,
        base: u64,
        revision: u64,
        archive: &Xfer,
    ) -> Result<Value> {
        self.require_closed()?;
        let mut manifest = self.get_root(root, incarnation)?;
        if let Some(armed) = &manifest.armed {
            return Err(unsealed_run(&armed.run));
        }
        self.apply_patch(&mut manifest, base, revision, archive)
    }

    /// Captures the root under `proof` and seals `attempt`: the archive, a
    /// delta or, past the archive limits, the whole tree; the proposed
    /// baseline; then the manifest naming both.
    #[allow(clippy::too_many_arguments)]
    pub fn seal(
        &self,
        manifest: &mut Manifest,
        attempt: &str,
        epoch: u64,
        base: u64,
        scratch: &Value,
        exit: Option<i32>,
        proof: Proof,
        blockers: Vec<Value>,
    ) -> Result<()> {
        let rules = Rules::parse(scratch)?;
        let control = msync::Control {
            purpose: msync::Purpose::Capture,
            root: manifest.root.clone(),
            incarnation: manifest.incarnation.clone(),
            epoch: Some(epoch),
            attempt: Some(attempt.to_owned()),
            base: Some(base),
            target: None,
        };
        let current = self.baseline(manifest)?;
        let stage = self
            .state
            .join(format!("capture-{}-{}", std::process::id(), now_ns()));
        fs::create_dir(&stage)?;
        let sealed = (|| -> Result<Sealed> {
            let tree = Tree::open(Path::new(&manifest.path), Some(manifest.identity))?;
            let captured =
                scan::capture(&tree, &current, &rules).map_err(|failure| match failure.code {
                    "io" if failure.message.contains("ermission") => {
                        Failure::new("io", "Cannot read replica entries during capture")
                    }
                    _ => failure,
                })?;
            let archive_path = stage.join("archive");
            // The delta, or past the archive limits the whole resulting tree
            // under the `image` purpose, which follows the hydrate rules.
            let write = |purpose: msync::Purpose| -> Result<u64> {
                let control = msync::Control {
                    purpose,
                    ..control.clone()
                };
                let mut out = BufWriter::new(File::create(&archive_path)?);
                let entries = if purpose.is_whole_tree() {
                    captured.write_image(&tree, &control, &mut out)?
                } else {
                    captured.write_delta(&tree, &control, &mut out)?
                };
                out.flush()?;
                Ok(entries)
            };
            let (entries, purpose) = match write(msync::Purpose::Capture) {
                Ok(entries) => (entries, msync::Purpose::Capture),
                Err(failure) if failure.code == "limit" => {
                    (write(msync::Purpose::Image)?, msync::Purpose::Image)
                }
                Err(failure) => return Err(failure),
            };
            let id = hex(&Sha256::digest(json_bytes(&json!([
                "capture",
                control.root,
                control.incarnation,
                epoch,
                attempt,
                base
            ]))));
            let archive = transfer::publish(&self.transfers, &id, &mut File::open(&archive_path)?)?;
            let carry_file = self.run_dir(attempt).join("carry");
            let carry = match fs::read(&carry_file) {
                Ok(raw) if !raw.is_empty() => {
                    let id = hex(&Sha256::digest(format!("carry {attempt}").as_bytes()));
                    Some(transfer::publish(&self.transfers, &id, &mut raw.as_slice())?.to_json())
                }
                Ok(_) => None,
                Err(error) if error.kind() == io::ErrorKind::NotFound => None,
                Err(error) => return Err(error.into()),
            };
            let proposed = if captured.baseline == current && manifest.baseline.is_some() {
                manifest.baseline.clone().unwrap_or_default()
            } else {
                self.write_baseline(manifest, &captured.baseline)?
            };
            let (scratch_set, scratch_omitted) = bounded_paths(captured.scratch);
            let (excluded, excluded_omitted) = bounded_paths(captured.excluded);
            Ok(Sealed {
                attempt: attempt.to_owned(),
                epoch,
                base,
                scratch: scratch.clone(),
                exit,
                proof,
                blockers,
                archive: archive.to_json(),
                entries,
                noop: entries == 0 && purpose == msync::Purpose::Capture,
                image: purpose == msync::Purpose::Image,
                baseline: proposed,
                carry,
                scratch_set,
                scratch_omitted,
                excluded,
                excluded_omitted,
            })
        })();
        let _ = fs::remove_dir_all(&stage);
        let sealed = sealed?;
        fail::point("before_seal");
        // Change the caller's manifest only once the seal is stored, so a
        // failed write leaves the run armed for `fail_run` to record.
        let mut next = manifest.clone();
        next.sealed = Some(sealed);
        next.armed = None;
        self.write_root(&next)?;
        *manifest = next;
        fail::point("sealed");
        Ok(())
    }

    /// Records that `post` could not seal `run`, and disarms it: the
    /// baseline stays, so the next capture covers the run's changes.
    pub fn fail_run(
        &self,
        manifest: &mut Manifest,
        run: &str,
        failure: &Failure,
        exit: Option<i32>,
        blockers: Vec<Value>,
    ) -> Result<()> {
        self.finish_run(
            manifest,
            run,
            Outcome::Failed {
                code: failure.code.to_owned(),
                message: failure.message.clone(),
                exit,
                blockers,
            },
        )?;
        manifest.armed = None;
        self.write_root(manifest)?;
        Ok(())
    }

    /// The seal for `attempt`, made now if there is none yet. An existing
    /// seal comes back before any admission or quiescence check, so a lost
    /// frame never costs the proof it recorded.
    pub fn capture(
        &self,
        root: &str,
        incarnation: &str,
        epoch: u64,
        attempt: &str,
        base: u64,
        scratch: &Value,
    ) -> Result<Value> {
        let mut manifest = self.get_root(root, incarnation)?;
        match manifest.claim(attempt) {
            Some(Claim::Sealed(sealed)) => {
                if sealed.epoch != epoch || sealed.base != base || sealed.scratch != *scratch {
                    return Err(fence(
                        "Capture attempt fields differ from the sealed request",
                    ));
                }
                return Ok(Value::Object(sealed.reply()));
            }
            Some(Claim::Finished(outcome)) => return Err(finished_run(attempt, outcome)),
            Some(Claim::Armed) => {}
            None => self.require_unspent(root, attempt)?,
        }
        if let Some(sealed) = &manifest.sealed {
            return Err(sealed_pending(sealed));
        }
        self.require_closed()?;
        let group = self.cgroups.require(true)?;
        if manifest.pending.is_some() {
            return Err(Failure::new("pending_apply", "A replica apply is pending"));
        }
        if let Some(armed) = &manifest.armed {
            if armed.run != attempt || armed.epoch != epoch || armed.base != base {
                return Err(unsealed_run(&armed.run));
            }
            // An armed run seals with the rules it was armed with, as `post`
            // does, so the same request always gets the same answer.
            if armed.scratch != *scratch {
                return Err(fence("Capture rules differ from the armed run"));
            }
            if self.exec_active(attempt)? {
                return Err(
                    Failure::new("exec_active", "The run's supervisor is still running")
                        .with("run", attempt.to_owned()),
                );
            }
        }
        if manifest.cursor != Some(base) {
            return Err(fence("Capture base does not match the replica cursor"));
        }
        let proof = if group.populated == Some(true) {
            Proof::Frozen
        } else {
            Proof::Empty
        };
        self.seal(
            &mut manifest,
            attempt,
            epoch,
            base,
            scratch,
            None,
            proof,
            group.blocking,
        )?;
        let sealed = manifest
            .sealed
            .as_ref()
            .ok_or_else(|| fence("Capture did not seal"))?;
        Ok(Value::Object(sealed.reply()))
    }

    /// Removes the transfers of `manifest`'s last settled seal, except any
    /// its current seal still names.
    fn drop_settled(&self, manifest: &Manifest) -> Result<()> {
        let named = manifest
            .sealed
            .as_ref()
            .map(Sealed::transfer_ids)
            .unwrap_or_default();
        for id in manifest.settled.iter().filter(|id| !named.contains(id)) {
            transfer::remove(&self.transfers, id)?;
        }
        Ok(())
    }

    /// Makes the sealed capture's baseline current at `revision`.
    pub fn ack_root(
        &self,
        manifest: &mut Manifest,
        attempt: &str,
        sha256: &str,
        revision: u64,
    ) -> Result<Value> {
        let receipt = Ack {
            attempt: attempt.to_owned(),
            sha256: sha256.to_owned(),
            revision,
        };
        if manifest.ack.as_ref() == Some(&receipt) && manifest.sealed.is_none() {
            self.drop_settled(manifest)?;
            return Ok(manifest.record());
        }
        let Some(sealed) = manifest.sealed.clone() else {
            return Err(fence("Acknowledgment does not match the sealed capture"));
        };
        if sealed.attempt != attempt
            || sealed.sha256() != sha256
            || manifest.cursor.is_some_and(|cursor| revision < cursor)
        {
            return Err(fence("Acknowledgment does not match the sealed capture"));
        }
        let previous = manifest.baseline.replace(sealed.baseline.clone());
        manifest.cursor = Some(revision);
        manifest.sealed = None;
        manifest.ack = Some(receipt);
        self.finish_run(manifest, attempt, Outcome::Acked { revision })?;
        manifest.settled = sealed.transfer_ids();
        let reply = self.write_root(manifest)?;
        fail::point("acked");
        if previous.as_deref().is_some_and(|p| p != sealed.baseline) {
            let _ = fs::remove_file(
                self.root_dir(&manifest.root)
                    .join(previous.unwrap_or_default()),
            );
        }
        self.drop_settled(manifest)?;
        let _ = fs::remove_dir_all(self.run_dir(&sealed.attempt));
        Ok(reply)
    }

    pub fn ack(
        &self,
        root: &str,
        incarnation: &str,
        attempt: &str,
        sha256: &str,
        revision: u64,
    ) -> Result<Value> {
        let mut manifest = self.get_root(root, incarnation)?;
        self.ack_root(&mut manifest, attempt, sha256, revision)
    }

    /// Drops the sealed capture and keeps the current baseline, so the next
    /// capture includes everything since the last acknowledged one.
    pub fn discard_root(
        &self,
        manifest: &mut Manifest,
        attempt: &str,
        sha256: &str,
    ) -> Result<Value> {
        if manifest.sealed.is_none()
            && matches!(
                manifest.claim(attempt),
                Some(Claim::Finished(Outcome::Discarded))
            )
        {
            self.drop_settled(manifest)?;
            return Ok(manifest.record());
        }
        let Some(sealed) = manifest.sealed.clone() else {
            return Err(fence("No sealed capture to discard"));
        };
        if sealed.attempt != attempt || sealed.sha256() != sha256 {
            return Err(fence("Discard does not match the sealed capture"));
        }
        manifest.sealed = None;
        self.finish_run(manifest, attempt, Outcome::Discarded)?;
        manifest.settled = sealed.transfer_ids();
        let reply = self.write_root(manifest)?;
        if manifest.baseline.as_deref() != Some(sealed.baseline.as_str()) {
            let _ = fs::remove_file(self.root_dir(&manifest.root).join(&sealed.baseline));
        }
        self.drop_settled(manifest)?;
        let _ = fs::remove_dir_all(self.run_dir(&sealed.attempt));
        Ok(reply)
    }

    pub fn discard_attempt(
        &self,
        root: &str,
        incarnation: &str,
        attempt: &str,
        sha256: &str,
    ) -> Result<Value> {
        let mut manifest = self.get_root(root, incarnation)?;
        self.discard_root(&mut manifest, attempt, sha256)
    }

    /// Drops root `root`'s replica `incarnation`, one the host no longer
    /// leases, so the root can be hydrated again. Refuses only while a
    /// command still runs in it; a held seal or a pending apply goes with
    /// the replica. Removes the replica folder only while it is still the
    /// folder the guest hydrated, then the seal's transfers, then the
    /// manifest last, so a replay finishes a partial drop. A root the guest
    /// does not hold is already dropped.
    pub fn drop_root(&self, root: &str, incarnation: &str) -> Result<Value> {
        let Some(manifest) = self.load(root)? else {
            return Ok(json!({}));
        };
        if manifest.incarnation != incarnation {
            return Err(fence("Unknown replica incarnation"));
        }
        if let Some(armed) = &manifest.armed
            && self.exec_active(&armed.run)?
        {
            return Err(
                Failure::new("exec_active", "A command still runs in the replica")
                    .with("run", armed.run.clone()),
            );
        }
        let path = PathBuf::from(&manifest.path);
        // A folder that is no longer the one hydrated stays, and the next
        // hydrate refuses it.
        match Tree::open(&path, Some(manifest.identity)).and_then(Tree::remove) {
            Ok(()) => {
                if let Some(parent) = path.parent() {
                    sync_dir(parent)?;
                }
            }
            Err(failure) if matches!(failure.code, "swapped_root" | "unexpected_tree") => {}
            Err(failure) => return Err(failure),
        }
        fail::point("root_folder_dropped");
        let sealed = manifest
            .sealed
            .as_ref()
            .map(Sealed::transfer_ids)
            .unwrap_or_default();
        for id in sealed.iter().chain(&manifest.settled) {
            transfer::remove(&self.transfers, id)?;
        }
        let dir = self.root_dir(root);
        for entry in fs::read_dir(&dir)? {
            let entry = entry?;
            if entry.file_name() != "manifest" {
                fs::remove_file(entry.path())?;
            }
        }
        fs::remove_file(dir.join("manifest"))?;
        fs::remove_dir(&dir)?;
        sync_dir(&self.roots)?;
        Ok(json!({}))
    }

    pub fn drop_transfer(&self, id: &str) -> Result<Value> {
        for manifest in self.manifests()? {
            if let Some(sealed) = &manifest.sealed {
                let held = sealed.archive["id"].as_str() == Some(id)
                    || sealed.carry.as_ref().and_then(|c| c["id"].as_str()) == Some(id);
                if held {
                    return Err(sealed_pending(sealed));
                }
            }
        }
        transfer::remove(&self.transfers, id)?;
        Ok(json!({}))
    }
}

pub fn unsealed_run(run: &str) -> Failure {
    Failure::new("unsealed_run", "A run was armed and never sealed").with("run", run.to_owned())
}

/// The admission file's state, `(open, generation)`: `open <g>` or
/// `closed <g>`.
pub fn read_admission(path: &Path) -> Result<(bool, u64)> {
    let text = fs::read_to_string(path)?;
    let invalid = || Failure::new("io", "Invalid stored admission record");
    let (state, generation) = text.trim().split_once(' ').ok_or_else(invalid)?;
    let generation: u64 = generation.parse().ok().ok_or_else(invalid)?;
    match state {
        "open" => Ok((true, generation)),
        "closed" => Ok((false, generation)),
        _ => Err(invalid()),
    }
}

fn purpose_name(purpose: msync::Purpose) -> &'static str {
    match purpose {
        msync::Purpose::Hydrate => "hydrate",
        msync::Purpose::Apply => "apply",
        msync::Purpose::Capture => "capture",
        msync::Purpose::Image => "image",
    }
}

/// `path` with its symlinks resolved, keeping a missing tail as written.
fn resolve_missing_tail(path: &Path) -> PathBuf {
    let mut missing = Vec::new();
    let mut current = path.to_path_buf();
    loop {
        if let Ok(resolved) = fs::canonicalize(&current) {
            let mut out = resolved;
            for part in missing.iter().rev() {
                out.push(part);
            }
            return out;
        }
        match (current.file_name().map(|n| n.to_owned()), current.parent()) {
            (Some(name), Some(parent)) => {
                missing.push(name);
                current = parent.to_path_buf();
            }
            _ => return path.to_path_buf(),
        }
    }
}
