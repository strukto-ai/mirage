//! `enroll`: what a run's child does before it becomes the program. It
//! takes the session's umask, joins the run's cgroup and confirms the
//! kernel placed it there, checks that admission is still open at the
//! run's generation, then writes its pid and start time on stderr ahead
//! of anything the program writes, as the host's run wrapper does. It
//! then enters `cwd` and execs the program, keeping its pid. A step that
//! fails exits with 126 before the program runs.
//!
//! The supervisor starts this as a fresh `mirage-fuse` process: doing the
//! same in a `pre_exec` hook would need `unsafe`, which the crate forbids.

use std::ffi::OsString;
use std::fs;
use std::io::{self, Write};
use std::os::unix::process::CommandExt;
use std::path::{Path, PathBuf};
use std::process::{Command, ExitCode, Stdio};

use rustix::fs::{Mode, RawMode};

use super::fail;
use super::guest::read_admission;

/// The status of a program that never ran: enrollment or `cwd` failed.
pub const NOT_RUN: u8 = 126;
/// The mark ahead of the pid line (the host's `RUN_PID_MARK`).
const PID_MARK: &str = "\x1emirage-pid ";
/// Where `sudo` is found for a join (the host's `TOOLS_PATH`).
const TOOLS_PATH: &str = "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin";

/// One run's enrollment, as the supervisor passes it.
pub struct Enrollment {
    pub admission: PathBuf,
    pub generation: u64,
    pub cgroup_root: PathBuf,
    pub group: Option<PathBuf>,
    pub umask: Option<RawMode>,
    pub cwd: PathBuf,
}

impl Enrollment {
    /// The arguments of `mirage-fuse sync enroll` for this enrollment, up
    /// to the `--` ahead of the program.
    pub fn args(&self) -> Vec<OsString> {
        let mut args: Vec<OsString> = vec![
            "--admission".into(),
            self.admission.clone().into(),
            "--generation".into(),
            self.generation.to_string().into(),
            "--cgroup-root".into(),
            self.cgroup_root.clone().into(),
            "--cwd".into(),
            self.cwd.clone().into(),
        ];
        if let Some(group) = &self.group {
            args.extend(["--group".into(), group.clone().into()]);
        }
        if let Some(mask) = self.umask {
            args.extend(["--umask".into(), format!("{mask:o}").into()]);
        }
        args
    }

    fn parse(args: &[OsString]) -> std::result::Result<(Self, Vec<OsString>), String> {
        let mut admission = None;
        let mut generation = None;
        let mut cgroup_root = None;
        let mut cwd = None;
        let mut group = None;
        let mut umask = None;
        let mut rest = args.iter();
        while let Some(arg) = rest.next() {
            if arg == "--" {
                let argv: Vec<OsString> = rest.cloned().collect();
                if argv.is_empty() {
                    return Err("enroll needs a program after --".into());
                }
                let enrollment = Self {
                    admission: admission.ok_or("--admission is required")?,
                    generation: generation.ok_or("--generation is required")?,
                    cgroup_root: cgroup_root.ok_or("--cgroup-root is required")?,
                    group,
                    umask,
                    cwd: cwd.ok_or("--cwd is required")?,
                };
                return Ok((enrollment, argv));
            }
            let value = rest
                .next()
                .ok_or_else(|| format!("{arg:?} needs a value"))?;
            let text = || {
                value
                    .to_str()
                    .ok_or_else(|| format!("{arg:?} must be UTF-8"))
            };
            match arg.to_str() {
                Some("--admission") => admission = Some(PathBuf::from(value)),
                Some("--generation") => {
                    generation = Some(text()?.parse().map_err(|_| "Invalid --generation")?);
                }
                Some("--cgroup-root") => cgroup_root = Some(PathBuf::from(value)),
                Some("--cwd") => cwd = Some(PathBuf::from(value)),
                Some("--group") => group = Some(PathBuf::from(value)),
                Some("--umask") => umask = Some(parse_umask(text()?).ok_or("Invalid --umask")?),
                _ => return Err(format!("unexpected argument {arg:?}")),
            }
        }
        Err("enroll needs a program after --".into())
    }

    fn enroll(&self) -> std::result::Result<(), String> {
        if let Some(mask) = self.umask {
            rustix::process::umask(Mode::from_raw_mode(mask));
        }
        if let Some(group) = &self.group {
            self.join(group)?;
        }
        match read_admission(&self.admission) {
            Ok((true, generation)) if generation == self.generation => {}
            Ok(_) => return Err("admission closed before the program started".into()),
            Err(failure) => return Err(failure.message),
        }
        fail::point("enrolling");
        let pid = std::process::id();
        let start = start_time(pid).ok_or("cannot read the program's start time")?;
        io::stderr()
            .lock()
            .write_all(format!("{PID_MARK}{pid} {start}\n").as_bytes())
            .map_err(|error| format!("cannot write the pid mark: {error}"))
    }

    /// Moves this process into `group`, made if missing, and confirms the
    /// kernel lists it there.
    fn join(&self, group: &Path) -> std::result::Result<(), String> {
        let joined = fs::create_dir_all(group).and_then(|()| move_into(group));
        joined.map_err(|error| format!("cannot join {}: {error}", group.display()))?;
        let expected = group
            .strip_prefix(&self.cgroup_root)
            .map(|relative| Path::new("/").join(relative))
            .map_err(|_| format!("{} is outside the cgroup root", group.display()))?;
        let placed = fs::read_to_string("/proc/self/cgroup")
            .ok()
            .and_then(|text| {
                text.lines()
                    .find_map(|line| line.strip_prefix("0::").map(PathBuf::from))
            });
        if placed.as_deref() == Some(expected.as_path()) {
            Ok(())
        } else {
            Err(format!("the program is not in {}", group.display()))
        }
    }
}

/// Writes this process's pid into `group`'s `cgroup.procs`. A user who
/// made the group may still lack the right to move a process into it,
/// which takes root: then it goes through `sudo -n tee`, as the host's
/// run wrapper does.
fn move_into(group: &Path) -> io::Result<()> {
    let procs = group.join("cgroup.procs");
    let pid = format!("{}\n", std::process::id());
    let direct = fs::OpenOptions::new()
        .write(true)
        .open(&procs)
        .and_then(|mut file| file.write_all(pid.as_bytes()));
    match direct {
        Err(error) if error.kind() == io::ErrorKind::PermissionDenied => {
            let mut sudo = Command::new("sudo")
                .env("PATH", TOOLS_PATH)
                .args(["-n", "tee"])
                .arg(&procs)
                .stdin(Stdio::piped())
                .stdout(Stdio::null())
                .stderr(Stdio::null())
                .spawn()?;
            let written = sudo
                .stdin
                .take()
                .map_or(Ok(()), |mut stdin| stdin.write_all(pid.as_bytes()));
            let status = sudo.wait()?;
            written?;
            if status.success() { Ok(()) } else { Err(error) }
        }
        other => other,
    }
}

/// An octal umask of one to four digits, at most `0777`.
pub fn parse_umask(text: &str) -> Option<RawMode> {
    let valid = (1..=4).contains(&text.len()) && text.bytes().all(|b| (b'0'..=b'7').contains(&b));
    valid
        .then(|| RawMode::from_str_radix(text, 8).ok())
        .flatten()
        .filter(|mask| *mask <= 0o777)
}

/// When this process started, in clock ticks since boot (`/proc` field
/// 22), the way the host's scan counts on Linux.
#[cfg(target_os = "linux")]
fn start_time(_pid: u32) -> Option<String> {
    let stat = fs::read_to_string("/proc/self/stat").ok()?;
    let (_, fields) = stat.rsplit_once(')')?;
    fields
        .split_whitespace()
        .nth(19)
        .filter(|ticks| ticks.bytes().all(|b| b.is_ascii_digit()))
        .map(str::to_owned)
}

/// When process `pid` started, in hundredths of a second since the
/// epoch from `ps`'s start time, the way the host's scan counts on a Mac.
#[cfg(not(target_os = "linux"))]
fn start_time(pid: u32) -> Option<String> {
    let output = Command::new("/bin/sh")
        .arg("-c")
        .arg(
            "LC_ALL=C /bin/date -j -f '%a %b %e %T %Y' \
             \"$(LC_ALL=C /bin/ps -o lstart= -p \"$1\")\" +%s00",
        )
        .arg("sh")
        .arg(pid.to_string())
        .stdin(Stdio::null())
        .stderr(Stdio::null())
        .output()
        .ok()?;
    let text = String::from_utf8(output.stdout).ok()?;
    let start = text.trim();
    (output.status.success() && !start.is_empty() && start.bytes().all(|b| b.is_ascii_digit()))
        .then(|| start.to_owned())
}

fn say(message: &str) {
    let _ = writeln!(io::stderr().lock(), "mirage-fuse sync: {message}");
}

/// `mirage-fuse sync enroll ... -- PROGRAM [ARG...]`: enrolls, enters
/// `cwd`, and becomes the program.
pub fn run(args: &[OsString]) -> ExitCode {
    let (enrollment, argv) = match Enrollment::parse(args) {
        Ok(parsed) => parsed,
        Err(message) => {
            say(&format!("invalid enrollment: {message}"));
            return ExitCode::from(2);
        }
    };
    if let Err(message) = enrollment.enroll() {
        say(&message);
        return ExitCode::from(NOT_RUN);
    }
    if let Err(error) = std::env::set_current_dir(&enrollment.cwd) {
        say(&format!(
            "cannot enter {}: {error}",
            enrollment.cwd.display()
        ));
        return ExitCode::from(NOT_RUN);
    }
    let error = Command::new(&argv[0]).args(&argv[1..]).exec();
    say(&format!("cannot run {:?}: {error}", argv[0]));
    ExitCode::from(if error.kind() == io::ErrorKind::NotFound {
        127
    } else {
        NOT_RUN
    })
}
