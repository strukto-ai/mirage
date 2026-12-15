//! A replica root held open by descriptor, and every lookup below it made
//! relative to a directory descriptor without following links, so a link
//! or a swapped folder cannot lead a scan or an apply out of the replica.

use std::ffi::OsStr;
use std::os::fd::{AsFd, BorrowedFd, OwnedFd};
use std::os::unix::ffi::OsStrExt;
use std::path::{Path, PathBuf};

use rustix::fs::{AtFlags, CWD, Dir, FileType, Mode, OFlags};
use rustix::io::Errno;

use super::failure::{Failure, Result};

pub fn dir_flags() -> OFlags {
    OFlags::RDONLY | OFlags::DIRECTORY | OFlags::NOFOLLOW | OFlags::CLOEXEC
}

pub fn read_flags() -> OFlags {
    OFlags::RDONLY | OFlags::NOFOLLOW | OFlags::NONBLOCK | OFlags::CLOEXEC
}

/// Whether `errno` says the path is not there.
pub fn no_entry(errno: Errno) -> bool {
    matches!(errno, Errno::NOENT | Errno::NOTDIR | Errno::LOOP)
}

#[derive(Clone, Copy, Debug, Eq, PartialEq, Hash)]
pub enum Kind {
    Directory,
    File,
    Symlink,
    Special,
}

impl Kind {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Directory => "directory",
            Self::File => "file",
            Self::Symlink => "symlink",
            Self::Special => "special",
        }
    }
}

/// What one `statx` (or `lstat`) of an entry says, in the units the
/// baseline keeps.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub struct Info {
    pub dev: u64,
    pub ino: u64,
    pub mode: u32,
    pub size: u64,
    pub mtime_ns: i128,
    pub ctime_ns: i128,
}

impl Info {
    pub fn id(&self) -> (u64, u64) {
        (self.dev, self.ino)
    }

    pub fn kind(&self) -> Kind {
        match FileType::from_raw_mode(self.mode as _) {
            FileType::Directory => Kind::Directory,
            FileType::RegularFile => Kind::File,
            FileType::Symlink => Kind::Symlink,
            _ => Kind::Special,
        }
    }

    pub fn perm(&self) -> u16 {
        (self.mode & 0o7777) as u16
    }
}

fn ns(seconds: i64, nanos: i64) -> i128 {
    seconds as i128 * 1_000_000_000 + nanos as i128
}

#[cfg(target_os = "linux")]
fn info_at(dir: BorrowedFd<'_>, name: &OsStr, flags: AtFlags) -> rustix::io::Result<Info> {
    use rustix::fs::{StatxFlags, makedev, statx};
    let stat = statx(
        dir,
        name,
        flags | AtFlags::SYMLINK_NOFOLLOW,
        StatxFlags::BASIC_STATS,
    )?;
    Ok(Info {
        dev: makedev(stat.stx_dev_major, stat.stx_dev_minor),
        ino: stat.stx_ino,
        mode: stat.stx_mode as u32,
        size: stat.stx_size,
        mtime_ns: ns(stat.stx_mtime.tv_sec, stat.stx_mtime.tv_nsec as i64),
        ctime_ns: ns(stat.stx_ctime.tv_sec, stat.stx_ctime.tv_nsec as i64),
    })
}

#[cfg(target_os = "macos")]
fn stat_info(stat: rustix::fs::Stat) -> Info {
    Info {
        dev: stat.st_dev as u64,
        ino: stat.st_ino,
        mode: stat.st_mode as u32,
        size: stat.st_size as u64,
        mtime_ns: ns(stat.st_mtime, stat.st_mtime_nsec),
        ctime_ns: ns(stat.st_ctime, stat.st_ctime_nsec),
    }
}

/// Stats `name` below `dir` without following a link.
pub fn stat_at(dir: BorrowedFd<'_>, name: &OsStr) -> rustix::io::Result<Info> {
    #[cfg(target_os = "linux")]
    return info_at(dir, name, AtFlags::empty());
    #[cfg(target_os = "macos")]
    return rustix::fs::statat(dir, name, AtFlags::SYMLINK_NOFOLLOW).map(stat_info);
}

/// Stats the open descriptor `fd`.
pub fn stat_fd(fd: BorrowedFd<'_>) -> rustix::io::Result<Info> {
    #[cfg(target_os = "linux")]
    return info_at(fd, OsStr::new(""), AtFlags::EMPTY_PATH);
    #[cfg(target_os = "macos")]
    return rustix::fs::fstat(fd).map(stat_info);
}

/// The entries of the open folder `fd`, `.` and `..` left out.
pub fn names(fd: BorrowedFd<'_>) -> rustix::io::Result<Vec<Vec<u8>>> {
    let mut dir = Dir::read_from(fd)?;
    let mut out = Vec::new();
    while let Some(entry) = dir.read() {
        let name = entry?.file_name().to_bytes().to_vec();
        if name != b"." && name != b".." {
            out.push(name);
        }
    }
    Ok(out)
}

/// `parent/name`, or `name` at the root.
pub fn join(parent: &str, name: &str) -> String {
    if parent.is_empty() {
        name.to_owned()
    } else {
        format!("{parent}/{name}")
    }
}

/// `(parent, name)` of a root-relative path.
pub fn split(path: &str) -> (&str, &str) {
    path.rsplit_once('/').unwrap_or(("", path))
}

/// A replica root, open by descriptor and pinned to its identity.
pub struct Tree {
    pub path: PathBuf,
    pub fd: OwnedFd,
    pub dev: u64,
    pub ino: u64,
}

impl Tree {
    /// Opens `path`. With `expected`, refuses a root that is missing or no
    /// longer the same folder as `swapped_root`.
    pub fn open(path: &Path, expected: Option<(u64, u64)>) -> Result<Self> {
        let fd = match rustix::fs::openat(CWD, path, dir_flags(), Mode::empty()) {
            Ok(fd) => fd,
            Err(errno) if expected.is_some() && no_entry(errno) => {
                return Err(Failure::new(
                    "swapped_root",
                    "Replica root is missing or replaced",
                ));
            }
            Err(Errno::NOTDIR | Errno::LOOP) => {
                return Err(Failure::new(
                    "unexpected_tree",
                    "Replica root is not a directory",
                ));
            }
            Err(errno) => return Err(errno.into()),
        };
        let info = stat_fd(fd.as_fd())?;
        if expected.is_some_and(|id| id != info.id()) {
            return Err(Failure::new(
                "swapped_root",
                "Replica root identity changed",
            ));
        }
        Ok(Self {
            path: path.to_owned(),
            fd,
            dev: info.dev,
            ino: info.ino,
        })
    }

    pub fn id(&self) -> (u64, u64) {
        (self.dev, self.ino)
    }

    /// Confirms the root path still names the folder held open.
    pub fn verify(&self) -> Result<()> {
        match stat_at(CWD, self.path.as_os_str()) {
            Ok(info) if info.id() == self.id() => Ok(()),
            Ok(_) => Err(Failure::new(
                "swapped_root",
                "Replica root identity changed",
            )),
            Err(errno) if no_entry(errno) => {
                Err(Failure::new("swapped_root", "Replica root is missing"))
            }
            Err(errno) => Err(errno.into()),
        }
    }

    pub fn check_device(&self, info: Info) -> Result<Info> {
        if info.dev != self.dev {
            return Err(Failure::new(
                "device_crossing",
                "Replica crosses a filesystem boundary",
            ));
        }
        Ok(info)
    }

    /// Opens the folder at root-relative `path` one component at a time.
    pub fn directory(&self, path: &str) -> Result<OwnedFd> {
        self.directory_with(path, |_, _, _| Ok(()))
    }

    /// As [`Tree::directory`], calling `before` with each parent and child
    /// name before it opens the child.
    pub fn directory_with(
        &self,
        path: &str,
        before: impl FnMut(BorrowedFd<'_>, &str, &str) -> Result<()>,
    ) -> Result<OwnedFd> {
        self.try_directory_with(path, before)?
            .ok_or_else(|| Failure::new("io", format!("Replica folder {path:?} is missing")))
    }

    fn try_directory_with(
        &self,
        path: &str,
        mut before: impl FnMut(BorrowedFd<'_>, &str, &str) -> Result<()>,
    ) -> Result<Option<OwnedFd>> {
        let mut fd = rustix::io::dup(&self.fd)?;
        if path.is_empty() {
            return Ok(Some(fd));
        }
        let mut end = 0;
        for part in path.split('/') {
            end += part.len();
            before(fd.as_fd(), part, &path[..end])?;
            let child = match rustix::fs::openat(&fd, part, dir_flags(), Mode::empty()) {
                Ok(child) => child,
                Err(errno) if no_entry(errno) => return Ok(None),
                Err(errno) => return Err(errno.into()),
            };
            self.check_device(stat_fd(child.as_fd())?)?;
            fd = child;
            end += 1;
        }
        Ok(Some(fd))
    }

    /// Removes the root folder and everything below it. Each folder is
    /// opened by descriptor without following links, and one on another
    /// filesystem is refused as `device_crossing`, so the removal never
    /// leaves the replica. A folder its owner cannot read or write is
    /// widened first.
    /// A root that is no longer this folder is left in place.
    pub fn remove(self) -> Result<()> {
        self.remove_below(self.fd.as_fd())?;
        self.verify()?;
        match rustix::fs::unlinkat(CWD, self.path.as_path(), AtFlags::REMOVEDIR) {
            Ok(()) => Ok(()),
            Err(errno) if no_entry(errno) => Ok(()),
            Err(errno) => Err(errno.into()),
        }
    }

    fn remove_below(&self, dir: BorrowedFd<'_>) -> Result<()> {
        let perm = stat_fd(dir)?.perm();
        if perm & 0o700 != 0o700 {
            rustix::fs::fchmod(dir, Mode::from_raw_mode((perm | 0o700) as _))?;
        }
        for name in names(dir)? {
            let name = OsStr::from_bytes(&name);
            let info = match stat_at(dir, name) {
                Ok(info) => self.check_device(info)?,
                Err(errno) if no_entry(errno) => continue,
                Err(errno) => return Err(errno.into()),
            };
            let flags = if info.kind() == Kind::Directory {
                let open = || rustix::fs::openat(dir, name, dir_flags(), Mode::empty());
                let child = match open() {
                    Err(Errno::ACCESS) => {
                        let widened = Mode::from_raw_mode((info.perm() | 0o700) as _);
                        rustix::fs::chmodat(dir, name, widened, AtFlags::empty())?;
                        open()
                    }
                    opened => opened,
                };
                let child = match child {
                    Ok(child) => child,
                    Err(errno) if no_entry(errno) => continue,
                    Err(errno) => return Err(errno.into()),
                };
                self.check_device(stat_fd(child.as_fd())?)?;
                self.remove_below(child.as_fd())?;
                AtFlags::REMOVEDIR
            } else {
                AtFlags::empty()
            };
            match rustix::fs::unlinkat(dir, name, flags) {
                Ok(()) => {}
                Err(errno) if errno == Errno::NOENT => {}
                Err(errno) => return Err(errno.into()),
            }
        }
        Ok(())
    }

    /// The entry at root-relative `path`, `None` when it is not there.
    pub fn info(&self, path: &str) -> Result<Option<Info>> {
        let (parent, name) = split(path);
        let Some(fd) = self.try_directory_with(parent, |_, _, _| Ok(()))? else {
            return Ok(None);
        };
        match stat_at(fd.as_fd(), OsStr::new(name)) {
            Ok(info) => self.check_device(info).map(Some),
            Err(errno) if no_entry(errno) => Ok(None),
            Err(errno) => Err(errno.into()),
        }
    }
}
