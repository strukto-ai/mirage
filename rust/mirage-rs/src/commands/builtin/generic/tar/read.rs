//! `-t` and `-x`: the archive read a block at a time as GNU tar reads it.
//! A zero block ends it, and a second one is looked for after it; a block
//! that is no header is skipped past, with one line per run of them, to the
//! next header; a member whose data runs out ends it. Meta headers (GNU long
//! names, pax records) shape the member after them.

use std::collections::{BTreeMap, HashMap, HashSet, VecDeque};

use serde::Deserialize;

use super::create::Output;
use super::header::{self, BLOCK, Block, Kind, Member, Pax, Rows, padding};
use super::options::Overwrites;
use super::transform::Scope;
use super::{
    Codec, Config, Exclusion, FAILED, FATAL, FEED, Mode, READ, TRAILER, WINDOW, escaped, lines,
    open_failure, read, read_least, trimmed,
};
use crate::constants::MAX_LINKS;
use crate::request::{Opening, Reply, Request};
use crate::task::{File, Host};
use crate::utils::glob::CompiledGlob;
use crate::{Stream, latin1_bytes};

/// The archive's input.
const ARCHIVE: u32 = 1;
/// The input of the file `-d` reads beside a member.
const COMPARED: u32 = 2;
const NOT_TAR: &str = "tar: This does not look like a tar archive";
const SKIPPING: &str = "tar: Skipping to next header";
const UNEXPECTED_EOF: &str = "tar: Unexpected EOF in archive";
const MEMORY_EXHAUSTED: &str = "tar: memory exhausted";
/// The most data of one meta header a run holds: past it the run ends as
/// tar does when it cannot allocate the header.
#[cfg(not(test))]
pub(super) const MAX_META: u64 = 1 << 30;
#[cfg(test)]
pub(super) const MAX_META: u64 = 1 << 20;
/// The most zeros a run writes into sparse members' holes, which no host
/// write skips: a hole past it fails its member as tar's write past a
/// file size limit does, and the run reads on.
#[cfg(not(test))]
const MAX_ZEROS: u64 = 1 << 30;
#[cfg(test)]
const MAX_ZEROS: u64 = 1 << 20;

/// The mode the host makes a file it is asked to write with, and a directory
/// it is asked to make; an extracted entry wanting it needs no chmod.
const FRESH_FILE: u32 = 0o644;
const FRESH_DIR: u32 = 0o755;

/// What a compressor's stream reports, of which tar reads the failure.
#[derive(Deserialize)]
struct Report {
    failure: Option<Failure>,
}

/// A compressor's failure as its stream reports it.
#[derive(Deserialize)]
struct Failure {
    reasons: Vec<String>,
    exit_code: i32,
}

impl Failure {
    /// Whether the compressor only warned, and tar reads on.
    fn warned(&self) -> bool {
        self.exit_code == 0
    }

    /// The compressor's lines, its input named as stdin.
    fn lines(&self) -> Vec<u8> {
        self.reasons
            .iter()
            .flat_map(|reason| format!("{}\n", reason.replace("{}", "stdin")).into_bytes())
            .collect()
    }
}

/// The least a skip passes over beyond the bytes in hand for the archive
/// to be opened again past it rather than read through: about one read
/// of an object store, below which reading on costs no more.
const SEEK_PAST: u64 = 64 * 1024;

/// The archive's bytes as the host sends them.
pub(super) struct Raw<'h> {
    host: &'h Host,
    fd: u32,
    open: Option<(Vec<u8>, Opening)>,
    /// The operand the input reads and its place among the host's, which a
    /// read further on opens again; none for standard input.
    again: Option<(Vec<u8>, usize)>,
    /// The archive's length, where the host opened it as a range and so
    /// can open it again past what a skip passes over.
    length: Option<u64>,
    data: Vec<u8>,
    used: usize,
    ended: bool,
    /// The host's failure to read the archive.
    pub(super) error: Option<Reply>,
}

impl<'h> Raw<'h> {
    pub(super) fn new(host: &'h Host, open: (Vec<u8>, Opening)) -> Raw<'h> {
        let again = match open.1 {
            Opening::Operand(place) | Opening::Range(place, ..) => Some((open.0.clone(), place)),
            _ => None,
        };
        Raw {
            host,
            fd: ARCHIVE,
            open: Some(open),
            again,
            length: None,
            data: Vec::new(),
            used: 0,
            ended: false,
            error: None,
        }
    }

    /// Another of the host's operands, read on an input of its own: the
    /// one at `place` among them, the archive being the first.
    pub(super) fn operand(host: &'h Host, name: &[u8], place: usize) -> Raw<'h> {
        Raw {
            fd: place as u32,
            ..Raw::new(host, (name.to_vec(), Opening::Operand(place)))
        }
    }

    /// Let go of the input.
    pub(super) async fn close(&self) {
        self.host.ask(Request::Close { fd: self.fd }).await;
    }

    /// Open the archive again at `offset`, as a seek past what lies
    /// before it: the input in hand is let go of, and the next read opens
    /// a range of the same operand there.
    async fn reopen(&mut self, offset: u64) {
        self.close().await;
        self.open = self
            .again
            .clone()
            .map(|(name, place)| (name, Opening::Range(place, offset, None)));
        (self.data, self.used, self.ended) = (Vec::new(), 0, false);
    }

    /// The archive `config` names, its first blocks read. A backend that
    /// keys files alone has no file where a directory is, so its ENOENT
    /// there reads as EISDIR.
    pub(super) async fn archive(host: &'h Host, config: &Config) -> Raw<'h> {
        let opening = if config.archive == b"-" {
            (b"-".to_vec(), Opening::Name)
        } else {
            // A range from its start: a host that knows the file's length says
            // so, which lets a skip open it again further on.
            (config.archive.clone(), Opening::Range(1, 0, None))
        };
        let mut raw = Raw::new(host, opening);
        raw.gather(6).await;
        if let Some(reply) = &mut raw.error {
            if config.probe
                && reply.names(&["ENOENT"])
                && host.stat(&config.archive).await.as_deref() == Some("dir")
            {
                reply.error = Some("Is a directory".into());
                reply.errno = Some("EISDIR".into());
            }
        }
        raw
    }

    pub(super) fn unused(&self) -> &[u8] {
        &self.data[self.used..]
    }

    /// Read on until `want` bytes are unused or the input ends.
    pub(super) async fn gather(&mut self, want: usize) {
        if self.used > 0 && self.used * 2 >= self.data.len() {
            self.data.drain(..self.used);
            self.used = 0;
        }
        while !self.ended && self.unused().len() < want {
            // The first read of an opening asks for one window: a listing
            // reads a header there and may open the archive again further
            // on, so the rest of a larger read would go unused.
            let least = if self.open.is_some() { SEEK_PAST } else { READ };
            match read_least(self.host, self.fd, self.open.take(), least).await {
                Ok((data, end, length)) => {
                    if length.is_some() {
                        self.length = length;
                    }
                    if self.data.is_empty() {
                        self.data = data;
                    } else {
                        self.data.extend_from_slice(&data);
                    }
                    self.ended = end;
                }
                Err(reply) => {
                    self.error = Some(*reply);
                    self.ended = true;
                }
            }
        }
    }
}

/// The archive's bytes as tar reads them, decoded when compressed.
pub(super) struct Input<'h> {
    pub(super) raw: Raw<'h>,
    codec: Option<Box<dyn Stream>>,
    finished: bool,
    buf: Vec<u8>,
    at: usize,
    /// The blocks read so far.
    taken: u64,
    failure: Option<Failure>,
    remaining: Option<u64>,
    limited: bool,
    /// The zeros the run may still write into holes.
    room: u64,
    /// The last member's data met a hole past `room`.
    oversized: bool,
}

impl<'h> Input<'h> {
    /// An archive read as it stands, through no compressor.
    pub(super) fn plain(raw: Raw<'h>) -> Input<'h> {
        Input {
            raw,
            codec: None,
            finished: false,
            buf: Vec::new(),
            at: 0,
            taken: 0,
            failure: None,
            remaining: None,
            limited: false,
            room: MAX_ZEROS,
            oversized: false,
        }
    }

    /// The blocks read so far.
    pub(super) fn taken(&self) -> u64 {
        self.taken
    }

    /// The bytes left short of a whole block.
    pub(super) fn rest(&mut self) -> Vec<u8> {
        let rest = self.buf[self.at..].to_vec();
        self.at = self.buf.len();
        rest
    }

    /// A member's data and the rest of its last block, unchanged, on to
    /// `out`; false when the input ends first.
    pub(super) async fn pass(&mut self, size: u64, out: &mut Output<'_>) -> bool {
        let mut blocks = size.saturating_add(padding(size) as u64);
        while blocks > 0 {
            if !self.fill(BLOCK).await {
                return false;
            }
            let have = ((self.held() / BLOCK * BLOCK) as u64).min(blocks);
            let bytes = self.buf[self.at..self.at + have as usize].to_vec();
            out.put(&bytes).await;
            self.at += have as usize;
            self.taken += have / BLOCK as u64;
            blocks -= have;
        }
        true
    }

    fn held(&self) -> usize {
        self.buf.len() - self.at
    }

    fn account(&mut self, size: usize) -> bool {
        if let Some(remaining) = self.remaining.as_mut() {
            if size as u64 > *remaining {
                self.limited = true;
                return false;
            }
            *remaining -= size as u64;
        }
        true
    }

    /// Bring more bytes into `buf`; false at the end of the input.
    async fn more(&mut self) -> bool {
        if self.limited {
            return false;
        }
        if self.at > 0 && self.at * 2 >= self.buf.len() {
            self.buf.drain(..self.at);
            self.at = 0;
        }
        let Some(codec) = self.codec.as_mut() else {
            self.raw.gather(1).await;
            if self.raw.unused().is_empty() {
                return false;
            }
            if !self.account(self.raw.unused().len()) {
                return false;
            }
            if self.held() == 0 && self.raw.used == 0 {
                std::mem::swap(&mut self.buf, &mut self.raw.data);
                self.at = 0;
                self.raw.data.clear();
            } else {
                self.buf.extend_from_slice(self.raw.unused());
                self.raw.used = self.raw.data.len();
            }
            return true;
        };
        let before = self.buf.len();
        while self.buf.len() == before && self.failure.is_none() {
            if codec.busy() {
                codec.drain(&mut self.buf).expect("a codec drains");
            } else if !self.raw.unused().is_empty() {
                let take = self.raw.unused().len().min(FEED);
                let used = self.raw.used;
                codec
                    .feed(&self.raw.data[used..used + take], &mut self.buf)
                    .expect("a codec takes a bounded feed");
                self.raw.used += take;
            } else if !self.raw.ended {
                self.raw.gather(1).await;
            } else if !std::mem::replace(&mut self.finished, true) {
                codec.finish(&mut self.buf).expect("a codec finishes");
            } else {
                break;
            }
            if codec.status() != 0 || codec.done() {
                // A codec that ends may still have warned, as bzip2 warns of
                // trailing garbage and exits 0.
                let mut report = Vec::new();
                codec.take_stderr(&mut report);
                if !report.is_empty() {
                    let report: Report =
                        serde_json::from_slice(&report).expect("a codec reports its failure");
                    self.failure = report.failure;
                }
            }
        }
        let produced = self.buf.len() - before;
        if !self.account(produced) {
            self.buf.truncate(before);
            return false;
        }
        produced > 0
    }

    /// Whether `n` bytes are held, reading on until they are.
    async fn fill(&mut self, n: usize) -> bool {
        while self.held() < n {
            if !self.more().await {
                return false;
            }
        }
        true
    }

    /// The next whole block; none at the end of the input.
    pub(super) async fn block(&mut self) -> Option<Vec<u8>> {
        if !self.fill(BLOCK).await {
            return None;
        }
        self.at += BLOCK;
        self.taken += 1;
        Some(self.buf[self.at - BLOCK..self.at].to_vec())
    }

    /// A member's `size` bytes of data and the rest of its last block, as
    /// many whole blocks at a time as are at hand, each handed to `sink`,
    /// through `holes` for a sparse member; false when the input ends
    /// first, after the whole blocks it held.
    async fn copy(
        &mut self,
        size: u64,
        sink: &mut Sink<'_>,
        mut holes: Option<&mut Holes>,
    ) -> bool {
        let host = self.raw.host;
        let (mut left, mut blocks) = (size, size.saturating_add(padding(size) as u64));
        while blocks > 0 {
            if !self.fill(BLOCK).await {
                return false;
            }
            let have = ((self.held() / BLOCK * BLOCK) as u64).min(blocks);
            let data = have.min(left) as usize;
            let bytes = &self.buf[self.at..self.at + data];
            match holes.as_deref_mut() {
                Some(holes) => holes.take(host, sink, bytes).await,
                None => sink.take(host, bytes).await,
            }
            self.at += have as usize;
            self.taken += have / BLOCK as u64;
            (left, blocks) = (left - data as u64, blocks - have);
        }
        true
    }

    /// Pass over a member's `size` bytes of data and the rest of its last
    /// block, opening the archive again past them where it can be
    /// (`past`), as GNU's tar seeks a regular file, else reading through;
    /// false when the input ends first.
    pub(super) async fn skip(&mut self, size: u64) -> bool {
        match self.past(size) {
            Some(past) => {
                self.raw.reopen(past * BLOCK as u64).await;
                (self.buf, self.at, self.taken) = (Vec::new(), 0, past);
                true
            }
            None => self.copy(size, &mut Sink::Skip, None).await,
        }
    }

    /// The block a skip of a member's `size` bytes lands on, where the
    /// archive is opened there rather than read through: a plain archive
    /// of known length that no decode budget counts, a skip past the
    /// bytes in hand by more than `SEEK_PAST`, and a header to land on
    /// before the archive's end, so a short archive is still read through
    /// to the end it meets.
    fn past(&self, size: u64) -> Option<u64> {
        let length = self.raw.length?;
        if self.codec.is_some() || self.remaining.is_some() || self.raw.again.is_none() {
            return None;
        }
        let span = size.saturating_add(padding(size) as u64);
        let held = (self.held() + self.raw.unused().len()) as u64;
        if span <= held.saturating_add(SEEK_PAST) {
            return None;
        }
        let past = self.taken.checked_add(span / BLOCK as u64)?;
        let next = past.checked_mul(BLOCK as u64)?.checked_add(BLOCK as u64)?;
        (next <= length).then_some(past)
    }

    /// A meta header's data whole; none when the input ends first.
    pub(super) async fn whole(&mut self, size: u64) -> Option<Vec<u8>> {
        let mut data = Vec::new();
        self.copy(size, &mut Sink::Keep(&mut data), None)
            .await
            .then_some(data)
    }

    /// A member's data as the file it holds: a sparse member's runs at
    /// their offsets, with zeros before each, the file ending where the
    /// last run does.
    async fn data(&mut self, member: &Member, sink: &mut Sink<'_>) -> bool {
        let Some(sparse) = &member.sparse else {
            return self.copy(member.size, sink, None).await;
        };
        let end = sparse
            .runs
            .chunks_exact(2)
            .last()
            .map_or(0, |run| run[0] + run[1]);
        let mut holes = Holes {
            runs: sparse.runs.clone(),
            next: 0,
            left: 0,
            at: 0,
            room: self.room,
            over: false,
        };
        let whole = self.copy(member.size, sink, Some(&mut holes)).await;
        if whole {
            holes.zeros(self.raw.host, sink, end).await;
        }
        (self.room, self.oversized) = (holes.room, holes.over);
        whole
    }

    /// The runs a pax 1.0 sparse member's data starts with, as decimal
    /// lines (their count, then each offset and length) padded to a whole
    /// block, taken off its `size`; none inside when a line is no number
    /// or they run past the data, none at all when the input ends first.
    async fn runs(&mut self, size: &mut u64) -> Option<Option<Vec<u64>>> {
        let (mut numbers, mut line) = (Vec::<u64>::new(), Vec::new());
        while *size >= BLOCK as u64 {
            let block = self.block().await?;
            *size -= BLOCK as u64;
            for &byte in &block {
                if byte != b'\n' {
                    line.push(byte);
                    continue;
                }
                let number = std::str::from_utf8(&line)
                    .ok()
                    .and_then(|line| line.parse().ok());
                let Some(number) = number else {
                    return Some(None);
                };
                numbers.push(number);
                line.clear();
                let want = numbers[0].checked_mul(2).and_then(|n| n.checked_add(1));
                if want == Some(numbers.len() as u64) {
                    numbers.remove(0);
                    return Some(Some(numbers));
                }
            }
        }
        Some(None)
    }
}

/// A sparse member's data on its way to its sink: the runs it fills, each
/// an offset and a length, the bytes left of the current one, where in
/// the file it is, the zeros the run may still write and whether a hole
/// needed more.
struct Holes {
    runs: Vec<u64>,
    next: usize,
    left: u64,
    at: u64,
    room: u64,
    over: bool,
}

impl Holes {
    /// Zeros up to `end` in the file, passed over once the sink takes
    /// nothing; a hole past the room left writes none, and the sink takes
    /// nothing more.
    async fn zeros(&mut self, host: &Host, sink: &mut Sink<'_>, end: u64) {
        if !matches!(sink, Sink::Skip) && end.saturating_sub(self.at) > self.room {
            self.over = true;
            *sink = Sink::Skip;
        }
        if matches!(sink, Sink::Skip) {
            self.at = self.at.max(end);
        }
        let zeros = vec![0; end.saturating_sub(self.at).min(WINDOW as u64) as usize];
        while self.at < end {
            let n = (end - self.at).min(WINDOW as u64);
            sink.take(host, &zeros[..n as usize]).await;
            self.at += n;
            self.room -= n;
        }
    }

    /// Archived bytes, each run's after the hole before it; bytes past the
    /// last run are dropped.
    async fn take(&mut self, host: &Host, sink: &mut Sink<'_>, mut data: &[u8]) {
        while !data.is_empty() {
            if self.left == 0 {
                let Some(&[offset, length]) = self.runs.get(self.next..self.next + 2) else {
                    return;
                };
                self.next += 2;
                self.zeros(host, sink, offset).await;
                self.left = length;
                continue;
            }
            let n = self.left.min(data.len() as u64) as usize;
            sink.take(host, &data[..n]).await;
            (self.at, self.left, data) = (self.at + n as u64, self.left - n as u64, &data[n..]);
        }
    }
}

/// A member's data against a file of the host's, read beside it.
struct Compared {
    open: Option<(Vec<u8>, Opening)>,
    held: Vec<u8>,
    ended: bool,
    /// The file ended before the member's data did, or went on past it.
    uneven: bool,
    /// The two hold a different byte somewhere.
    differs: bool,
    /// Why the file could not be read.
    error: Option<Reply>,
}

impl Compared {
    fn new(path: &[u8]) -> Compared {
        Compared {
            open: Some((path.to_vec(), Opening::File)),
            held: Vec::new(),
            ended: false,
            uneven: false,
            differs: false,
            error: None,
        }
    }

    async fn more(&mut self, host: &Host) {
        match read(host, COMPARED, self.open.take()).await {
            Ok((data, end, _)) => {
                self.held = data;
                self.ended = end;
            }
            Err(reply) => {
                self.error = Some(*reply);
                self.ended = true;
            }
        }
    }

    async fn take(&mut self, host: &Host, mut data: &[u8]) {
        while !data.is_empty() && !self.uneven {
            while self.held.is_empty() && !self.ended {
                self.more(host).await;
            }
            if self.held.is_empty() {
                self.uneven = true;
                return;
            }
            let n = data.len().min(self.held.len());
            self.differs |= self.held[..n] != data[..n];
            self.held.drain(..n);
            data = &data[n..];
        }
    }

    /// See whether the file goes on past the member's data, and let go of
    /// it.
    async fn finish(&mut self, host: &Host) {
        while self.held.is_empty() && !self.ended {
            self.more(host).await;
        }
        self.uneven |= !self.held.is_empty();
        host.ask(Request::Close { fd: COMPARED }).await;
    }
}

/// Where a member's data goes.
enum Sink<'a> {
    Skip,
    Keep(&'a mut Vec<u8>),
    Print,
    File(&'a mut File),
    Compare(&'a mut Compared),
}

impl Sink<'_> {
    async fn take(&mut self, host: &Host, data: &[u8]) {
        match self {
            Sink::Skip => {}
            Sink::Keep(into) => into.extend_from_slice(data),
            Sink::Print => {
                host.print(data);
                host.pause().await;
            }
            Sink::File(file) => {
                if !file.take(host, data).await {
                    *self = Sink::Skip;
                }
            }
            Sink::Compare(compared) => compared.take(host, data).await,
        }
    }
}

/// What `--compare` calls a member: its name as the archive holds it,
/// `./` and all, past `--strip-components` of it and without its trailing
/// slashes. A member stripped away is called nothing.
fn compared(name: &[u8], strip: usize) -> &[u8] {
    let slashes = |text: &[u8]| text.iter().take_while(|&&b| b == b'/').count();
    let mut rest = trimmed(name);
    for _ in 0..strip {
        rest = &rest[slashes(rest)..];
        match rest.iter().position(|&b| b == b'/') {
            Some(at) => rest = &rest[at + 1 + slashes(&rest[at + 1..])..],
            None => return &[],
        }
    }
    rest
}

/// What GNU removes from a member's name before it uses it: everything
/// through its last `..` component, else its leading slashes.
fn prefix(name: &[u8]) -> &[u8] {
    let mut end = None;
    let mut at = 0;
    for part in name.split(|&b| b == b'/') {
        at += part.len();
        if part == b".." {
            end = Some((at + 1).min(name.len()));
        }
        at += 1;
    }
    end.map_or_else(
        || &name[..name.iter().take_while(|&&b| b == b'/').count()],
        |end| &name[..end],
    )
}

/// The operands that select members, and which of them have.
pub(super) struct Selection {
    selectors: Vec<Vec<u8>>,
    exact: Vec<bool>,
    globs: Vec<CompiledGlob>,
    wildcards: Option<bool>,
    unanchored: bool,
    found: Vec<bool>,
    left_out: Vec<(Exclusion, Option<CompiledGlob>)>,
}

fn units(text: &[u8]) -> Vec<u32> {
    text.iter().map(|&b| u32::from(b)).collect()
}

impl Selection {
    pub(super) fn new(config: &Config) -> Selection {
        let selectors = config.selectors.clone();
        let globs = if config.wildcards == Some(true) {
            selectors
                .iter()
                .map(|selector| CompiledGlob::new(units(trimmed(selector))))
                .collect()
        } else {
            Vec::new()
        };
        Selection {
            found: vec![false; selectors.len()],
            selectors,
            exact: config.exact.clone(),
            globs,
            wildcards: config.wildcards,
            unanchored: config.unanchored,
            left_out: config
                .exclusions
                .iter()
                .map(|rule| {
                    let glob = rule
                        .wildcards
                        .then(|| CompiledGlob::new(units(&rule.pattern)));
                    (rule.clone(), glob)
                })
                .collect(),
        }
    }

    /// Whether a rule takes `name`: the rule read against each run of its
    /// components, or only those from its start when anchored.
    pub(super) fn excluded(&self, name: &[u8]) -> bool {
        let name = trimmed(name);
        self.left_out.iter().any(|(rule, glob)| {
            let starts = std::iter::once(0).chain(
                name.iter()
                    .enumerate()
                    .filter(|&(_, &byte)| byte == b'/' && !rule.anchored)
                    .map(|(at, _)| at + 1),
            );
            starts.into_iter().any(|start| {
                let tail = &name[start..];
                let ends = tail
                    .iter()
                    .enumerate()
                    .filter(|&(_, &byte)| byte == b'/')
                    .map(|(at, _)| at)
                    .chain([tail.len()]);
                ends.into_iter().any(|end| match glob {
                    Some(glob) => glob.matches(&units(&tail[..end])),
                    None => tail[..end] == rule.pattern[..],
                })
            })
        })
    }

    fn same(&self, index: usize, part: &[u8]) -> bool {
        match self.globs.get(index) {
            Some(glob) => glob.matches(&units(part)),
            None => part == trimmed(&self.selectors[index]),
        }
    }

    /// Whether selector `index` names `name` or a directory above it,
    /// from its start or, unanchored, from after any slash. One typed
    /// after `--no-recursion` names `name` alone.
    fn names(&self, index: usize, name: &[u8]) -> bool {
        let alone = self.exact.get(index).copied().unwrap_or(false);
        let mut start = 0;
        loop {
            let tail = &name[start..];
            let ends = tail
                .iter()
                .enumerate()
                .filter(|(_, byte)| **byte == b'/' && !alone)
                .map(|(at, _)| at)
                .chain([tail.len()]);
            if ends.into_iter().any(|end| self.same(index, &tail[..end])) {
                return true;
            }
            if !self.unanchored {
                return false;
            }
            match tail.iter().position(|&b| b == b'/') {
                Some(at) => start += at + 1,
                None => return false,
            }
        }
    }

    /// Whether the operands select a member; the first that does is found.
    pub(super) fn hit(&mut self, name: &[u8]) -> bool {
        if self.selectors.is_empty() {
            return true;
        }
        let name = trimmed(name);
        let hit = (0..self.selectors.len()).find(|&index| self.names(index, name));
        if let Some(index) = hit {
            self.found[index] = true;
        }
        hit.is_some()
    }

    pub(super) fn misses(&self) -> Vec<Vec<u8>> {
        self.selectors
            .iter()
            .zip(&self.found)
            .filter(|(_, found)| !**found)
            .map(|(selector, _)| selector.clone())
            .collect()
    }

    /// Whether a miss should say it looked like a pattern.
    fn warns_of_patterns(&self) -> bool {
        self.wildcards.is_none()
    }
}

/// `path` with its `.` and `..` components worked out.
fn normalized(path: &[u8]) -> Vec<Vec<u8>> {
    let mut parts: Vec<Vec<u8>> = Vec::new();
    for part in path.split(|&b| b == b'/') {
        match part {
            b"" | b"." => {}
            b".." => {
                parts.pop();
            }
            other => parts.push(other.to_vec()),
        }
    }
    parts
}

/// Where `-d` looks for a name landing at `path` with these components:
/// the root for one that names the root itself, the base for one stripped
/// to nothing.
fn spot<'p>(path: &'p [u8], parts: &[Vec<u8>]) -> &'p [u8] {
    match trimmed(path) {
        [] => b"/",
        place if parts.is_empty() => place,
        _ => path,
    }
}

/// The run's state across members.
struct Run<'c, 'h> {
    config: &'c Config,
    host: &'h Host,
    /// Every stderr line so far, in the order GNU says them.
    notices: Vec<Vec<u8>>,
    /// Each prefix said removed, and from what: member names or hard
    /// link targets.
    removed: HashSet<(&'static str, Vec<u8>)>,
    selection: Selection,
    failed: bool,
    /// `-d` found a member that differs or is not there: tar's exit 1.
    differs: bool,
    rows: Rows,
    made: HashSet<Vec<u8>>,
    /// Each directory member, its mode and time given once the run ends
    /// (`settle`).
    dirs: Vec<Landed>,
    /// Each symbolic link by where it will stand, made once every member has
    /// landed (`settle`), so none is written through one. GNU tar writes
    /// through a link that stays in the extraction root.
    links: BTreeMap<Vec<u8>, Pending>,
    /// The files this run gave a mode other than `FRESH_FILE`, which a later
    /// member of the same name wanting `FRESH_FILE` must set back.
    moded: HashSet<Vec<u8>>,
}

/// A directory member extracted: where it landed, the mode and time it
/// takes once the run ends, and its name as tar shows it.
struct Landed {
    path: Vec<u8>,
    mode: Option<u32>,
    mtime: i64,
    shown: Vec<u8>,
}

/// A link waiting to be made: what it holds, its name as tar shows it, and
/// whether it can lead out of the extraction root, which no later member of
/// its name displaces, as in tar.
#[derive(Clone)]
struct Pending {
    target: Vec<u8>,
    shown: Vec<u8>,
    away: bool,
}

impl Run<'_, '_> {
    /// Whether a link waiting to be made stands above `path`.
    fn under_link(&self, path: &[u8]) -> bool {
        let mut ends = path.iter().enumerate().filter(|&(_, &b)| b == b'/');
        !self.links.is_empty() && ends.any(|(at, _)| self.links.contains_key(&path[..at]))
    }

    /// Let a member take the place of a link waiting at its path.
    fn displace(&mut self, path: &[u8]) {
        if self.links.get(path).is_some_and(|link| !link.away) {
            self.links.remove(path);
        }
    }

    /// Make a link in place of a file or a link, or of an empty directory
    /// when `over` one: whether it was made, a failure said, and nothing
    /// when a directory keeps it out.
    async fn symlink(&mut self, path: &[u8], link: &Pending, over: bool) -> Option<bool> {
        let ask = || Request::Symlink {
            path: path.to_vec(),
            target: link.target.clone(),
        };
        let (mut reply, _) = self.host.ask(ask()).await;
        if reply.names(&["EEXIST"]) {
            let path = path.to_vec();
            let clear = if over {
                Request::Rmdir { path }
            } else {
                Request::Unlink { path }
            };
            if !crate::request::failed(&self.host.ask(clear).await.0) {
                reply = self.host.ask(ask()).await.0;
            } else if !over {
                return None;
            }
        }
        let failed = crate::request::failed(&reply);
        if failed {
            let text = crate::request::failure_text(&reply);
            self.unlinked(&link.shown, b"create symlink", &link.target, &text);
        }
        Some(!failed)
    }

    fn unlinked(&mut self, shown: &[u8], verb: &[u8], target: &[u8], text: &[u8]) {
        let to = escaped(target);
        self.say(
            [
                b"tar: ",
                shown,
                b": Cannot ",
                verb,
                b" to '",
                &to,
                b"': ",
                text,
            ]
            .concat(),
        );
        self.failed = true;
    }

    /// Extract a link member at `path`: a symbolic link waits (`links`), and
    /// a hard link is a copy of the member it names.
    async fn link(&mut self, member: &Member, base: &[u8], path: Vec<u8>, shown: Vec<u8>) {
        let config = self.config;
        let hard = member.kind == Kind::Hard;
        let scope = if hard { Scope::Hard } else { Scope::Symlink };
        let target = config.transformed(&member.target, scope);
        let away = !hard
            && (target.starts_with(b"/") || target.split(|&b| b == b'/').any(|part| part == b".."));
        let verb: &[u8] = if hard {
            b"hard link"
        } else {
            b"create symlink"
        };
        if self.under_link(&path) {
            return self.unlinked(&shown, verb, &target, b"Not a directory");
        }
        let stays = self.links.get(&path).is_some_and(|link| link.away);
        if stays && away {
            return;
        }
        if config.overwrites != Overwrites::Replace && self.taken(&path).await {
            if config.overwrites == Overwrites::Keep && away {
                self.cannot(&shown, "open", b"File exists");
            } else if config.overwrites == Overwrites::Keep {
                self.unlinked(&shown, verb, &target, b"File exists");
            } else if config.verbose {
                self.say([b"tar: ", &shown[..], b": skipping existing file"].concat());
            }
            return;
        }
        let parent = path[..path.iter().rposition(|&b| b == b'/').unwrap_or(0)].to_vec();
        if !parent.is_empty() && parent != base {
            if let Err((_, text)) = self.host.ensure(&mut self.made, &parent).await {
                return self.unlinked(&shown, verb, &target, &text);
            }
        }
        if stays {
            return;
        }
        self.displace(&path);
        if !hard {
            let link = Pending {
                target,
                shown,
                away,
            };
            self.links.insert(path, link);
            return;
        }
        let named = |part: &&[u8]| !part.is_empty() && *part != b".";
        let from = if config.absolute && target.starts_with(b"/") {
            let parts = target.split(|&b| b == b'/').filter(named);
            [b"/", &parts.collect::<Vec<_>>().join(&b'/')[..]].concat()
        } else {
            let name = trimmed(&target[prefix(&target).len()..]);
            let parts = name.split(|&b| b == b'/').skip(config.strip).filter(named);
            [base, b"/", &parts.collect::<Vec<_>>().join(&b'/')[..]].concat()
        };
        if let Some(link) = self.links.get(&from).cloned() {
            self.links.insert(path, Pending { shown, ..link });
            return;
        }
        let (reply, _) = self.host.ask(Request::Copy { from, to: path }).await;
        if crate::request::failed(&reply) {
            let text = crate::request::failure_text(&reply);
            self.unlinked(&shown, verb, &target, &text);
        }
    }

    /// Give each directory member its mode once everything under it has
    /// landed, the last member of a path deciding and children before their
    /// parents, as tar does: a directory made read-only early would refuse
    /// what goes in it, and a parent closed first the change of its child.
    /// Where each directory is and each link goes is found before the first
    /// link is made, and a directory a link took the place of is left
    /// alone, so nothing goes through a link of the archive. Every link is
    /// made before the directories get their times, so making one changes
    /// no time tar set.
    async fn settle(&mut self) {
        let mut dirs = std::mem::take(&mut self.dirs);
        let (mut found, mut links) = (HashMap::new(), Vec::new());
        for (path, link) in std::mem::take(&mut self.links) {
            let (parent, name) = path.split_at(path.iter().rposition(|&b| b == b'/').unwrap_or(0));
            let place = [&self.place(&mut found, parent).await[..], name].concat();
            links.push((place, link));
        }
        if !links.is_empty() {
            for dir in &mut dirs {
                dir.path = self.place(&mut found, &dir.path).await;
            }
        }
        let mut over = Vec::new();
        for (path, link) in links {
            if self.symlink(&path, &link, false).await.is_none() {
                over.push((path, link));
            }
        }
        let mut taken = HashSet::new();
        for (path, link) in over {
            if self.symlink(&path, &link, true).await == Some(true) {
                taken.insert(path);
            }
        }
        let mut last = HashMap::new();
        for dir in dirs.into_iter().filter(|dir| !taken.contains(&dir.path)) {
            last.insert(dir.path.clone(), dir);
        }
        let mut dirs: Vec<Landed> = last.into_values().collect();
        let depth = |path: &[u8]| path.iter().filter(|&&b| b == b'/').count();
        dirs.sort_by(|a, b| {
            depth(&b.path)
                .cmp(&depth(&a.path))
                .then_with(|| a.path.cmp(&b.path))
        });
        for dir in dirs {
            if let Some(mode) = dir.mode {
                if self.config.preserve || mode != FRESH_DIR {
                    self.chmod(&dir.path, mode, &dir.shown).await;
                }
            }
            self.utime(&dir.path, dir.mtime, &dir.shown).await;
        }
    }

    fn say(&mut self, line: impl Into<Vec<u8>>) {
        self.notices.push(line.into());
    }

    /// Say that a member's hole needed more zeros than the run has left.
    fn oversized(&mut self, input: &mut Input<'_>, shown: &[u8]) {
        if std::mem::take(&mut input.oversized) {
            self.say([b"tar: ", shown, b": Cannot write: File too large"].concat());
            self.failed = true;
        }
    }

    /// Give an extracted path its member's permission bits.
    async fn chmod(&mut self, path: &[u8], mode: u32, shown: &[u8]) {
        let (path, mode) = (path.to_vec(), mode & 0o7777);
        let (reply, _) = self.host.ask(Request::Chmod { path, mode }).await;
        if crate::request::failed(&reply) {
            let text = crate::request::failure_text(&reply);
            self.say([b"tar: ", shown, b": Cannot change mode: ", &text].concat());
            self.failed = true;
        }
    }

    /// Give an extracted path its member's modification time, unless -m
    /// keeps the time it landed at.
    async fn utime(&mut self, path: &[u8], mtime: i64, shown: &[u8]) {
        if self.config.touch {
            return;
        }
        let path = path.to_vec();
        let request = Request::Utime {
            path,
            mtime,
            local: false,
        };
        let (reply, _) = self.host.ask(request).await;
        if crate::request::failed(&reply) {
            let text = crate::request::failure_text(&reply);
            self.say([b"tar: ", shown, b": Cannot utime: ", &text].concat());
            self.failed = true;
        }
    }

    /// Say one way a member differs from what stands in its place, on
    /// standard output, or on standard error when -O holds the output for
    /// the members' data.
    fn differ(&mut self, shown: &[u8], what: &str) {
        let line = [shown, b": ", what.as_bytes()].concat();
        if self.config.to_stdout {
            self.say(line);
        } else {
            self.host.print(&[&line[..], b"\n"].concat());
        }
        self.differs = true;
    }

    /// Warn that a member has nothing in its place.
    fn absent(&mut self, shown: &[u8], call: &str) {
        let tail = format!(": Warning: Cannot {call}: No such file or directory");
        self.say([b"tar: ", shown, tail.as_bytes()].concat());
        self.differs = true;
    }

    /// One member against what stands where it would be extracted, as
    /// `--compare` reports it: its name under -v, then a line for each way
    /// the two differ, the mode, the time and the size before the contents,
    /// which are read only when the sizes agree. A directory is held to its
    /// type and mode, a link to what it holds, a hard link to the file its
    /// target names, and under -h a link in a member's place stands for
    /// what it leads to. Owners are not compared: no
    /// backend numbers them. False when the input ended inside the member.
    async fn compare(
        &mut self,
        input: &mut Input<'_>,
        member: &Member,
        path: &[u8],
        shown: &[u8],
    ) -> bool {
        let (config, host) = (self.config, self.host);
        if config.verbose {
            let mut row = if config.long {
                self.rows.row(member)
            } else {
                escaped(&member.name)
            };
            row.push(b'\n');
            host.print(&row);
        }
        if shown.is_empty() {
            self.absent(shown, "stat");
            return input.skip(member.size).await;
        }
        if member.kind == Kind::Link {
            let (reply, _) = host
                .ask(Request::Readlink {
                    path: path.to_vec(),
                })
                .await;
            match reply.target {
                Some(target) if target != crate::byte_text(&member.target) => {
                    self.differ(shown, "Symlink differs");
                }
                Some(_) => {}
                None if crate::request::failed(&reply) && !reply.names(&["ENOENT"]) => {
                    self.cannot(shown, "readlink", &crate::request::failure_text(&reply));
                }
                None if host.stat(path).await.is_some() => {
                    self.cannot(shown, "readlink", b"Invalid argument");
                }
                None => self.absent(shown, "readlink"),
            }
            return input.skip(member.size).await;
        }
        if member.kind == Kind::Hard {
            self.compare_link(member, path, shown).await;
            return input.skip(member.size).await;
        }
        if !matches!(member.kind, Kind::File | Kind::Dir | Kind::Other(_)) {
            return input.skip(member.size).await;
        }
        let (found, _) = host
            .ask(Request::Stat {
                path: path.to_vec(),
            })
            .await;
        let (link, _) = host
            .ask(Request::Readlink {
                path: path.to_vec(),
            })
            .await;
        let Some(kind) = found.kind.as_deref() else {
            // A link to nothing is a link, the wrong type, unless -h
            // follows it; a stat that fails but for a missing name is an
            // error, not a difference.
            if link.target.is_some() && !config.dereference {
                self.differ(shown, "File type differs");
            } else if crate::request::failed(&found) && !found.names(&["ENOENT"]) {
                self.cannot(shown, "stat", &crate::request::failure_text(&found));
            } else {
                self.absent(shown, "stat");
            }
            return input.skip(member.size).await;
        };
        let wanted = if member.kind == Kind::Dir {
            "dir"
        } else {
            "file"
        };
        if kind != wanted || (link.target.is_some() && !config.dereference) {
            self.differ(shown, "File type differs");
            return input.skip(member.size).await;
        }
        if found
            .mode
            .is_some_and(|mode| mode & 0o7777 != member.mode & 0o7777)
        {
            self.differ(shown, "Mode differs");
        }
        if member.kind == Kind::Dir {
            return input.skip(member.size).await;
        }
        if found.mtime.is_some_and(|mtime| mtime != member.mtime) {
            self.differ(shown, "Mod time differs");
        }
        let size = member
            .sparse
            .as_ref()
            .map_or(member.size, |sparse| sparse.real);
        if found.length.is_some_and(|length| length != size) {
            self.differ(shown, "Size differs");
            return input.skip(member.size).await;
        }
        let mut compared = Compared::new(path);
        let whole = input.data(member, &mut Sink::Compare(&mut compared)).await;
        compared.finish(host).await;
        if let Some(reply) = &compared.error {
            let text = crate::request::failure_text(reply);
            self.say([b"tar: ", shown, b": Cannot open: ", &text].concat());
            self.failed = true;
        } else if compared.uneven {
            self.differ(shown, "Size differs");
        } else if compared.differs {
            self.differ(shown, "Contents differ");
        }
        if !whole {
            self.say(UNEXPECTED_EOF);
        }
        whole
    }

    /// Whether anything stands at a path, a link to nothing or one waiting
    /// to be made included.
    async fn taken(&self, path: &[u8]) -> bool {
        if self.links.contains_key(path) || self.host.stat(path).await.is_some() {
            return true;
        }
        let path = path.to_vec();
        let (reply, _) = self.host.ask(Request::Readlink { path }).await;
        reply.target.is_some()
    }

    /// Say once a run each prefix a member's name, or a hard link's
    /// target (`what`), loses.
    fn announce(&mut self, name: &[u8], what: &'static str) {
        if self.config.absolute {
            return;
        }
        let prefix = prefix(name);
        if !prefix.is_empty() && self.removed.insert((what, prefix.to_vec())) {
            let line = [
                b"tar: Removing leading `",
                prefix,
                b"' from ",
                what.as_bytes(),
            ]
            .concat();
            self.say(line);
        }
    }

    /// A hard link's target as `--transform` leaves it, past what GNU
    /// removes from its front.
    fn linked(&self, member: &Member) -> Vec<u8> {
        let mut name = self.config.transformed(&member.target, Scope::Hard);
        if !self.config.absolute {
            let lost = prefix(&name).len();
            name.drain(..lost);
        }
        name
    }

    /// Where a name, its front already cut, lands: the root it goes under,
    /// none for one `-P` or an absolute `--one-top-level` places, and its
    /// components there.
    fn landing(&self, name: &[u8]) -> (Vec<u8>, Vec<Vec<u8>>) {
        let config = self.config;
        if config.absolute && config.strip == 0 {
            let joined = if name.starts_with(b"/") {
                name.to_vec()
            } else {
                [&config.base[..], b"/", name].concat()
            };
            (Vec::new(), normalized(&joined))
        } else if config.top.as_ref().is_some_and(|top| top.starts_with(b"/")) {
            (Vec::new(), self.parts(name))
        } else {
            (config.base.clone(), self.parts(name))
        }
    }

    /// Whether a name stands where `-d` looks: what a link there leads to
    /// under `-h`, else the name itself, a link to nothing included; why
    /// its stat failed, when it failed but for a missing name.
    async fn stands(&self, path: &[u8]) -> Result<bool, Vec<u8>> {
        if !self.config.dereference {
            let path = path.to_vec();
            let (link, _) = self.host.ask(Request::Readlink { path }).await;
            if link.target.is_some() {
                return Ok(true);
            }
        }
        let path = path.to_vec();
        let (found, _) = self.host.ask(Request::Stat { path }).await;
        if found.kind.is_some() {
            Ok(true)
        } else if crate::request::failed(&found) && !found.names(&["ENOENT"]) {
            Err(crate::request::failure_text(&found))
        } else {
            Ok(false)
        }
    }

    /// Say that a call on a member's name failed, and fail the run.
    fn cannot(&mut self, shown: &[u8], call: &str, why: &[u8]) {
        let line = [b"tar: ", shown, b": Cannot ", call.as_bytes(), b": ", why].concat();
        self.say(line);
        self.failed = true;
    }

    /// Where a name leads, as a lookup goes: through each link on the way,
    /// the last one too under `-h`. No backend keeps a second name for a
    /// file, so two names are one file only when they lead to one place.
    async fn resolved(&self, path: &[u8]) -> Vec<Vec<u8>> {
        let mut pending: VecDeque<Vec<u8>> =
            path.split(|&b| b == b'/').map(<[u8]>::to_vec).collect();
        let mut parts: Vec<Vec<u8>> = Vec::new();
        let mut hops = 0;
        while let Some(part) = pending.pop_front() {
            match &part[..] {
                b"" | b"." => continue,
                b".." => {
                    parts.pop();
                    continue;
                }
                _ => parts.push(part),
            }
            if hops == MAX_LINKS || (pending.is_empty() && !self.config.dereference) {
                continue;
            }
            let path = [b"/".as_slice(), &parts.join(&b'/')].concat();
            let (reply, _) = self.host.ask(Request::Readlink { path }).await;
            let Some(target) = reply.target.as_deref().and_then(latin1_bytes) else {
                continue;
            };
            hops += 1;
            parts.pop();
            if target.starts_with(b"/") {
                parts.clear();
            }
            for step in target.rsplit(|&b| b == b'/') {
                pending.push_front(step.to_vec());
            }
        }
        parts
    }

    /// Where a directory is past every link on the way, one looked up before
    /// in `found`.
    async fn place(&self, found: &mut HashMap<Vec<u8>, Vec<u8>>, dir: &[u8]) -> Vec<u8> {
        let (mut name, mut place) = (Vec::new(), Vec::new());
        for part in dir.split(|&b| b == b'/').filter(|part| !part.is_empty()) {
            name = [&name[..], b"/", part].concat();
            if let Some(known) = found.get(&name) {
                place.clone_from(known);
                continue;
            }
            place = [&place[..], b"/", part].concat();
            let path = place.clone();
            if self
                .host
                .ask(Request::Readlink { path })
                .await
                .0
                .target
                .is_some()
            {
                place.extend_from_slice(b"/.");
                let parts = self.resolved(&place).await;
                place = parts
                    .iter()
                    .flat_map(|part| [b"/", &part[..]].concat())
                    .collect();
            }
            found.insert(name.clone(), place.clone());
        }
        place
    }

    /// A hard link member against the two names in its place, as
    /// `--compare` holds one: each must stand, its own name first, and
    /// lead where the other does.
    async fn compare_link(&mut self, member: &Member, path: &[u8], shown: &[u8]) {
        match self.stands(path).await {
            Ok(true) => {}
            Ok(false) => return self.absent(shown, "stat"),
            Err(why) => return self.cannot(shown, "stat", &why),
        }
        let name = self.linked(member);
        let called = compared(&name, self.config.strip);
        let (base, parts) = self.landing(&name);
        let joined = [&base[..], b"/", &parts.join(&b'/')].concat();
        let place = spot(&joined, &parts);
        if called.is_empty() {
            return self.absent(called, "stat");
        }
        match self.stands(place).await {
            Ok(true) => {}
            Ok(false) => return self.absent(called, "stat"),
            Err(why) => return self.cannot(called, "stat", &why),
        }
        if self.resolved(path).await != self.resolved(place).await {
            let what = format!(
                "Not linked to {}",
                String::from_utf8_lossy(&escaped(called))
            );
            self.differ(shown, &what);
        }
    }

    /// The components a member extracts to, below the extraction root: its
    /// name without its leading slashes and `--strip-components` of it,
    /// `.` and empty components left out, then under `--one-top-level`'s
    /// folder unless it already starts with it. A member stripped to
    /// nothing stays nothing; GNU tar opens the folder itself for it.
    fn parts(&self, name: &[u8]) -> Vec<Vec<u8>> {
        let kept = |part: &&[u8]| !part.is_empty() && *part != b".";
        let name = &name[name.iter().take_while(|&&b| b == b'/').count()..];
        let parts: Vec<Vec<u8>> = trimmed(name)
            .split(|&b| b == b'/')
            .skip(self.config.strip)
            .filter(kept)
            .map(<[u8]>::to_vec)
            .collect();
        match &self.config.top {
            Some(top) => {
                let top: Vec<Vec<u8>> = top
                    .split(|&b| b == b'/')
                    .filter(kept)
                    .map(<[u8]>::to_vec)
                    .collect();
                if parts.starts_with(&top) {
                    parts
                } else {
                    [top, parts].concat()
                }
            }
            _ => parts,
        }
    }

    /// One member under the name `--transform` gave it, its data read past
    /// or taken; false when the input ended inside it.
    async fn member(
        &mut self,
        input: &mut Input<'_>,
        member: &Member,
        mut target: Vec<u8>,
    ) -> bool {
        let (config, host) = (self.config, self.host);
        if config.mode == Mode::List {
            let mut row = if config.verbose {
                self.rows.row(member)
            } else {
                escaped(&member.name)
            };
            row.push(b'\n');
            host.print(&row);
            return input.skip(member.size).await;
        }
        if !config.absolute && member.name.split(|&b| b == b'/').any(|part| part == b"..") {
            let name = escaped(&member.name);
            self.say([b"tar: ", &name[..], b": Member name contains '..'"].concat());
            self.failed = true;
            return input.skip(member.size).await;
        }
        if !config.absolute {
            let lost = prefix(&target).len();
            target.drain(..lost);
        }
        let (base, parts) = self.landing(&target);
        let shown = parts.join(&b'/');
        let path = [&base[..], b"/", &shown].concat();
        if config.mode == Mode::Diff {
            let called = compared(&target, config.strip);
            let place = spot(&path, &parts);
            return self.compare(input, member, place, called).await;
        }
        match member.kind {
            Kind::Dir | Kind::File | Kind::Other(_)
                if !config.to_stdout && !parts.is_empty() && self.under_link(&path) =>
            {
                let verb: &[u8] = if member.kind == Kind::Dir {
                    b": Cannot mkdir: "
                } else {
                    b": Cannot open: "
                };
                if config.verbose {
                    host.print(&[&escaped(&member.name)[..], b"\n"].concat());
                }
                self.say([b"tar: ", &shown[..], verb, b"Not a directory"].concat());
                self.failed = true;
                input.skip(member.size).await
            }
            Kind::Link | Kind::Hard if !config.to_stdout && !parts.is_empty() => {
                if config.verbose {
                    host.print(&[&escaped(&member.name)[..], b"\n"].concat());
                }
                self.link(member, &base, path, shown).await;
                input.skip(member.size).await
            }
            Kind::Dir if !config.to_stdout && !parts.is_empty() => {
                self.displace(&path);
                match host.ensure(&mut self.made, &path).await {
                    Ok(()) => {
                        self.dirs.push(Landed {
                            path: path.clone(),
                            mode: wanted(config, member.mode),
                            mtime: member.mtime,
                            shown: shown.clone(),
                        });
                        if config.verbose {
                            host.print(&[&escaped(trimmed(&member.name))[..], b"/\n"].concat());
                        }
                    }
                    Err((_, text)) => {
                        self.say([b"tar: ", &shown[..], b": Cannot mkdir: ", &text].concat());
                        self.failed = true;
                    }
                }
                input.skip(member.size).await
            }
            Kind::File | Kind::Other(_) => {
                if let Kind::Other(flag) = member.kind {
                    let name = escaped(&member.name);
                    let tail = b"', extracted as normal file";
                    self.say(
                        [b"tar: ", &name[..], b": Unknown file type '", &[flag], tail].concat(),
                    );
                }
                if config.to_stdout {
                    if config.verbose {
                        self.say(escaped(&member.name));
                    }
                    let whole = input.data(member, &mut Sink::Print).await;
                    self.oversized(input, &shown);
                    if !whole {
                        self.say(UNEXPECTED_EOF);
                    }
                    return whole;
                }
                if parts.is_empty() {
                    return input.skip(member.size).await;
                }
                if config.overwrites != Overwrites::Replace && self.taken(&path).await {
                    let name = escaped(&member.name);
                    if config.verbose {
                        host.print(&[&name[..], b"\n"].concat());
                    }
                    if config.overwrites == Overwrites::Keep {
                        self.say([b"tar: ", &name[..], b": Cannot open: File exists"].concat());
                        self.failed = true;
                    } else if config.verbose {
                        self.say([b"tar: ", &name[..], b": skipping existing file"].concat());
                    }
                    return input.skip(member.size).await;
                }
                self.displace(&path);
                let parent = &parts[..parts.len() - 1];
                if !parent.is_empty() {
                    let dir = [&base[..], b"/", &parent.join(&b'/')].concat();
                    if let Err((_, text)) = host.ensure(&mut self.made, &dir).await {
                        let up = parent.join(&b'/');
                        self.say([b"tar: ", &up[..], b": Cannot mkdir: ", &text].concat());
                        self.say(
                            [
                                b"tar: ",
                                &shown[..],
                                b": Cannot open: No such file or directory",
                            ]
                            .concat(),
                        );
                        self.failed = true;
                        return input.skip(member.size).await;
                    }
                }
                let mut file = File::new(path.clone());
                let whole = input.data(member, &mut Sink::File(&mut file)).await;
                if file.failed.is_none() {
                    file.close(host).await;
                }
                if let (None, Some(mode)) = (&file.failed, wanted(config, member.mode)) {
                    if config.preserve || mode != FRESH_FILE || self.moded.contains(&path) {
                        self.chmod(&path, mode, &shown).await;
                    }
                    if mode == FRESH_FILE {
                        self.moded.remove(&path);
                    } else {
                        self.moded.insert(path.clone());
                    }
                }
                if file.failed.is_none() {
                    self.utime(&path, member.mtime, &shown).await;
                }
                match &file.failed {
                    Some(text) => {
                        self.say([b"tar: ", &shown[..], b": Cannot open: ", text].concat());
                        self.failed = true;
                    }
                    None if config.verbose => {
                        host.print(&[&escaped(&member.name)[..], b"\n"].concat());
                    }
                    None => {}
                }
                self.oversized(input, &shown);
                if !whole {
                    self.say(UNEXPECTED_EOF);
                }
                whole
            }
            // A device or a fifo is state no workspace holds, and under -O a
            // link and a directory land nowhere.
            _ => input.skip(member.size).await,
        }
    }
}

/// The mode a member's entry takes: its member's with -p, else its
/// permission bits under the host's umask, as an ordinary user's tar sets
/// them. None when the host named no umask.
fn wanted(config: &Config, mode: u32) -> Option<u32> {
    if config.preserve {
        return Some(mode);
    }
    Some(mode & 0o777 & !config.umask?)
}

/// The codec the archive is read through, or the run's refusal: bzip2 and
/// xz refuse an input without their magic (bzip2 an empty one aside), and
/// standard input cannot be read again through a compressor its magic
/// names but the line did not.
fn codec(config: &Config, first: &[u8]) -> Result<Option<Codec>, Vec<u8>> {
    let refused = |line: &str, status: i32| {
        format!("{line}\ntar: Child returned status {status}\n{FATAL}\n").into_bytes()
    };
    match config.codec {
        Some(Codec::Bzip2) if !first.starts_with(b"BZh") && !first.is_empty() => {
            Err(refused("bzip2: (stdin) is not a bzip2 file.", 2))
        }
        Some(Codec::Xz) if !first.starts_with(Codec::Xz.magic()) => {
            Err(refused("xz: (stdin): File format not recognized", 1))
        }
        Some(codec) => Ok(Some(codec)),
        None => match Codec::sniff(first) {
            Some(codec) if config.archive == b"-" => Err(format!(
                "tar: Archive is compressed. Use {} option\n{FATAL}\n",
                codec.letter()
            )
            .into_bytes()),
            found => Ok(found),
        },
    }
}

pub(super) async fn run(host: &Host, config: &Config) -> i32 {
    host.warn(&lines(&config.notices));
    let mut raw = Raw::archive(host, config).await;
    if let Some(reply) = raw.error.take() {
        host.warn(&open_failure(config, &reply, true));
        return FAILED;
    }
    let codec = match codec(config, raw.unused()) {
        Ok(codec) => codec,
        Err(text) => {
            host.warn(&text);
            return FAILED;
        }
    };
    let mut input = Input {
        raw,
        codec: codec.map(|codec| codec.open("decode")),
        finished: false,
        buf: Vec::new(),
        at: 0,
        taken: 0,
        failure: None,
        remaining: config.max_decoded_bytes,
        limited: false,
        room: MAX_ZEROS,
        oversized: false,
    };
    let mut run = Run {
        config,
        host,
        notices: Vec::new(),
        removed: HashSet::new(),
        selection: Selection::new(config),
        failed: config.status != 0,
        differs: false,
        rows: Rows {
            numeric: config.numeric,
            ..Rows::default()
        },
        made: HashSet::new(),
        dirs: Vec::new(),
        links: BTreeMap::new(),
        moded: HashSet::new(),
    };
    let (mut skipping, mut selected, mut cut) = (false, false, false);
    let (mut long_name, mut long_link) = (None, None);
    let (mut pax, mut global) = (Pax::default(), Pax::default());
    while let Some(block) = input.block().await {
        let index = input.taken;
        let (mut member, flag) = match header::decode(&block) {
            Block::Zero => {
                let next = input.block().await;
                if !next.is_some_and(|block| block.iter().all(|&b| b == 0)) {
                    run.say(format!("tar: A lone zero block at {index}"));
                }
                break;
            }
            Block::Bad(lines) => {
                run.notices.extend(lines);
                if index == 1 {
                    run.say(NOT_TAR);
                }
                if !std::mem::replace(&mut skipping, true) {
                    run.say(SKIPPING);
                }
                run.failed = true;
                continue;
            }
            Block::Head(member, flag, lines) => {
                run.failed |= !lines.is_empty();
                run.notices.extend(lines);
                (member, flag)
            }
        };
        skipping = false;
        if matches!(flag, b'L' | b'K' | b'x' | b'g') {
            if member.size > MAX_META {
                host.warn(&[lines(&run.notices), lines(&[MEMORY_EXHAUSTED, FATAL])].concat());
                return FAILED;
            }
            let Some(data) = input.whole(member.size).await else {
                cut = true;
                break;
            };
            let text = data[..data.iter().position(|&b| b == 0).unwrap_or(data.len())].to_vec();
            match flag {
                b'L' => long_name = Some(text),
                b'K' => long_link = Some(text),
                b'x' => pax.read(&data),
                _ => global.read(&data),
            }
            continue;
        }
        // GNU's sparse header goes on in blocks of 21 entries, each saying
        // whether another follows.
        let mut more = flag == b'S' && block[482] != 0;
        while more {
            let Some(next) = input.block().await else {
                cut = true;
                break;
            };
            if let Some(sparse) = member.sparse.as_mut() {
                sparse.runs.extend(header::runs(&next[..504]));
            }
            more = next[504] != 0;
        }
        if cut {
            break;
        }
        member.name = long_name.take().unwrap_or(member.name);
        member.target = long_link.take().unwrap_or(member.target);
        global.apply(&mut member);
        std::mem::take(&mut pax).apply(&mut member);
        let mut sound = true;
        if let Some(sparse) = member.sparse.as_mut().filter(|sparse| sparse.inline) {
            let Some(runs) = input.runs(&mut member.size).await else {
                cut = true;
                break;
            };
            sound = runs.is_some();
            sparse.runs = runs.unwrap_or_default();
        }
        if let Some(sparse) = member
            .sparse
            .as_mut()
            .filter(|sparse| !sound || !sparse.sound())
        {
            let name = escaped(&member.name);
            run.say([b"tar: ", &name[..], b": malformed sparse archive member"].concat());
            run.failed = true;
            sparse.runs.clear();
        }
        if member.kind == Kind::File && member.name.ends_with(b"/") {
            member.kind = Kind::Dir;
        }
        let target = config.transformed(&member.name, Scope::Regular);
        run.announce(&target, "member names");
        if !run.selection.hit(&member.name) || run.selection.excluded(&member.name) {
            if input.skip(member.size).await {
                continue;
            }
            cut = true;
            break;
        }
        if member.kind == Kind::Hard {
            let link = config.transformed(&member.target, Scope::Hard);
            run.announce(&link, "hard link targets");
        }
        if !std::mem::replace(&mut selected, true) && !config.refusal.is_empty() {
            host.warn(&lines(&config.refusal));
            return FAILED;
        }
        if !run.member(&mut input, &member, target).await {
            cut = true;
            break;
        }
    }
    run.settle().await;
    if input.taken == 0
        && input.failure.as_ref().is_none_or(Failure::warned)
        && input.raw.error.is_none()
    {
        run.say(NOT_TAR);
        run.failed = true;
    }
    if !cut && !input.limited && input.codec.is_some() {
        // The compressor's verdict needs the whole of its input.
        while input.more().await {
            input.at = input.buf.len();
        }
    }
    if input.limited {
        host.warn(b"tar: decoded input exceeds size limit\n");
        return FAILED;
    }
    if let Some(reply) = input.raw.error.take() {
        host.warn(&open_failure(config, &reply, true));
        return FAILED;
    }
    let lead = input
        .failure
        .as_ref()
        .map(Failure::lines)
        .unwrap_or_default();
    if cut {
        host.warn(&[lead, lines(&run.notices), lines(&[UNEXPECTED_EOF, FATAL])].concat());
        return FAILED;
    }
    if let Some(failure) = input.failure.as_ref().filter(|failure| !failure.warned()) {
        let status = format!("tar: Child returned status {}", failure.exit_code);
        host.warn(&[lead, lines(&run.notices), lines(&[status.as_str(), FATAL])].concat());
        return FAILED;
    }
    // The compressor's warning lands after what tar said while reading and
    // before what it says of the run.
    if let Some(warning) = lead.strip_suffix(b"\n") {
        run.say(warning);
    }
    let misses = run.selection.misses();
    if run.selection.warns_of_patterns()
        && misses
            .iter()
            .any(|miss| miss.iter().any(|b| b"*?[\\".contains(b)))
    {
        run.say("tar: Pattern matching characters used in file names");
        run.say("tar: Use --wildcards to enable pattern matching, or --no-wildcards to suppress this warning");
    }
    for miss in &misses {
        run.say([b"tar: ", &miss[..], b": Not found in archive"].concat());
    }
    let failed = run.failed || !misses.is_empty();
    if failed {
        run.say(TRAILER);
    }
    host.warn(&lines(&run.notices));
    if failed {
        FAILED
    } else {
        i32::from(run.differs)
    }
}
