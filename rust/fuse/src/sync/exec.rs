//! `exec`: one command as one sync boundary. The supervisor holds the
//! run's lock from start to exit. `pre` fences the generation, claims the
//! run, settles the last seal, applies the host's patch and opens
//! admission; a child then enrolls in the run's group and becomes the
//! program in `cwd` (`enroll`); `post` closes admission,
//! proves the run groups empty or freezes them, then seals the run, or
//! records why it could not. The outcome goes to stderr as a sync frame
//! while writers are still held, then the supervisor thaws and prints the
//! run's done and exit marks.

use std::ffi::OsString;
use std::fs;
use std::io;
use std::os::fd::{AsFd, AsRawFd, BorrowedFd, RawFd};
use std::os::unix::process::ExitStatusExt;
use std::path::{Component, Path, PathBuf};
use std::process::{Command, ExitCode};
use std::sync::{Mutex, mpsc};
use std::thread;
use std::time::{Duration, Instant};

use serde_json::{Map, Value, json};

use super::control::{Fields, parse_object};
use super::enroll::{Enrollment, NOT_RUN, parse_umask};
use super::fail;
use super::failure::{Failure, Result};
use super::guest::{Armed, Claim, Guest, Manifest, Paths, Proof, unsealed_run};
use super::pattern::Rules;
use super::protocol::{CONTROL_VERSION, INLINE_BYTES, SYNC_MARK, is_identifier, json_bytes};
use super::transfer::{self, Xfer, is_digest};

/// The status a run reports when `pre` refused it and nothing started.
pub const NOT_STARTED: i32 = 126;
/// The variable naming the file the program's shell leaves its `cwd` and
/// environment in, for the seal to carry back.
pub const CARRY_VARIABLE: &str = "MIRAGE_SYNC_CARRY";
const DEFAULT_FREEZE_MS: u64 = 5_000;
/// How long one frame or mark may wait for a reader before it is abandoned.
const WRITE_DEADLINE: Duration = Duration::from_secs(2);
/// The most one write puts in a pipe: `PIPE_BUF`, so the run's own writers
/// on the same pipe can land only between chunks.
#[cfg(target_os = "linux")]
const WRITE_CHUNK: usize = 4096;
#[cfg(target_os = "macos")]
const WRITE_CHUNK: usize = 512;

/// One command's request, as the host renders it into `--request`.
pub struct Request {
    pub root: String,
    pub incarnation: String,
    pub run: String,
    pub generation: u64,
    pub epoch: u64,
    pub head: u64,
    pub nonce: String,
    pub cwd: PathBuf,
    pub scratch: Value,
    pub ack: Option<(String, String, u64)>,
    pub discard: Option<(String, String)>,
    pub patch: Option<(u64, Xfer)>,
    pub freeze_ms: u64,
    /// Variables for the program only, such as the run tag, which must
    /// never reach the supervisor.
    pub env: Vec<(String, String)>,
    /// The run's cgroup under the cgroup home, which the child joins;
    /// `None` where runs join none.
    pub group: Option<PathBuf>,
    /// The session's umask for the program.
    pub umask: Option<rustix::fs::RawMode>,
}

fn bad(message: &str) -> Failure {
    Failure::new("bad_request", message.to_owned())
}

impl Request {
    pub fn parse(raw: &str) -> Result<Self> {
        let object = parse_object(raw.as_bytes())?;
        let fields = Fields::check(
            &object,
            &[
                "v",
                "root",
                "incarnation",
                "run",
                "generation",
                "epoch",
                "head",
                "nonce",
                "cwd",
                "scratch",
            ],
            &[
                "ack",
                "discard_attempt",
                "patch",
                "freeze_ms",
                "env",
                "group",
                "umask",
            ],
            &[],
        )?;
        if fields.u64("v") != CONTROL_VERSION {
            return Err(Failure::new("version", "Unsupported control version"));
        }
        let cwd = PathBuf::from(fields.str("cwd")?);
        if !cwd.is_absolute() {
            return Err(bad("cwd must be absolute"));
        }
        let scratch = fields.value("scratch").cloned().unwrap_or(Value::Null);
        Rules::parse(&scratch)?;
        let receipt = |key: &str, with_revision: bool| -> Result<Option<(String, String, u64)>> {
            let Some(value) = fields.value(key) else {
                return Ok(None);
            };
            let object = value.as_object().ok_or_else(|| bad("Invalid receipt"))?;
            let expected = if with_revision { 3 } else { 2 };
            let attempt = object
                .get("attempt")
                .and_then(Value::as_str)
                .filter(|a| is_identifier(a));
            let sha256 = object
                .get("sha256")
                .and_then(Value::as_str)
                .filter(|d| is_digest(d));
            let revision = object
                .get("revision")
                .and_then(Value::as_u64)
                .filter(|r| *r <= msync::MAX_INT);
            match (attempt, sha256, revision) {
                (Some(a), Some(d), r)
                    if object.len() == expected && (r.is_some() == with_revision) =>
                {
                    Ok(Some((a.to_owned(), d.to_owned(), r.unwrap_or(0))))
                }
                _ => Err(bad("Invalid receipt")),
            }
        };
        let ack = receipt("ack", true)?;
        let discard = receipt("discard_attempt", false)?.map(|(a, d, _)| (a, d));
        if ack.is_some() && discard.is_some() {
            return Err(bad("A request carries an ACK or a discard, not both"));
        }
        let patch = match fields.value("patch") {
            None => None,
            Some(value) => Some(parse_patch(value)?),
        };
        let env = match fields.value("env") {
            None => Vec::new(),
            Some(value) => parse_env(value)?,
        };
        let group = match fields.value("group") {
            None => None,
            Some(value) => Some(
                value
                    .as_str()
                    .map(PathBuf::from)
                    .filter(|path| is_plain_absolute(path))
                    .ok_or_else(|| bad("group must be an absolute path"))?,
            ),
        };
        let umask = match fields.value("umask") {
            None => None,
            Some(value) => Some(
                value
                    .as_str()
                    .and_then(parse_umask)
                    .ok_or_else(|| bad("umask must be octal, at most 0777"))?,
            ),
        };
        Ok(Self {
            root: fields.str("root")?.to_owned(),
            incarnation: fields.str("incarnation")?.to_owned(),
            run: fields.str("run")?.to_owned(),
            generation: fields.u64("generation"),
            epoch: fields.u64("epoch"),
            head: fields.u64("head"),
            nonce: fields.str("nonce")?.to_owned(),
            cwd,
            scratch,
            ack,
            discard,
            patch,
            freeze_ms: fields.opt_u64("freeze_ms").unwrap_or(DEFAULT_FREEZE_MS),
            env,
            group,
            umask,
        })
    }
}

/// Whether `group` is a run's group, `<home>/<tag>/<run>`: the shape the
/// host makes and the freezer's blocker list walks.
fn is_run_group(home: &Path, group: &Path) -> bool {
    group
        .strip_prefix(home)
        .is_ok_and(|relative| relative.components().count() == 2)
}

/// An absolute path with no `.` or `..`.
fn is_plain_absolute(path: &Path) -> bool {
    let mut components = path.components();
    components.next() == Some(Component::RootDir)
        && components.all(|component| matches!(component, Component::Normal(_)))
}

/// `{"base", "archive": transfer}`: host patches always arrive uploaded.
fn parse_patch(value: &Value) -> Result<(u64, Xfer)> {
    let object = value.as_object().ok_or_else(|| bad("Invalid patch"))?;
    let base = object
        .get("base")
        .and_then(Value::as_u64)
        .filter(|b| *b <= msync::MAX_INT)
        .ok_or_else(|| bad("Invalid patch base"))?;
    match object.get("archive") {
        Some(archive) if object.len() == 2 => Ok((base, Xfer::parse(archive)?)),
        _ => Err(bad("Invalid patch")),
    }
}

/// `{"NAME": "value", ...}`, names without `=` or NUL and values without
/// NUL.
fn parse_env(value: &Value) -> Result<Vec<(String, String)>> {
    let object = value.as_object().ok_or_else(|| bad("Invalid env"))?;
    object
        .iter()
        .map(|(name, value)| {
            let value = value.as_str().ok_or_else(|| bad("Invalid env"))?;
            if name.is_empty() || name.contains(['=', '\0']) || value.contains('\0') {
                return Err(bad("Invalid env"));
            }
            Ok((name.clone(), value.to_owned()))
        })
        .collect()
}

/// What `pre` decided.
enum Pre {
    /// The run is armed; the program may start.
    Started,
    /// The run was claimed before: what the guest knows of it, and nothing
    /// runs.
    Claimed(Value),
}

/// `pre`, under the state lock, from `/`.
fn pre(guest: &Guest, request: &Request) -> Result<Pre> {
    let mut manifest = guest.get_root(&request.root, &request.incarnation)?;
    let run = request.run.as_str();
    guest.require_fresh(request.generation)?;
    if let Some(claim) = claimed(&manifest, run) {
        return Ok(Pre::Claimed(claim));
    }
    guest.require_unspent(&request.root, run)?;
    resolve_predecessor(guest, &mut manifest, request)?;
    if let Some(armed) = &manifest.armed {
        return Err(unsealed_run(&armed.run));
    }
    if guest.admission()?.0 {
        return Err(Failure::new(
            "admission_open",
            "Admission is open without an armed run",
        ));
    }
    if guest.cgroups.holding()? {
        guest.cgroups.thaw()?;
    }
    match &request.patch {
        Some((base, xfer)) => {
            guest.apply_patch(&mut manifest, *base, request.head, xfer)?;
        }
        None if manifest.pending.is_some() => {
            return Err(Failure::new("pending_apply", "A replica apply is pending"));
        }
        None if manifest.cursor != Some(request.head) => {
            return Err(Failure::new(
                "fence",
                "Replica cursor is not the lease head",
            ));
        }
        None => {}
    }
    match fs::remove_file(guest.run_dir(run).join("carry")) {
        Ok(()) => {}
        Err(error) if error.kind() == io::ErrorKind::NotFound => {}
        Err(error) => return Err(error.into()),
    }
    manifest.armed = Some(Armed {
        run: run.to_owned(),
        generation: request.generation,
        epoch: request.epoch,
        base: request.head,
        scratch: request.scratch.clone(),
    });
    guest.write_root(&manifest)?;
    fail::point("armed");
    guest.open_generation(request.generation)?;
    Ok(Pre::Started)
}

/// Settles the last seal as the request says. A seal must be named, with
/// its digest, by the request's ACK or discard. With no seal, a repeat of
/// the last ACK or discard changes nothing.
fn resolve_predecessor(guest: &Guest, manifest: &mut Manifest, request: &Request) -> Result<()> {
    if let Some(sealed) = &manifest.sealed {
        let named = match (&request.ack, &request.discard) {
            (Some((attempt, sha256, _)), _) | (_, Some((attempt, sha256))) => {
                *attempt == sealed.attempt && sha256 == sealed.sha256()
            }
            (None, None) => false,
        };
        if !named {
            return Err(
                Failure::new("sealed_pending", "A capture is awaiting acknowledgment")
                    .with("attempt", sealed.attempt.clone()),
            );
        }
    }
    if let Some((attempt, sha256, revision)) = &request.ack {
        guest.ack_root(manifest, attempt, sha256, *revision)?;
    } else if let Some((attempt, sha256)) = &request.discard {
        guest.discard_root(manifest, attempt, sha256)?;
    }
    Ok(())
}

/// What the manifest already knows of `run`, as the frame reports it.
fn claimed(manifest: &Manifest, run: &str) -> Option<Value> {
    Some(match manifest.claim(run)? {
        Claim::Armed => json!({"state": "armed"}),
        Claim::Sealed(sealed) => json!({"state": "sealed", "sealed": sealed.reply()}),
        Claim::Finished(outcome) => json!(outcome),
    })
}

/// What `post` leaves for the frame, and whether it left the groups frozen.
struct Post {
    key: &'static str,
    value: Value,
    froze: bool,
}

/// `post`, under the state lock, after the program exited. A failure after
/// the run's admission closes is recorded as the run's outcome, so the
/// next command still runs.
fn post(guest: &Guest, request: &Request, status: i32) -> Result<Post> {
    let mut manifest = guest.get_root(&request.root, &request.incarnation)?;
    let armed = manifest
        .armed
        .clone()
        .filter(|a| a.run == request.run && a.generation == request.generation)
        .ok_or_else(|| Failure::new("fence", "The run is no longer armed"))?;
    guest.close_through(armed.generation)?;
    fail::point("closed");
    let mut froze = false;
    let mut blockers = Vec::new();
    let sealed = (|| {
        let group = guest.cgroups.state(None)?;
        blockers = group.blocking;
        let proof = match group.populated {
            Some(false) => Proof::Empty,
            Some(true) => {
                let held = guest
                    .cgroups
                    .freeze(Duration::from_millis(request.freeze_ms))
                    .map_err(|failure| match failure.code {
                        "freeze_timeout" => Failure {
                            code: "busy",
                            ..failure
                        },
                        "busy" | "limit" => failure,
                        _ => Failure {
                            code: "freezer_unavailable",
                            ..failure
                        },
                    })?;
                froze = true;
                let emptied = held.populated == Some(false);
                blockers = held.blocking;
                if emptied { Proof::Empty } else { Proof::Frozen }
            }
            None => {
                return Err(Failure::new(
                    "freezer_unavailable",
                    "Cannot read cgroup population",
                ));
            }
        };
        guest.seal(
            &mut manifest,
            &armed.run,
            armed.epoch,
            armed.base,
            &armed.scratch,
            Some(status),
            proof,
            blockers.clone(),
        )
    })();
    match sealed {
        Ok(()) => {
            let sealed = manifest
                .sealed
                .as_ref()
                .ok_or_else(|| Failure::new("fence", "The run did not seal"))?;
            Ok(Post {
                key: "sealed",
                value: Value::Object(sealed.reply()),
                froze,
            })
        }
        Err(failure) => {
            let recorded = guest.fail_run(
                &mut manifest,
                &armed.run,
                &failure,
                Some(status),
                blockers.clone(),
            );
            if let Err(error) = recorded {
                if froze {
                    let _ = guest.cgroups.thaw();
                }
                return Err(error);
            }
            let mut value = failure.to_json();
            value["blockers"] = Value::Array(blockers);
            Ok(Post {
                key: "failed",
                value,
                froze,
            })
        }
    }
}

/// The sync frame's payload: one JSON line, then the archive and the
/// carry-back bytes the line counts as inline. The inline bytes fit in
/// what [`INLINE_BYTES`] leaves after the line; what does not fit stays a
/// transfer reference. The line itself is not cut: its blockers are capped
/// where they are read, and its scratch set only by the walk limit.
fn frame(guest: &Guest, mut line: Map<String, Value>) -> Vec<u8> {
    let mut tail = Vec::new();
    let mut inline = Map::new();
    let mut budget =
        INLINE_BYTES.saturating_sub(json_bytes(&Value::Object(line.clone())).len() as u64 + 64);
    if let Some(Value::Object(sealed)) = line.get("sealed") {
        for key in ["archive", "carry"] {
            let Some(xfer) = sealed
                .get(key)
                .filter(|v| !v.is_null())
                .and_then(|v| Xfer::parse(v).ok())
            else {
                continue;
            };
            let mut bytes = Vec::new();
            if xfer.size <= budget && transfer::read(&guest.transfers, &xfer, &mut bytes).is_ok() {
                budget -= xfer.size;
                inline.insert(key.into(), bytes.len().into());
                tail.extend_from_slice(&bytes);
            }
        }
    }
    line.insert("inline".into(), Value::Object(inline));
    let mut out = json_bytes(&Value::Object(line));
    out.push(b'\n');
    out.extend_from_slice(&tail);
    out
}

/// Writes `bytes` to `fd` unless no reader takes them by `deadline`. A
/// helper thread writes, so a write that blocks, because the run's other
/// writers share the descriptor and filled it, cannot hold the supervisor
/// past the deadline; the thread ends with the process. A descriptor that
/// missed a deadline takes no more writes, which would land inside the
/// unfinished one.
fn write_bounded(fd: BorrowedFd<'_>, bytes: &[u8], deadline: Instant) -> bool {
    static STALLED: Mutex<Vec<RawFd>> = Mutex::new(Vec::new());
    let stalled = || STALLED.lock().unwrap_or_else(|e| e.into_inner());
    if stalled().contains(&fd.as_raw_fd()) {
        return false;
    }
    let Ok(owned) = fd.try_clone_to_owned() else {
        return false;
    };
    let bytes = bytes.to_vec();
    let (done, wait) = mpsc::channel();
    let writer = thread::Builder::new().spawn(move || {
        let _ = done.send(write_all(owned.as_fd(), &bytes));
    });
    if writer.is_err() {
        return false;
    }
    match wait.recv_timeout(deadline.saturating_duration_since(Instant::now())) {
        Ok(written) => written,
        Err(_) => {
            stalled().push(fd.as_raw_fd());
            false
        }
    }
}

/// Writes all of `bytes` to `fd` in chunks of at most [`WRITE_CHUNK`],
/// waiting with `poll` when the descriptor is non-blocking and full. It
/// never changes the descriptor's flags, which the run's processes share.
fn write_all(fd: BorrowedFd<'_>, mut bytes: &[u8]) -> bool {
    use rustix::event::{PollFd, PollFlags, poll};
    while !bytes.is_empty() {
        let chunk = &bytes[..bytes.len().min(WRITE_CHUNK)];
        match rustix::io::write(fd, chunk) {
            Ok(count) => bytes = &bytes[count..],
            Err(rustix::io::Errno::INTR) => {}
            Err(rustix::io::Errno::AGAIN) => {
                let mut fds = [PollFd::new(&fd, PollFlags::OUT)];
                match poll(&mut fds, None) {
                    Ok(_) | Err(rustix::io::Errno::INTR) => {}
                    Err(_) => return false,
                }
            }
            Err(_) => return false,
        }
    }
    true
}

/// Writes the sync frame to stderr: the mark, the nonce and the length on
/// one line, then the payload. Whether a reader took all of it in time.
fn write_frame(nonce: &str, payload: &[u8]) -> bool {
    let mut bytes = SYNC_MARK.to_vec();
    bytes.extend_from_slice(format!("{nonce} {}\n", payload.len()).as_bytes());
    bytes.extend_from_slice(payload);
    write_bounded(
        io::stderr().as_fd(),
        &bytes,
        Instant::now() + WRITE_DEADLINE,
    )
}

/// A supervisor message on stderr, which the run's processes share: it is
/// dropped rather than wait on a reader that never comes.
fn report(message: &str) {
    let line = format!("mirage-fuse sync: {message}\n");
    write_bounded(
        io::stderr().as_fd(),
        line.as_bytes(),
        Instant::now() + WRITE_DEADLINE,
    );
}

/// The done mark on stdout (unless a signal ended the program) and the
/// exit mark on stderr, then the run's own status.
fn finish(nonce: &str, status: i32) -> ExitCode {
    if status <= 128 {
        let mark = format!("\x1emirage-done {nonce} {status}\n");
        write_bounded(
            io::stdout().as_fd(),
            mark.as_bytes(),
            Instant::now() + WRITE_DEADLINE,
        );
    }
    let mark = format!("\x1emirage-exit {nonce} {status}\n");
    write_bounded(
        io::stderr().as_fd(),
        mark.as_bytes(),
        Instant::now() + WRITE_DEADLINE,
    );
    ExitCode::from(status.clamp(0, 255) as u8)
}

fn header(request: &Request, started: bool) -> Map<String, Value> {
    let mut line = Map::new();
    line.insert("v".into(), CONTROL_VERSION.into());
    line.insert("run".into(), request.run.clone().into());
    line.insert("started".into(), started.into());
    line
}

/// Runs the program in the request's `cwd` and reports its exit status as
/// a shell does: the code, or 128 plus the signal that ended it. A `cwd`
/// it cannot enter is 126, as the run wrapper's `cd` reports it.
/// Runs the program as an enrolled child (`enroll`) and waits for it,
/// then removes its group if nothing it started is left there, as the
/// host's run wrapper does.
fn run_program(guest: &Guest, request: &Request, argv: &[OsString]) -> i32 {
    let status = run_enrolled(guest, request, argv);
    if let Some(group) = &request.group {
        let _ = fs::remove_dir(group);
        if let Some(tag) = group.parent() {
            let _ = fs::remove_dir(tag);
        }
    }
    status
}

fn run_enrolled(guest: &Guest, request: &Request, argv: &[OsString]) -> i32 {
    let enrollment = Enrollment {
        admission: guest.admission_file.clone(),
        generation: request.generation,
        cgroup_root: guest.cgroups.root.clone(),
        group: request.group.clone(),
        umask: request.umask,
        cwd: request.cwd.clone(),
    };
    let spawned = std::env::current_exe().and_then(|exe| {
        Command::new(exe)
            .arg("sync")
            .arg("enroll")
            .args(enrollment.args())
            .arg("--")
            .args(argv)
            .envs(request.env.iter().map(|(k, v)| (k, v)))
            .env(CARRY_VARIABLE, guest.run_dir(&request.run).join("carry"))
            .spawn()
    });
    let mut child = match spawned {
        Ok(child) => child,
        Err(error) => {
            report(&format!("cannot start the run's child: {error}"));
            return i32::from(NOT_RUN);
        }
    };
    loop {
        match child.wait() {
            Ok(status) => {
                return status
                    .code()
                    .or_else(|| status.signal().map(|signal| 128 + signal))
                    .unwrap_or(1);
            }
            Err(error) if error.kind() == io::ErrorKind::Interrupted => continue,
            Err(error) => {
                report(&format!("waiting for the program failed: {error}"));
                return 1;
            }
        }
    }
}

pub fn run(paths: &Paths, raw: &str, argv: Vec<OsString>) -> ExitCode {
    let request = match Request::parse(raw) {
        Ok(request) => request,
        Err(failure) => {
            eprintln!(
                "mirage-fuse sync: invalid exec request: {}",
                failure.message
            );
            return ExitCode::from(2);
        }
    };
    let guest = Guest::new(paths);
    let refuse = |line: Map<String, Value>| {
        write_frame(&request.nonce, &frame(&guest, line));
        finish(&request.nonce, NOT_STARTED)
    };
    let refusal = |failure: Failure| {
        let mut line = header(&request, false);
        line.insert("error".into(), failure.to_json());
        line
    };
    match &request.group {
        Some(group) if !is_run_group(&guest.cgroups.home, group) => {
            return refuse(refusal(bad("group must be <cgroup home>/<tag>/<run>")));
        }
        // A program outside every run group can keep writing after it
        // exits, unseen by the freezer, so `post` could not prove the tree
        // quiet.
        None if guest.cgroups.v2_mounted() => {
            return refuse(refusal(bad("group is required where cgroup v2 is mounted")));
        }
        _ => {}
    }
    // The run lock is taken under the state lock, which `reclaim` holds
    // while it removes the folders of runs no supervisor holds.
    let decided = (|| {
        let _lock = guest.lock()?;
        let exec_lock = guest.hold_exec(&request.run)?;
        guest.reclaim()?;
        pre(&guest, &request).map(|pre| (exec_lock, pre))
    })();
    let _exec_lock = match decided {
        Ok((exec_lock, Pre::Started)) => exec_lock,
        Ok((_, Pre::Claimed(claim))) => {
            let mut line = header(&request, false);
            line.insert("claim".into(), claim);
            return refuse(line);
        }
        Err(failure) => return refuse(refusal(failure)),
    };
    let status = run_program(&guest, &request, &argv);
    let mut line = header(&request, true);
    line.insert("exit".into(), status.into());
    let ended = guest.lock().and_then(|_lock| {
        let froze = match post(&guest, &request, status) {
            Ok(Post { key, value, froze }) => {
                line.insert(key.into(), value);
                froze
            }
            Err(failure) => {
                line.insert("error".into(), failure.to_json());
                false
            }
        };
        write_frame(&request.nonce, &frame(&guest, line.clone()));
        fail::point("framed");
        if froze {
            guest.cgroups.thaw()?;
        }
        Ok(())
    });
    if let Err(failure) = ended {
        if line.contains_key("sealed") || line.contains_key("failed") || line.contains_key("error")
        {
            report(&format!(
                "thaw after the capture failed: {}",
                failure.message
            ));
        } else {
            line.insert("error".into(), failure.to_json());
            write_frame(&request.nonce, &frame(&guest, line));
        }
    }
    finish(&request.nonce, status)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn gives_up_on_a_blocked_write_at_its_deadline_and_takes_no_more() {
        use rustix::fs::{OFlags, fcntl_getfl, fcntl_setfl};
        let (reader, writer) = io::pipe().unwrap();
        let flags = fcntl_getfl(&writer).unwrap();
        fcntl_setfl(&writer, flags | OFlags::NONBLOCK).unwrap();
        while rustix::io::write(&writer, &[0; 4096]).is_ok() {}
        fcntl_setfl(&writer, flags).unwrap();

        let started = Instant::now();
        let deadline = started + Duration::from_millis(200);
        assert!(!write_bounded(writer.as_fd(), b"frame", deadline));
        assert!(started.elapsed() < Duration::from_secs(2));

        let again = Instant::now();
        assert!(!write_bounded(
            writer.as_fd(),
            b"mark",
            again + Duration::from_secs(5)
        ));
        assert!(again.elapsed() < Duration::from_millis(100));
        drop(reader);
    }
}
