//! `mirage-fuse sync`: the guest side of a synced mount. It keeps each
//! replica's acknowledged baseline, applies host patches, captures what
//! changed since the baseline as an `MSYNC1` archive, holds the run
//! cgroups still while it looks, and supervises one command at a time
//! (`exec`) so a command and its capture form one boundary.
//!
//! `serve` and `once` answer control requests, one JSON line each, on
//! stdin and stdout. `exec` runs one command between `pre` and `post` and
//! reports the sealed capture on stderr behind [`SYNC_MARK`].

mod baseline;
mod cgroup;
mod control;
mod exec;
mod fail;
mod guest;
mod patch;
mod pattern;
mod scan;
mod transfer;
mod tree;

use std::ffi::OsString;
use std::fs::File;
use std::io::{self, Write};
use std::path::{Path, PathBuf};
use std::process::ExitCode;
use std::time::{SystemTime, UNIX_EPOCH};

use serde_json::{Map, Value};

/// The guest revision, bumped on any change to guest behavior, protocol or
/// state, and reported by `sync --version` and `probe`.
pub const MSYNC_REVISION: u32 = 1;
/// The control protocol version every request and reply carries.
pub const CONTROL_VERSION: u64 = 1;
/// The on-disk state layout this guest reads and writes.
pub const STATE_SCHEMA: u64 = 1;
/// The admission file, relative to the sync home.
pub const SYNC_ADMISSION: &str = "state/admission";
/// The transfer folder, relative to the sync home.
pub const SYNC_TRANSFERS: &str = "transfers";
/// The size of every transfer part but the last.
pub const SYNC_PART_BYTES: u64 = 4_194_304;
/// The longest control line, its newline included.
pub const FRAME_BYTES: usize = 65_536;
/// The mark ahead of the sync frame `exec` writes on stderr.
pub const SYNC_MARK: &[u8] = b"\x1emirage-sync ";
/// The largest delta `exec` writes inline in its sync frame.
pub const INLINE_BYTES: u64 = 1024 * 1024;

/// A typed refusal, sent back as `{"code", "message", ...details}`.
#[derive(Debug)]
pub struct Failure {
    pub code: &'static str,
    pub message: String,
    pub details: Map<String, Value>,
}

impl Failure {
    pub fn new(code: &'static str, message: impl Into<String>) -> Self {
        Self {
            code,
            message: message.into(),
            details: Map::new(),
        }
    }

    pub fn with(mut self, key: &str, value: impl Into<Value>) -> Self {
        self.details.insert(key.to_owned(), value.into());
        self
    }

    pub fn to_json(&self) -> Value {
        let mut error = self.details.clone();
        error.insert("code".into(), self.code.into());
        error.insert("message".into(), self.message.clone().into());
        Value::Object(error)
    }
}

impl From<io::Error> for Failure {
    fn from(error: io::Error) -> Self {
        Self::new("io", error.to_string())
    }
}

impl From<rustix::io::Errno> for Failure {
    fn from(errno: rustix::io::Errno) -> Self {
        Self::from(io::Error::from(errno))
    }
}

impl From<msync::Reason> for Failure {
    fn from(reason: msync::Reason) -> Self {
        match reason {
            msync::Reason::Limit => Self::new("limit", "Archive limit exceeded"),
            reason => {
                Self::new("archive", "Invalid MSYNC1 archive").with("reason", reason.as_str())
            }
        }
    }
}

pub type Result<T> = std::result::Result<T, Failure>;

/// Where the guest keeps its state and finds the run cgroups.
#[derive(Clone, Debug)]
pub struct Paths {
    pub home: PathBuf,
    pub cgroup_home: PathBuf,
    pub cgroup_root: PathBuf,
}

/// The time now on the realtime clock, in nanoseconds since the epoch.
pub fn now_ns() -> i128 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|elapsed| elapsed.as_nanos() as i128)
        .unwrap_or(0)
}

/// The JSON spelling every state file and reply uses: sorted keys, no
/// whitespace.
pub fn json_bytes(value: &Value) -> Vec<u8> {
    serde_json::to_vec(value).unwrap_or_default()
}

pub fn hex(bytes: &[u8]) -> String {
    bytes.iter().map(|byte| format!("{byte:02x}")).collect()
}

/// Flushes `path`'s directory entry to disk.
pub fn sync_dir(path: &Path) -> io::Result<()> {
    File::open(path)?.sync_all()
}

/// Replaces `path` with `data`: a same-folder temporary, `fsync`,
/// `rename`, then the folder's `fsync`.
pub fn atomic_write(path: &Path, data: &[u8]) -> io::Result<()> {
    let parent = path.parent().unwrap_or(Path::new("."));
    let temporary = parent.join(format!(
        ".tmp-{}-{}",
        std::process::id(),
        now_ns().rem_euclid(1 << 40)
    ));
    let written = (|| {
        let mut file = File::create(&temporary)?;
        file.write_all(data)?;
        file.sync_all()?;
        std::fs::rename(&temporary, path)?;
        sync_dir(parent)
    })();
    if written.is_err() {
        let _ = std::fs::remove_file(&temporary);
    }
    written
}

/// Whether `value` is an identifier the wire accepts: 1 to 64 of
/// `[A-Za-z0-9_-]`.
pub fn is_identifier(value: &str) -> bool {
    (1..=64).contains(&value.len())
        && value
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || byte == b'_' || byte == b'-')
}

/// Runs `mirage-fuse sync <args>`.
pub fn main(args: Vec<OsString>) -> ExitCode {
    let mut words = args.iter().map(|arg| arg.to_str());
    match words.next().flatten() {
        Some("--version") if args.len() == 1 => {
            println!(
                "mirage-fuse {} msync {MSYNC_REVISION}",
                env!("CARGO_PKG_VERSION")
            );
            ExitCode::SUCCESS
        }
        Some(mode @ ("serve" | "once")) => match parse_options(&args[1..], false) {
            Ok((paths, idle, _, _)) => control::run(&paths, mode == "once", idle),
            Err(message) => usage(&message),
        },
        Some("exec") => match parse_options(&args[1..], true) {
            Ok((paths, _, Some(request), argv)) => exec::run(&paths, &request, argv),
            Ok(_) => usage("exec needs --request and a program after --"),
            Err(message) => usage(&message),
        },
        _ => usage("unknown mode"),
    }
}

type Parsed = (Paths, f64, Option<String>, Vec<OsString>);

fn parse_options(args: &[OsString], exec: bool) -> std::result::Result<Parsed, String> {
    let mut home = None;
    let mut cgroup_home = PathBuf::from("/sys/fs/cgroup/mirage");
    let mut cgroup_root = PathBuf::from("/sys/fs/cgroup");
    let mut idle = 600.0;
    let mut request = None;
    let mut rest = args.iter();
    while let Some(arg) = rest.next() {
        if exec && arg == "--" {
            let argv: Vec<OsString> = rest.cloned().collect();
            if argv.is_empty() {
                return Err("exec needs a program after --".into());
            }
            let home = home.ok_or("--home is required")?;
            return Ok((
                Paths {
                    home,
                    cgroup_home,
                    cgroup_root,
                },
                idle,
                request,
                argv,
            ));
        }
        let mut value = || rest.next().ok_or_else(|| format!("{arg:?} needs a value"));
        match arg.to_str() {
            Some("--home") => home = Some(PathBuf::from(value()?)),
            Some("--cgroup-home") => cgroup_home = PathBuf::from(value()?),
            Some("--cgroup-root") => cgroup_root = PathBuf::from(value()?),
            Some("--idle-seconds") if !exec => {
                idle = value()?
                    .to_str()
                    .and_then(|text| text.parse::<f64>().ok())
                    .filter(|seconds| *seconds > 0.0 && seconds.is_finite())
                    .ok_or("--idle-seconds must be positive and finite")?;
            }
            Some("--request") if exec => {
                request = Some(
                    value()?
                        .to_str()
                        .ok_or("--request must be UTF-8")?
                        .to_owned(),
                );
            }
            _ => return Err(format!("unexpected argument {arg:?}")),
        }
    }
    if exec {
        return Err("exec needs a program after --".into());
    }
    let home = home.ok_or("--home is required")?;
    Ok((
        Paths {
            home,
            cgroup_home,
            cgroup_root,
        },
        idle,
        None,
        Vec::new(),
    ))
}

fn usage(message: &str) -> ExitCode {
    eprintln!(
        "mirage-fuse sync: {message}\n\
         usage: mirage-fuse sync --version\n\
         \x20      mirage-fuse sync serve|once --home DIR [--cgroup-home DIR] [--cgroup-root DIR] [--idle-seconds N]\n\
         \x20      mirage-fuse sync exec --home DIR [--cgroup-home DIR] [--cgroup-root DIR] --request JSON -- PROGRAM [ARG...]"
    );
    ExitCode::from(2)
}
