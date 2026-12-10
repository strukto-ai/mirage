//! The run cgroups under the cgroup home (`<home>/<tag>/<run>`): whether
//! any run still has a process, holding them all still with the cgroup v2
//! freezer while the guest captures, and which files their processes map
//! shared and writable.

use std::collections::HashSet;
use std::fs;
use std::io::{self, BufRead, BufReader, Write};
use std::path::{Path, PathBuf};
use std::time::{Duration, Instant};

use serde_json::{Value, json};

use super::durable::atomic_write;
use super::failure::{Failure, Result};
use super::protocol::{FRAME_BYTES, json_bytes};

/// `cgroup.events`: `(populated, frozen)`, each `None` when unreadable.
pub fn read_events(path: &Path) -> (Option<bool>, Option<bool>) {
    let Ok(text) = fs::read_to_string(path.join("cgroup.events")) else {
        return (None, None);
    };
    let value = |key: &str| {
        text.lines().find_map(|line| match line.split_once(' ') {
            Some((name, "0")) if name == key => Some(false),
            Some((name, "1")) if name == key => Some(true),
            _ => None,
        })
    };
    (value("populated"), value("frozen"))
}

fn write_freezer(path: &Path, frozen: bool) -> io::Result<()> {
    let mut file = fs::OpenOptions::new()
        .write(true)
        .open(path.join("cgroup.freeze"))?;
    file.write_all(if frozen { b"1" } else { b"0" })
}

fn freezer_value(path: &Path) -> io::Result<String> {
    Ok(fs::read_to_string(path.join("cgroup.freeze"))?
        .trim()
        .to_owned())
}

/// The process ids in `path`'s `cgroup.procs`.
pub fn pids(path: &Path) -> Option<Vec<u32>> {
    let text = fs::read_to_string(path.join("cgroup.procs")).ok()?;
    let mut pids = text
        .split_whitespace()
        .map(str::parse)
        .collect::<std::result::Result<Vec<u32>, _>>()
        .ok()?;
    pids.sort_unstable();
    Some(pids)
}

fn gone(path: &Path) -> bool {
    matches!(fs::symlink_metadata(path), Err(error) if error.kind() == io::ErrorKind::NotFound)
}

/// The folders directly below `path`.
pub fn groups(path: &Path) -> io::Result<Vec<PathBuf>> {
    let entries = match fs::read_dir(path) {
        Ok(entries) => entries,
        Err(error) if error.kind() == io::ErrorKind::NotFound && gone(path) => {
            return Ok(Vec::new());
        }
        Err(error) => return Err(error),
    };
    let mut out = Vec::new();
    for entry in entries {
        let entry = entry?;
        if entry.file_type()?.is_dir() {
            out.push(entry.path());
        }
    }
    out.sort();
    Ok(out)
}

/// What the run groups hold now.
#[derive(Clone, Debug)]
pub struct Group {
    pub populated: Option<bool>,
    pub frozen: Option<bool>,
    pub blocking: Vec<Value>,
}

impl Group {
    pub fn to_json(&self) -> Value {
        json!({"populated": self.populated, "frozen": self.frozen, "blocking": self.blocking})
    }
}

pub struct Cgroups {
    pub home: PathBuf,
    pub root: PathBuf,
    /// The groups a freeze set, recorded before it sets them, so a thaw
    /// after a crash knows what to release.
    pub intent: PathBuf,
}

impl Cgroups {
    pub fn recorded(&self) -> Result<HashSet<PathBuf>> {
        let uncertain = || Failure::new("thaw_uncertain", "Invalid freezer intent");
        let raw = match fs::read(&self.intent) {
            Ok(raw) => raw,
            Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(HashSet::new()),
            Err(_) => return Err(uncertain()),
        };
        let names: Vec<String> = serde_json::from_slice(&raw).map_err(|_| uncertain())?;
        names
            .into_iter()
            .map(|name| {
                let valid = !name.is_empty()
                    && name.split('/').all(|part| !matches!(part, "" | "." | ".."))
                    && !name.contains('\0');
                valid.then(|| self.home.join(name)).ok_or_else(uncertain)
            })
            .collect()
    }

    /// Whether an earlier freeze left any group recorded as held.
    pub fn holding(&self) -> Result<bool> {
        Ok(!self.recorded()?.is_empty())
    }

    fn write_intent(&self, paths: Option<&HashSet<PathBuf>>) -> Result<()> {
        match paths {
            None => match fs::remove_file(&self.intent) {
                Ok(()) => Ok(()),
                Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(()),
                Err(_) => Err(Failure::new(
                    "thaw_uncertain",
                    "Cannot clear the freezer intent",
                )),
            },
            Some(paths) => {
                let mut names: Vec<String> = paths
                    .iter()
                    .filter_map(|path| path.strip_prefix(&self.home).ok())
                    .map(|path| path.to_string_lossy().into_owned())
                    .collect();
                names.sort();
                atomic_write(&self.intent, &json_bytes(&json!(names)))
                    .map_err(|_| Failure::new("io", "Cannot record the freezer intent"))
            }
        }
    }

    pub fn state(&self, recorded: Option<&HashSet<PathBuf>>) -> Result<Group> {
        let (populated, mut frozen) = read_events(&self.home);
        let owned;
        let recorded = match recorded {
            Some(recorded) => recorded,
            None => {
                owned = self.recorded()?;
                &owned
            }
        };
        if recorded.iter().any(|path| read_events(path).1.is_none()) {
            frozen = None;
        }
        let mut blocking = Vec::new();
        let mut blocking_bytes = 0;
        let tags = if populated == Some(false) {
            Vec::new()
        } else {
            groups(&self.home)?
        };
        for tag in &tags {
            for run in groups(tag)? {
                let (live, _) = read_events(&run);
                if live == Some(false) {
                    continue;
                }
                let members = pids(&run);
                if members.as_ref().is_some_and(|m| !m.is_empty()) || live == Some(true) {
                    let entry = json!({
                        "tag": name_of(tag),
                        "run": name_of(&run),
                        "pids": members.unwrap_or_default(),
                    });
                    blocking_bytes += json_bytes(&entry).len() + 1;
                    if blocking_bytes > FRAME_BYTES / 2 {
                        return Err(Failure::new(
                            "limit",
                            "Cgroup blocking list exceeds the control frame",
                        ));
                    }
                    blocking.push(entry);
                }
            }
        }
        if populated == Some(true)
            && frozen == Some(false)
            && !tags.is_empty()
            && pids(&self.home).is_some_and(|p| p.is_empty())
        {
            let states: Vec<_> = tags.iter().map(|tag| read_events(tag)).collect();
            let any_held = states.contains(&(Some(true), Some(true)));
            let all_held = states.iter().all(|(live, held)| {
                *live == Some(false) || (*live == Some(true) && *held == Some(true))
            });
            frozen = Some(any_held && all_held);
        }
        Ok(Group {
            populated,
            frozen,
            blocking,
        })
    }

    /// Positive empty proof, or with `allow_frozen` a held group.
    pub fn require(&self, allow_frozen: bool) -> Result<Group> {
        let group = self.state(None)?;
        match group.populated {
            None => Err(Failure::new(
                "group_unknown",
                "Cannot read cgroup population",
            )),
            Some(true) if !(allow_frozen && group.frozen == Some(true)) => {
                Err(Failure::new("busy", "Run groups are populated")
                    .with("blocking", group.blocking))
            }
            _ => Ok(group),
        }
    }

    /// Freezes every run group, waiting up to `timeout` for the kernel to
    /// report them frozen. On failure it releases what it set.
    pub fn freeze(&self, timeout: Duration) -> Result<Group> {
        let deadline = Instant::now() + timeout;
        let mut recorded = self.recorded()?;
        let result = (|| {
            if read_events(&self.home).0.is_none() {
                return Err(Failure::new(
                    "group_unknown",
                    "Cannot read cgroup population",
                ));
            }
            let at_home = self
                .hold(std::slice::from_ref(&self.home), &mut recorded)
                .is_ok();
            loop {
                if !at_home {
                    let tags = groups(&self.home)?;
                    self.hold(&tags, &mut recorded)?;
                }
                let group = self.state(Some(&recorded))?;
                match (group.populated, group.frozen) {
                    (None, _) => {
                        return Err(Failure::new(
                            "group_unknown",
                            "Cannot read cgroup population",
                        ));
                    }
                    (Some(false), _) | (_, Some(true)) => return Ok(group),
                    _ => {}
                }
                if Instant::now() >= deadline {
                    return Err(Failure::new(
                        "freeze_timeout",
                        "Run groups did not freeze before the deadline",
                    )
                    .with("blocking", group.blocking));
                }
                std::thread::sleep(Duration::from_millis(5));
            }
        })();
        match result {
            Ok(group) => Ok(group),
            Err(failure) => {
                self.release(&recorded)?;
                self.write_intent(None)?;
                if failure.code == "io" {
                    return Err(Failure::new(
                        "freezer_unavailable",
                        "Cannot write the cgroup freezer",
                    ));
                }
                Err(failure)
            }
        }
    }

    fn hold(&self, paths: &[PathBuf], recorded: &mut HashSet<PathBuf>) -> Result<()> {
        let mut targets = Vec::new();
        for path in paths {
            match freezer_value(path) {
                Ok(value) if value == "1" => {}
                Ok(_) => targets.push(path.clone()),
                Err(error)
                    if error.kind() == io::ErrorKind::NotFound
                        && path != &self.home
                        && gone(path) => {}
                Err(error) => return Err(error.into()),
            }
        }
        let additions: Vec<PathBuf> = targets
            .iter()
            .filter(|path| !recorded.contains(*path))
            .cloned()
            .collect();
        if !additions.is_empty() {
            let mut next = recorded.clone();
            next.extend(additions.iter().cloned());
            self.write_intent(Some(&next))?;
            *recorded = next;
        }
        for path in targets {
            if let Err(error) = write_freezer(&path, true)
                && (error.kind() != io::ErrorKind::NotFound || path == self.home || !gone(&path))
            {
                return Err(error.into());
            }
        }
        Ok(())
    }

    fn release(&self, paths: &HashSet<PathBuf>) -> Result<()> {
        let mut uncertain = false;
        let mut sorted: Vec<&PathBuf> = paths.iter().collect();
        sorted.sort();
        for path in &sorted {
            match freezer_value(path) {
                Ok(value) if value == "0" => {}
                Ok(_) => {
                    uncertain |= write_freezer(path, false).is_err()
                        || freezer_value(path).map(|v| v != "0").unwrap_or(true);
                }
                Err(error) if error.kind() == io::ErrorKind::NotFound => {
                    uncertain |= read_events(path).1 != Some(false) && !gone(path);
                }
                Err(_) => uncertain = true,
            }
        }
        let deadline = Instant::now() + Duration::from_millis(500);
        while !uncertain {
            let states: Vec<_> = sorted
                .iter()
                .filter(|path| !gone(path))
                .map(|path| read_events(path).1)
                .collect();
            if states.iter().all(|frozen| *frozen == Some(false)) {
                return Ok(());
            }
            uncertain = states.contains(&None) || Instant::now() >= deadline;
            std::thread::sleep(Duration::from_millis(5));
        }
        Err(Failure::new(
            "thaw_uncertain",
            "Cannot confirm that the cgroup freezer was released",
        ))
    }

    /// Releases every group under the home and every recorded hold.
    pub fn thaw(&self) -> Result<Group> {
        let recorded = self.recorded()?;
        let mut all = recorded.clone();
        all.insert(self.home.clone());
        all.extend(groups(&self.home).map_err(thaw_io)?);
        self.release(&all)?;
        let group = self.state(Some(&recorded))?;
        let mut held = recorded.clone();
        held.extend(groups(&self.home).map_err(thaw_io)?);
        let tags_thawed = held
            .iter()
            .filter(|path| !gone(path))
            .all(|path| read_events(path).1 == Some(false));
        if !tags_thawed || group.populated.is_none() || group.frozen != Some(false) {
            return Err(Failure::new(
                "thaw_uncertain",
                "Cannot confirm that the run groups thawed",
            ));
        }
        self.write_intent(None)?;
        Ok(group)
    }

    /// Whether cgroup v2 is here, the home is writable, and an empty child
    /// can actually be frozen.
    pub fn probe(&self) -> Value {
        let v2 = self.root.join("cgroup.controllers").is_file();
        let writable = fs::metadata(&self.home).is_ok_and(|meta| meta.is_dir())
            && rustix::fs::access(
                &self.home,
                rustix::fs::Access::WRITE_OK | rustix::fs::Access::EXEC_OK,
            )
            .is_ok();
        let mut freezer = false;
        if v2 && writable {
            let child = self.home.join(format!(".probe-{}", std::process::id()));
            if fs::create_dir(&child).is_ok() {
                if write_freezer(&child, true).is_ok() {
                    let deadline = Instant::now() + Duration::from_millis(250);
                    while read_events(&child) != (Some(false), Some(true))
                        && Instant::now() < deadline
                    {
                        std::thread::sleep(Duration::from_millis(5));
                    }
                    freezer = read_events(&child) == (Some(false), Some(true));
                    let _ = write_freezer(&child, false);
                }
                let _ = fs::remove_dir(&child);
            }
        }
        let reason = if freezer {
            None
        } else if !v2 {
            Some("cgroup v2 is unavailable")
        } else if !writable {
            Some("cgroup home is not writable")
        } else {
            Some("empty-child freezer test failed")
        };
        json!({
            "v2": v2,
            "home": self.home.to_string_lossy(),
            "writable": writable,
            "freezer": freezer,
            "reason": reason,
        })
    }

    /// Every process in every run group.
    pub fn members(&self) -> Result<Vec<u32>> {
        let mut out = Vec::new();
        for tag in groups(&self.home)? {
            for run in groups(&tag)? {
                out.extend(pids(&run).unwrap_or_default());
            }
            out.extend(pids(&tag).unwrap_or_default());
        }
        out.sort_unstable();
        out.dedup();
        Ok(out)
    }
}

fn thaw_io(_: io::Error) -> Failure {
    Failure::new("thaw_uncertain", "Cannot enumerate the run groups")
}

fn name_of(path: &Path) -> String {
    path.file_name()
        .map(|name| name.to_string_lossy().into_owned())
        .unwrap_or_default()
}

/// The `(dev, ino)` of every file the processes `pids` map shared and
/// writable (`VmFlags` with `ms` and `mw`), whatever the mapping's current
/// permissions. `None` when any process's `smaps` cannot be read.
pub fn shared_writable(pids: &[u32]) -> Option<HashSet<(u64, u64)>> {
    let mut out = HashSet::new();
    for pid in pids {
        let file = match fs::File::open(format!("/proc/{pid}/smaps")) {
            Ok(file) => file,
            Err(error) if error.kind() == io::ErrorKind::NotFound => continue,
            Err(_) => return None,
        };
        let mut current: Option<(u64, u64)> = None;
        for line in BufReader::new(file).lines() {
            let line = line.ok()?;
            if let Some(flags) = line.strip_prefix("VmFlags:") {
                let flags: Vec<&str> = flags.split_whitespace().collect();
                if let Some(id) = current.take()
                    && flags.contains(&"ms")
                    && flags.contains(&"mw")
                {
                    out.insert(id);
                }
            } else if let Some(id) = mapping_identity(&line) {
                current = id;
            }
        }
    }
    Some(out)
}

/// A mapping header line's file identity: `Some(Some(id))` for a file,
/// `Some(None)` for an anonymous mapping, `None` for any other line.
fn mapping_identity(line: &str) -> Option<Option<(u64, u64)>> {
    let mut fields = line.split_whitespace();
    let range = fields.next()?;
    if !range.contains('-') || !range.bytes().all(|b| b.is_ascii_hexdigit() || b == b'-') {
        return None;
    }
    let _perms = fields.next()?;
    let _offset = fields.next()?;
    let (major, minor) = fields.next()?.split_once(':')?;
    let inode: u64 = fields.next()?.parse().ok()?;
    if inode == 0 {
        return Some(None);
    }
    let major = u32::from_str_radix(major, 16).ok()?;
    let minor = u32::from_str_radix(minor, 16).ok()?;
    Some(Some((device(major, minor), inode)))
}

#[cfg(target_os = "linux")]
fn device(major: u32, minor: u32) -> u64 {
    rustix::fs::makedev(major, minor)
}

#[cfg(not(target_os = "linux"))]
fn device(major: u32, minor: u32) -> u64 {
    (u64::from(major) << 24) | u64::from(minor)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reads_file_identities_from_mapping_headers() {
        let line = "7f1c2a000000-7f1c2a001000 rw-s 00000000 08:01 1234 /data/x";
        assert_eq!(mapping_identity(line), Some(Some((device(8, 1), 1234))));
        assert_eq!(
            mapping_identity("7f00-7f01 rw-p 00000000 00:00 0 "),
            Some(None)
        );
        assert_eq!(mapping_identity("Size:                  4 kB"), None);
        assert_eq!(mapping_identity("VmFlags: rd wr sh mr mw me ms"), None);
    }
}
