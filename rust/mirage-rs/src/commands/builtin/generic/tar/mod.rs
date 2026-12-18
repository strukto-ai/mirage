//! tar as GNU tar 1.35 runs it, as mirage models it from GNU's manual and
//! its pinned output: create (`-c`), list (`-t`) or extract (`-x`), plain
//! or through gzip, bzip2 or xz. Each run is one async task over its host:
//! the archive streams through as it is read or written, its compressor
//! runs in process, and every member is read and every file written
//! through the host. The host walks `-c`'s operands and checks every `-C`;
//! this names, encodes, decodes and words the rest.

mod create;
mod header;
mod options;
mod read;
pub(crate) mod stream;
#[cfg(test)]
mod tests;
mod transform;
mod update;

use std::sync::Mutex;

use serde::Deserialize;

use self::options::{Overwrites, Owner};
use self::transform::{Scope, Transforms};

use crate::Stream;
use crate::request::{Opening, Reply, Request, failed, failure_text};
use crate::task::Host;

const FATAL: &str = "tar: Error is not recoverable: exiting now";
const TRAILER: &str = "tar: Exiting with failure status due to previous errors";
/// The status of a run that failed, and of a compressor child that could
/// not open its archive.
const FAILED: i32 = 2;
/// How much of an input one request reads.
const READ: u64 = 256 * 1024;
/// How much output gathers before it goes to the host.
const WINDOW: usize = 256 * 1024;

/// One `--exclude` or `-X` pattern and how it matches.
#[derive(Deserialize, Clone, Default)]
#[serde(default, deny_unknown_fields)]
struct Exclusion {
    #[serde(deserialize_with = "crate::latin1")]
    pattern: Vec<u8>,
    anchored: bool,
    wildcards: bool,
}

#[derive(Deserialize, Clone, Copy, PartialEq, Eq, Default)]
#[serde(rename_all = "snake_case")]
enum Mode {
    #[default]
    Create,
    List,
    Extract,
    Append,
    Update,
    Delete,
    /// `-d`: each member against what stands where it would be extracted.
    Diff,
    /// `-A`: other archives' blocks added to this one.
    Catenate,
}

#[derive(Deserialize, Clone, Copy, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
enum Codec {
    Gzip,
    Bzip2,
    Xz,
}

impl Codec {
    fn format(self) -> &'static str {
        match self {
            Codec::Gzip => "gzip",
            Codec::Bzip2 => "bzip2",
            Codec::Xz => "xz",
        }
    }

    /// The codec whose magic starts `data`.
    fn sniff(data: &[u8]) -> Option<Codec> {
        [Codec::Gzip, Codec::Bzip2, Codec::Xz]
            .into_iter()
            .find(|codec| data.starts_with(codec.magic()))
    }

    fn magic(self) -> &'static [u8] {
        match self {
            Codec::Gzip => b"\x1f\x8b",
            Codec::Bzip2 => b"BZh",
            Codec::Xz => b"\xfd7zXZ\0",
        }
    }

    /// The option that names it.
    fn letter(self) -> &'static str {
        match self {
            Codec::Gzip => "-z",
            Codec::Bzip2 => "-j",
            Codec::Xz => "-J",
        }
    }

    /// The codec stream mirage-rs runs for it.
    fn open(self, operation: &str) -> Box<dyn Stream> {
        let config = format!(
            r#"{{"operation":"{operation}","format":"{}"}}"#,
            self.format()
        );
        crate::utils::compress::open(config.as_bytes()).expect("a codec opens")
    }
}

/// What `-c` stores for one entry the host's walk planned.
#[derive(Deserialize, Default)]
#[serde(default, deny_unknown_fields)]
struct Entry {
    #[serde(deserialize_with = "crate::latin1")]
    name: Vec<u8>,
    kind: Planned,
    /// Where its bytes are read, and which host operand that is.
    #[serde(deserialize_with = "crate::latin1_opt")]
    path: Option<Vec<u8>>,
    operand: usize,
    #[serde(deserialize_with = "crate::latin1")]
    target: Vec<u8>,
    /// The path as its operand spelled it, which a diagnostic names.
    #[serde(deserialize_with = "crate::latin1")]
    spelled: Vec<u8>,
    #[serde(deserialize_with = "crate::saturating_u64_opt")]
    size: Option<u64>,
    /// Its modification time and permission bits, when the walk read them.
    mtime: Option<i64>,
    mode: Option<u32>,
}

#[derive(Deserialize, Clone, Copy, PartialEq, Eq, Default)]
#[serde(rename_all = "snake_case")]
enum Planned {
    #[default]
    File,
    Dir,
    Link,
}

/// The run: its mode, the archive as typed and where `-c` writes it, the
/// compressor, and per mode what the host decided before it began.
#[derive(Deserialize, Default)]
#[serde(default, deny_unknown_fields)]
struct Config {
    mode: Mode,
    #[serde(deserialize_with = "crate::latin1")]
    archive: Vec<u8>,
    #[serde(deserialize_with = "crate::latin1")]
    output: Vec<u8>,
    /// Why the archive's name opens nothing, when the walk already refused
    /// it (the empty name, a link loop).
    #[serde(deserialize_with = "crate::latin1_opt")]
    unopened: Option<Vec<u8>>,
    codec: Option<Codec>,
    /// An optional host budget for decoded archive bytes, including metadata.
    #[serde(deserialize_with = "crate::saturating_u64_opt")]
    max_decoded_bytes: Option<u64>,
    verbose: bool,
    /// -vv: `-c` lists each member in a listing's long row.
    long: bool,
    /// A missing archive may be a directory a backend keys no file for.
    probe: bool,
    #[serde(deserialize_with = "crate::latin1_list")]
    selectors: Vec<Vec<u8>>,
    /// Which selectors name a member alone and nothing under it, each typed
    /// after a `--no-recursion`; none when every one reaches below itself.
    exact: Vec<bool>,
    /// A command line's main operations, --strip-components and -f as
    /// typed, `[name, text]` in the order typed; absent for a run no line
    /// typed.
    typed: Option<Vec<(String, String)>>,
    /// The last --strip-components, read.
    #[serde(skip)]
    strip: usize,
    #[serde(skip)]
    overwrites: Overwrites,
    #[serde(skip)]
    owner: Option<Owner>,
    #[serde(skip)]
    group: Option<Owner>,
    #[serde(skip)]
    transforms: Mutex<Transforms>,
    /// The last --one-top-level, its folder named.
    #[serde(skip)]
    top: Option<Vec<u8>>,
    /// -P: names are stored and used as they are.
    absolute: bool,
    /// -p: an extracted file takes its member's permission bits.
    preserve: bool,
    /// -m: an extracted entry keeps the time it lands at, not its member's.
    touch: bool,
    /// -h: `-d` holds a member to what a link in its place leads to.
    dereference: bool,
    /// The host's umask, which -x without -p applies to a member's mode.
    umask: Option<u32>,
    /// --numeric-owner: ids in a listing, none but ids in a new header.
    numeric: bool,
    /// --mtime: the time every new member records.
    mtime: Option<i64>,
    /// What a listing or an extraction leaves out.
    exclusions: Vec<Exclusion>,
    /// --wildcards or --no-wildcards, when typed.
    wildcards: Option<bool>,
    /// --no-anchored: a selector may start after any slash.
    unanchored: bool,
    /// The run stops before it writes a member, its archive left empty.
    abandon: bool,
    /// The program `-a` would run and mirage does not have.
    unavailable: Option<String>,
    to_stdout: bool,
    /// Where extraction lands.
    #[serde(deserialize_with = "crate::latin1")]
    base: Vec<u8>,
    /// The lines a `-C` the host could not enter ends the run with, once a
    /// member is selected.
    #[serde(deserialize_with = "crate::latin1_list")]
    refusal: Vec<Vec<u8>>,
    members: Vec<Entry>,
    /// `-A`'s operands as typed, each an archive whose blocks are added;
    /// the host reads the first as its operand 2.
    #[serde(deserialize_with = "crate::latin1_list")]
    archives: Vec<Vec<u8>>,
    /// Where each of them stands, for a stat.
    #[serde(deserialize_with = "crate::latin1_list")]
    places: Vec<Vec<u8>>,
    /// What the host's walk said, and the status it came to. A run that
    /// writes no member has none of a walk's, only what reading the `-T`
    /// lists said, which goes first.
    #[serde(deserialize_with = "crate::latin1_list")]
    notices: Vec<Vec<u8>>,
    /// For each notice, how many members the walk had planned when it
    /// said it; a notice without one goes before the first member.
    placed: Vec<usize>,
    status: i32,
}

impl Config {
    /// `name` as `--transform` leaves it.
    fn transformed(&self, name: &[u8], scope: Scope) -> Vec<u8> {
        let mut transforms = self.transforms.lock().expect("one run at a time");
        if transforms.is_empty() {
            name.to_vec()
        } else {
            transforms.apply(name, scope)
        }
    }
}

/// Lines as a diagnostic block, each ended by a newline.
fn lines<T: AsRef<[u8]>>(lines: &[T]) -> Vec<u8> {
    lines
        .iter()
        .flat_map(|line| [line.as_ref(), b"\n"].concat())
        .collect()
}

/// A name as GNU's `escape` quoting style shows it in a UTF-8 locale: C
/// escapes and backslashes doubled, a byte that is not UTF-8 in octal, and
/// of the rest only the C1 controls and the line and paragraph separators
/// escaped, a byte of their UTF-8 at a time.
fn escaped(name: &[u8]) -> Vec<u8> {
    let mut out = Vec::new();
    let mut rest = name;
    while !rest.is_empty() {
        let (valid, bad) = match std::str::from_utf8(rest) {
            Ok(text) => (text, 0),
            Err(err) => (
                std::str::from_utf8(&rest[..err.valid_up_to()]).unwrap_or_default(),
                err.error_len().unwrap_or(rest.len() - err.valid_up_to()),
            ),
        };
        for c in valid.chars() {
            match c {
                '\\' => out.extend_from_slice(b"\\\\"),
                '\x07' => out.extend_from_slice(b"\\a"),
                '\x08' => out.extend_from_slice(b"\\b"),
                '\t' => out.extend_from_slice(b"\\t"),
                '\n' => out.extend_from_slice(b"\\n"),
                '\x0b' => out.extend_from_slice(b"\\v"),
                '\x0c' => out.extend_from_slice(b"\\f"),
                '\r' => out.extend_from_slice(b"\\r"),
                '\0'..='\x1f' | '\x7f' | '\u{80}'..='\u{9f}' | '\u{2028}' | '\u{2029}' => {
                    for byte in c.to_string().bytes() {
                        out.extend(format!("\\{byte:03o}").bytes());
                    }
                }
                _ => out.extend_from_slice(c.to_string().as_bytes()),
            }
        }
        let start = valid.len();
        for &byte in &rest[start..start + bad] {
            out.extend(format!("\\{byte:03o}").bytes());
        }
        rest = &rest[start + bad..];
    }
    out
}

/// The run's lines for an archive it cannot open or read: GNU opens the
/// archive before anything else, and a directory opens and then fails the
/// first read. With a compressor the archive is opened by tar's child,
/// which names itself on each of its lines; a reading child has already
/// spawned the compressor, which meets an empty pipe and says so, unless
/// the name was missing (tar 1.35, gzip 1.13, xz 5.4).
fn open_failure(config: &Config, reply: &Reply, reading: bool) -> Vec<u8> {
    let who = if config.codec.is_some() {
        "tar (child)"
    } else {
        "tar"
    };
    let (name, text) = (&config.archive, failure_text(reply));
    let mut out = Vec::new();
    if reading && reply.names(&["EISDIR"]) {
        out.extend(
            [
                who.as_bytes(),
                b": ",
                name,
                b": Cannot read: ",
                &text,
                b"\n",
            ]
            .concat(),
        );
        out.extend(format!("{who}: At beginning of tape, quitting now\n").bytes());
    } else {
        out.extend(
            [
                who.as_bytes(),
                b": ",
                name,
                b": Cannot open: ",
                &text,
                b"\n",
            ]
            .concat(),
        );
    }
    out.extend(format!("{who}{}\n", &FATAL[3..]).bytes());
    if let Some(codec) = config.codec {
        if reading && !reply.names(&["ENOENT"]) {
            out.extend_from_slice(match codec {
                Codec::Gzip => b"\ngzip: stdin: unexpected end of file\n",
                Codec::Xz => b"xz: (stdin): File format not recognized\n",
                Codec::Bzip2 => b"",
            });
        }
        out.extend(format!("tar: Child returned status {FAILED}\n{FATAL}\n").bytes());
    }
    out
}

/// A host read of input `fd`, opening it with `open` first: its bytes,
/// whether they are the input's last, and the file's length where the
/// read opened a range of it; or the host's failure.
async fn read(
    host: &Host,
    fd: u32,
    open: Option<(Vec<u8>, Opening)>,
) -> Result<(Vec<u8>, bool, Option<u64>), Box<Reply>> {
    read_least(host, fd, open, READ).await
}

/// `read`, the host gathering at least `least` bytes for the reply.
async fn read_least(
    host: &Host,
    fd: u32,
    open: Option<(Vec<u8>, Opening)>,
    least: u64,
) -> Result<(Vec<u8>, bool, Option<u64>), Box<Reply>> {
    let (reply, data) = host.ask(Request::Read { fd, open, least }).await;
    if failed(&reply) {
        return Err(Box::new(reply));
    }
    Ok((data, reply.end, reply.skipped.map(|_| reply.size)))
}

/// The most a codec stream takes a feed.
pub(super) const FEED: usize = 16 * 1024;

/// `name` without its trailing slashes.
pub(super) fn trimmed(name: &[u8]) -> &[u8] {
    &name[..name.len() - name.iter().rev().take_while(|&&b| b == b'/').count()]
}
