//! `mirage-fuse sync`: the guest side of a synced mount. It keeps each
//! replica's acknowledged baseline, applies host patches, captures what
//! changed since the baseline as an `MSYNC1` archive, holds the run
//! cgroups still while it looks, and supervises one command at a time
//! (`exec`) so a command and its capture form one boundary.
//!
//! `serve` and `once` answer control requests, one JSON line each, on
//! stdin and stdout. `exec` runs one command between `pre` and `post` and
//! reports the sealed capture on stderr behind [`protocol::SYNC_MARK`].

mod baseline;
mod cgroup;
mod control;
mod durable;
mod enroll;
mod exec;
mod fail;
mod failure;
mod guest;
mod patch;
mod pattern;
mod protocol;
mod scan;
mod transfer;
mod tree;

use std::ffi::OsString;
use std::path::PathBuf;
use std::process::ExitCode;

use guest::Paths;
use protocol::MSYNC_REVISION;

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
        // The run's child, which the supervisor starts (`enroll`).
        Some("enroll") => enroll::run(&args[1..]),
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
