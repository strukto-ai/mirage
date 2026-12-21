//! unzip as UnZip 6.00 runs it, as mirage models it: list (`-l`, `-v`,
//! zipinfo's `-Z`), test (`-t`), pipe (`-p` or `-c`) or extract, over the members
//! the filespecs and `-x` leave.

use std::collections::HashSet;

use serde::Deserialize;

use super::format::{
    ARCHIVE, Decoded, Decoder, Directory, END_SEARCH, Entry, Fault, Spool, WINDOW, padded, say,
    wildcard,
};
use super::listing::{self, Letters, Rows};
use crate::request::{Opening, Reply, Request, bytes, failed, failure_text};
use crate::task::{File, Host};

const NO_END: &str = "  End-of-central-directory signature not found.  Either this file is not
  a zipfile, or it constitutes one disk of a multi-part archive.  In the
  latter case the central directory and zipfile comment will be found on
  the last disk(s) of this archive.\n";
const CORRUPT: &str = "error [{}]:  start of central directory not found;
  zipfile corrupt.
  (please check that you have transferred or created the zipfile in the
  appropriate BINARY mode and that you have compiled UnZip properly)\n";
const REPLACE: &str = "replace {}? [y]es, [n]o, [A]ll, [N]one, [r]ename: ";
const REPLACE_EOF: &str = " NULL\n(EOF or read error, treating as \"[N]one\" ...)\n";
const SKIPPED_DOTDOT: &str = "warning:  skipped \"../\" path component(s) in {}\n";
/// An archive name that stands there but will not open, and why.
const CANNOT_OPEN: &str = "error:  cannot open zipfile [ {} ]\n        {}\n";
const NO_ARCHIVE_EXIT: i32 = 9;
const CORRUPT_EXIT: i32 = 3;
const WARN_EXIT: i32 = 1;
/// An unmatched filespec, or a filter that leaves nothing.
const NO_MATCH_EXIT: i32 = 11;
/// A member's data that does not decode or check.
const ERROR_EXIT: i32 = 2;
/// A member that needs a password, which mirage cannot ask for.
const PASSWORD_EXIT: i32 = 5;
/// Members skipped for their method, and nothing worse.
const SKIPPED_EXIT: i32 = 81;
/// A member that could not be written.
const CREATE_EXIT: i32 = 50;
/// A directory of a member's chain that could not be made.
const CHECKDIR_EXIT: i32 = 2;
/// The made-by host Info-ZIP records for a Unix system, whose entries carry
/// permission bits in the external attributes' high half.
const UNIX_HOST: u8 = 3;
/// Where an answer to the replace prompt is read from.
const STDIN: u32 = 1;

/// The archive as typed and as the listings name it, the filespecs, `-d`
/// as typed and the directory extraction lands in, and the letters.
#[derive(Deserialize, Default)]
#[serde(default, deny_unknown_fields)]
pub(super) struct Config {
    #[serde(deserialize_with = "crate::latin1")]
    archive: Vec<u8>,
    #[serde(deserialize_with = "crate::latin1_list")]
    members: Vec<Vec<u8>>,
    #[serde(deserialize_with = "crate::latin1_list")]
    excludes: Vec<Vec<u8>>,
    #[serde(deserialize_with = "crate::latin1_opt")]
    dest: Option<Vec<u8>>,
    #[serde(deserialize_with = "crate::latin1")]
    base: Vec<u8>,
    l: bool,
    v: bool,
    t: bool,
    p: bool,
    c: bool,
    #[serde(rename = "Z")]
    zipinfo: bool,
    #[serde(rename = "1")]
    names: bool,
    #[serde(rename = "2")]
    names_headers: bool,
    s: bool,
    m: bool,
    h: bool,
    /// How many times -q was given: once drops the `Archive:` line and
    /// the comments, twice the listings' header and totals and -t's summary.
    q: u8,
    o: bool,
    n: bool,
    /// -j: every member lands by its last name alone.
    j: bool,
    /// -u: only what is new or newer. -f: only what is there and older.
    u: bool,
    f: bool,
    /// -z: the archive's comment and nothing else.
    z: bool,
    /// -C: filespecs match without regard to case.
    #[serde(rename = "C")]
    ignore_case: bool,
    /// -a: normalize text members' line endings; twice, every member's.
    a: u8,
    /// -L: names from uppercase systems lowered; twice, every name.
    #[serde(rename = "L")]
    lower: u8,
    /// Entries by their places in the directory, a window at a time, each
    /// frame a tag (0 a window, 1 the entry decoded whole, 2 it did not)
    /// and its four-byte little-endian length: how a host reads an archive
    /// it holds, its directory read once.
    picks: Option<Vec<usize>>,
    /// Every entry's stored name behind its two-byte little-endian length,
    /// in directory order: how a host lists an archive it holds.
    index: bool,
    versioned_archive_size: Option<u64>,
}

impl Config {
    fn pipe(&self) -> bool {
        self.p || self.c
    }

    fn lists(&self) -> bool {
        (self.l || self.v) && !(self.t || self.pipe())
    }

    fn filtered(&self) -> bool {
        !self.members.is_empty() || !self.excludes.is_empty()
    }

    /// zipinfo's rows, header and totals.
    fn layout(&self) -> (Rows, bool, bool) {
        let letters = Letters {
            names: self.names,
            names_headers: self.names_headers,
            long: self.l,
            medium: self.m,
            short: self.s,
            header: self.h,
            totals: self.t,
        };
        listing::layout(letters, self.filtered())
    }

    /// Whether an `Archive:` line opens the run, and whether what goes
    /// wrong opening the archive is said on stdout: -t's, and zipinfo's
    /// header and totals.
    fn report(&self) -> (bool, bool) {
        if self.zipinfo {
            let (_, header, totals) = self.layout();
            return (header, totals);
        }
        (self.q == 0 && !self.p, self.t)
    }
}

/// Info-ZIP's refusal of an archive that opened but is none, and its exit:
/// the archive named where no `Archive:` line came first, and the names
/// tried as typed.
fn refusal(config: &Config, typed: &[u8], archive_line: bool, fault: &Fault) -> (Vec<u8>, i32) {
    let archive = config.archive.as_slice();
    if !matches!(fault, Fault::NoEnd) {
        return (say(CORRUPT, &[archive]), CORRUPT_EXIT);
    }
    let mut text = if config.zipinfo || !archive_line {
        say("[{}]\n", &[archive])
    } else {
        Vec::new()
    };
    text.extend_from_slice(NO_END.as_bytes());
    if !config.p {
        let prog: &[u8] = if config.zipinfo { b"zipinfo" } else { b"unzip" };
        let indent = vec![b' '; prog.len() + 3];
        text.extend(say(
            "{}:  cannot find zipfile directory in one of {} or\n{}{}.zip, and cannot find {}.ZIP, period.\n",
            &[prog, typed, &indent, typed, typed],
        ));
    }
    (text, NO_ARCHIVE_EXIT)
}

/// The entries the filespecs and `-x` leave, and the patterns of each
/// that matched nothing. Each entry is charged to the first filespec that
/// matches it, so one shadowed by an earlier spec matches nothing; an
/// entry a filespec chose still counts for it when `-x` then drops it.
fn select<'e>(
    entries: &'e [Entry],
    members: &[Vec<u8>],
    excludes: &[Vec<u8>],
    ignore_case: bool,
) -> (Vec<&'e Entry>, Vec<u8>, bool) {
    let mut hit = vec![false; members.len()];
    let mut excluded = vec![false; excludes.len()];
    let first = |specs: &[Vec<u8>], name: &[u8]| {
        specs.iter().position(|p| {
            if ignore_case {
                wildcard(&p.to_ascii_lowercase(), &name.to_ascii_lowercase(), true)
            } else {
                wildcard(p, name, true)
            }
        })
    };
    let mut selected = Vec::new();
    for entry in entries {
        if !members.is_empty() {
            let Some(at) = first(members, &entry.name) else {
                continue;
            };
            hit[at] = true;
        }
        match first(excludes, &entry.name) {
            Some(at) => excluded[at] = true,
            None => selected.push(entry),
        }
    }
    let unmatched = hit.contains(&false);
    let mut cautions = Vec::new();
    for (spec, _) in members.iter().zip(hit).filter(|(_, hit)| !hit) {
        cautions.extend(say("caution: filename not matched:  {}\n", &[spec]));
    }
    for (spec, _) in excludes.iter().zip(excluded).filter(|(_, hit)| !hit) {
        cautions.extend(say(
            "caution: excluded filename not matched:  {}\n",
            &[spec],
        ));
    }
    (selected, cautions, unmatched)
}

/// A mapped name: empty, `.` and `..` directory components dropped, a
/// final `.` or `..` made `_` or `__`, so no name climbs out of the root;
/// whether a `..` was dropped.
fn map_name(name: &[u8]) -> (Vec<u8>, bool) {
    let directory = name.ends_with(b"/");
    let body = name.strip_suffix(b"/").unwrap_or(name);
    let parts: Vec<&[u8]> = body.split(|&b| b == b'/').collect();
    let mut kept: Vec<&[u8]> = Vec::new();
    let mut skipped = false;
    for (index, &part) in parts.iter().enumerate() {
        let last = index == parts.len() - 1 && !directory;
        match part {
            b"" => {}
            b"." | b".." if !last => skipped |= part == b"..",
            b"." => kept.push(b"_"),
            b".." => kept.push(b"__"),
            _ => kept.push(part),
        }
    }
    let mut mapped = kept.join(&b'/');
    if directory && !mapped.is_empty() {
        mapped.push(b'/');
    }
    (mapped, skipped)
}

/// An answer as Info-ZIP echoes one it refuses.
fn response(answer: &[u8]) -> Vec<u8> {
    if answer.is_empty() {
        return b"{ENTER}".to_vec();
    }
    let mut out = Vec::new();
    for &byte in answer {
        match byte {
            0x7F => out.extend_from_slice(b"^?"),
            0..=0x1F => out.extend_from_slice(&[b'^', byte + 64]),
            _ => out.push(byte),
        }
    }
    out
}

fn parent(path: &[u8]) -> &[u8] {
    path.iter()
        .rposition(|&b| b == b'/')
        .map_or(b"", |at| &path[..at])
}

fn after_slashes(path: &[u8]) -> &[u8] {
    &path[path.iter().position(|&b| b != b'/').unwrap_or(path.len())..]
}

/// Whose words a member's damage is told in: `-q`'s, which `-p` shares,
/// `-t`'s testing line, or what follows extraction's line.
#[derive(Clone, Copy, PartialEq, Eq)]
enum Voice {
    Quiet,
    Testing,
    Extracting,
}

/// What a member's damage says, naming it as Info-ZIP does: by member
/// name, or by the path extraction gave it.
fn damage(named: &[u8], expected: u32, verdict: &Decoded, voice: Voice) -> Vec<u8> {
    let name = padded(named, 22);
    let invalid = "  error:  invalid compressed data to {}";
    match verdict {
        Decoded::Sound => Vec::new(),
        Decoded::BadCrc(found) => {
            let crc = format!("bad CRC {found:08x}  (should be {expected:08x})\n");
            match voice {
                Voice::Quiet => say("{}  {}", &[&name, crc.as_bytes()]),
                Voice::Testing => say("    testing: {}   {}", &[&name, crc.as_bytes()]),
                Voice::Extracting => say(" {}", &[crc.as_bytes()]),
            }
        }
        Decoded::Invalid(verb) => {
            let invalid = say(invalid, &[verb.as_bytes()]);
            match voice {
                Voice::Quiet => say("{} {}\n", &[&invalid, named]),
                Voice::Testing => say("    testing: {}  \n{}\n", &[&name, &invalid]),
                Voice::Extracting => say("\n{}\n", &[&invalid]),
            }
        }
    }
}

struct Run<'h> {
    host: &'h Host,
    config: Config,
    spool: Spool<'h>,
    /// The worst a member's data came to, kept apart from the mode's own
    /// status: skipped methods count only when nothing else went wrong.
    damage: i32,
    skipped: usize,
}

impl Run<'_> {
    fn damaged(&mut self, status: i32) {
        self.damage = self.damage.max(status);
    }

    /// Info-ZIP's warning for a stored member whose two sizes disagree;
    /// the compressed size is the one read.
    fn sized(&mut self, entry: &Entry) -> Vec<u8> {
        if entry.method != 0 || entry.size == entry.csize {
            return Vec::new();
        }
        self.damaged(WARN_EXIT);
        let (size, csize) = (entry.size.to_string(), entry.csize.to_string());
        let warning = "{}:  ucsize {} <> csize {} for STORED entry\n         continuing with \"compressed\" size value\n";
        say(warning, &[&entry.name, size.as_bytes(), csize.as_bytes()])
    }

    /// Whether Info-ZIP skips this member, and what it says: a method
    /// mirage does not decode (in silence under `quiet`), or a password it
    /// cannot ask for.
    fn skips(&mut self, entry: &Entry, quiet: bool) -> Option<Vec<u8>> {
        let reason = if entry.flags & 1 != 0 {
            self.damaged(PASSWORD_EXIT);
            return Some(say(
                "   skipping: {}  unable to get password\n",
                &[&padded(&entry.name, 22)],
            ));
        } else if Decoder::new(entry).is_some() {
            return None;
        } else {
            match entry.method {
                2..=5 => "`reduce' method not supported".to_owned(),
                7 => "`tokenize' method not supported".to_owned(),
                10 => "`DCL implode' method not supported".to_owned(),
                14 => "`LZMA' method not supported".to_owned(),
                18 => "`IBM/Terse' method not supported".to_owned(),
                19 => "`IBM LZ77' method not supported".to_owned(),
                97 => "`WavPack' method not supported".to_owned(),
                98 => "`PPMd' method not supported".to_owned(),
                method => format!("unsupported compression method {method}"),
            }
        };
        self.skipped += 1;
        let shown = padded(&entry.name, 22);
        Some(if quiet {
            Vec::new()
        } else {
            say("   skipping: {}  {}\n", &[&shown, reason.as_bytes()])
        })
    }

    /// Info-ZIP's line for a member whose local header is not where the
    /// directory says, which it skips as an error.
    async fn misplaced(&mut self, entry: &Entry) -> Option<Vec<u8>> {
        if let Ok(Some(_)) = self.spool.data_start(entry).await {
            return None;
        }
        self.damaged(ERROR_EXIT);
        let (number, offset) = (entry.number.to_string(), entry.local.to_string());
        let line = "file #{}:  bad zipfile offset (local header sig):  {}\n";
        Some(say(line, &[number.as_bytes(), offset.as_bytes()]))
    }

    /// Decode an entry's data, handing `sink` each window.
    async fn decode<S: Sink>(&mut self, entry: &Entry, sink: &mut S) -> Decoded {
        let unreadable = Decoded::Invalid("inflate");
        let Some(mut decoder) = Decoder::new(entry) else {
            return unreadable;
        };
        let Ok(Some(start)) = self.spool.data_start(entry).await else {
            return unreadable;
        };
        let (mut at, end) = (start, start.saturating_add(entry.csize));
        let mut window = Vec::new();
        while at < end {
            let Ok(chunk) = self.spool.window(at, (end - at).min(WINDOW as u64)).await else {
                return unreadable;
            };
            if chunk.is_empty() {
                break;
            }
            at += chunk.len() as u64;
            let mut rest = chunk.as_slice();
            loop {
                rest = &rest[decoder.step(rest, &mut window)..];
                if !window.is_empty() && !sink.take(self.host, &mut window).await {
                    return Decoded::Sound;
                }
                if rest.is_empty() && !decoder.pending() {
                    break;
                }
            }
        }
        decoder.finish()
    }

    async fn output(&mut self, entry: &Entry, file: Option<&mut File>) -> Decoded {
        let mut sink = Output {
            file,
            convert: self.config.a >= 2 || (self.config.a == 1 && entry.internal & 1 != 0),
            previous_cr: false,
        };
        self.decode(entry, &mut sink).await
    }

    fn progress(&self, entry: &Entry, shown: &[u8]) {
        let verb: &[u8] = match entry.method {
            0 => b" extracting",
            12 => b" bunzipping",
            _ => b"  inflating",
        };
        let tag: &[u8] = match (self.config.a, entry.internal & 1) {
            (1, _) if entry.csize == 0 => b"[empty] ",
            (1, 1) => b"[text]  ",
            (1, _) => b"[binary]",
            _ => b"",
        };
        self.host
            .print(&say("{}: {}  {}\n", &[verb, &padded(shown, 22), tag]));
    }
}

/// Where a member's decoded bytes go; false stops the member.
trait Sink {
    async fn take(&mut self, host: &Host, window: &mut [u8]) -> bool;
}

/// `-t`: nowhere, the host given its turn after each window.
struct Discard;

impl Sink for Discard {
    async fn take(&mut self, host: &Host, _: &mut [u8]) -> bool {
        host.pause().await;
        true
    }
}

/// A host's pick: each window framed, the host taking it before the next.
struct Frames;

impl Sink for Frames {
    async fn take(&mut self, host: &Host, window: &mut [u8]) -> bool {
        host.print(&[0]);
        host.print(&(window.len() as u32).to_le_bytes());
        host.print(window);
        host.pause().await;
        true
    }
}

/// A file or stdout. A CR emits LF immediately, even at the end of a
/// window. Only the LF that follows a CR needs to be skipped.
struct Output<'f> {
    file: Option<&'f mut File>,
    convert: bool,
    previous_cr: bool,
}

impl Sink for Output<'_> {
    async fn take(&mut self, host: &Host, window: &mut [u8]) -> bool {
        let mut len = window.len();
        if self.convert {
            len = 0;
            for i in 0..window.len() {
                let byte = window[i];
                if byte != b'\n' || !self.previous_cr {
                    window[len] = if byte == b'\r' { b'\n' } else { byte };
                    len += 1;
                }
                self.previous_cr = byte == b'\r';
            }
            if len == 0 {
                return true;
            }
        }
        let window = &window[..len];
        if let Some(file) = &mut self.file {
            return file.take(host, window).await;
        }
        host.print(window);
        host.pause().await;
        true
    }
}

/// A DOS date and time as seconds since the epoch.
fn dos_epoch(date: u16, time: u16) -> i128 {
    let (year, month, day) = (
        1980 + i128::from(date >> 9),
        i128::from((date >> 5) & 15),
        i128::from(date & 31),
    );
    crate::utils::calendar::days(year, month, day) * 86_400
        + i128::from(time >> 11) * 3600
        + i128::from((time >> 5) & 63) * 60
        + i128::from((time & 31) * 2)
}

/// The permission bits an entry made on a Unix system records, setuid,
/// setgid and sticky dropped, as Info-ZIP's unzip drops them without -K.
fn unix_mode(entry: &Entry) -> Option<u32> {
    let mode = entry.external >> 16;
    (entry.host() == UNIX_HOST && mode & 0o170000 != 0).then_some(mode & 0o777)
}

/// Give an extracted path the mode and time its entry records: the
/// extended timestamp when there is one, else the DOS time, which is the
/// local time it was stored in. One the host refuses leaves the path as it
/// landed, as Info-ZIP's unzip does.
async fn restamp(host: &Host, path: &[u8], entry: &Entry) {
    if let Some(mode) = unix_mode(entry) {
        let path = path.to_vec();
        host.ask(Request::Chmod { path, mode }).await;
    }
    let (mtime, local) = match entry.utc {
        Some(utc) => (utc, false),
        None => (dos_epoch(entry.date, entry.time) as i64, true),
    };
    let path = path.to_vec();
    host.ask(Request::Utime { path, mtime, local }).await;
}

/// Each entry's extended timestamp on the session's wall clock, which
/// Info-ZIP's listings show in place of the DOS stamp; none for an entry
/// without one, or when `shown` says no time is listed.
async fn walls_of(host: &Host, entries: &[&Entry], shown: bool) -> Vec<Option<i64>> {
    let times: Vec<i64> = entries.iter().filter_map(|entry| entry.utc).collect();
    if !shown || times.is_empty() {
        return vec![None; entries.len()];
    }
    let (reply, _) = host.ask(Request::Walls { times }).await;
    let mut walls = reply.walls.into_iter();
    entries
        .iter()
        .map(|entry| entry.utc.and_then(|_| walls.next()))
        .collect()
}

/// Say `text` on stdout or stderr.
fn tell(host: &Host, stdout: bool, text: &[u8]) {
    if stdout {
        host.print(text);
    } else {
        host.warn(text);
    }
}

/// Try the typed name first, then the two suffixes UnZip accepts.
/// Once a range opens, every remaining window must use the same version.
async fn open<'h>(
    host: &'h Host,
    config: &Config,
    stdout: bool,
) -> Result<(Vec<u8>, Spool<'h>), Option<Vec<u8>>> {
    let ranged = config.versioned_archive_size.filter(|&size| {
        size > END_SEARCH && config.lists() && !config.index && config.picks.is_none()
    });
    for (at, suffix) in [&b""[..], b".zip", b".ZIP"].into_iter().enumerate() {
        let name = [config.archive.as_slice(), suffix].concat();
        let reply = if let Some(size) = ranged.filter(|_| at == 0) {
            match Spool::ranged(host, name.clone(), size).await {
                Ok(spool) => return Ok((name, spool)),
                Err(reply) if reply.names(&["EIO"]) => {
                    return Err(Some(read_failure(&name, &reply)));
                }
                Err(reply) => *reply,
            }
        } else {
            let opening = if at == 0 {
                Opening::Operand(1)
            } else {
                Opening::AsOperand
            };
            let open = (name.clone(), opening);
            let (reply, _) = host
                .ask(Request::Fill {
                    spool: ARCHIVE,
                    open,
                })
                .await;
            if !failed(&reply) {
                return Ok((name, Spool::new(host, ARCHIVE, reply.size)));
            }
            reply
        };
        if reply.names(&["ENOENT", "ENOTDIR", "EISDIR"]) {
            continue;
        }
        if reply.errno.is_none() {
            return Err(Some(read_failure(&name, &reply)));
        }
        let why = failure_text(&reply);
        tell(host, stdout, &say(CANNOT_OPEN, &[&name, &why]));
    }
    Err(None)
}

impl Config {
    /// A run that tests `archive` and says nothing unless it finds damage.
    pub(super) fn testing(archive: &[u8]) -> Config {
        Config {
            archive: archive.to_vec(),
            t: true,
            q: 2,
            ..Config::default()
        }
    }
}

pub(super) async fn run(host: Host, mut config: Config) -> i32 {
    let (archive_line, stdout) = config.report();
    let typed = config.archive.clone();
    let mut spool = match open(&host, &config, stdout).await {
        Ok((name, spool)) => {
            config.archive = name;
            spool
        }
        Err(Some(text)) => {
            host.warn(&text);
            return NO_ARCHIVE_EXIT;
        }
        Err(None) => {
            // -p opens its archive in silence.
            if !config.p {
                let prog: &[u8] = if config.zipinfo { b"zipinfo" } else { b"unzip" };
                let line = "{}:  cannot find or open {}, {}.zip or {}.ZIP.\n";
                tell(&host, stdout, &say(line, &[prog, &typed, &typed, &typed]));
            }
            return NO_ARCHIVE_EXIT;
        }
    };
    let size = spool.size;
    let directory = match spool.directory(false).await {
        Ok(directory) => directory,
        Err(Fault::Read(text)) => {
            host.warn(&say("unzip: {}: {}\n", &[&config.archive, &text]));
            return NO_ARCHIVE_EXIT;
        }
        Err(fault) => {
            // zipinfo's header counts what the end record claims.
            match fault {
                Fault::Corrupt(count) if config.zipinfo && archive_line => {
                    let mut out = Vec::new();
                    listing::header(&config.archive, b"", size, count, &mut out);
                    host.print(&out);
                }
                _ if archive_line => host.print(&say("Archive:  {}\n", &[&config.archive])),
                _ => {}
            }
            let (text, status) = refusal(&config, &typed, archive_line, &fault);
            tell(&host, stdout, &text);
            return status;
        }
    };
    // A mode that writes nothing says so about -d first.
    if config.o && config.n {
        host.warn(b"caution:  both -n and -o specified; ignoring -o\n");
    }
    if config.dest.is_some()
        && (config.zipinfo || config.t || config.pipe() || config.l || config.v)
    {
        host.warn(b"caution:  not extracting; -d ignored\n");
    }
    // Bytes before the archive, or missing from it, shift every offset:
    // a warning, on stdout under -t, and the run goes on.
    let archive = config.archive.as_slice();
    let (mut warning, floor) = match directory.slack {
        0 => (Vec::new(), 0),
        slack if slack < 0 => (
            say(
                "error [{}]:  missing {} bytes in zipfile\n  (attempting to process anyway)\n",
                &[archive, (-slack).to_string().as_bytes()],
            ),
            2,
        ),
        slack => (
            say(
                "warning [{}]:  {} extra byte{} at beginning or within zipfile\n  (attempting to process anyway)\n",
                &[
                    archive,
                    slack.to_string().as_bytes(),
                    if slack == 1 { b"" } else { b"s" },
                ],
            ),
            WARN_EXIT,
        ),
    };
    // zipinfo says it under its header instead.
    if directory.misplaced && !config.zipinfo {
        warning.splice(0..0, stray_locator(&config));
    }
    if !stdout {
        host.warn(&warning);
    }
    let mut run = Run {
        host: &host,
        config,
        spool,
        damage: 0,
        skipped: 0,
    };
    let warning = if stdout { warning } else { Vec::new() };
    let status = mode(&mut run, &directory, warning).await;
    match (status.max(floor).max(run.damage), run.skipped) {
        (0, 0) => 0,
        (0, _) => SKIPPED_EXIT,
        (worst, _) => worst,
    }
}

/// UnZip's complaint about a ZIP64 locator that points at no record,
/// behind the archive's name where no `Archive:` line comes first.
fn stray_locator(config: &Config) -> Vec<u8> {
    let mut text = if config.zipinfo || config.q > 0 || config.p {
        say("[{}]\n", &[&config.archive])
    } else {
        Vec::new()
    };
    text.extend_from_slice(
        b"error: End-of-centdir-64 signature not where expected (prepended bytes?)\n  (attempting to process anyway)\n",
    );
    text
}

fn read_failure(archive: &[u8], reply: &Reply) -> Vec<u8> {
    match &reply.line {
        Some(text) => bytes(text),
        None => say("unzip: {}: {}\n", &[archive, &failure_text(reply)]),
    }
}

/// The `Archive:` line and the archive's comment that open every mode
/// but -p and zipinfo, unless -q.
fn opening(config: &Config, comment: &[u8]) -> Vec<u8> {
    let mut out = Vec::new();
    if config.q == 0 && !config.p {
        out = say("Archive:  {}\n", &[&config.archive]);
        listing::comment(comment, &mut out);
    }
    out
}

/// An archive of no entries, which every mode but zipinfo reports in a
/// warning, exiting 1.
fn empty(run: &Run<'_>, directory: &Directory, warning: Vec<u8>) -> i32 {
    let config = &run.config;
    let mut out = opening(config, &directory.comment);
    out.extend(warning);
    run.host.print(&out);
    let text = say("warning [{}]:  zipfile is empty\n", &[&config.archive]);
    tell(run.host, config.report().1, &text);
    WARN_EXIT
}

/// One mode over the opened archive. Every filespec and `-x` pattern that
/// matched nothing is reported, and a filter that leaves nothing exits 11.
async fn mode(run: &mut Run<'_>, directory: &Directory, warning: Vec<u8>) -> i32 {
    if run.config.index {
        for entry in &directory.entries {
            run.host.print(&entry.record[28..30]);
            run.host.print(entry.stored());
        }
        return 0;
    }
    if let Some(picks) = run.config.picks.clone() {
        for at in picks {
            let sound = match directory.entries.get(at) {
                Some(entry) => matches!(run.decode(entry, &mut Frames).await, Decoded::Sound),
                None => false,
            };
            run.host.print(&[if sound { 1 } else { 2 }, 0, 0, 0, 0]);
        }
        return 0;
    }
    let config = &run.config;
    if directory.entries.is_empty() && !config.zipinfo {
        return empty(run, directory, warning);
    }
    if config.z {
        let mut out = Vec::new();
        if config.q == 0 {
            out.extend(say("Archive:  {}\n", &[&config.archive]));
        }
        listing::comment(&directory.comment, &mut out);
        run.host.print(&out);
        return 0;
    }
    let (selected, cautions, unmatched) = select(
        &directory.entries,
        &config.members,
        &config.excludes,
        config.ignore_case,
    );
    let filtered = config.filtered();
    let nothing = if filtered && selected.is_empty() {
        NO_MATCH_EXIT
    } else {
        0
    };
    let mut out = Vec::new();
    if config.zipinfo {
        let (rows, header, totals) = config.layout();
        let stray = if directory.misplaced {
            stray_locator(config)
        } else {
            Vec::new()
        };
        if header {
            let count = directory.entries.len() as u64;
            listing::header(&config.archive, &stray, run.spool.size, count, &mut out);
        } else {
            run.host.warn(&stray);
        }
        out.extend(warning);
        if directory.entries.is_empty() {
            out.extend_from_slice(b"Empty zipfile.\n");
            run.host.print(&out);
            return WARN_EXIT;
        }
        let walls = walls_of(
            run.host,
            &selected,
            rows != Rows::None && rows != Rows::Names,
        )
        .await;
        for (entry, wall) in selected.iter().zip(walls) {
            match rows {
                Rows::None => {}
                Rows::Names => out.extend(say("{}\n", &[&entry.name])),
                rows => listing::row(entry, wall, rows, &mut out),
            }
        }
        if totals {
            listing::totals(&selected, &mut out);
        }
        run.host.print(&out);
        run.host.warn(&cautions);
        return nothing;
    }
    // -l lists only when neither -t nor -p asks for another mode, and -v
    // widens it into the verbose table; neither prints a caution.
    if config.lists() {
        out.extend(opening(config, &directory.comment));
        let walls = walls_of(run.host, &selected, true).await;
        listing::list(&selected, &walls, config.q, config.v, &mut out);
        run.host.print(&out);
        return nothing;
    }
    let mut opened = opening(config, &directory.comment);
    if config.t {
        opened.extend(warning);
        return test(run, &selected, unmatched, cautions, opened).await;
    }
    let status = if unmatched { NO_MATCH_EXIT } else { nothing };
    if !config.pipe() {
        return extract(run, &selected, status, &cautions, &opened).await;
    }
    run.host.print(&opened);
    for entry in selected {
        pipe(run, entry).await;
    }
    run.host.warn(&cautions);
    status
}

/// `-t`, after `opened`: an unmatched filespec ends the test before any
/// member is read, and -qq drops the summary.
async fn test(
    run: &mut Run<'_>,
    selected: &[&Entry],
    unmatched: bool,
    cautions: Vec<u8>,
    opened: Vec<u8>,
) -> i32 {
    let archive = run.config.archive.clone();
    let quiet = run.config.q > 0;
    let summary = run.config.q < 2;
    let filtered = run.config.filtered();
    run.host.print(&opened);
    if unmatched || (filtered && selected.is_empty()) {
        run.host.print(&cautions);
        if summary {
            run.host.print(&say(
                if unmatched {
                    "At least one error was detected in {}.\n"
                } else {
                    "Caution:  zero files tested in {}.\n"
                },
                &[&archive],
            ));
        }
        return NO_MATCH_EXIT;
    }
    let mut tested = 0;
    let mut out = Vec::new();
    for entry in selected {
        if let Some(text) = run.misplaced(entry).await {
            out.extend(text);
            continue;
        }
        let verdict = if entry.is_dir() {
            Decoded::Sound
        } else if let Some(text) = run.skips(entry, quiet) {
            out.extend(text);
            continue;
        } else {
            out.extend(run.sized(entry));
            run.decode(entry, &mut Discard).await
        };
        tested += 1;
        match verdict {
            Decoded::Sound if !quiet => {
                out.extend(say("    testing: {}   OK\n", &[&padded(&entry.name, 22)]));
            }
            Decoded::Sound => {}
            _ => {
                run.damaged(ERROR_EXIT);
                let voice = if quiet { Voice::Quiet } else { Voice::Testing };
                out.extend(damage(&entry.name, entry.crc, &verdict, voice));
            }
        }
    }
    let skipped = run.skipped;
    out.extend(cautions);
    if !summary {
        run.host.print(&out);
        return 0;
    }
    out.extend(if run.damage > WARN_EXIT {
        say("At least one error was detected in {}.\n", &[&archive])
    } else if run.damage == WARN_EXIT {
        say(
            "At least one warning-error was detected in {}.\n",
            &[&archive],
        )
    } else if tested == 0 {
        say("Caution:  zero files tested in {}.\n", &[&archive])
    } else if filtered || skipped > 0 {
        let plural: &[u8] = if tested == 1 { b"" } else { b"s" };
        let count = tested.to_string();
        say(
            "No errors detected in {} for the {} file{} tested.\n",
            &[&archive, count.as_bytes(), plural],
        )
    } else {
        say(
            "No errors detected in compressed data of {}.\n",
            &[&archive],
        )
    });
    if skipped > 0 {
        let plural: &[u8] = if skipped == 1 { b"" } else { b"s" };
        let count = skipped.to_string();
        out.extend(say(
            "{} file{} skipped because of unsupported compression or encoding.\n",
            &[count.as_bytes(), plural],
        ));
    }
    run.host.print(&out);
    0
}

/// `-p`: one member's bytes to the output; what went wrong on stderr in
/// `-q`'s words.
async fn pipe(run: &mut Run<'_>, entry: &Entry) {
    let quiet = run.config.p || run.config.q > 0;
    if quiet && entry.is_dir() {
        return;
    }
    if let Some(text) = run.misplaced(entry).await {
        run.host.warn(&text);
        return;
    }
    if let Some(text) = run.skips(entry, quiet) {
        run.host.warn(&text);
        return;
    }
    let warning = run.sized(entry);
    run.host.warn(&warning);
    if !quiet {
        run.progress(entry, &entry.name);
    }
    let verdict = run.output(entry, None).await;
    if !quiet {
        run.host.print(b"\n");
    }
    if !matches!(verdict, Decoded::Sound) {
        run.damaged(ERROR_EXIT);
        run.host
            .warn(&damage(&entry.name, entry.crc, &verdict, Voice::Quiet));
    }
}

/// Extraction's state: the directories made, the files written, the
/// replace prompt's standing answers and its input.
struct Extract {
    base: Vec<u8>,
    typed: Vec<u8>,
    made: HashSet<Vec<u8>>,
    written: HashSet<Vec<u8>>,
    replace_all: bool,
    skip_all: bool,
    answers: Vec<u8>,
    answered: bool,
    ended: bool,
    checkdir_failed: bool,
    create_failed: bool,
    /// The run's status before a checkdir or create failure overrides it.
    code: i32,
}

impl Extract {
    fn raise(&mut self, status: i32) {
        self.code = self.code.max(status);
    }

    /// A path as the listing spells it: under `-d` as typed, else bare.
    fn shown(&self, path: &[u8]) -> Vec<u8> {
        let rel = after_slashes(path.get(self.base.len()..).unwrap_or_default());
        if self.typed.is_empty() {
            return rel.to_vec();
        }
        let typed = self.typed.as_slice();
        let end = typed.len() - typed.iter().rev().take_while(|&&b| b == b'/').count();
        say("{}/{}", &[&typed[..end], rel])
    }

    /// The next line of the replace prompt's input, without its newline;
    /// None once it is used up.
    async fn answer(&mut self, host: &Host) -> Option<Vec<u8>> {
        loop {
            if let Some(at) = self.answers.iter().position(|&b| b == b'\n') {
                let mut answer: Vec<u8> = self.answers.drain(..=at).collect();
                answer.pop();
                return Some(answer);
            }
            if self.ended {
                return (!self.answers.is_empty()).then(|| std::mem::take(&mut self.answers));
            }
            let open = (!std::mem::replace(&mut self.answered, true))
                .then(|| (b"-".to_vec(), Opening::Name));
            let (fd, least) = (STDIN, 0);
            let (reply, data) = host.ask(Request::Read { fd, open, least }).await;
            self.ended = reply.end || failed(&reply);
            self.answers.extend_from_slice(&data);
        }
    }

    /// Where a file entry goes when a file may hold its name: Info-ZIP asks
    /// first, unless `-o` or an `A` said to replace and `-n` or an `N` said
    /// never to; the end of input answers `N`; `r` names another file under
    /// the root, asked about in its turn.
    async fn destination(&mut self, run: &mut Run<'_>, mut path: Vec<u8>) -> Option<Vec<u8>> {
        let host = run.host;
        loop {
            // Two members can map to one path, so what this run wrote counts
            // as there without a stat.
            if self.replace_all
                || (!self.written.contains(&path) && host.stat(&path).await.is_none())
            {
                return Some(path);
            }
            if self.skip_all {
                return None;
            }
            let prompt = say(REPLACE, &[&self.shown(&path)]);
            let Some(answer) = self.answer(host).await else {
                host.warn(&[prompt.as_slice(), REPLACE_EOF.as_bytes()].concat());
                self.skip_all = true;
                self.raise(WARN_EXIT);
                return None;
            };
            host.warn(&prompt);
            match answer.first() {
                Some(b'y' | b'Y') => return Some(path),
                Some(b'n') => return None,
                Some(b'A') => {
                    self.replace_all = true;
                    return Some(path);
                }
                Some(b'N') => {
                    self.skip_all = true;
                    return None;
                }
                Some(b'r' | b'R') => {
                    let mut name = Some(Vec::new());
                    while name.as_ref().is_some_and(Vec::is_empty) {
                        host.warn(b"new name: ");
                        name = self.answer(host).await;
                    }
                    // Info-ZIP puts an absolute new name under the working
                    // directory; here every name stays under the root.
                    let Some(typed) = name else {
                        continue;
                    };
                    let (renamed, skipped) = map_name(after_slashes(&typed));
                    if skipped {
                        self.raise(WARN_EXIT);
                        if run.config.q == 0 {
                            host.print(&say(SKIPPED_DOTDOT, &[&typed]));
                        }
                    }
                    if !renamed.is_empty() && !renamed.ends_with(b"/") {
                        path = say("{}/{}", &[&self.base, &renamed]);
                    }
                }
                _ => host.warn(&say(
                    "error:  invalid response [{}]\n",
                    &[&response(&answer)],
                )),
            }
        }
    }

    /// Info-ZIP's report of a chain it could not make: the first level
    /// below the root that is a file, or the level whose mkdir failed.
    async fn checkdir(
        &mut self,
        host: &Host,
        chain: &[u8],
        failure: (Vec<u8>, Vec<u8>),
        member: &[u8],
    ) {
        self.checkdir_failed = true;
        let mut level = self.base.clone();
        let mut blocker = None;
        for part in chain
            .get(level.len()..)
            .unwrap_or_default()
            .split(|&b| b == b'/')
            .filter(|p| !p.is_empty())
        {
            level.push(b'/');
            level.extend_from_slice(part);
            match host.stat(&level).await.as_deref() {
                Some("dir") => continue,
                Some(_) => blocker = Some(level),
                None => {}
            }
            break;
        }
        let tail = say("                 unable to process {}.\n", &[member]);
        let (level, text) = failure;
        host.warn(&match blocker {
            Some(blocker) => say(
                "checkdir error:  {} exists but is not directory\n{}",
                &[&self.shown(&blocker), &tail],
            ),
            None => say(
                "checkdir error:  cannot create {}\n                 {}\n{}",
                &[&self.shown(&level), &text, &tail],
            ),
        });
    }
}

async fn extract(
    run: &mut Run<'_>,
    selected: &[&Entry],
    status: i32,
    cautions: &[u8],
    opened: &[u8],
) -> i32 {
    let host = run.host;
    let config = &run.config;
    let quiet = config.q > 0;
    let (junk, lower, update, freshen) = (config.j, config.lower, config.u, config.f);
    let mut state = Extract {
        base: config.base.clone(),
        typed: config.dest.clone().unwrap_or_default(),
        made: HashSet::new(),
        written: HashSet::new(),
        replace_all: config.o && !config.n,
        skip_all: config.n,
        answers: Vec::new(),
        answered: false,
        ended: false,
        checkdir_failed: false,
        create_failed: false,
        code: status,
    };
    host.print(opened);
    if config.dest.is_some() {
        let base = state.base.clone();
        if let Err((_, text)) = host.ensure(&mut state.made, &base).await {
            let line = "checkdir:  cannot create extraction directory: {}\n           {}\n";
            host.warn(&say(line, &[&state.typed, &text]));
            return CHECKDIR_EXIT;
        }
    }
    let mut dirs: Vec<(Vec<u8>, &Entry)> = Vec::new();
    for entry in selected {
        if let Some(text) = run.misplaced(entry).await {
            host.warn(&text);
            continue;
        }
        let name = after_slashes(&entry.name);
        if name.len() < entry.name.len() {
            host.warn(&say(
                "warning:  stripped absolute path spec from {}\n",
                &[&entry.name],
            ));
            state.raise(WARN_EXIT);
        }
        let (mapped, skipped) = map_name(name);
        if skipped {
            state.raise(WARN_EXIT);
            if !quiet {
                host.print(&say(SKIPPED_DOTDOT, &[name]));
            }
        }
        if junk && entry.is_dir() {
            continue;
        }
        let mapped = if junk {
            let start = mapped
                .iter()
                .rposition(|&b| b == b'/')
                .map_or(0, |at| at + 1);
            mapped[start..].to_vec()
        } else {
            mapped
        };
        let mapped = if lower >= 2 || (lower == 1 && entry.host() == 0) {
            mapped.to_ascii_lowercase()
        } else {
            mapped
        };
        if mapped.is_empty() {
            if !name.ends_with(b"/") {
                host.warn(b"mapname:  conversion of  failed\n");
                state.raise(2);
            }
            continue;
        }
        let out_path = say(
            "{}/{}",
            &[&state.base, mapped.strip_suffix(b"/").unwrap_or(&mapped)],
        );
        let is_dir = entry.is_dir();
        let chain = if is_dir {
            out_path.clone()
        } else {
            parent(&out_path).to_vec()
        };
        if is_dir && freshen {
            continue;
        }
        if !is_dir && (update || freshen) {
            // A DOS time is the wall clock it was stored at, so it is
            // weighed against the file's wall clock, a UTC one against UTC.
            let stored = entry
                .utc
                .map_or_else(|| dos_epoch(entry.date, entry.time), i128::from);
            match host.stat_time(&out_path).await {
                None if freshen => continue,
                Some((_, stamp)) => {
                    let held = if entry.utc.is_some() {
                        stamp.utc
                    } else {
                        stamp.wall.or(stamp.utc)
                    };
                    if held.is_some_and(|held| stored <= i128::from(held)) {
                        continue;
                    }
                }
                _ => {}
            }
        }
        // A directory entry is the only record an empty directory leaves.
        let existed = is_dir && host.stat(&out_path).await.is_some();
        if !chain.is_empty() {
            if let Err(failure) = host.ensure(&mut state.made, &chain).await {
                state.checkdir(host, &chain, failure, &entry.name).await;
                continue;
            }
        }
        if is_dir {
            if !quiet && !existed {
                host.print(&say("   creating: {}/\n", &[&state.shown(&out_path)]));
            }
            dirs.push((out_path, entry));
            continue;
        }
        if let Some(text) = run.skips(entry, quiet) {
            host.warn(&text);
            continue;
        }
        let Some(target) = state.destination(run, out_path.clone()).await else {
            continue;
        };
        let renamed_dir = parent(&target).to_vec();
        if target != out_path && renamed_dir != chain {
            if let Err(failure) = host.ensure(&mut state.made, &renamed_dir).await {
                state
                    .checkdir(host, &renamed_dir, failure, &entry.name)
                    .await;
                continue;
            }
        }
        let mut file = File::new(target.clone());
        let warning = run.sized(entry);
        host.warn(&warning);
        let verdict = run.output(entry, Some(&mut file)).await;
        if file.failed.is_none() {
            file.close(host).await;
        }
        let shown = state.shown(&target);
        if let Some(text) = &file.failed {
            // -o unlinks a file already there before it writes, so a refusal
            // of that is its own verb.
            let verb: &[u8] = if host.stat(&target).await.is_some() {
                b"delete old"
            } else {
                b"create"
            };
            state.create_failed = true;
            host.warn(&say(
                "error:  cannot {} {}\n        {}\n",
                &[verb, &shown, text],
            ));
            continue;
        }
        restamp(host, &target, entry).await;
        state.written.insert(target);
        if !quiet {
            run.progress(entry, &shown);
        }
        if !matches!(verdict, Decoded::Sound) {
            run.damaged(ERROR_EXIT);
            let voice = if quiet {
                Voice::Quiet
            } else {
                Voice::Extracting
            };
            host.warn(&damage(&shown, entry.crc, &verdict, voice));
        }
    }
    dirs.sort_by_key(|(path, _)| std::cmp::Reverse(path.iter().filter(|&&b| b == b'/').count()));
    for (path, entry) in dirs {
        restamp(host, &path, entry).await;
    }
    host.warn(cautions);
    if state.create_failed {
        CREATE_EXIT
    } else if state.checkdir_failed {
        CHECKDIR_EXIT
    } else {
        state.code
    }
}
