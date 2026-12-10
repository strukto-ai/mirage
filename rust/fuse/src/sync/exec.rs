//! `exec`: one command as one sync boundary. `pre` claims the run, settles
//! the last seal, applies the host's patch and opens admission; the
//! program then runs in `cwd`; `post` closes admission, proves the run
//! groups empty or freezes them, captures and seals the run. The sealed
//! capture goes to stderr as a sync frame while writers are still held,
//! then the supervisor thaws and prints the run's done and exit marks.

use std::ffi::OsString;
use std::fs;
use std::io::{self, Write};
use std::os::unix::process::ExitStatusExt;
use std::path::PathBuf;
use std::process::{Command, ExitCode};
use std::time::Duration;

use base64::Engine as _;
use serde_json::{Map, Value, json};

use super::cgroup::Group;
use super::control::{Fields, parse_object};
use super::fail;
use super::failure::{Failure, Result};
use super::guest::Paths;
use super::guest::{Armed, Guest, Manifest, Source, unsealed_run};
use super::pattern::Rules;
use super::protocol::{CONTROL_VERSION, INLINE_BYTES, SYNC_MARK, is_identifier, json_bytes};
use super::transfer::{self, Xfer, is_digest};

/// The status a run reports when `pre` refused it and nothing started.
pub const NOT_STARTED: i32 = 125;
/// The variable naming the file the program's shell leaves its `cwd` and
/// environment in, for the seal to carry back.
pub const CARRY_VARIABLE: &str = "MIRAGE_SYNC_CARRY";
const DEFAULT_FREEZE_MS: u64 = 5_000;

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
    pub patch: Option<(u64, Source)>,
    pub freeze_ms: u64,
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
            &["ack", "discard_attempt", "patch", "freeze_ms"],
            &[],
        )?;
        if fields.u64("v") != CONTROL_VERSION {
            return Err(Failure::new("version", "Unsupported control version"));
        }
        let cwd = PathBuf::from(fields.str("cwd"));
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
        Ok(Self {
            root: fields.str("root").to_owned(),
            incarnation: fields.str("incarnation").to_owned(),
            run: fields.str("run").to_owned(),
            generation: fields.u64("generation"),
            epoch: fields.u64("epoch"),
            head: fields.u64("head"),
            nonce: fields.str("nonce").to_owned(),
            cwd,
            scratch,
            ack,
            discard,
            patch,
            freeze_ms: fields.opt_u64("freeze_ms").unwrap_or(DEFAULT_FREEZE_MS),
        })
    }
}

/// `{"base", "archive": transfer}` or `{"base", "inline": base64, "sha256"}`.
fn parse_patch(value: &Value) -> Result<(u64, Source)> {
    let object = value.as_object().ok_or_else(|| bad("Invalid patch"))?;
    let base = object
        .get("base")
        .and_then(Value::as_u64)
        .filter(|b| *b <= msync::MAX_INT)
        .ok_or_else(|| bad("Invalid patch base"))?;
    match (
        object.get("archive"),
        object.get("inline"),
        object.get("sha256"),
    ) {
        (Some(archive), None, None) if object.len() == 2 => {
            Ok((base, Source::Transfer(Xfer::parse(archive)?)))
        }
        (None, Some(Value::String(text)), Some(Value::String(digest)))
            if object.len() == 3 && is_digest(digest) =>
        {
            let bytes = base64::engine::general_purpose::STANDARD
                .decode(text)
                .map_err(|_| bad("Invalid inline patch"))?;
            Ok((base, Source::Inline(bytes, digest.clone())))
        }
        _ => Err(bad("Invalid patch")),
    }
}

/// What `pre` decided.
enum Pre {
    /// The run is armed; the program may start.
    Started,
    /// The run was claimed before: its disposition, and nothing runs.
    Claimed(Map<String, Value>),
}

/// `pre`, under the state lock, from `/`.
fn pre(guest: &Guest, request: &Request) -> Result<Pre> {
    let mut manifest = guest.get_root(&request.root, &request.incarnation)?;
    let run = request.run.as_str();
    if let Some(claim) = claimed(&manifest, run) {
        return Ok(Pre::Claimed(claim));
    }
    let highest = guest.highest_opened()?;
    if request.generation <= highest {
        return Err(Failure::new("fence", "Generation was opened before").with("highest", highest));
    }
    if manifest.sealed.is_some() {
        match (&request.ack, &request.discard) {
            (Some((attempt, sha256, revision)), _) => {
                guest.ack_root(&mut manifest, attempt, sha256, *revision)?;
            }
            (_, Some((attempt, sha256))) => {
                guest.discard_root(&mut manifest, attempt, sha256)?;
            }
            _ => {
                let sealed = manifest
                    .sealed
                    .as_ref()
                    .map(|s| s.attempt.clone())
                    .unwrap_or_default();
                return Err(
                    Failure::new("sealed_pending", "A capture is awaiting acknowledgment")
                        .with("attempt", sealed),
                );
            }
        }
    } else if let Some((attempt, sha256, revision)) = &request.ack {
        guest.ack_root(&mut manifest, attempt, sha256, *revision)?;
    } else if let Some((attempt, sha256)) = &request.discard {
        guest.discard_root(&mut manifest, attempt, sha256)?;
    }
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
        Some((base, source)) => {
            guest.cgroups.require(false)?;
            guest.apply_patch(&mut manifest, *base, request.head, source)?;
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
    let run_dir = guest.run_dir(run);
    let _ = fs::remove_dir_all(&run_dir);
    fs::create_dir_all(&run_dir)?;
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

/// The disposition of a run the manifest already knows.
fn claimed(manifest: &Manifest, run: &str) -> Option<Map<String, Value>> {
    let mut claim = Map::new();
    if manifest.armed.as_ref().is_some_and(|a| a.run == run) {
        claim.insert("claim".into(), "armed".into());
    } else if let Some(sealed) = manifest.sealed.as_ref().filter(|s| s.attempt == run) {
        claim.insert("claim".into(), "sealed".into());
        claim.insert("exit".into(), json!(sealed.exit));
        claim.insert("sealed".into(), Value::Object(sealed.reply()));
    } else if let Some(ack) = manifest.ack.as_ref().filter(|a| a.attempt == run) {
        claim.insert("claim".into(), "acknowledged".into());
        claim.insert("revision".into(), ack.revision.into());
    } else if manifest.discarded.as_deref() == Some(run) {
        claim.insert("claim".into(), "discarded".into());
    } else {
        return None;
    }
    Some(claim)
}

/// What `post` sealed, and whether it left the groups frozen.
struct Post {
    reply: Map<String, Value>,
    froze: bool,
}

/// `post`, under the state lock, after the program exited.
fn post(guest: &Guest, request: &Request, status: i32) -> Result<Post> {
    let mut manifest = guest.get_root(&request.root, &request.incarnation)?;
    let armed = manifest
        .armed
        .clone()
        .filter(|a| a.run == request.run && a.generation == request.generation)
        .ok_or_else(|| Failure::new("fence", "The run is no longer armed"))?;
    guest.close_admission(armed.generation)?;
    fail::point("closed");
    let group = guest.cgroups.state(None)?;
    let (group, froze): (Group, bool) = match group.populated {
        Some(false) => (group, false),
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
            (held, true)
        }
        None => {
            return Err(Failure::new(
                "freezer_unavailable",
                "Cannot read cgroup population",
            ));
        }
    };
    let populated = group.populated == Some(true);
    let sealed = guest.seal(
        &mut manifest,
        &armed.run,
        armed.epoch,
        armed.base,
        &armed.scratch,
        Some(status),
        populated,
    );
    if let Err(failure) = sealed {
        if froze {
            let _ = guest.cgroups.thaw();
        }
        return Err(failure);
    }
    let sealed = manifest
        .sealed
        .as_ref()
        .ok_or_else(|| Failure::new("fence", "The run did not seal"))?;
    let mut reply = sealed.reply();
    reply.insert("blocking".into(), Value::Array(group.blocking));
    Ok(Post { reply, froze })
}

/// The sync frame's payload: one JSON line, then the archive and the
/// carry-back bytes the line counts as inline.
fn frame(guest: &Guest, mut line: Map<String, Value>) -> Vec<u8> {
    let mut tail = Vec::new();
    let mut inline = Map::new();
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
            if xfer.size <= INLINE_BYTES
                && transfer::read(&guest.transfers, &xfer, &mut bytes).is_ok()
            {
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

fn write_frame(nonce: &str, payload: &[u8]) {
    let mut stderr = io::stderr().lock();
    let mut head = b"\n".to_vec();
    head.extend_from_slice(SYNC_MARK);
    head.extend_from_slice(format!("{nonce} {}\n", payload.len()).as_bytes());
    let _ = stderr.write_all(&head);
    let _ = stderr.write_all(payload);
    let _ = stderr.flush();
}

/// The done mark on stdout (unless a signal ended the program) and the
/// exit mark on stderr, then the run's own status.
fn finish(nonce: &str, status: i32) -> ExitCode {
    if status <= 128 {
        let mut stdout = io::stdout().lock();
        let _ = writeln!(stdout, "\x1emirage-done {nonce} {status}");
        let _ = stdout.flush();
    }
    let mut stderr = io::stderr().lock();
    let _ = writeln!(stderr, "\x1emirage-exit {nonce} {status}");
    let _ = stderr.flush();
    ExitCode::from(status.clamp(0, 255) as u8)
}

fn header(request: &Request, started: bool) -> Map<String, Value> {
    let mut line = Map::new();
    line.insert("v".into(), CONTROL_VERSION.into());
    line.insert("run".into(), request.run.clone().into());
    line.insert("started".into(), started.into());
    line
}

/// Runs the program and reports its exit status as a shell does: the
/// code, or 128 plus the signal that ended it.
fn run_program(request: &Request, carry: PathBuf, argv: &[OsString]) -> i32 {
    if let Err(error) = std::env::set_current_dir(&request.cwd) {
        eprintln!(
            "mirage-fuse sync: cannot enter {}: {error}",
            request.cwd.display()
        );
        return 1;
    }
    let spawned = Command::new(&argv[0])
        .args(&argv[1..])
        .env(CARRY_VARIABLE, carry)
        .spawn();
    let mut child = match spawned {
        Ok(child) => child,
        Err(error) => {
            eprintln!("mirage-fuse sync: cannot run {:?}: {error}", argv[0]);
            return if error.kind() == io::ErrorKind::NotFound {
                127
            } else {
                126
            };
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
                eprintln!("mirage-fuse sync: waiting for the program failed: {error}");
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
    let decided = (|| {
        let _lock = guest.lock()?;
        guest.reclaim()?;
        pre(&guest, &request)
    })();
    match decided {
        Ok(Pre::Started) => {}
        Ok(Pre::Claimed(claim)) => {
            let mut line = header(&request, false);
            line.extend(claim);
            return refuse(line);
        }
        Err(failure) => {
            let mut line = header(&request, false);
            line.insert("error".into(), failure.to_json());
            return refuse(line);
        }
    }
    let status = run_program(&request, guest.run_dir(&request.run).join("carry"), &argv);
    let _ = std::env::set_current_dir("/");
    let mut line = header(&request, true);
    line.insert("exit".into(), status.into());
    let lock = guest.lock();
    match lock.and_then(|_lock| {
        let sealed = post(&guest, &request, status);
        let froze = sealed.as_ref().is_ok_and(|p| p.froze);
        match sealed {
            Ok(Post { reply, .. }) => {
                line.insert("sealed".into(), Value::Object(reply));
            }
            Err(failure) => {
                line.insert("error".into(), failure.to_json());
            }
        }
        write_frame(&request.nonce, &frame(&guest, line.clone()));
        fail::point("framed");
        if froze {
            guest.cgroups.thaw()?;
        }
        Ok(())
    }) {
        Ok(()) => {}
        Err(failure) if line.contains_key("sealed") || line.contains_key("error") => {
            eprintln!(
                "mirage-fuse sync: thaw after the capture failed: {}",
                failure.message
            );
        }
        Err(failure) => {
            line.insert("error".into(), failure.to_json());
            write_frame(&request.nonce, &frame(&guest, line));
        }
    }
    finish(&request.nonce, status)
}
